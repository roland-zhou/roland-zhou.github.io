/**
 * Offline-first incremental Cloudflare D1 (+ R2) Sync Engine for mini-ob.
 *
 * Reuses the shared Cloudflare Worker config (`roland.sync.cf.v1`) and pairing
 * code codec from `../shared/cloud-sync.js`, so devices already paired with
 * MyList / MyMind / aiwenji connect automatically on the same origin.
 *
 * Sync protocol:
 *   1. Upload pending content-addressed images (`PUT /api/ob/images/:sha256`)
 *   2. Pull incremental changes since `lastServerSeq` (`GET /api/ob/changes?since=...`)
 *   3. Reconcile vaults (LWW) and notes (3-way line merge -> fallback conflict copy)
 *   4. Batch push dirty vaults & notes with optimistic locking (`POST /api/ob/push`)
 *      and mid-flight edit preservation; resolve any 409/conflict items and retry.
 */

import {
    readSyncConfig,
    writeSyncConfig,
    normalizeEndpoint,
    formatEndpointHost,
    formatSyncTime,
    encodePairingCode,
    decodePairingCode,
} from '../shared/cloud-sync.js';
import { reconcileNote, sha256Hex } from './merge.js';

export {
    readSyncConfig,
    writeSyncConfig,
    normalizeEndpoint,
    formatEndpointHost,
    formatSyncTime,
    encodePairingCode,
    decodePairingCode,
};

const AUTO_SYNC_INTERVAL_MS = 3 * 60 * 1000;
const DEBOUNCE_PUSH_MS = 1800;
const RESUME_THROTTLE_MS = 15 * 1000;
const ERROR_RETRY_BASE_MS = 25 * 1000;

class ObSyncHttpError extends Error {
    constructor(status, message, authError = false) {
        super(message);
        this.name = 'ObSyncHttpError';
        this.status = status;
        this.authError = authError;
    }
}

async function obFetch(url, token, options = {}) {
    const headers = {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
    };
    let res;
    try {
        res = await fetch(url, { ...options, headers, cache: 'no-store' });
    } catch {
        throw new ObSyncHttpError(0, '网络连接失败，已保存至本地，联网后将自动同步', false);
    }
    return res;
}

async function parseErrorMessage(res) {
    try {
        const data = await res.json();
        if (data?.message) return data.message;
    } catch { /* ignore */ }
    return `HTTP ${res.status}`;
}

export async function verifyObWorkerAccess({ endpoint, token }) {
    const normalized = normalizeEndpoint(endpoint);
    if (!normalized) throw new Error('请输入有效的 Worker 地址（例如 https://roland-tools-sync.xxx.workers.dev）');
    const cleanToken = String(token || '').trim();
    if (!cleanToken) throw new Error('请输入访问密钥 (SYNC_TOKEN)');

    const res = await obFetch(`${normalized}/api/ob/status`, cleanToken, {
        method: 'GET',
        headers: { Accept: 'application/json' },
    });

    if (res.status === 401 || res.status === 403) {
        throw new ObSyncHttpError(res.status, await parseErrorMessage(res), true);
    }
    if (res.status === 404) {
        throw new ObSyncHttpError(
            404,
            '该 Worker 尚未包含 mini-ob 同步接口（/api/ob/*），请重新部署最新 tools/shared/cf-sync-worker',
            false
        );
    }
    if (!res.ok) {
        throw new ObSyncHttpError(res.status, `连接失败：${await parseErrorMessage(res)}`, false);
    }
    const data = await res.json().catch(() => null);
    if (!data?.ok) {
        throw new ObSyncHttpError(500, '服务端返回格式异常', false);
    }
    return {
        endpoint: normalized,
        token: cleanToken,
        serverSeq: Number(data.serverSeq) || 0,
        vaultCount: Number(data.vaultCount) || 0,
        noteCount: Number(data.noteCount) || 0,
        imageStorage: data.imageStorage || 'd1',
    };
}

