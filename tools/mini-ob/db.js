/**
 * Local storage layer for mini-ob:
 *   - IndexedDB (`mini_ob_db`): vaults, notes (with 3-way sync base snapshots & tombstones),
 *     content-addressed binary image Blobs, and sync metadata/cursors.
 *   - localStorage (`mini_ob.settings.v1`): single global settings object shared across all vaults.
 *     (Cloudflare sync credentials are stored in the shared `roland.sync.cf.v1` key.)
 */

const DB_NAME = 'mini_ob_db';
const DB_VERSION = 2;
export const SETTINGS_KEY = 'mini_ob.settings.v1';
export const VERSION_KEY = 'mini_ob.version';

export const DEFAULT_SETTINGS = {
    theme: 'auto',          // 'auto' | 'light' | 'dark'
    fontSize: 'md',         // 'sm' | 'md' | 'lg'
    viewMode: 'live',       // 'live' | 'preview'
    showInlineTitle: true,  // Obsidian-style inline filename title above note body
    compressImages: true,   // auto-compress large images before saving/uploading
    showBacklinks: true,    // show backlinks panel
    sidebarOpen: true,      // desktop sidebar state
    activeVaultId: '',
    activeNoteByVault: {},  // { [vaultId]: noteId }
    collapsedFolders: {},   // { [vaultId + '/' + folder]: true }
    foldersByVault: {},     // { [vaultId]: ['dir', 'dir/sub'] }
    newNoteLocationByVault: {}, // { [vaultId]: { mode: 'root'|'current'|'folder', folder: '' } }
};

/* ---------- Path Helpers & Filename Validation ---------- */

// Forbidden inside any single filename or folder name (path/FS separators & [[wikilink#heading^block|alias]] syntax)
export const INVALID_SEGMENT_CHARS_RE = /[<>:"/\\|?*\[\]#^\x00-\x1f\x7f]/;
const INVALID_SEGMENT_CHARS_GLOBAL_RE = /[<>:"/\\|?*\[\]#^\x00-\x1f\x7f]/g;
export const INVALID_FILENAME_HINT = '/ \\ | [ ] # ^ : * ? " < >';
export const INVALID_PATH_CHAR_HINT = '\\ | [ ] # ^ : * ? " < >';

export function validateNoteFileName(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
        return { ok: false, message: '文件名不能为空' };
    }
    if (INVALID_SEGMENT_CHARS_RE.test(trimmed)) {
        return { ok: false, message: `文件名不能包含 ${INVALID_FILENAME_HINT} 等字符` };
    }
    const stem = trimmed.replace(/\.md$/i, '').trim();
    if (!stem || stem === '.' || stem === '..') {
        return { ok: false, message: '文件名无效，不能为「.」或「..」' };
    }
    return { ok: true, name: stem };
}

export function validatePathInput(raw, { allowEmpty = false, kind = '路径', isNotePath = false } = {}) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) {
        return allowEmpty
            ? { ok: true, value: '' }
            : { ok: false, message: `${kind}不能为空` };
    }
    if (trimmed.includes('\\')) {
        return { ok: false, message: `${kind}不能包含「\\」，请使用「/」分隔多级目录` };
    }
    const rawParts = trimmed.split('/').map(p => p.trim()).filter(Boolean);
    if (!rawParts.length) {
        return allowEmpty
            ? { ok: true, value: '' }
            : { ok: false, message: `${kind}不能为空` };
    }
    for (const seg of rawParts) {
        if (seg === '.' || seg === '..') {
            return { ok: false, message: `${kind}不能包含「.」或「..」` };
        }
        if (INVALID_SEGMENT_CHARS_RE.test(seg)) {
            return { ok: false, message: `${kind}不能包含 ${INVALID_PATH_CHAR_HINT} 等字符` };
        }
    }
    if (isNotePath) {
        const lastStem = rawParts[rawParts.length - 1].replace(/\.md$/i, '').trim();
        if (!lastStem || lastStem === '.' || lastStem === '..') {
            return { ok: false, message: '笔记文件名无效' };
        }
    }
    return { ok: true, value: rawParts.join('/') };
}

