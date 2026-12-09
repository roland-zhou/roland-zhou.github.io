/**
 * Content-addressed image pipeline for mini-ob:
 *   - Client-side optional compression/resize (keeps PNG/GIF intact when small)
 *   - SHA-256 content addressing (deduplicated, immutable, zero edit conflicts)
 *   - IndexedDB offline blob cache + in-memory ObjectURL cache
 *   - Lazy remote fetch via Cloudflare Worker when viewing notes synced from another device
 */

import { sha256Hex } from './merge.js';

const MAX_DIMENSION = 1920;
const COMPRESS_THRESHOLD_BYTES = 350 * 1024;
const ALLOWED_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/avif',
]);

function mimeToExt(mime) {
    switch (mime) {
        case 'image/jpeg': return 'jpg';
        case 'image/webp': return 'webp';
        case 'image/gif': return 'gif';
        case 'image/avif': return 'avif';
        default: return 'png';
    }
}

function loadBitmapOrImage(blob) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('无法解码图片'));
        };
        img.src = url;
    });
}

function canvasToBlob(canvas, mime, quality) {
    return new Promise(resolve => {
        canvas.toBlob(blob => resolve(blob), mime, quality);
    });
}

async function compressImageIfNeeded(file, { compress = true } = {}) {
    const rawMime = (file.type || 'image/png').toLowerCase();
    const isAnimatable = rawMime === 'image/gif';

    // Convert uncommon browser image types (e.g. bmp/tiff) to PNG/WebP
    const unsupportedMime = !ALLOWED_TYPES.has(rawMime);
    if (!compress && !unsupportedMime) {
        return { blob: file, mime: rawMime };
    }
    if (isAnimatable && !unsupportedMime) {
        return { blob: file, mime: rawMime };
    }
    if (!unsupportedMime && file.size <= COMPRESS_THRESHOLD_BYTES) {
        return { blob: file, mime: rawMime };
    }

    try {
        const img = await loadBitmapOrImage(file);
        const origW = img.naturalWidth || img.width;
        const origH = img.naturalHeight || img.height;
        if (!origW || !origH) return { blob: file, mime: unsupportedMime ? 'image/png' : rawMime };

        const scale = Math.min(1, MAX_DIMENSION / Math.max(origW, origH));
        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, targetW, targetH);

        // Prefer WebP; fall back to JPEG if browser returns PNG from webp request
        let compressed = await canvasToBlob(canvas, 'image/webp', 0.84);
        if (!compressed || compressed.type !== 'image/webp') {
            compressed = await canvasToBlob(canvas, 'image/jpeg', 0.85);
        }
        if (compressed && (unsupportedMime || compressed.size < file.size * 0.92 || scale < 1)) {
            return { blob: compressed, mime: compressed.type };
        }
    } catch {
        // If decoding fails, fall back to original bytes
    }

    return { blob: file, mime: unsupportedMime ? 'image/png' : rawMime };
}

export function createImageManager({ db, getSync }) {
    const objectUrlCache = new Map();
    const failedRemote = new Set();

    function getCachedUrl(imageId) {
        return objectUrlCache.get(imageId) || '';
    }

    function cacheBlobUrl(imageId, blob) {
        if (objectUrlCache.has(imageId)) return objectUrlCache.get(imageId);
        const url = URL.createObjectURL(blob);
        objectUrlCache.set(imageId, url);
        return url;
    }

    async function saveImageFile(file, { compress = true } = {}) {
        if (!file || !(file.type || '').startsWith('image/')) {
            throw new Error('请选择图片文件');
        }
        const { blob, mime } = await compressImageIfNeeded(file, { compress });
        const buf = await blob.arrayBuffer();
        if (buf.byteLength > 10 * 1024 * 1024) {
            throw new Error('图片超过 10 MB 限制');
        }
        const id = await sha256Hex(buf);
        const ext = mimeToExt(mime);
        const existing = await db.getImage(id);

        if (!existing || !existing.blob) {
            await db.putImage({
                id,
                mime,
                size: buf.byteLength,
                name: (file.name || `image.${ext}`).slice(0, 120),
                blob,
                createdAt: Date.now(),
                uploaded: Boolean(existing?.uploaded),
            });
        }

        failedRemote.delete(id);
        cacheBlobUrl(id, existing?.blob || blob);
        getSync()?.markDirty();

        const alt = (file.name || 'image')
            .replace(/\.[^.]+$/, '')
            .replace(/[\[\]()]/g, '')
            .slice(0, 40) || 'image';

        return {
            id,
            ext,
            mime,
            size: buf.byteLength,
            markdown: `![${alt}](ob-img://${id}.${ext})`,
        };
    }

    async function resolveImageUrl(imageId) {
        const cleanId = String(imageId || '').toLowerCase();
        if (objectUrlCache.has(cleanId)) return objectUrlCache.get(cleanId);

        const local = await db.getImage(cleanId);
        if (local?.blob) {
            return cacheBlobUrl(cleanId, local.blob);
        }

        if (failedRemote.has(cleanId)) return '';
        const sync = getSync();
        if (!sync || !sync.isConfigured()) return '';

        const blob = await sync.fetchRemoteImage(cleanId);
        if (blob) {
            return cacheBlobUrl(cleanId, blob);
        }
        failedRemote.add(cleanId);
        return '';
    }

    function clearFailedCache() {
        failedRemote.clear();
    }

    async function hydrateContainer(containerEl) {
        if (!containerEl) return;
        const imgs = containerEl.querySelectorAll('img[data-ob-img]');
        for (const imgEl of imgs) {
            const id = imgEl.getAttribute('data-ob-img');
            if (!id) continue;
            const wrap = imgEl.closest('.md-img-wrap');
            if (imgEl.getAttribute('src')) {
                if (wrap) {
                    wrap.classList.remove('is-loading', 'is-missing');
                    wrap.classList.add('is-loaded');
                }
                continue;
            }
            resolveImageUrl(id).then(url => {
                if (!imgEl.isConnected) return;
                if (url) {
                    imgEl.src = url;
                    if (wrap) {
                        wrap.classList.remove('is-loading', 'is-missing');
                        wrap.classList.add('is-loaded');
                    }
                } else if (wrap) {
                    wrap.classList.remove('is-loading');
                    wrap.classList.add('is-missing');
                }
            });
        }
    }

    return {
        getCachedUrl,
        saveImageFile,
        resolveImageUrl,
        hydrateContainer,
        clearFailedCache,
    };
}
