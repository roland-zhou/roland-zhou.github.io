/**
 * Version history manager & line-level diff utilities for mini-ob.
 *
 * Snapshot strategy (offline-first, zero missed recovery cases):
 *   1. Baseline protection: before modifying a note that has no revision yet,
 *      capture its pre-edit content so even the very first accidental wipe is recoverable.
 *   2. Large-deletion protection: if a single edit removes >= 80 chars and >= 25%
 *      of the note's length, immediately snapshot the pre-edit state before saving.
 *   3. Periodic / significant-change auto-snapshots: while editing, capture a
 *      new snapshot every 5 minutes or when content length shifts by >= 400 chars.
 *   4. Milestone snapshots: switching away from an edited note, pressing Cmd/Ctrl+S,
 *      before restoring a historical version, before deleting a note/folder,
 *      before remote sync overwrites/merges, or clicking "保存快照".
 *   5. Consecutive identical snapshots (same contentHash & path) are deduplicated;
 *      old auto-snapshots are pruned per note (50 auto + 30 manual) to bound storage.
 */

import { diffLinesToHunks, sha256Hex, uid } from './merge.js';
import { escapeHtml } from './markdown.js';

export const AUTO_INTERVAL_MS = 5 * 60 * 1000;
export const LARGE_DELETE_CHARS = 80;
export const LARGE_DELETE_RATIO = 0.25;
export const SIGNIFICANT_DELTA_CHARS = 400;
export const MAX_AUTO_REVISIONS = 50;
export const MAX_MANUAL_REVISIONS = 30;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function byteLength(str) {
    const s = String(str ?? '');
    return utf8Encoder ? utf8Encoder.encode(s).byteLength : s.length;
}

export function countChars(text) {
    return String(text || '').replace(/\s+/g, '').length;
}

export function isLargeDeletion(prevText, nextText) {
    const prevLen = String(prevText || '').length;
    const nextLen = String(nextText || '').length;
    if (prevLen <= nextLen) return false;
    const removed = prevLen - nextLen;
    return removed >= LARGE_DELETE_CHARS && (removed / prevLen) >= LARGE_DELETE_RATIO;
}

export const REASON_META = {
    manual: { label: '手动快照', cls: 'is-manual' },
    'large-delete': { label: '大幅删减前', cls: 'is-warn' },
    'before-restore': { label: '恢复前备份', cls: 'is-muted' },
    delete: { label: '删除前备份', cls: 'is-danger' },
    sync: { label: '同步覆写前', cls: 'is-muted' },
    save: { label: '手动保存', cls: 'is-muted' },
    leave: { label: '编辑快照', cls: 'is-muted' },
    initial: { label: '初始版本', cls: 'is-muted' },
    auto: { label: '自动快照', cls: 'is-muted' },
    cloud: { label: '云端版本', cls: 'is-cloud' },
};

