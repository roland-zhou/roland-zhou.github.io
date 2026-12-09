/**
 * Cloudflare Worker + D1 (+ optional R2) backend for mini-ob.
 *
 * Storage architecture:
 *   - Vaults & Markdown notes: D1 tables (`ob_meta`, `ob_vaults`, `ob_notes`)
 *     with monotonic `server_seq` for incremental delta sync and per-note
 *     optimistic locking (`version`) for safe 3-way merge / conflict copies.
 *   - Images: Content-addressed by SHA-256 hex digest.
 *     Uses R2 bucket binding `OB_IMAGES` when configured (recommended, up to 10 MB,
 *     zero egress), with automatic fallback to D1 `ob_images` table (up to 1.3 MB)
 *     so existing D1-only deployments work out of the box.
 */

const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ALLOWED_IMAGE_MIME = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/avif',
]);

const MAX_NOTE_BYTES = 1500 * 1024;
const MAX_R2_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_D1_IMAGE_BYTES = 1300 * 1024;
const MAX_BATCH_NOTES = 200;
const MAX_BATCH_VAULTS = 50;

export const OB_INIT_STATEMENTS = [
    `CREATE TABLE IF NOT EXISTS ob_meta (
        key   TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS ob_vaults (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        seq        INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ob_vaults_seq ON ob_vaults(seq)`,
    `CREATE TABLE IF NOT EXISTS ob_notes (
        id           TEXT PRIMARY KEY,
        vault_id     TEXT NOT NULL,
        path         TEXT NOT NULL,
        content      TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        version      INTEGER NOT NULL DEFAULT 1,
        seq          INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        deleted_at   INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ob_notes_seq ON ob_notes(seq)`,
    `CREATE INDEX IF NOT EXISTS idx_ob_notes_vault ON ob_notes(vault_id)`,
    `CREATE TABLE IF NOT EXISTS ob_images (
        id         TEXT PRIMARY KEY,
        mime       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        data       TEXT NOT NULL,
        created_at INTEGER NOT NULL
    )`,
];

function bytesToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}

function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

async function sha256Hex(buffer) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

async function getServerSeq(db) {
    const row = await db.prepare(`SELECT value FROM ob_meta WHERE key = 'server_seq'`).first();
    return Number(row?.value) || 0;
}

async function nextServerSeq(db) {
    const row = await db.prepare(
        `INSERT INTO ob_meta (key, value) VALUES ('server_seq', 1)
         ON CONFLICT(key) DO UPDATE SET value = value + 1
         RETURNING value`
    ).first();
    return Number(row?.value) || 1;
}

function mapVaultRow(r) {
    return {
        id: r.id,
        name: r.name,
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
        deletedAt: r.deleted_at != null ? Number(r.deleted_at) : null,
        seq: Number(r.seq) || 0,
    };
}

function mapNoteRow(r) {
    return {
        id: r.id,
        vaultId: r.vault_id,
        path: r.path,
        content: r.content,
        contentHash: r.content_hash,
        version: Number(r.version) || 1,
        seq: Number(r.seq) || 0,
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
        deletedAt: r.deleted_at != null ? Number(r.deleted_at) : null,
    };
}

function imageStorageKind(env) {
    return env?.OB_IMAGES ? 'r2' : 'd1';
}

async function handleStatus(request, env, jsonResponse) {
    const [serverSeq, vRow, nRow] = await Promise.all([
        getServerSeq(env.DB),
        env.DB.prepare('SELECT COUNT(*) AS c FROM ob_vaults WHERE deleted_at IS NULL').first(),
        env.DB.prepare('SELECT COUNT(*) AS c FROM ob_notes WHERE deleted_at IS NULL').first(),
    ]);
    return jsonResponse(request, env, {
        ok: true,
        serverSeq,
        vaultCount: Number(vRow?.c) || 0,
        noteCount: Number(nRow?.c) || 0,
        imageStorage: imageStorageKind(env),
        serverTime: Date.now(),
    });
}

