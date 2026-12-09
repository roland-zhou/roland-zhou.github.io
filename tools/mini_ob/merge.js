/**
 * Pure, dependency-free hashing, 3-way line merge, and conflict reconciliation
 * for mini_ob offline-first sync.
 *
 * Conflict resolution strategy:
 *   1. Identical content -> convergent fast-forward (no conflict).
 *   2. Delete vs Edit -> Edit always wins (resurrects note so written text is never lost).
 *   3. Concurrent edits on non-overlapping lines -> automatic 3-way line merge.
 *   4. Concurrent edits on overlapping lines (or missing common ancestor) ->
 *      fast-forward original note to remote, and preserve local offline version
 *      as a sibling conflict copy (`Name (冲突副本 YYYY-MM-DD HH-mm).md`) so
 *      zero data is lost and both devices converge immediately without git markers.
 */

export function uid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ---------- SHA-256 (Web Crypto + pure-JS fallback for non-secure HTTP) ---------- */

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Fallback(bytes) {
    const len = bytes.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const paddedLen = Math.ceil((len + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitLenHi, false);
    view.setUint32(paddedLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let offset = 0; offset < paddedLen; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25))
                ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14))
                ^ (w[i - 15] >>> 3);
            const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15))
                ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13))
                ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map(v => v.toString(16).padStart(8, '0'))
        .join('');
}

export async function sha256Hex(input) {
    let bytes;
    if (typeof input === 'string') {
        bytes = new TextEncoder().encode(input);
    } else if (input instanceof Uint8Array) {
        bytes = input;
    } else if (input instanceof ArrayBuffer) {
        bytes = new Uint8Array(input);
    } else {
        bytes = new TextEncoder().encode(String(input ?? ''));
    }

    if (globalThis.crypto?.subtle) {
        try {
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            const out = new Uint8Array(digest);
            let hex = '';
            for (let i = 0; i < out.length; i++) hex += out[i].toString(16).padStart(2, '0');
            return hex;
        } catch {
            // Fall through to pure-JS fallback
        }
    }
    return sha256Fallback(bytes);
}

/* ---------- Myers O(ND) Line Diff & 3-Way Line Merge ---------- */

const MAX_DIFF_DISTANCE = 600;

function splitLines(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normalized === '') return [];
    return normalized.split('\n');
}

function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Compute edit hunks transforming `base` lines into `target` lines.
 * Each hunk is `{ baseStart, baseEnd, lines }` where base[baseStart..baseEnd) is replaced by `lines`.
 */
export function diffLinesToHunks(base, target) {
    const n = base.length;
    const m = target.length;

    // Trim common prefix and suffix for speed
    let prefix = 0;
    while (prefix < n && prefix < m && base[prefix] === target[prefix]) prefix++;
    let suffix = 0;
    while (suffix < (n - prefix) && suffix < (m - prefix) && base[n - 1 - suffix] === target[m - 1 - suffix]) {
        suffix++;
    }

    const a = base.slice(prefix, n - suffix);
    const b = target.slice(prefix, m - suffix);
    const N = a.length;
    const M = b.length;

    if (N === 0 && M === 0) return [];
    if (N === 0) return [{ baseStart: prefix, baseEnd: prefix, lines: b }];
    if (M === 0) return [{ baseStart: prefix, baseEnd: prefix + N, lines: [] }];

    const maxD = Math.min(N + M, MAX_DIFF_DISTANCE);
    const offset = maxD;
    let v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d++) {
        trace.push(v.slice());
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
                x = v[k + 1 + offset];
            } else {
                x = v[k - 1 + offset] + 1;
            }
            let y = x - k;
            while (x < N && y < M && a[x] === b[y]) {
                x++;
                y++;
            }
            v[k + offset] = x;
            if (x >= N && y >= M) {
                foundD = d;
                break;
            }
        }
        if (foundD >= 0) break;
    }

    if (foundD < 0) {
        // Edit distance exceeds fast bound -> treat trimmed middle as one hunk
        return [{ baseStart: prefix, baseEnd: prefix + N, lines: b }];
    }

    // Backtrack operations: 'eq' | 'del' | 'ins'
    const ops = [];
    let x = N;
    let y = M;
    for (let d = foundD; d > 0; d--) {
        const prevV = trace[d];
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && prevV[k - 1 + offset] < prevV[k + 1 + offset])) {
            prevK = k + 1;
        } else {
            prevK = k - 1;
        }
        const prevX = prevV[prevK + offset];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
            ops.push({ type: 'eq', ax: x - 1, by: y - 1 });
            x--;
            y--;
        }
        if (x === prevX) {
            ops.push({ type: 'ins', by: y - 1 });
            y--;
        } else {
            ops.push({ type: 'del', ax: x - 1 });
            x--;
        }
    }
    while (x > 0 && y > 0) {
        ops.push({ type: 'eq', ax: x - 1, by: y - 1 });
        x--;
        y--;
    }
    ops.reverse();

    // Group contiguous non-equal ops into hunks
    const hunks = [];
    let cur = null;
    let ai = 0;
    for (const op of ops) {
        if (op.type === 'eq') {
            if (cur) {
                hunks.push(cur);
                cur = null;
            }
            ai = op.ax + 1;
        } else if (op.type === 'del') {
            if (!cur) cur = { baseStart: prefix + op.ax, baseEnd: prefix + op.ax + 1, lines: [] };
            else cur.baseEnd = prefix + op.ax + 1;
            ai = op.ax + 1;
        } else {
            if (!cur) cur = { baseStart: prefix + ai, baseEnd: prefix + ai, lines: [b[op.by]] };
            else cur.lines.push(b[op.by]);
        }
    }
    if (cur) hunks.push(cur);
    return hunks;
}