export function normalizeNotePath(raw) {
    let s = String(raw || '')
        .replace(/\\/g, '/')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim();
    const parts = s
        .split('/')
        .map(p => p.trim().replace(INVALID_SEGMENT_CHARS_GLOBAL_RE, ''))
        .filter(p => p && p !== '.' && p !== '..');
    if (parts.length === 0) return '未命名笔记.md';
    let last = parts[parts.length - 1];
    const stem = last.replace(/\.md$/i, '').trim();
    if (!stem || stem === '.' || stem === '..') {
        parts[parts.length - 1] = '未命名笔记.md';
    } else {
        parts[parts.length - 1] = `${stem}.md`;
    }
    return parts.join('/');
}

export function notePathWithoutExt(path) {
    return String(path || '').replace(/\.md$/i, '');
}

export function noteDisplayName(path) {
    const clean = notePathWithoutExt(path);
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function normalizeFolderPath(raw) {
    return String(raw || '')
        .replace(/\\/g, '/')
        .replace(/[\x00-\x1f\x7f]/g, '')
        .split('/')
        .map(p => p.trim().replace(INVALID_SEGMENT_CHARS_GLOBAL_RE, ''))
        .filter(p => p && p !== '.' && p !== '..')
        .join('/');
}

export function noteFolder(path) {
    const clean = String(path || '');
    const idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(0, idx) : '';
}

export function buildFolderTree(notes, explicitFolders = []) {
    const root = { name: '', path: '', folders: new Map(), notes: [] };

    const ensureFolderNode = (folderPath) => {
        const clean = normalizeFolderPath(folderPath);
        if (!clean) return root;
        const segments = clean.split('/');
        let node = root;
        let acc = '';
        for (const seg of segments) {
            acc = acc ? `${acc}/${seg}` : seg;
            if (!node.folders.has(seg)) {
                node.folders.set(seg, { name: seg, path: acc, folders: new Map(), notes: [] });
            }
            node = node.folders.get(seg);
        }
        return node;
    };

    for (const folderPath of (explicitFolders || [])) {
        ensureFolderNode(folderPath);
    }

    for (const note of notes) {
        if (note.deletedAt != null) continue;
        const folderPath = noteFolder(note.path);
        const node = ensureFolderNode(folderPath);
        node.notes.push(note);
    }

    const sortTree = (node) => {
        const sortedFolders = [...node.folders.values()].sort((a, b) =>
            a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
        );
        let totalNotes = node.notes.length;
        for (const child of sortedFolders) {
            sortTree(child);
            totalNotes += child.totalNotes;
        }
        node.sortedFolders = sortedFolders;
        node.notes.sort((a, b) =>
            noteDisplayName(a.path).localeCompare(noteDisplayName(b.path), 'zh-CN', { numeric: true, sensitivity: 'base' })
        );
        node.totalNotes = totalNotes;
        return node;
    };
    return sortTree(root);
}

/* ---------- Single Global Settings (localStorage) ---------- */

function cloneFoldersByVault(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [vid, list] of Object.entries(raw)) {
        if (!Array.isArray(list)) continue;
        const seen = new Set();
        const cleanList = [];
        for (const item of list) {
            const norm = normalizeFolderPath(item);
            if (!norm) continue;
            const key = norm.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            cleanList.push(norm);
        }
        if (cleanList.length) out[vid] = cleanList;
    }
    return out;
}

function cloneNewNoteLocationByVault(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [vid, cfg] of Object.entries(raw)) {
        if (!cfg || typeof cfg !== 'object') continue;
        const mode = cfg.mode === 'current' || cfg.mode === 'folder' ? cfg.mode : 'root';
        const folder = normalizeFolderPath(cfg.folder || '');
        if (mode === 'root' && !folder) continue;
        out[vid] = { mode, folder };
    }
    return out;
}