async function handleChanges(request, env, url, jsonResponse) {
    const sinceRaw = Number(url.searchParams.get('since') || '0');
    const since = Number.isFinite(sinceRaw) && sinceRaw >= 0 ? Math.floor(sinceRaw) : 0;

    const [serverSeq, vaultsRes, notesRes] = await Promise.all([
        getServerSeq(env.DB),
        env.DB.prepare(
            `SELECT id, name, created_at, updated_at, deleted_at, seq
             FROM ob_vaults WHERE seq > ? ORDER BY seq ASC`
        ).bind(since).all(),
        env.DB.prepare(
            `SELECT id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at
             FROM ob_notes WHERE seq > ? ORDER BY seq ASC`
        ).bind(since).all(),
    ]);

    return jsonResponse(request, env, {
        ok: true,
        serverSeq,
        imageStorage: imageStorageKind(env),
        vaults: (vaultsRes.results || []).map(mapVaultRow),
        notes: (notesRes.results || []).map(mapNoteRow),
    });
}

async function handlePush(request, env, jsonResponse) {
    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse(request, env, { ok: false, message: '请求体不是有效的 JSON' }, 400);
    }

    const vaults = Array.isArray(body?.vaults) ? body.vaults : [];
    const notes = Array.isArray(body?.notes) ? body.notes : [];

    if (vaults.length > MAX_BATCH_VAULTS || notes.length > MAX_BATCH_NOTES) {
        return jsonResponse(request, env, { ok: false, message: '单次同步批量条数过多' }, 400);
    }

    const enc = new TextEncoder();
    const appliedVaults = [];
    const appliedNotes = [];
    const conflicts = [];

    // 1. Apply vault updates (LWW by updatedAt)
    for (const v of vaults) {
        if (!v || !ID_RE.test(String(v.id || ''))) {
            return jsonResponse(request, env, { ok: false, message: '无效的 Vault ID' }, 400);
        }
        const name = String(v.name || '').trim().slice(0, 80);
        if (!name && v.deletedAt == null) {
            return jsonResponse(request, env, { ok: false, message: 'Vault 名称不能为空' }, 400);
        }
        const createdAt = Number(v.createdAt) || Date.now();
        const updatedAt = Number(v.updatedAt) || Date.now();
        const deletedAt = v.deletedAt != null ? Number(v.deletedAt) : null;

        const existing = await env.DB.prepare(
            'SELECT id, name, created_at, updated_at, deleted_at, seq FROM ob_vaults WHERE id = ?'
        ).bind(v.id).first();

        if (existing && Number(existing.updated_at) > updatedAt) {
            appliedVaults.push(mapVaultRow(existing));
            continue;
        }

        const seq = await nextServerSeq(env.DB);
        await env.DB.prepare(
            `INSERT INTO ob_vaults (id, name, created_at, updated_at, deleted_at, seq)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 updated_at = excluded.updated_at,
                 deleted_at = excluded.deleted_at,
                 seq = excluded.seq`
        ).bind(v.id, name || existing?.name || '未命名', createdAt, updatedAt, deletedAt, seq).run();

        appliedVaults.push({
            id: v.id,
            name: name || existing?.name || '未命名',
            createdAt,
            updatedAt,
            deletedAt,
            seq,
        });
    }

    // 2. Apply note updates (optimistic locking by expectedVersion)
    for (const n of notes) {
        if (!n || !ID_RE.test(String(n.id || '')) || !ID_RE.test(String(n.vaultId || ''))) {
            return jsonResponse(request, env, { ok: false, message: '无效的笔记或 Vault ID' }, 400);
        }
        const path = String(n.path || '').trim().slice(0, 260);
        if (!path) {
            return jsonResponse(request, env, { ok: false, message: '笔记路径不能为空' }, 400);
        }
        const content = typeof n.content === 'string' ? n.content : '';
        if (enc.encode(content).byteLength > MAX_NOTE_BYTES) {
            return jsonResponse(
                request,
                env,
                { ok: false, message: `笔记「${path}」内容过大（超过 1.5 MB）` },
                413
            );
        }
        const contentHash = String(n.contentHash || '').trim() || await sha256Hex(enc.encode(content));
        const expectedVersion = Number.isInteger(n.expectedVersion) && n.expectedVersion >= 0
            ? n.expectedVersion
            : 0;
        const createdAt = Number(n.createdAt) || Date.now();
        const updatedAt = Number(n.updatedAt) || Date.now();
        const deletedAt = n.deletedAt != null ? Number(n.deletedAt) : null;

        if (expectedVersion === 0) {
            const seq = await nextServerSeq(env.DB);
            const res = await env.DB.prepare(
                `INSERT OR IGNORE INTO ob_notes
                 (id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at)
                 VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
            ).bind(
                n.id, n.vaultId, path, content, contentHash, seq, createdAt, updatedAt, deletedAt
            ).run();

            if (Number(res?.meta?.changes || 0) === 1) {
                appliedNotes.push({ id: n.id, version: 1, seq });
            } else {
                const existing = await env.DB.prepare(
                    `SELECT id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at
                     FROM ob_notes WHERE id = ?`
                ).bind(n.id).first();
                if (existing) {
                    const same = existing.content_hash === contentHash
                        && existing.path === path
                        && (existing.deleted_at ?? null) === deletedAt;
                    if (same) {
                        appliedNotes.push({
                            id: existing.id,
                            version: Number(existing.version),
                            seq: Number(existing.seq),
                        });
                    } else {
                        conflicts.push(mapNoteRow(existing));
                    }
                }
            }
        } else {
            const seq = await nextServerSeq(env.DB);
            const res = await env.DB.prepare(
                `UPDATE ob_notes
                 SET vault_id = ?, path = ?, content = ?, content_hash = ?,
                     version = version + 1, seq = ?, updated_at = ?, deleted_at = ?
                 WHERE id = ? AND version = ?`
            ).bind(
                n.vaultId, path, content, contentHash, seq, updatedAt, deletedAt, n.id, expectedVersion
            ).run();

            if (Number(res?.meta?.changes || 0) === 1) {
                appliedNotes.push({ id: n.id, version: expectedVersion + 1, seq });
            } else {
                const existing = await env.DB.prepare(
                    `SELECT id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at
                     FROM ob_notes WHERE id = ?`
                ).bind(n.id).first();
                if (!existing) {
                    // Server DB was reset; re-insert cleanly as version 1
                    const insRes = await env.DB.prepare(
                        `INSERT OR IGNORE INTO ob_notes
                         (id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at)
                         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
                    ).bind(
                        n.id, n.vaultId, path, content, contentHash, seq, createdAt, updatedAt, deletedAt
                    ).run();
                    if (Number(insRes?.meta?.changes || 0) === 1) {
                        appliedNotes.push({ id: n.id, version: 1, seq });
                    } else {
                        const retry = await env.DB.prepare(
                            `SELECT id, vault_id, path, content, content_hash, version, seq, created_at, updated_at, deleted_at
                             FROM ob_notes WHERE id = ?`
                        ).bind(n.id).first();
                        if (retry) conflicts.push(mapNoteRow(retry));
                    }
                } else {
                    const same = existing.content_hash === contentHash
                        && existing.path === path
                        && (existing.deleted_at ?? null) === deletedAt;
                    if (same) {
                        appliedNotes.push({
                            id: existing.id,
                            version: Number(existing.version),
                            seq: Number(existing.seq),
                        });
                    } else {
                        conflicts.push(mapNoteRow(existing));
                    }
                }
            }
        }
    }

    const serverSeq = await getServerSeq(env.DB);
    return jsonResponse(request, env, {
        ok: true,
        serverSeq,
        imageStorage: imageStorageKind(env),
        appliedVaults,
        appliedNotes,
        conflicts,
    });
}