/**
 * Attempt a clean, marker-free 3-way line merge.
 * Returns `{ merged: string, conflict: false }` or `{ merged: null, conflict: true }`.
 */
export function merge3Way(base, local, remote) {
    const normL = String(local ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const normR = String(remote ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    if (normL === normR) return { merged: normL, conflict: false };
    if (base === null || base === undefined) return { merged: null, conflict: true };

    const normB = String(base).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (normL === normB) return { merged: normR, conflict: false };
    if (normR === normB) return { merged: normL, conflict: false };

    const baseLines = splitLines(normB);
    const localLines = splitLines(normL);
    const remoteLines = splitLines(normR);

    const lh = diffLinesToHunks(baseLines, localLines);
    const rh = diffLinesToHunks(baseLines, remoteLines);

    const out = [];
    let bi = 0;
    let li = 0;
    let ri = 0;

    while (li < lh.length || ri < rh.length) {
        const L = lh[li];
        const R = rh[ri];

        if (!R || (L && L.baseEnd < R.baseStart) || (L && L.baseEnd === R.baseStart && L.baseStart < L.baseEnd && R.baseStart < R.baseEnd)) {
            while (bi < L.baseStart) out.push(baseLines[bi++]);
            out.push(...L.lines);
            bi = L.baseEnd;
            li++;
            continue;
        }

        if (!L || (R.baseEnd < L.baseStart) || (R.baseEnd === L.baseStart && R.baseStart < R.baseEnd && L.baseStart < L.baseEnd)) {
            while (bi < R.baseStart) out.push(baseLines[bi++]);
            out.push(...R.lines);
            bi = R.baseEnd;
            ri++;
            continue;
        }

        // Exact same edit on both sides -> convergent, no conflict
        if (L.baseStart === R.baseStart && L.baseEnd === R.baseEnd && arraysEqual(L.lines, R.lines)) {
            while (bi < L.baseStart) out.push(baseLines[bi++]);
            out.push(...L.lines);
            bi = L.baseEnd;
            li++;
            ri++;
            continue;
        }

        // Pure insertion vs adjacent non-overlapping replacement:
        // If one is a pure insertion strictly before/after a replacement, check overlap carefully.
        // Any touching or overlapping different edits -> true conflict.
        return { merged: null, conflict: true };
    }

    while (bi < baseLines.length) out.push(baseLines[bi++]);
    return { merged: out.join('\n'), conflict: false };
}

/* ---------- Conflict Copy Path & Note Reconciliation ---------- */

function pad2(n) {
    return String(n).padStart(2, '0');
}

export function buildConflictPath(originalPath, timestamp = Date.now(), existingPaths = new Set()) {
    const clean = String(originalPath || '未命名.md');
    const extMatch = clean.match(/(\.[^./]+)$/);
    const ext = extMatch ? extMatch[1] : '.md';
    const stem = extMatch ? clean.slice(0, -ext.length) : clean;

    const d = new Date(timestamp);
    const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
    const lowerExisting = new Set([...existingPaths].map(p => String(p).toLowerCase()));

    let candidate = `${stem} (冲突副本 ${stamp})${ext}`;
    let counter = 2;
    while (lowerExisting.has(candidate.toLowerCase())) {
        candidate = `${stem} (冲突副本 ${stamp} #${counter})${ext}`;
        counter++;
    }
    return candidate;
}

/**
 * Reconcile a dirty local note against an incoming remote note of the same `id`.
 *
 * Returns:
 *   {
 *     action: 'fast-forward' | 'converged' | 'auto-merged' | 'edit-wins-delete' | 'conflict-copy',
 *     updatedLocal: NoteRecord,
 *     conflictCopy: NoteRecord | null,
 *   }
 */
export async function reconcileNote(local, remote, existingPaths = new Set(), now = Date.now()) {
    const baseContent = local.baseContent ?? null;
    const basePath = local.basePath ?? null;
    const baseDeletedAt = local.baseDeletedAt ?? null;

    // Helper to resolve path rename conflicts cleanly
    const resolvePath = () => {
        const localRenamed = basePath !== null && local.path !== basePath;
        const remoteRenamed = basePath !== null && remote.path !== basePath;
        if (localRenamed && !remoteRenamed) return local.path;
        if (remoteRenamed && !localRenamed) return remote.path;
        if (local.path === remote.path) return remote.path;
        return local.updatedAt > remote.updatedAt ? local.path : remote.path;
    };

    const localDeleted = local.deletedAt != null;
    const remoteDeleted = remote.deletedAt != null;

    // 1. Both deleted -> converge cleanly
    if (localDeleted && remoteDeleted) {
        return {
            action: 'converged',
            updatedLocal: {
                ...remote,
                remoteVersion: remote.version,
                baseContent: remote.content,
                basePath: remote.path,
                baseDeletedAt: remote.deletedAt,
                dirty: false,
            },
            conflictCopy: null,
        };
    }

    // 2. Delete vs Edit -> Edit wins (never lose written content!)
    if (localDeleted && !remoteDeleted) {
        const remoteEdited = baseContent === null
            || remote.content !== baseContent
            || (basePath !== null && remote.path !== basePath);
        if (remoteEdited) {
            return {
                action: 'edit-wins-delete',
                updatedLocal: {
                    ...remote,
                    remoteVersion: remote.version,
                    baseContent: remote.content,
                    basePath: remote.path,
                    baseDeletedAt: null,
                    dirty: false,
                },
                conflictCopy: null,
            };
        }
        // Remote didn't change content (only maybe metadata), keep local delete
        return {
            action: 'converged',
            updatedLocal: {
                ...local,
                remoteVersion: remote.version,
                baseContent: remote.content,
                basePath: remote.path,
                baseDeletedAt: remote.deletedAt,
                dirty: true,
            },
            conflictCopy: null,
        };
    }

    if (!localDeleted && remoteDeleted) {
        const localEdited = baseContent === null
            || local.content !== baseContent
            || (basePath !== null && local.path !== basePath);
        if (localEdited) {
            // Resurrect with local edited content, push on top of remote version
            return {
                action: 'edit-wins-delete',
                updatedLocal: {
                    ...local,
                    deletedAt: null,
                    updatedAt: Math.max(local.updatedAt, remote.updatedAt + 1, now),
                    remoteVersion: remote.version,
                    baseContent: remote.content,
                    basePath: remote.path,
                    baseDeletedAt: remote.deletedAt,
                    dirty: true,
                },
                conflictCopy: null,
            };
        }
        // Local wasn't actually edited, accept remote delete
        return {
            action: 'fast-forward',
            updatedLocal: {
                ...remote,
                remoteVersion: remote.version,
                baseContent: remote.content,
                basePath: remote.path,
                baseDeletedAt: remote.deletedAt,
                dirty: false,
            },
            conflictCopy: null,
        };
    }

    // 3. Both alive: check identical content
    const resolvedPath = resolvePath();
    if (local.content === remote.content) {
        const pathDiffersFromRemote = resolvedPath !== remote.path;
        return {
            action: 'converged',
            updatedLocal: {
                ...remote,
                path: resolvedPath,
                updatedAt: pathDiffersFromRemote ? Math.max(local.updatedAt, remote.updatedAt, now) : remote.updatedAt,
                remoteVersion: remote.version,
                baseContent: remote.content,
                basePath: remote.path,
                baseDeletedAt: null,
                dirty: pathDiffersFromRemote,
            },
            conflictCopy: null,
        };
    }

    // 4. Try clean 3-way line merge
    const mergedResult = merge3Way(baseContent, local.content, remote.content);
    if (!mergedResult.conflict && mergedResult.merged !== null) {
        const mergedContent = mergedResult.merged;
        const mergedHash = await sha256Hex(mergedContent);
        const matchesRemote = mergedContent === remote.content && resolvedPath === remote.path;
        return {
            action: matchesRemote ? 'fast-forward' : 'auto-merged',
            updatedLocal: {
                ...local,
                vaultId: remote.vaultId,
                path: resolvedPath,
                content: mergedContent,
                contentHash: mergedHash,
                updatedAt: matchesRemote ? remote.updatedAt : Math.max(local.updatedAt, remote.updatedAt, now),
                deletedAt: null,
                remoteVersion: remote.version,
                baseContent: remote.content,
                basePath: remote.path,
                baseDeletedAt: null,
                dirty: !matchesRemote,
            },
            conflictCopy: null,
        };
    }

    // 5. True overlapping conflict -> keep remote in original note (immediate convergence),
    //    and preserve local offline changes as a sibling conflict copy!
    const conflictPath = buildConflictPath(local.path || remote.path, now, existingPaths);
    const localHash = local.contentHash || await sha256Hex(local.content);
    const conflictCopy = {
        id: uid(),
        vaultId: local.vaultId || remote.vaultId,
        path: conflictPath,
        content: local.content,
        contentHash: localHash,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        remoteVersion: 0,
        baseContent: null,
        basePath: null,
        baseDeletedAt: null,
        dirty: true,
        conflictOf: remote.id,
    };

    const updatedLocal = {
        ...remote,
        remoteVersion: remote.version,
        baseContent: remote.content,
        basePath: remote.path,
        baseDeletedAt: remote.deletedAt,
        dirty: false,
    };

    return {
        action: 'conflict-copy',
        updatedLocal,
        conflictCopy,
    };
}