export function getReasonMeta(reason) {
    return REASON_META[reason] || REASON_META.auto;
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

export function formatRevisionTime(ts, now = Date.now()) {
    const t = Number(ts) || 0;
    if (!t) return '未知时间';
    const d = new Date(t);
    const diff = Math.max(0, now - t);
    const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (diff < 60 * 1000) return `刚刚 · ${hhmm}`;
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前 · ${hhmm}`;
    const today = new Date(now);
    const isSameDay = d.getFullYear() === today.getFullYear()
        && d.getMonth() === today.getMonth()
        && d.getDate() === today.getDate();
    if (isSameDay) return `今天 ${hhmm}`;
    const yesterday = new Date(now - 86400 * 1000);
    const isYesterday = d.getFullYear() === yesterday.getFullYear()
        && d.getMonth() === yesterday.getMonth()
        && d.getDate() === yesterday.getDate();
    if (isYesterday) return `昨天 ${hhmm}`;
    const sameYear = d.getFullYear() === today.getFullYear();
    const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    return sameYear ? `${md} ${hhmm}` : `${d.getFullYear()}-${md} ${hhmm}`;
}

export function formatFullTimestamp(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatStampForCopy(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
}

/* ---------- Revision Manager ---------- */

export function createRevisionManager({ db }) {
    // Track per-note last snapshot in memory to keep hot-path saves fast
    const latestCache = new Map(); // noteId -> { id, contentHash, path, length, createdAt, reason, pinned }

    async function getLatest(noteId) {
        if (latestCache.has(noteId)) return latestCache.get(noteId);
        const rev = await db.getLatestRevision(noteId);
        const summary = rev ? {
            id: rev.id,
            contentHash: rev.contentHash,
            path: rev.path,
            length: String(rev.content || '').length,
            createdAt: rev.createdAt,
            reason: rev.reason,
            pinned: Boolean(rev.pinned),
        } : null;
        latestCache.set(noteId, summary);
        return summary;
    }

    function invalidate(noteId) {
        if (noteId) latestCache.delete(noteId);
        else latestCache.clear();
    }

    async function saveSnapshot(note, {
        reason = 'auto',
        force = false,
        timestamp = Date.now(),
        pinned = false,
    } = {}) {
        if (!note || !note.id) return { saved: false, reason: 'invalid' };
        const content = typeof note.content === 'string' ? note.content : '';
        const path = String(note.path || '未命名笔记.md');
        const contentHash = note.contentHash || await sha256Hex(content);
        const latest = await getLatest(note.id);

        if (latest && latest.contentHash === contentHash && latest.path === path) {
            // If user explicitly clicks "保存快照" on an already-snapshotted state, promote it to manual/pinned
            if (reason === 'manual' && !latest.pinned) {
                const full = (await db.getRevisionsByNote(note.id)).find(r => r.id === latest.id);
                if (full) {
                    const updated = { ...full, reason: 'manual', pinned: true };
                    await db.putRevision(updated);
                    latestCache.set(note.id, { ...latest, reason: 'manual', pinned: true });
                    return { saved: true, promoted: true, revision: updated };
                }
            }
            if (!force) {
                return { saved: false, duplicate: true };
            }
        }

        if (reason === 'auto' && !force && latest) {
            const elapsed = timestamp - (latest.createdAt || 0);
            const deltaChars = Math.abs(content.length - (latest.length || 0));
            if (elapsed < AUTO_INTERVAL_MS && deltaChars < SIGNIFICANT_DELTA_CHARS) {
                return { saved: false, throttled: true };
            }
        }

        const rev = {
            id: uid(),
            noteId: note.id,
            vaultId: note.vaultId || '',
            path,
            content,
            contentHash,
            charCount: countChars(content),
            byteSize: byteLength(content),
            createdAt: timestamp,
            reason,
            pinned: Boolean(pinned || reason === 'manual'),
        };

        await db.putRevision(rev);
        if (!latest || timestamp >= (latest.createdAt || 0)) {
            latestCache.set(note.id, {
                id: rev.id,
                contentHash: rev.contentHash,
                path: rev.path,
                length: content.length,
                createdAt: rev.createdAt,
                reason: rev.reason,
                pinned: rev.pinned,
            });
        }
        await db.pruneRevisions(note.id, {
            maxAuto: MAX_AUTO_REVISIONS,
            maxManual: MAX_MANUAL_REVISIONS,
        });
        return { saved: true, revision: rev };
    }

    /**
     * Call BEFORE overwriting `prevNote.content` with `nextContent`.
     * Protects both baseline (notes with 0 snapshots) and sudden large deletions.
     */
    async function beforeContentChange(prevNote, nextContent, { now = Date.now() } = {}) {
        if (!prevNote || !prevNote.id) return;
        const prevContent = typeof prevNote.content === 'string' ? prevNote.content : '';
        if (prevContent === nextContent) return;

        const latest = await getLatest(prevNote.id);
        if (!latest && prevContent.trim().length > 0) {
            await saveSnapshot(prevNote, {
                reason: 'initial',
                timestamp: Math.min(prevNote.updatedAt || now - 1, now - 1),
            });
            return;
        }

        if (isLargeDeletion(prevContent, nextContent)) {
            await saveSnapshot(prevNote, {
                reason: 'large-delete',
                timestamp: now - 1,
            });
        }
    }

    /**
     * Call AFTER persisting `updatedNote` to DB during editing.
     */
    async function afterContentChange(updatedNote, { now = Date.now() } = {}) {
        if (!updatedNote || !updatedNote.id) return;
        await saveSnapshot(updatedNote, { reason: 'auto', timestamp: now });
    }

    /**
     * Call when leaving a note (switching notes / vaults / closing tab).
     * Deduplication ensures browsing without editing creates zero snapshots.
     */
    async function onLeaveNote(note, { now = Date.now() } = {}) {
        if (!note || !note.id || note.deletedAt != null) return;
        const content = typeof note.content === 'string' ? note.content : '';
        if (!content.trim()) return;
        await saveSnapshot(note, { reason: 'leave', timestamp: now });
    }

    async function deleteRevision(noteId, revId) {
        await db.deleteRevision(revId);
        invalidate(noteId);
    }

    return {
        saveSnapshot,
        beforeContentChange,
        afterContentChange,
        onLeaveNote,
        deleteRevision,
        invalidate,
    };
}

/**
 * Merge local IndexedDB revisions with optional cloud revisions from the Worker.
 * Deduplicates entries that have the same `contentHash` (preferring local because
 * its full content is already available offline without an extra network round-trip).
 */
export function mergeLocalAndCloudRevisions(localRevs = [], cloudRevs = []) {
    const merged = localRevs.map(r => ({
        ...r,
        source: 'local',
        hasContent: typeof r.content === 'string',
    }));

    const localHashBuckets = new Map();
    for (const r of merged) {
        if (!r.contentHash) continue;
        if (!localHashBuckets.has(r.contentHash)) localHashBuckets.set(r.contentHash, []);
        localHashBuckets.get(r.contentHash).push(r);
    }

    for (const cr of cloudRevs) {
        const matches = cr.contentHash ? (localHashBuckets.get(cr.contentHash) || []) : [];
        // If local already holds an identical content snapshot (within 15 min or exact same path & content),
        // annotate the local entry as synced/cloud-backed instead of showing a confusing duplicate.
        const closeLocal = matches.find(lr => Math.abs((lr.createdAt || 0) - (cr.createdAt || 0)) <= 15 * 60 * 1000)
            || (matches.length ? matches[0] : null);
        if (closeLocal && closeLocal.path === cr.path) {
            closeLocal.alsoInCloud = true;
            continue;
        }
        merged.push({
            id: cr.id,
            noteId: cr.noteId,
            vaultId: cr.vaultId,
            path: cr.path,
            content: typeof cr.content === 'string' ? cr.content : null,
            contentHash: cr.contentHash,
            charCount: Number(cr.charCount) || 0,
            byteSize: Number(cr.byteSize) || Number(cr.size) || 0,
            createdAt: Number(cr.createdAt) || 0,
            reason: cr.deletedAt != null ? 'delete' : 'cloud',
            version: Number(cr.version) || 0,
            source: 'cloud',
            hasContent: typeof cr.content === 'string',
        });
    }

    merged.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return merged;
}

/* ---------- Line-by-Line Unified Diff Builder ---------- */

function splitLinesForDiff(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normalized === '') return [];
    return normalized.split('\n');
}

/**
 * Build line-level diff rows transforming `oldText` (historical revision) into `newText` (current note).
 * Returns `{ identical, added, removed, rows }` where each row is:
 *   `{ type: 'eq' | 'del' | 'ins', oldLine: number|null, newLine: number|null, text: string }`
 */
export function buildLineDiff(oldText, newText) {
    const normOld = String(oldText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const normNew = String(newText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normOld === normNew) {
        return { identical: true, added: 0, removed: 0, rows: [] };
    }

    const oldLines = splitLinesForDiff(normOld);
    const newLines = splitLinesForDiff(normNew);
    const hunks = diffLinesToHunks(oldLines, newLines);

    const rows = [];
    let oi = 0;
    let ni = 0;
    let added = 0;
    let removed = 0;

    for (const h of hunks) {
        while (oi < h.baseStart) {
            rows.push({ type: 'eq', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
            oi++;
            ni++;
        }
        for (let k = h.baseStart; k < h.baseEnd; k++) {
            rows.push({ type: 'del', oldLine: k + 1, newLine: null, text: oldLines[k] });
            removed++;
        }
        for (const line of h.lines) {
            rows.push({ type: 'ins', oldLine: null, newLine: ni + 1, text: line });
            ni++;
            added++;
        }
        oi = h.baseEnd;
    }

    while (oi < oldLines.length) {
        rows.push({ type: 'eq', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] });
        oi++;
        ni++;
    }

    return { identical: false, added, removed, rows };
}

/**
 * Render line diff rows into compact HTML, collapsing long runs of unchanged lines
 * while keeping `context` lines around every change.
 */
export function renderDiffHtml(oldText, newText, { context = 3 } = {}) {
    const diff = buildLineDiff(oldText, newText);
    if (diff.identical) {
        return {
            diff,
            html: '<div class="history-diff-empty">该历史版本与当前内容完全一致</div>',
        };
    }

    const rows = diff.rows;
    const n = rows.length;
    const visible = new Uint8Array(n);

    for (let i = 0; i < n; i++) {
        if (rows[i].type !== 'eq') {
            const start = Math.max(0, i - context);
            const end = Math.min(n - 1, i + context);
            for (let j = start; j <= end; j++) visible[j] = 1;
        }
    }

    const parts = ['<div class="diff-table" role="region" aria-label="版本差异对比">'];
    let i = 0;
    while (i < n) {
        if (!visible[i]) {
            let j = i;
            while (j < n && !visible[j]) j++;
            const hiddenCount = j - i;
            if (hiddenCount <= 2) {
                for (let k = i; k < j; k++) parts.push(renderDiffRow(rows[k]));
            } else {
                parts.push(`<div class="diff-row is-skip"><span class="diff-ln">…</span><span class="diff-ln">…</span><span class="diff-sign"></span><span class="diff-code">已折叠 ${hiddenCount} 行未变更内容</span></div>`);
            }
            i = j;
        } else {
            parts.push(renderDiffRow(rows[i]));
            i++;
        }
    }
    parts.push('</div>');
    return { diff, html: parts.join('') };
}

function renderDiffRow(row) {
    const cls = row.type === 'ins' ? 'is-ins' : (row.type === 'del' ? 'is-del' : 'is-eq');
    const sign = row.type === 'ins' ? '+' : (row.type === 'del' ? '−' : ' ');
    const oldLn = row.oldLine != null ? String(row.oldLine) : '';
    const newLn = row.newLine != null ? String(row.newLine) : '';
    const textHtml = row.text === '' ? '&nbsp;' : escapeHtml(row.text);
    return `<div class="diff-row ${cls}"><span class="diff-ln">${oldLn}</span><span class="diff-ln">${newLn}</span><span class="diff-sign">${sign}</span><span class="diff-code">${textHtml}</span></div>`;
}