async function handleImageHead(request, env, imageId, corsResponse, jsonResponse) {
    if (env.OB_IMAGES) {
        const head = await env.OB_IMAGES.head(`mini_ob/${imageId}`);
        if (head) {
            return corsResponse(request, env, null, {
                status: 200,
                headers: {
                    'Content-Type': head.httpMetadata?.contentType || 'application/octet-stream',
                    'Content-Length': String(head.size || 0),
                    'Cache-Control': 'private, max-age=31536000, immutable',
                },
            });
        }
    }
    const row = await env.DB.prepare('SELECT mime, size FROM ob_images WHERE id = ?').bind(imageId).first();
    if (row) {
        return corsResponse(request, env, null, {
            status: 200,
            headers: {
                'Content-Type': row.mime,
                'Content-Length': String(row.size),
                'Cache-Control': 'private, max-age=31536000, immutable',
            },
        });
    }
    return jsonResponse(request, env, { ok: false, message: '图片不存在' }, 404);
}

async function handleImageGet(request, env, imageId, corsResponse, jsonResponse) {
    if (env.OB_IMAGES) {
        const obj = await env.OB_IMAGES.get(`mini_ob/${imageId}`);
        if (obj) {
            return corsResponse(request, env, obj.body, {
                status: 200,
                headers: {
                    'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
                    'Cache-Control': 'private, max-age=31536000, immutable',
                    'X-Content-Type-Options': 'nosniff',
                },
            });
        }
    }
    const row = await env.DB.prepare('SELECT mime, data FROM ob_images WHERE id = ?').bind(imageId).first();
    if (row) {
        const bytes = base64ToBytes(row.data);
        return corsResponse(request, env, bytes, {
            status: 200,
            headers: {
                'Content-Type': row.mime,
                'Content-Length': String(bytes.byteLength),
                'Cache-Control': 'private, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
            },
        });
    }
    return jsonResponse(request, env, { ok: false, message: '图片不存在' }, 404);
}