export function createMiniObSync({
    db,
    onDataChanged = () => {},
    onPushApplied = () => {},
    onBeforeRemoteOverwrite = () => {},
    onStatusChange = () => {},
    onConflict = () => {},
    onToast = () => {},
}) {
    let config = readSyncConfig();
    let state = config ? 'idle' : 'unconfigured'; // unconfigured | idle | dirty | syncing | synced | offline | error
    let lastError = '';
    let lastErrorAuth = false;
    let lastSyncAt = 0;
    let imageStorage = '';
    let pendingCount = 0;

    let pushTimer = null;
    let pollTimer = null;
    let syncingPromise = null;
    let resyncRequested = false;
    let lastAttemptAt = 0;
    let consecutiveErrors = 0;
    let started = false;
    const inflightImageFetches = new Map();

    const seqMetaKey = (endpoint) => `sync_seq:${endpoint}`;
    const lastSyncMetaKey = (endpoint) => `sync_last_at:${endpoint}`;

    function isOffline() {
        return typeof navigator !== 'undefined' && navigator.onLine === false;
    }

    function getStatus() {
        return {
            state: !config ? 'unconfigured' : (isOffline() && state !== 'syncing' ? 'offline' : state),
            configured: Boolean(config),
            endpoint: config?.endpoint || '',
            host: formatEndpointHost(config?.endpoint),
            lastSyncAt,
            lastError,
            lastErrorAuth,
            imageStorage,
            pendingCount,
            online: !isOffline(),
        };
    }

    function emitStatus() {
        onStatusChange(getStatus());
    }

    function setState(next, err = '', authErr = false) {
        state = next;
        lastError = err;
        lastErrorAuth = authErr;
        emitStatus();
    }

    async function refreshPendingCount() {
        try {
            const stats = await db.getStats();
            pendingCount = stats.dirtyCount;
        } catch {
            pendingCount = 0;
        }
    }

    function clearTimers() {
        clearTimeout(pushTimer);
        pushTimer = null;
        clearTimeout(pollTimer);
        pollTimer = null;
    }

    function schedulePoll() {
        clearTimeout(pollTimer);
        pollTimer = null;
        if (!started || !config || lastErrorAuth) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (syncingPromise) return;

        const delay = state === 'error'
            ? Math.min(AUTO_SYNC_INTERVAL_MS, ERROR_RETRY_BASE_MS * (2 ** Math.min(Math.max(consecutiveErrors - 1, 0), 3)))
            : AUTO_SYNC_INTERVAL_MS;

        pollTimer = setTimeout(() => {
            pollTimer = null;
            if (!isOffline()) syncNow({ manual: false });
            else schedulePoll();
        }, delay);
    }

    function markDirty() {
        refreshPendingCount().then(() => emitStatus());
        if (!config) return;
        if (state !== 'syncing') {
            setState(isOffline() ? 'offline' : 'dirty', '', false);
        }
        if (isOffline()) return;
        clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
            pushTimer = null;
            syncNow({ manual: false });
        }, DEBOUNCE_PUSH_MS);
    }

    async function uploadPendingImages(currentConfig) {
        const pending = await db.getPendingImages();
        let uploadedCount = 0;
        let failedCount = 0;

        for (const img of pending) {
            if (!config || config.endpoint !== currentConfig.endpoint) break;
            if (!img.blob) continue;

            // Check if server already has this content-addressed image
            const headRes = await obFetch(`${currentConfig.endpoint}/api/ob/images/${img.id}`, currentConfig.token, {
                method: 'HEAD',
            });
            if (headRes.status === 200) {
                await db.markImageUploaded(img.id);
                uploadedCount++;
                continue;
            }
            if (headRes.status === 401 || headRes.status === 403) {
                throw new ObSyncHttpError(headRes.status, await parseErrorMessage(headRes), true);
            }

            const buf = await img.blob.arrayBuffer();
            const putRes = await obFetch(`${currentConfig.endpoint}/api/ob/images/${img.id}`, currentConfig.token, {
                method: 'PUT',
                headers: { 'Content-Type': img.mime || 'image/png' },
                body: buf,
            });
            if (putRes.status === 401 || putRes.status === 403) {
                throw new ObSyncHttpError(putRes.status, await parseErrorMessage(putRes), true);
            }
            if (putRes.status === 413 || putRes.status === 415) {
                // Non-fatal for other notes; warn user once
                failedCount++;
                const msg = await parseErrorMessage(putRes);
                onToast(`图片上传跳过：${msg}`, 'warn');
                continue;
            }
            if (!putRes.ok) {
                throw new ObSyncHttpError(putRes.status, `图片上传失败：${await parseErrorMessage(putRes)}`, false);
            }
            const info = await putRes.json().catch(() => null);
            if (info?.storage) imageStorage = info.storage;
            await db.markImageUploaded(img.id);
            uploadedCount++;
        }

        return { uploadedCount, failedCount };
    }

    async function applyIncomingVaults(remoteVaults) {
        if (!remoteVaults.length) return false;
        const localVaults = await db.getAllVaults();
        const localMap = new Map(localVaults.map(v => [v.id, v]));
        const toWrite = [];

        for (const rv of remoteVaults) {
            const lv = localMap.get(rv.id);
            if (!lv || (!lv.dirty) || rv.updatedAt >= lv.updatedAt) {
                toWrite.push({
                    id: rv.id,
                    name: rv.name,
                    createdAt: rv.createdAt,
                    updatedAt: rv.updatedAt,
                    deletedAt: rv.deletedAt ?? null,
                    dirty: false,
                });
            }
        }
        if (toWrite.length) await db.putVaults(toWrite);
        return toWrite.length > 0;
    }

    async function applyIncomingNotes(remoteNotes) {
        if (!remoteNotes.length) {
            return { changed: false, autoMerged: 0, conflictCopies: [], editWonDelete: 0 };
        }
        const allLocal = await db.getAllNotes();
        const localMap = new Map(allLocal.map(n => [n.id, n]));
        const pathsByVault = new Map();
        for (const n of allLocal) {
            if (n.deletedAt != null) continue;
            if (!pathsByVault.has(n.vaultId)) pathsByVault.set(n.vaultId, new Set());
            pathsByVault.get(n.vaultId).add(n.path);
        }

        const toWrite = [];
        let autoMerged = 0;
        let editWonDelete = 0;
        const conflictCopies = [];

        for (const rn of remoteNotes) {
            const ln = localMap.get(rn.id);
            if (!ln) {
                const record = {
                    id: rn.id,
                    vaultId: rn.vaultId,
                    path: rn.path,
                    content: rn.content,
                    contentHash: rn.contentHash,
                    createdAt: rn.createdAt,
                    updatedAt: rn.updatedAt,
                    deletedAt: rn.deletedAt ?? null,
                    remoteVersion: rn.version,
                    baseContent: rn.content,
                    basePath: rn.path,
                    baseDeletedAt: rn.deletedAt ?? null,
                    dirty: false,
                };
                toWrite.push(record);
                localMap.set(rn.id, record);
                continue;
            }

            if (!ln.dirty) {
                if (
                    Number(ln.remoteVersion) >= Number(rn.version)
                    && ln.content === rn.content
                    && ln.path === rn.path
                    && (ln.deletedAt ?? null) === (rn.deletedAt ?? null)
                    && ln.vaultId === rn.vaultId
                ) {
                    continue;
                }
                if (ln.deletedAt == null && (ln.content !== rn.content || rn.deletedAt != null)) {
                    try { await onBeforeRemoteOverwrite(ln, rn); } catch { /* ignore */ }
                }
                const record = {
                    ...ln,
                    vaultId: rn.vaultId,
                    path: rn.path,
                    content: rn.content,
                    contentHash: rn.contentHash,
                    createdAt: rn.createdAt,
                    updatedAt: rn.updatedAt,
                    deletedAt: rn.deletedAt ?? null,
                    remoteVersion: rn.version,
                    baseContent: rn.content,
                    basePath: rn.path,
                    baseDeletedAt: rn.deletedAt ?? null,
                    dirty: false,
                };
                toWrite.push(record);
                localMap.set(rn.id, record);
                continue;
            }

            // Local dirty edits are already based on this remote version (e.g., our own push re-pulled)
            if (Number(ln.remoteVersion) > 0 && Number(rn.version) <= Number(ln.remoteVersion)) {
                continue;
            }

            // Local is dirty AND remote changed -> 3-way reconciliation
            if (ln.deletedAt == null && ln.content !== rn.content) {
                try { await onBeforeRemoteOverwrite(ln, rn); } catch { /* ignore */ }
            }
            const vaultPaths = pathsByVault.get(ln.vaultId) || new Set();
            const res = await reconcileNote(ln, rn, vaultPaths);
            toWrite.push(res.updatedLocal);
            localMap.set(rn.id, res.updatedLocal);

            if (res.action === 'auto-merged') autoMerged++;
            if (res.action === 'edit-wins-delete') editWonDelete++;
            if (res.conflictCopy) {
                toWrite.push(res.conflictCopy);
                localMap.set(res.conflictCopy.id, res.conflictCopy);
                vaultPaths.add(res.conflictCopy.path);
                pathsByVault.set(res.conflictCopy.vaultId, vaultPaths);
                conflictCopies.push({
                    originalId: rn.id,
                    originalPath: rn.path,
                    conflictNote: res.conflictCopy,
                });
            }
        }

        if (toWrite.length) await db.putNotes(toWrite);
        return {
            changed: toWrite.length > 0,
            autoMerged,
            conflictCopies,
            editWonDelete,
        };
    }

    async function runSyncLoop() {
        const currentConfig = config;
        if (!currentConfig) return { ok: false, skipped: true };

        let anyDataChanged = false;
        let totalAutoMerged = 0;
        let totalEditWonDelete = 0;
        const allConflicts = [];
        const pushedVaultsById = new Map();
        const pushedNotesById = new Map();

        // 1. Upload pending images first so remote notes never point to missing blobs
        await uploadPendingImages(currentConfig);
        if (!config || config.endpoint !== currentConfig.endpoint) return { ok: false, skipped: true };

        // 2. Pull remote delta since lastServerSeq
        let cursor = Number(await db.getMeta(seqMetaKey(currentConfig.endpoint), 0)) || 0;
        const pullRes = await obFetch(
            `${currentConfig.endpoint}/api/ob/changes?since=${cursor}`,
            currentConfig.token,
            { method: 'GET', headers: { Accept: 'application/json' } }
        );
        if (pullRes.status === 401 || pullRes.status === 403) {
            throw new ObSyncHttpError(pullRes.status, await parseErrorMessage(pullRes), true);
        }
        if (pullRes.status === 404) {
            throw new ObSyncHttpError(
                404,
                'Worker 缺少 /api/ob/changes 接口，请重新部署最新 cf-sync-worker',
                false
            );
        }
        if (!pullRes.ok) {
            throw new ObSyncHttpError(pullRes.status, `拉取失败：${await parseErrorMessage(pullRes)}`, false);
        }

        const pullBody = await pullRes.json();
        if (pullBody.imageStorage) imageStorage = pullBody.imageStorage;

        const vaultsChanged = await applyIncomingVaults(pullBody.vaults || []);
        const notesOutcome = await applyIncomingNotes(pullBody.notes || []);
        if (vaultsChanged || notesOutcome.changed) anyDataChanged = true;
        totalAutoMerged += notesOutcome.autoMerged;
        totalEditWonDelete += notesOutcome.editWonDelete;
        allConflicts.push(...notesOutcome.conflictCopies);

        const pulledSeq = Number(pullBody.serverSeq) || 0;
        if (pulledSeq > cursor) {
            cursor = pulledSeq;
            await db.setMeta(seqMetaKey(currentConfig.endpoint), cursor);
        }

        // 3. Push dirty vaults & notes in batch (up to 3 rounds for conflict retries)
        for (let round = 0; round < 3; round++) {
            if (!config || config.endpoint !== currentConfig.endpoint) return { ok: false, skipped: true };

            const [allVaults, allNotes] = await Promise.all([db.getAllVaults(), db.getAllNotes()]);
            const dirtyVaults = allVaults.filter(v => v.dirty);
            const dirtyNotes = allNotes.filter(n => n.dirty);

            if (!dirtyVaults.length && !dirtyNotes.length) break;

            // Ensure contentHash is computed on all dirty notes
            const snapshotById = new Map();
            const notePayloads = [];
            for (const n of dirtyNotes) {
                const hash = n.contentHash || await sha256Hex(n.content);
                snapshotById.set(n.id, {
                    content: n.content,
                    contentHash: hash,
                    path: n.path,
                    deletedAt: n.deletedAt ?? null,
                });
                notePayloads.push({
                    id: n.id,
                    vaultId: n.vaultId,
                    path: n.path,
                    content: n.content,
                    contentHash: hash,
                    expectedVersion: Number(n.remoteVersion) || 0,
                    createdAt: n.createdAt,
                    updatedAt: n.updatedAt,
                    deletedAt: n.deletedAt ?? null,
                });
            }

            const pushRes = await obFetch(`${currentConfig.endpoint}/api/ob/push`, currentConfig.token, {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    vaults: dirtyVaults.map(v => ({
                        id: v.id,
                        name: v.name,
                        createdAt: v.createdAt,
                        updatedAt: v.updatedAt,
                        deletedAt: v.deletedAt ?? null,
                    })),
                    notes: notePayloads,
                }),
            });

            if (pushRes.status === 401 || pushRes.status === 403) {
                throw new ObSyncHttpError(pushRes.status, await parseErrorMessage(pushRes), true);
            }
            if (!pushRes.ok) {
                throw new ObSyncHttpError(pushRes.status, `推送失败：${await parseErrorMessage(pushRes)}`, false);
            }

            const pushBody = await pushRes.json();
            if (pushBody.imageStorage) imageStorage = pushBody.imageStorage;

            // Mark pushed vaults clean atomically (unless modified again mid-flight)
            if (Array.isArray(pushBody.appliedVaults) && pushBody.appliedVaults.length) {
                const syncedVaults = await db.patchVaults(
                    pushBody.appliedVaults.map(av => ({
                        id: av.id,
                        patch: (latest) => {
                            const editedDuringPush = latest.updatedAt > av.updatedAt;
                            return {
                                name: editedDuringPush ? latest.name : av.name,
                                deletedAt: editedDuringPush ? latest.deletedAt : (av.deletedAt ?? null),
                                dirty: editedDuringPush,
                            };
                        },
                    }))
                );
                for (const v of syncedVaults) pushedVaultsById.set(v.id, v);
            }

            // Mark pushed notes clean atomically, preserving any keystrokes made mid-flight!
            if (Array.isArray(pushBody.appliedNotes) && pushBody.appliedNotes.length) {
                const syncedNotes = await db.patchNotes(
                    pushBody.appliedNotes
                        .filter(an => snapshotById.has(an.id))
                        .map(an => {
                            const snap = snapshotById.get(an.id);
                            return {
                                id: an.id,
                                patch: (latest) => {
                                    const changedInFlight = latest.content !== snap.content
                                        || latest.path !== snap.path
                                        || (latest.deletedAt ?? null) !== snap.deletedAt;
                                    return {
                                        remoteVersion: an.version,
                                        baseContent: snap.content,
                                        basePath: snap.path,
                                        baseDeletedAt: snap.deletedAt,
                                        dirty: changedInFlight,
                                    };
                                },
                            };
                        })
                );
                for (const n of syncedNotes) pushedNotesById.set(n.id, n);
            }

            // Reconcile any optimistic-lock conflicts returned by the server
            const serverConflicts = Array.isArray(pushBody.conflicts) ? pushBody.conflicts : [];
            if (serverConflicts.length) {
                const conflictOutcome = await applyIncomingNotes(serverConflicts);
                if (conflictOutcome.changed) anyDataChanged = true;
                totalAutoMerged += conflictOutcome.autoMerged;
                totalEditWonDelete += conflictOutcome.editWonDelete;
                allConflicts.push(...conflictOutcome.conflictCopies);
                // Loop again to push any auto-merged notes or newly created conflict copies!
                continue;
            }

            // Only advance cursor if every server_seq in (cursor, pushedSeq] was produced by our own writes
            const pushedSeq = Number(pushBody.serverSeq) || 0;
            if (pushedSeq > cursor && !serverConflicts.length) {
                const writtenSeqs = new Set();
                for (const av of (pushBody.appliedVaults || [])) {
                    const s = Number(av.seq) || 0;
                    if (s > cursor && s <= pushedSeq) writtenSeqs.add(s);
                }
                for (const an of (pushBody.appliedNotes || [])) {
                    const s = Number(an.seq) || 0;
                    if (s > cursor && s <= pushedSeq) writtenSeqs.add(s);
                }
                if (writtenSeqs.size === pushedSeq - cursor) {
                    cursor = pushedSeq;
                    await db.setMeta(seqMetaKey(currentConfig.endpoint), cursor);
                }
            }
            break;
        }

        const now = Date.now();
        lastSyncAt = now;
        await db.setMeta(lastSyncMetaKey(currentConfig.endpoint), now);

        return {
            ok: true,
            anyDataChanged,
            pushedVaults: [...pushedVaultsById.values()],
            pushedNotes: [...pushedNotesById.values()],
            autoMerged: totalAutoMerged,
            editWonDelete: totalEditWonDelete,
            conflicts: allConflicts,
        };
    }

    async function syncNow({ manual = false } = {}) {
        if (!config) return { ok: false, skipped: true };
        if (isOffline()) {
            await refreshPendingCount();
            setState('offline', '', false);
            if (manual) onToast('当前处于离线状态，更改已安全保存在本地');
            return { ok: false, offline: true };
        }
        if (syncingPromise) {
            resyncRequested = true;
            return syncingPromise;
        }

        clearTimeout(pushTimer);
        pushTimer = null;
        clearTimeout(pollTimer);
        pollTimer = null;
        lastAttemptAt = Date.now();
        setState('syncing', '', false);

        syncingPromise = (async () => {
            try {
                const runLocked = () => (
                    typeof navigator !== 'undefined' && navigator.locks?.request
                        ? navigator.locks.request('mini-ob-sync', () => runSyncLoop())
                        : runSyncLoop()
                );
                const result = await runLocked();
                consecutiveErrors = 0;
                await refreshPendingCount();
                if (!config) {
                    setState('unconfigured', '', false);
                } else {
                    setState(pendingCount > 0 ? 'dirty' : 'synced', '', false);
                }

                if (result.anyDataChanged) {
                    await onDataChanged(result);
                } else if (result.pushedVaults?.length || result.pushedNotes?.length) {
                    await onPushApplied({
                        vaults: result.pushedVaults || [],
                        notes: result.pushedNotes || [],
                    });
                }
                if (result.conflicts?.length) {
                    onConflict(result.conflicts);
                    onToast(`同步完成：检测到 ${result.conflicts.length} 处离线重叠冲突，已自动保存冲突副本`, 'warn');
                } else if (result.autoMerged > 0) {
                    onToast(`同步完成：已自动三路合并 ${result.autoMerged} 篇笔记`);
                } else if (result.editWonDelete > 0) {
                    onToast('同步完成：检测到删除与编辑冲突，已保留编辑内容');
                } else if (manual) {
                    onToast('云同步完成');
                }
                return result;
            } catch (err) {
                consecutiveErrors++;
                await refreshPendingCount();
                const authErr = Boolean(err?.authError);
                const msg = err?.message || '同步失败';
                if (isOffline()) {
                    setState('offline', '', false);
                } else {
                    setState('error', msg, authErr);
                }
                if (manual || authErr) {
                    onToast(msg, 'error');
                }
                return { ok: false, error: msg };
            } finally {
                syncingPromise = null;
                if (resyncRequested && config && !isOffline()) {
                    resyncRequested = false;
                    setTimeout(() => syncNow({ manual: false }), 400);
                } else {
                    resyncRequested = false;
                    if (pendingCount > 0 && !pushTimer && config && !isOffline() && !lastErrorAuth && state !== 'error') {
                        pushTimer = setTimeout(() => {
                            pushTimer = null;
                            syncNow({ manual: false });
                        }, DEBOUNCE_PUSH_MS);
                    }
                    schedulePoll();
                }
            }
        })();

        return syncingPromise;
    }

    async function fetchRemoteImage(imageId) {
        if (!config || isOffline()) return null;
        if (inflightImageFetches.has(imageId)) return inflightImageFetches.get(imageId);

        const p = (async () => {
            try {
                const res = await obFetch(`${config.endpoint}/api/ob/images/${imageId}`, config.token, {
                    method: 'GET',
                });
                if (!res.ok) return null;
                const mime = res.headers.get('Content-Type') || 'image/png';
                const blob = await res.blob();
                await db.putImage({
                    id: imageId,
                    mime,
                    size: blob.size,
                    name: `${imageId.slice(0, 8)}`,
                    blob,
                    createdAt: Date.now(),
                    uploaded: true,
                });
                return blob;
            } catch {
                return null;
            } finally {
                inflightImageFetches.delete(imageId);
            }
        })();

        inflightImageFetches.set(imageId, p);
        return p;
    }

    async function connect({ endpoint, token }) {
        const info = await verifyObWorkerAccess({ endpoint, token });
        config = { endpoint: info.endpoint, token: info.token };
        writeSyncConfig(config);
        imageStorage = info.imageStorage;
        lastSyncAt = Number(await db.getMeta(lastSyncMetaKey(config.endpoint), 0)) || 0;
        consecutiveErrors = 0;
        await refreshPendingCount();
        setState('dirty', '', false);
        await syncNow({ manual: true });
        return info;
    }

    function disconnect() {
        clearTimers();
        config = null;
        writeSyncConfig(null);
        imageStorage = '';
        lastSyncAt = 0;
        setState('unconfigured', '', false);
    }

    async function start() {
        if (started) return;
        started = true;
        config = readSyncConfig();
        if (config) {
            lastSyncAt = Number(await db.getMeta(lastSyncMetaKey(config.endpoint), 0)) || 0;
        }
        await refreshPendingCount();

        if (typeof window !== 'undefined') {
            window.addEventListener('online', () => {
                if (!config) {
                    emitStatus();
                    return;
                }
                onToast('网络已恢复，正在同步离线数据…');
                syncNow({ manual: false });
            });
            window.addEventListener('offline', () => {
                emitStatus();
            });
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && config && !isOffline()) {
                    if (Date.now() - lastAttemptAt >= RESUME_THROTTLE_MS) {
                        syncNow({ manual: false });
                    } else {
                        schedulePoll();
                    }
                } else if (document.visibilityState === 'hidden') {
                    clearTimeout(pollTimer);
                    pollTimer = null;
                }
            });
        }

        if (config) {
            if (isOffline()) {
                setState('offline', '', false);
            } else {
                setState(pendingCount > 0 ? 'dirty' : 'synced', '', false);
                syncNow({ manual: false });
            }
        } else {
            setState('unconfigured', '', false);
        }
    }

    async function fetchNoteRevisions(noteId) {
        if (!config || isOffline() || !noteId) return { supported: false, revisions: [] };
        try {
            const res = await obFetch(
                `${config.endpoint}/api/ob/notes/${encodeURIComponent(noteId)}/revisions`,
                config.token,
                { method: 'GET', headers: { Accept: 'application/json' } }
            );
            if (res.status === 404) return { supported: false, revisions: [] };
            if (!res.ok) return { supported: true, revisions: [], error: await parseErrorMessage(res) };
            const data = await res.json().catch(() => null);
            return {
                supported: true,
                revisions: Array.isArray(data?.revisions) ? data.revisions : [],
            };
        } catch {
            return { supported: false, revisions: [] };
        }
    }

    async function fetchRevisionContent(revId) {
        if (!config || isOffline() || !revId) return null;
        try {
            const res = await obFetch(
                `${config.endpoint}/api/ob/revisions/${encodeURIComponent(revId)}`,
                config.token,
                { method: 'GET', headers: { Accept: 'application/json' } }
            );
            if (!res.ok) return null;
            const data = await res.json().catch(() => null);
            return data?.revision || null;
        } catch {
            return null;
        }
    }

    return {
        start,
        markDirty,
        syncNow,
        connect,
        disconnect,
        getStatus,
        isConfigured: () => Boolean(config),
        getConfig: () => config,
        fetchRemoteImage,
        fetchNoteRevisions,
        fetchRevisionContent,
        refreshPendingCount,
    };
}