export function readSettings() {
    try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (!raw) {
            return {
                ...DEFAULT_SETTINGS,
                activeNoteByVault: {},
                collapsedFolders: {},
                foldersByVault: {},
                newNoteLocationByVault: {},
            };
        }
        const parsed = JSON.parse(raw);
        const normalizedMode = parsed?.viewMode === 'preview' ? 'preview' : 'live';
        return {
            ...DEFAULT_SETTINGS,
            ...parsed,
            viewMode: normalizedMode,
            activeNoteByVault: { ...(parsed?.activeNoteByVault || {}) },
            collapsedFolders: { ...(parsed?.collapsedFolders || {}) },
            foldersByVault: cloneFoldersByVault(parsed?.foldersByVault),
            newNoteLocationByVault: cloneNewNoteLocationByVault(parsed?.newNoteLocationByVault),
        };
    } catch {
        return {
            ...DEFAULT_SETTINGS,
            activeNoteByVault: {},
            collapsedFolders: {},
            foldersByVault: {},
            newNoteLocationByVault: {},
        };
    }
}

export function writeSettings(settings) {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch { /* ignore quota/private mode */ }
}

/* ---------- IndexedDB Wrapper ---------- */

function reqToPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
    });
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
}

export function openObDb() {
    let dbPromise = null;

    function getDb() {
        if (!dbPromise) {
            dbPromise = new Promise((resolve, reject) => {
                const req = indexedDB.open(DB_NAME, DB_VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('vaults')) {
                        db.createObjectStore('vaults', { keyPath: 'id' });
                    }
                    if (!db.objectStoreNames.contains('notes')) {
                        const store = db.createObjectStore('notes', { keyPath: 'id' });
                        store.createIndex('by_vault', 'vaultId', { unique: false });
                    }
                    if (!db.objectStoreNames.contains('images')) {
                        db.createObjectStore('images', { keyPath: 'id' });
                    }
                    if (!db.objectStoreNames.contains('meta')) {
                        db.createObjectStore('meta', { keyPath: 'key' });
                    }
                    if (!db.objectStoreNames.contains('revisions')) {
                        const revStore = db.createObjectStore('revisions', { keyPath: 'id' });
                        revStore.createIndex('by_note', 'noteId', { unique: false });
                        revStore.createIndex('by_vault', 'vaultId', { unique: false });
                        revStore.createIndex('by_created', 'createdAt', { unique: false });
                    }
                };
                req.onsuccess = () => {
                    const db = req.result;
                    db.onversionchange = () => {
                        db.close();
                        dbPromise = null;
                    };
                    resolve(db);
                };
                req.onerror = () => {
                    dbPromise = null;
                    reject(req.error || new Error('无法打开本地 IndexedDB 数据库'));
                };
            });
        }
        return dbPromise;
    }

    async function withStore(storeName, mode, fn) {
        const db = await getDb();
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const result = await fn(store, tx);
        if (mode !== 'readonly') await txDone(tx);
        return result;
    }

    return {
        // Vaults
        async getAllVaults() {
            return withStore('vaults', 'readonly', s => reqToPromise(s.getAll()));
        },
        async getVault(id) {
            return withStore('vaults', 'readonly', s => reqToPromise(s.get(id)));
        },
        async putVault(vault) {
            return withStore('vaults', 'readwrite', s => { s.put(vault); });
        },
        async putVaults(vaults) {
            if (!vaults.length) return;
            return withStore('vaults', 'readwrite', s => {
                for (const v of vaults) s.put(v);
            });
        },
        async patchVault(id, patchOrFn) {
            const db = await getDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('vaults', 'readwrite');
                const store = tx.objectStore('vaults');
                let nextRecord = null;
                const getReq = store.get(id);
                getReq.onsuccess = () => {
                    const existing = getReq.result;
                    if (!existing) return;
                    const patch = typeof patchOrFn === 'function' ? patchOrFn(existing) : patchOrFn;
                    if (!patch) {
                        nextRecord = existing;
                        return;
                    }
                    nextRecord = { ...existing, ...patch };
                    store.put(nextRecord);
                };
                tx.oncomplete = () => resolve(nextRecord);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        },
        async patchVaults(entries) {
            if (!entries.length) return [];
            const db = await getDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('vaults', 'readwrite');
                const store = tx.objectStore('vaults');
                const results = [];
                for (const entry of entries) {
                    const getReq = store.get(entry.id);
                    getReq.onsuccess = () => {
                        const existing = getReq.result;
                        if (!existing) return;
                        const patch = typeof entry.patch === 'function' ? entry.patch(existing) : entry.patch;
                        if (!patch) {
                            results.push(existing);
                            return;
                        }
                        const next = { ...existing, ...patch };
                        store.put(next);
                        results.push(next);
                    };
                }
                tx.oncomplete = () => resolve(results);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        },

        // Notes
        async getAllNotes() {
            return withStore('notes', 'readonly', s => reqToPromise(s.getAll()));
        },
        async getNotesByVault(vaultId) {
            return withStore('notes', 'readonly', s => reqToPromise(s.index('by_vault').getAll(vaultId)));
        },
        async getNote(id) {
            return withStore('notes', 'readonly', s => reqToPromise(s.get(id)));
        },
        async putNote(note) {
            return withStore('notes', 'readwrite', s => { s.put(note); });
        },
        async putNotes(notes) {
            if (!notes.length) return;
            return withStore('notes', 'readwrite', s => {
                for (const n of notes) s.put(n);
            });
        },
        async patchNote(id, patchOrFn) {
            const db = await getDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('notes', 'readwrite');
                const store = tx.objectStore('notes');
                let nextRecord = null;
                const getReq = store.get(id);
                getReq.onsuccess = () => {
                    const existing = getReq.result;
                    if (!existing) return;
                    const patch = typeof patchOrFn === 'function' ? patchOrFn(existing) : patchOrFn;
                    if (!patch) {
                        nextRecord = existing;
                        return;
                    }
                    nextRecord = { ...existing, ...patch };
                    store.put(nextRecord);
                };
                tx.oncomplete = () => resolve(nextRecord);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        },
        async patchNotes(entries) {
            if (!entries.length) return [];
            const db = await getDb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction('notes', 'readwrite');
                const store = tx.objectStore('notes');
                const results = [];
                for (const entry of entries) {
                    const getReq = store.get(entry.id);
                    getReq.onsuccess = () => {
                        const existing = getReq.result;
                        if (!existing) return;
                        const patch = typeof entry.patch === 'function' ? entry.patch(existing) : entry.patch;
                        if (!patch) {
                            results.push(existing);
                            return;
                        }
                        const next = { ...existing, ...patch };
                        store.put(next);
                        results.push(next);
                    };
                }
                tx.oncomplete = () => resolve(results);
                tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
                tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
            });
        },

        // Images (content-addressed by SHA-256)
        async getImage(id) {
            return withStore('images', 'readonly', s => reqToPromise(s.get(id)));
        },
        async putImage(record) {
            return withStore('images', 'readwrite', s => { s.put(record); });
        },
        async getAllImages() {
            return withStore('images', 'readonly', s => reqToPromise(s.getAll()));
        },
        async getPendingImages() {
            const all = await this.getAllImages();
            return all.filter(img => !img.uploaded && img.blob);
        },
        async markImageUploaded(id) {
            const db = await getDb();
            const tx = db.transaction('images', 'readwrite');
            const store = tx.objectStore('images');
            const existing = await reqToPromise(store.get(id));
            if (existing) {
                existing.uploaded = true;
                store.put(existing);
            }
            await txDone(tx);
        },

        // Note revisions (local version history)
        async getRevisionsByNote(noteId) {
            const list = await withStore('revisions', 'readonly', s => reqToPromise(s.index('by_note').getAll(noteId)));
            return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        },
        async getLatestRevision(noteId) {
            const list = await this.getRevisionsByNote(noteId);
            return list.length ? list[0] : null;
        },
        async getAllRevisions() {
            return withStore('revisions', 'readonly', s => reqToPromise(s.getAll()));
        },
        async putRevision(rev) {
            return withStore('revisions', 'readwrite', s => { s.put(rev); });
        },
        async deleteRevision(id) {
            return withStore('revisions', 'readwrite', s => { s.delete(id); });
        },
        async pruneRevisions(noteId, { maxAuto = 50, maxManual = 30 } = {}) {
            const list = await this.getRevisionsByNote(noteId);
            const toDelete = [];
            let autoSeen = 0;
            let manualSeen = 0;
            for (const rev of list) {
                if (rev.pinned || rev.reason === 'manual') {
                    manualSeen++;
                    if (manualSeen > maxManual) toDelete.push(rev.id);
                } else {
                    autoSeen++;
                    if (autoSeen > maxAuto) toDelete.push(rev.id);
                }
            }
            if (!toDelete.length) return 0;
            await withStore('revisions', 'readwrite', s => {
                for (const id of toDelete) s.delete(id);
            });
            return toDelete.length;
        },
        async clearAutoRevisions({ keepLatestPerNote = 5 } = {}) {
            const all = await this.getAllRevisions();
            const byNote = new Map();
            for (const rev of all) {
                if (!byNote.has(rev.noteId)) byNote.set(rev.noteId, []);
                byNote.get(rev.noteId).push(rev);
            }
            const toDelete = [];
            for (const list of byNote.values()) {
                list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                let keptAuto = 0;
                for (const rev of list) {
                    if (rev.pinned || rev.reason === 'manual') continue;
                    keptAuto++;
                    if (keptAuto > keepLatestPerNote) toDelete.push(rev.id);
                }
            }
            if (!toDelete.length) return 0;
            await withStore('revisions', 'readwrite', s => {
                for (const id of toDelete) s.delete(id);
            });
            return toDelete.length;
        },

        // Sync metadata
        async getMeta(key, fallback = null) {
            const row = await withStore('meta', 'readonly', s => reqToPromise(s.get(key)));
            return row ? row.value : fallback;
        },
        async setMeta(key, value) {
            return withStore('meta', 'readwrite', s => { s.put({ key, value }); });
        },
        async deleteMeta(key) {
            return withStore('meta', 'readwrite', s => { s.delete(key); });
        },

        // Storage usage summary
        async getStats() {
            const [vaults, notes, images, revisions] = await Promise.all([
                this.getAllVaults(),
                this.getAllNotes(),
                this.getAllImages(),
                this.getAllRevisions(),
            ]);
            const activeVaults = vaults.filter(v => v.deletedAt == null).length;
            const activeNotes = notes.filter(n => n.deletedAt == null).length;
            const deletedNotes = notes.filter(n => n.deletedAt != null).length;
            const dirtyNotes = notes.filter(n => n.dirty).length;
            const dirtyVaults = vaults.filter(v => v.dirty).length;
            const pendingImages = images.filter(i => !i.uploaded).length;
            const totalImageBytes = images.reduce((acc, i) => acc + (Number(i.size) || 0), 0);
            const totalRevisionBytes = revisions.reduce((acc, r) => acc + (Number(r.byteSize) || String(r.content || '').length), 0);
            return {
                activeVaults,
                activeNotes,
                deletedNotes,
                dirtyCount: dirtyNotes + dirtyVaults + pendingImages,
                dirtyNotes,
                dirtyVaults,
                pendingImages,
                imageCount: images.length,
                totalImageBytes,
                revisionCount: revisions.length,
                totalRevisionBytes,
            };
        },
    };
}