async function handleImagePut(request, env, imageId, jsonResponse) {
    const rawMime = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIME.has(rawMime)) {
        return jsonResponse(
            request,
            env,
            { ok: false, message: `不支持的图片格式（${rawMime || '未知'}），仅支持 PNG/JPEG/WebP/GIF/AVIF` },
            415
        );
    }

    const buf = await request.arrayBuffer();
    const size = buf.byteLength;
    if (size === 0) {
        return jsonResponse(request, env, { ok: false, message: '图片内容为空' }, 400);
    }

    const maxSize = env.OB_IMAGES ? MAX_R2_IMAGE_BYTES : MAX_D1_IMAGE_BYTES;
    if (size > maxSize) {
        const limitText = env.OB_IMAGES ? '10 MB' : '1.3 MB（未绑定 R2 存储桶，当前为 D1 回退存储）';
        return jsonResponse(request, env, { ok: false, message: `图片过大，超过限制 ${limitText}` }, 413);
    }

    const actualHash = await sha256Hex(buf);
    if (actualHash !== imageId) {
        return jsonResponse(request, env, { ok: false, message: '图片内容校验失败（SHA-256 不匹配）' }, 400);
    }

    if (env.OB_IMAGES) {
        const existing = await env.OB_IMAGES.head(`mini_ob/${imageId}`);
        if (!existing) {
            await env.OB_IMAGES.put(`mini_ob/${imageId}`, buf, {
                httpMetadata: {
                    contentType: rawMime,
                    cacheControl: 'private, max-age=31536000, immutable',
                },
            });
        }
        return jsonResponse(request, env, {
            ok: true,
            id: imageId,
            size,
            mime: rawMime,
            storage: 'r2',
        });
    }

    const b64 = bytesToBase64(new Uint8Array(buf));
    await env.DB.prepare(
        `INSERT OR IGNORE INTO ob_images (id, mime, size, data, created_at)
         VALUES (?, ?, ?, ?, ?)`
    ).bind(imageId, rawMime, size, b64, Date.now()).run();

    return jsonResponse(request, env, {
        ok: true,
        id: imageId,
        size,
        mime: rawMime,
        storage: 'd1',
    });
}

export async function handleMiniObRequest(request, env, url, path, { corsResponse, jsonResponse }) {
    if (path === '/api/ob/status' && request.method === 'GET') {
        return await handleStatus(request, env, jsonResponse);
    }
    if (path === '/api/ob/changes' && request.method === 'GET') {
        return await handleChanges(request, env, url, jsonResponse);
    }
    if (path === '/api/ob/push' && request.method === 'POST') {
        return await handlePush(request, env, jsonResponse);
    }

    const imgMatch = path.match(/^\/api\/ob\/images\/([^/]+)$/);
    if (imgMatch) {
        const imageId = decodeURIComponent(imgMatch[1]).toLowerCase();
        if (!SHA256_RE.test(imageId)) {
            return jsonResponse(request, env, { ok: false, message: '无效的图片 ID' }, 400);
        }
        if (request.method === 'HEAD') {
            return await handleImageHead(request, env, imageId, corsResponse, jsonResponse);
        }
        if (request.method === 'GET') {
            return await handleImageGet(request, env, imageId, corsResponse, jsonResponse);
        }
        if (request.method === 'PUT') {
            return await handleImagePut(request, env, imageId, jsonResponse);
        }
        return jsonResponse(request, env, { ok: false, message: 'Method Not Allowed' }, 405);
    }

    return jsonResponse(request, env, { ok: false, message: 'Not Found' }, 404);
}
