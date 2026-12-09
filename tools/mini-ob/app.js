/**
 * mini-ob — Minimalist offline-first Obsidian-like Markdown PWA.
 */

import {
    openObDb,
    readSettings,
    writeSettings,
    normalizeNotePath,
    normalizeFolderPath,
    validateNoteFileName,
    validatePathInput,
    INVALID_FILENAME_HINT,
    noteDisplayName,
    notePathWithoutExt,
    noteFolder,
    buildFolderTree,
    SETTINGS_KEY,
    VERSION_KEY,
} from './db.js';
import { sha256Hex, uid } from './merge.js';
import {
    renderMarkdown,
    buildLinkIndex,
    findWikilinkTrigger,
    resolveWikilink,
    formatWikilinkForNote,
    disambiguateWikilinksForNote,
    rewriteWikilinksOnRename,
    fuzzyScore,
    toggleTaskAtLine,
    escapeHtml,
} from './markdown.js';
import { createLiveEditor } from './editor.js';
import { createImageManager } from './images.js';
import {
    createMiniObSync,
    formatSyncTime,
    encodePairingCode,
    decodePairingCode,
} from './sync.js';
import {
    createRevisionManager,
    mergeLocalAndCloudRevisions,
    renderDiffHtml,
    getReasonMeta,
    formatRevisionTime,
    formatFullTimestamp,
    formatStampForCopy,
    countChars,
} from './history.js';

const RELEASES = [
    { version: '1.6.0', note: '采用 Obsidian 风格统一行内标题：文件名即唯一标题源，正文顶部直接显示并实时编辑行内标题（与顶栏面包屑实时同步、支持 Enter/方向键与正文无缝穿梭）；新建笔记默认空白不再插入重复 H1，且默认聚焦选中标题以便直接命名；设置中支持开关行内标题' },
    { version: '1.5.0', note: '支持设置新建笔记默认目录（类似 Obsidian：Vault 根目录 / 当前文件所在目录 / 指定目录，且支持目录右键一键设为默认目录）；修复 macOS 下 ⌥N 死键导致无法新建笔记的问题，并新增 ⌥⌘N / Ctrl+Alt+N 快捷新建' },
    { version: '1.4.1', note: '删除笔记或文件夹时，确认框改为就近弹出在右键菜单或操作按钮附近，减少鼠标移动距离' },
    { version: '1.4.0', note: '新增笔记历史版本与最近删除（回收站）功能：自动记录编辑快照、大幅删减/删除/同步覆写前自动备份，支持逐行对比当前版本、预览、一键恢复或另存副本，并支持 Cloudflare 云端历史版本存档' },
    { version: '1.3.1', note: '双链升级为 Obsidian 风格全局最短文件名引用：唯一文件名直接用 [[文件名]]，多目录同名冲突时自动将既有 [[文件名]] 升级为 [[路径|文件名]]；并禁止文件名与目录名使用 / \\ | [ ] # ^ 等冲突字符' },
    { version: '1.3.0', note: '全面支持多级目录层级：新增新建/嵌套子文件夹（空目录持久化）、目录右键导入、树形层级引导线、拖拽移动笔记与文件夹及顶栏多级面包屑导航' },
    { version: '1.2.0', note: '左侧文件树支持自定义右键菜单：笔记支持重命名/移动、创建副本、复制双链、导出 .md 与删除；文件夹与空白处支持新建、重命名、展开折叠与删除' },
    { version: '1.1.2', note: '修复单人连续编辑笔记时因内存版本未更新导致同步误生成冲突副本的问题' },
    { version: '1.1.1', note: '修复行内代码与代码块内误触发双链补全弹窗，以及移动光标时弹出补全菜单吞掉上下方向键的问题' },
    { version: '1.1.0', note: '升级为 Obsidian 风格实时预览（Live Preview）inline 编辑与渲染，移除分栏模式，保留独立阅读模式' },
    { version: '1.0.3', note: '应用更名为 mini-ob，路径更新为 /tools/mini-ob/' },
    { version: '1.0.2', note: '将反向链接与出链面板移至右侧边栏，支持顶栏按钮与快捷键 (⇧⌘\\) 展开收起，移动端支持右侧抽屉呼出' },
    { version: '1.0.1', note: '优化外观主题设置（跟随系统 / 浅色 / 深色）与状态栏配色同步' },
    { version: '1.0.0', note: '初始发布：支持 Markdown 笔记、快捷键打开/创建、双链、图片上传、多 Vault 隔离与 Cloudflare 离线增量同步' },
];
const APP_VERSION = RELEASES[0].version;

const WELCOME_CONTENT = `这是一个极简的离线优先 Markdown 笔记工具（PWA）。

## 快捷操作
- 按 \`⌘K\` 或 \`⌘O\`（Windows 为 \`Ctrl+K / O\`）快速打开或创建笔记，支持 \`文件夹/笔记名\`
- 按 \`⌘E\` 切换 **实时编辑 / 阅读** 模式
- 输入 \`[[\` 触发双链自动补全，点击不存在的 [[想法收件箱]] 会直接创建它
- 直接 **粘贴截图**、**拖入图片** 或点击右上角图片图标上传图片（离线亦可先存本地）

## 多 Vault 与同步
- 左上角可创建和切换多个 **Vault**（彼此独立隔离，设置全局共用一份）
- 右上角或左下角进入 **全局设置 → Cloudflare 同步**，复用现有 \`roland-tools-sync\` Worker 即可跨设备增量同步，离线编辑联网后自动三路合并

- [x] 本地 IndexedDB 离线存储
- [ ] 试试点击上方 [[想法收件箱]] 创建你的第二篇笔记
`;

/* ---------- Application State ---------- */

const db = openObDb();
const revisions = createRevisionManager({ db });
let settings = readSettings();
let vaults = [];          // active vaults (deletedAt == null)
let allVaults = [];       // including tombstones
let vaultNotes = [];      // active notes in current vault
let deletedVaultCount = 0; // soft-deleted notes in current vault
let activeVaultId = '';
let activeNoteId = '';
let linkIndex = { backlinksById: new Map(), outgoingById: new Map() };

const navHistory = [];
let navIndex = -1;
let saveTimer = null;
let toastTimer = null;
let filterQuery = '';
let pendingImportFolder = '';
let pendingConflictMap = new Map(); // originalNoteId -> { conflictNoteId, conflictPath }
let titleDraftDirty = false;
let pendingTitleRenamePromise = null;

// Quick switcher state
let switcherItems = [];
let switcherSel = 0;

// Inline [[ autocomplete state
let wlState = null; // { start, end, query, items, selected }

let sync = null;
let editor = null;
const images = createImageManager({ db, getSync: () => sync });

/* ---------- DOM Refs ---------- */

const $ = (id) => document.getElementById(id);

const els = {
    app: $('app'),
    sidebarScrim: $('sidebar-scrim'),
    vaultName: $('vault-name'),
    fileTree: $('file-tree'),
    sidebarFilter: $('sidebar-filter'),
    btnFilterClear: $('btn-filter-clear'),
    btnSyncSide: $('btn-sync-side'),
    syncIconSide: $('sync-icon-side'),
    syncTextSide: $('sync-text-side'),
    btnTrashSide: $('btn-trash-side'),
    trashCountBadge: $('trash-count-badge'),
    btnSyncTop: $('btn-sync-top'),
    syncIconTop: $('sync-icon-top'),
    btnHistBack: $('btn-hist-back'),
    btnHistFwd: $('btn-hist-fwd'),
    notePathBar: $('note-path-bar'),
    noteFolderCrumb: $('note-folder-crumb'),
    noteTitleInput: $('note-title-input'),
    btnToggleRead: $('btn-toggle-read'),
    btnInsertImage: $('btn-insert-image'),
    btnNoteHistory: $('btn-note-history'),
    btnDeleteNote: $('btn-delete-note'),
    btnToggleLinks: $('btn-toggle-links'),
    conflictBanner: $('conflict-banner'),
    conflictBannerMsg: $('conflict-banner-msg'),
    btnOpenConflictCopy: $('btn-open-conflict-copy'),
    btnDismissConflict: $('btn-dismiss-conflict'),
    emptyState: $('empty-state'),
    workspace: $('workspace'),
    inlineTitle: $('inline-title'),
    previewInlineTitle: $('preview-inline-title'),
    liveEditorEl: $('live-editor'),
    editorWrap: $('editor-wrap'),
    dropOverlay: $('drop-overlay'),
    wikilinkMenu: $('wikilink-menu'),
    previewBody: $('preview-body'),
    linksDock: $('links-dock'),
    btnCloseLinksDock: $('btn-close-links-dock'),
    linksDockTitle: $('links-dock-title'),
    linksDockBody: $('links-dock-body'),
    noteMetaStat: $('note-meta-stat'),
    // Quick switcher
    switcherModal: $('switcher-modal'),
    switcherInput: $('switcher-input'),
    switcherList: $('switcher-list'),
    // Vault modal
    vaultModal: $('vault-modal'),
    vaultList: $('vault-list'),
    formNewVault: $('form-new-vault'),
    newVaultName: $('new-vault-name'),
    // Settings modal
    settingsModal: $('settings-modal'),
    appVersion: $('app-version'),
    setTheme: $('set-theme'),
    setFontSize: $('set-fontsize'),
    setInlineTitle: $('set-inline-title'),
    setCompress: $('set-compress'),
    setBacklinks: $('set-backlinks'),
    setNewNoteLocation: $('set-new-note-location'),
    setNewNoteLocSub: $('set-new-note-loc-sub'),
    setNewNoteFolderRow: $('set-new-note-folder-row'),
    setNewNoteFolder: $('set-new-note-folder'),
    newNoteFolderOptions: $('new-note-folder-options'),
    localStatsBox: $('local-stats-box'),
    syncStatusCard: $('sync-status-card'),
    syncConnectForm: $('sync-connect-form'),
    syncConnectedActions: $('sync-connected-actions'),
    syncEndpoint: $('sync-endpoint'),
    syncToken: $('sync-token'),
    syncPairInput: $('sync-pair-input'),
    // History & Trash modals
    historyModal: $('history-modal'),
    historyModalTitle: $('history-modal-title'),
    historyNoteSub: $('history-note-sub'),
    btnHistorySnapshot: $('btn-history-snapshot'),
    historyCurrentCard: $('history-current-card'),
    historyList: $('history-list'),
    historyDetailBar: $('history-detail-bar'),
    historyModeSeg: $('history-mode-seg'),
    btnHistoryCopy: $('btn-history-copy'),
    btnHistorySaveCopy: $('btn-history-save-copy'),
    btnHistoryRestore: $('btn-history-restore'),
    historyDiffMeta: $('history-diff-meta'),
    historyViewer: $('history-viewer'),
    trashModal: $('trash-modal'),
    trashSub: $('trash-sub'),
    trashList: $('trash-list'),
    trashDetailBar: $('trash-detail-bar'),
    trashDetailInfo: $('trash-detail-info'),
    btnTrashHistory: $('btn-trash-history'),
    btnTrashRestore: $('btn-trash-restore'),
    trashViewer: $('trash-viewer'),
    // Lightbox / Confirm / Toast
    lightbox: $('lightbox'),
    lightboxImg: $('lightbox-img'),
    confirmModal: $('confirm-modal'),
    confirmDialog: $('confirm-dialog'),
    confirmTitle: $('confirm-title'),
    confirmDesc: $('confirm-desc'),
    confirmCancel: $('confirm-cancel'),
    confirmOk: $('confirm-ok'),
    promptModal: $('prompt-modal'),
    promptForm: $('prompt-form'),
    promptTitle: $('prompt-title'),
    promptDesc: $('prompt-desc'),
    promptInput: $('prompt-input'),
    promptCancel: $('prompt-cancel'),
    promptOk: $('prompt-ok'),
    contextMenu: $('context-menu'),
    toast: $('toast'),
    toastMsg: $('toast-msg'),
    imageFileInput: $('image-file-input'),
    mdFileInput: $('md-file-input'),
    jsonFileInput: $('json-file-input'),
};

/* ---------- Helpers ---------- */

function isMobileLayout() {
    return window.matchMedia('(max-width: 820px)').matches;
}

function showToast(msg, kind = 'info', duration = 2800) {
    clearTimeout(toastTimer);
    els.toastMsg.textContent = msg;
    els.toast.className = 'toast';
    if (kind === 'warn') els.toast.classList.add('is-warn');
    if (kind === 'error') els.toast.classList.add('is-error');
    els.toast.hidden = false;
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, duration);
}

let confirmResolver = null;
let confirmAnchorEl = null;

function resetConfirmAnchor() {
    if (confirmAnchorEl) {
        confirmAnchorEl.classList.remove('is-context-open');
        confirmAnchorEl = null;
    }
    els.confirmModal.classList.remove('is-anchored');
    els.confirmDialog.style.left = '';
    els.confirmDialog.style.top = '';
    els.confirmDialog.style.visibility = '';
}

function positionConfirmDialog(anchor) {
    const pad = 12;
    const width = els.confirmDialog.offsetWidth;
    const height = els.confirmDialog.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxX = Math.max(pad, vw - width - pad);
    const maxY = Math.max(pad, vh - height - pad);
    let left;
    let top;
    if (anchor.placement === 'below-end') {
        left = anchor.x - width;
        top = anchor.y;
    } else {
        left = anchor.x - width * 0.55;
        top = anchor.y - height * 0.5;
    }
    left = Math.max(pad, Math.min(left, maxX));
    top = Math.max(pad, Math.min(top, maxY));
    els.confirmDialog.style.left = `${Math.round(left)}px`;
    els.confirmDialog.style.top = `${Math.round(top)}px`;
}

function askConfirm({ title, desc, okText = '确认', danger = true, anchor = null }) {
    closeContextMenu();
    resetConfirmAnchor();
    els.confirmTitle.textContent = title;
    els.confirmDesc.textContent = desc;
    els.confirmOk.textContent = okText;
    els.confirmOk.className = danger ? 'btn danger' : 'btn primary';

    const useAnchor = Boolean(
        anchor
        && Number.isFinite(anchor.x)
        && Number.isFinite(anchor.y)
        && window.innerWidth > 640
    );
    if (useAnchor) {
        if (anchor.anchorEl && anchor.anchorEl.isConnected) {
            confirmAnchorEl = anchor.anchorEl;
            confirmAnchorEl.classList.add('is-context-open');
        }
        els.confirmModal.classList.add('is-anchored');
        els.confirmDialog.style.visibility = 'hidden';
        els.confirmModal.hidden = false;
        positionConfirmDialog(anchor);
        els.confirmDialog.style.visibility = '';
    } else {
        els.confirmModal.hidden = false;
    }

    return new Promise(resolve => {
        confirmResolver = resolve;
    });
}

function resolveConfirm(val) {
    els.confirmModal.hidden = true;
    resetConfirmAnchor();
    const r = confirmResolver;
    confirmResolver = null;
    if (r) r(val);
}

let promptResolver = null;
function askPrompt({ title, desc = '', value = '', placeholder = '', okText = '确认', selectStart = null, selectEnd = null }) {
    closeContextMenu();
    els.promptTitle.textContent = title;
    els.promptDesc.textContent = desc;
    els.promptDesc.hidden = !desc;
    els.promptInput.value = value;
    els.promptInput.placeholder = placeholder;
    els.promptOk.textContent = okText;
    els.promptModal.hidden = false;
    requestAnimationFrame(() => {
        els.promptInput.focus();
        if (selectStart !== null && selectEnd !== null) {
            els.promptInput.setSelectionRange(selectStart, selectEnd);
        } else {
            els.promptInput.select();
        }
    });
    return new Promise(resolve => {
        promptResolver = resolve;
    });
}

function resolvePrompt(val) {
    els.promptModal.hidden = true;
    const r = promptResolver;
    promptResolver = null;
    if (r) r(val);
}

let ctxMenuState = null;

function closeContextMenu() {
    if (ctxMenuState?.anchorEl) {
        ctxMenuState.anchorEl.classList.remove('is-context-open');
    }
    ctxMenuState = null;
    if (els.contextMenu) {
        els.contextMenu.hidden = true;
        els.contextMenu.innerHTML = '';
    }
}

function openContextMenu(clientX, clientY, items, anchorEl = null) {
    closeContextMenu();
    const validItems = (items || []).filter(Boolean);
    if (!validItems.length) return;

    if (anchorEl) anchorEl.classList.add('is-context-open');

    const actionItems = [];
    els.contextMenu.innerHTML = validItems.map((item) => {
        if (item.type === 'sep') {
            return '<div class="context-menu-sep" role="separator"></div>';
        }
        const idx = actionItems.length;
        actionItems.push(item);
        const cls = item.danger ? 'context-menu-item is-danger' : 'context-menu-item';
        const iconHtml = item.icon ? `<svg><use href="${item.icon}"/></svg>` : '';
        return `<button type="button" class="${cls}" role="menuitem" data-ctx-idx="${idx}">${iconHtml}<span>${escapeHtml(item.label)}</span></button>`;
    }).join('');

    ctxMenuState = { actionItems, anchorEl };
    els.contextMenu.style.visibility = 'hidden';
    els.contextMenu.hidden = false;

    const rect = els.contextMenu.getBoundingClientRect();
    const pad = 8;
    const maxX = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxY = Math.max(pad, window.innerHeight - rect.height - pad);
    const left = Math.max(pad, Math.min(clientX, maxX));
    const top = Math.max(pad, Math.min(clientY, maxY));

    els.contextMenu.style.left = `${Math.round(left)}px`;
    els.contextMenu.style.top = `${Math.round(top)}px`;
    els.contextMenu.style.visibility = '';
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getActiveNote() {
    return vaultNotes.find(n => n.id === activeNoteId) || null;
}

function applyGlobalSettingsToDom() {
    const root = document.documentElement;
    const theme = settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : 'auto';
    const metas = document.querySelectorAll('meta[name="theme-color"]');
    if (theme === 'light' || theme === 'dark') {
        root.setAttribute('data-theme', theme);
        const color = theme === 'dark' ? '#161618' : '#f8f6f2';
        metas.forEach(m => { m.content = color; });
    } else {
        root.removeAttribute('data-theme');
        metas.forEach(m => {
            m.content = m.media.includes('dark') ? '#161618' : '#f8f6f2';
        });
    }
    if (els.setTheme) {
        els.setTheme.querySelectorAll('[data-theme-val]').forEach(btn => {
            btn.setAttribute('aria-pressed', String(btn.dataset.themeVal === theme));
        });
    }
    root.setAttribute('data-font-size', settings.fontSize || 'md');

    const effectiveMode = settings.viewMode === 'preview' ? 'preview' : 'live';
    const isReading = effectiveMode === 'preview';
    els.workspace.setAttribute('data-mode', effectiveMode);
    const showInlineTitle = settings.showInlineTitle !== false;
    els.workspace.classList.toggle('hide-inline-title', !showInlineTitle);
    if (showInlineTitle && !isReading) {
        requestAnimationFrame(() => autoSizeInlineTitle());
    }

    if (els.btnToggleRead) {
        els.btnToggleRead.classList.toggle('is-active', isReading);
        els.btnToggleRead.setAttribute('aria-pressed', String(isReading));
        els.btnToggleRead.title = isReading ? '返回实时编辑模式 (⌘E)' : '切换到阅读模式 (⌘E)';
    }
    if (els.btnInsertImage && getActiveNote()) {
        els.btnInsertImage.hidden = isReading;
    }

    if (!isMobileLayout()) {
        els.app.classList.toggle('sidebar-collapsed', !settings.sidebarOpen);
        els.app.classList.toggle('links-collapsed', !settings.showBacklinks);
        els.app.classList.remove('mobile-sidebar-open', 'mobile-links-open');
        els.sidebarScrim.hidden = true;
        els.btnToggleLinks.classList.toggle('is-active', Boolean(settings.showBacklinks));
        els.btnToggleLinks.setAttribute('aria-expanded', String(Boolean(settings.showBacklinks)));
    } else {
        els.app.classList.remove('links-collapsed');
        const mobileLinksOpen = els.app.classList.contains('mobile-links-open');
        els.btnToggleLinks.classList.toggle('is-active', mobileLinksOpen);
        els.btnToggleLinks.setAttribute('aria-expanded', String(mobileLinksOpen));
    }
}

function saveSettingsPatch(patch) {
    settings = { ...settings, ...patch };
    writeSettings(settings);
    applyGlobalSettingsToDom();
}

function closeMobileDrawers() {
    els.app.classList.remove('mobile-sidebar-open', 'mobile-links-open');
    els.sidebarScrim.hidden = true;
    if (isMobileLayout()) {
        els.btnToggleLinks.classList.remove('is-active');
        els.btnToggleLinks.setAttribute('aria-expanded', 'false');
    }
}

function toggleSidebar(force) {
    if (isMobileLayout()) {
        const next = typeof force === 'boolean' ? force : !els.app.classList.contains('mobile-sidebar-open');
        if (next) {
            els.app.classList.remove('mobile-links-open');
            els.btnToggleLinks.classList.remove('is-active');
            els.btnToggleLinks.setAttribute('aria-expanded', 'false');
        }
        els.app.classList.toggle('mobile-sidebar-open', next);
        els.sidebarScrim.hidden = !next;
    } else {
        const next = typeof force === 'boolean' ? force : !settings.sidebarOpen;
        saveSettingsPatch({ sidebarOpen: next });
    }
}

function toggleLinksPanel(force) {
    if (!getActiveNote()) return;
    if (isMobileLayout()) {
        const next = typeof force === 'boolean' ? force : !els.app.classList.contains('mobile-links-open');
        if (next) els.app.classList.remove('mobile-sidebar-open');
        els.app.classList.toggle('mobile-links-open', next);
        els.sidebarScrim.hidden = !next;
        els.btnToggleLinks.classList.toggle('is-active', next);
        els.btnToggleLinks.setAttribute('aria-expanded', String(next));
    } else {
        const next = typeof force === 'boolean' ? force : !settings.showBacklinks;
        saveSettingsPatch({ showBacklinks: next });
    }
}

function setViewMode(mode) {
    const clean = mode === 'preview' ? 'preview' : 'live';
    if (titleDraftDirty) {
        commitPendingTitleRename();
    }
    saveSettingsPatch({ viewMode: clean });
    hideWikilinkMenu();
    if (clean === 'preview') {
        renderPreview();
    } else if (editor) {
        autoSizeInlineTitle();
        editor.refreshRendered();
        editor.focus();
    }
}

function cycleViewMode() {
    const cur = els.workspace.getAttribute('data-mode');
    setViewMode(cur === 'preview' ? 'live' : 'preview');
}

/* ---------- Data Loading & Vault Isolation ---------- */

async function ensureDefaultVault() {
    allVaults = await db.getAllVaults();
    vaults = allVaults.filter(v => v.deletedAt == null).sort((a, b) => a.createdAt - b.createdAt);

    if (vaults.length === 0) {
        const now = Date.now();
        const v = {
            id: uid(),
            name: '默认库',
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            dirty: true,
        };
        await db.putVault(v);
        const welcomeNote = {
            id: uid(),
            vaultId: v.id,
            path: '欢迎使用.md',
            content: WELCOME_CONTENT,
            contentHash: await sha256Hex(WELCOME_CONTENT),
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            remoteVersion: 0,
            baseContent: null,
            basePath: null,
            baseDeletedAt: null,
            dirty: true,
        };
        await db.putNote(welcomeNote);
        allVaults.push(v);
        vaults = [v];
        settings.activeVaultId = v.id;
        settings.activeNoteByVault[v.id] = welcomeNote.id;
        writeSettings(settings);
    }
}

async function reloadVaultsAndNotes({ preserveEditorIfUnchanged = false } = {}) {
    const prevActiveId = activeNoteId;
    const prevActiveContent = getActiveNote()?.content;

    allVaults = await db.getAllVaults();
    vaults = allVaults.filter(v => v.deletedAt == null).sort((a, b) => a.createdAt - b.createdAt);

    if (!vaults.length) {
        await ensureDefaultVault();
    }

    if (!vaults.some(v => v.id === activeVaultId)) {
        activeVaultId = vaults.some(v => v.id === settings.activeVaultId)
            ? settings.activeVaultId
            : vaults[0].id;
    }

    const currentVault = vaults.find(v => v.id === activeVaultId) || vaults[0];
    els.vaultName.textContent = currentVault.name;

    const rawNotes = await db.getNotesByVault(activeVaultId);
    vaultNotes = rawNotes.filter(n => n.deletedAt == null);
    deletedVaultCount = rawNotes.length - vaultNotes.length;
    updateTrashBadge();
    linkIndex = buildLinkIndex(vaultNotes);

    const savedNoteId = settings.activeNoteByVault?.[activeVaultId];
    if (!vaultNotes.some(n => n.id === activeNoteId)) {
        if (savedNoteId && vaultNotes.some(n => n.id === savedNoteId)) {
            activeNoteId = savedNoteId;
        } else if (vaultNotes.length) {
            const recent = [...vaultNotes].sort((a, b) => b.updatedAt - a.updatedAt)[0];
            activeNoteId = recent.id;
        } else {
            activeNoteId = '';
        }
    }

    renderSidebarTree();
    renderActiveNote({
        preserveEditorIfUnchanged,
        prevActiveContent: activeNoteId === prevActiveId ? prevActiveContent : undefined,
    });
    updateNavButtons();
}

function applyPushedMetadata({ vaults: syncedVaults = [], notes: syncedNotes = [] } = {}) {
    if (syncedVaults.length) {
        const byId = new Map(syncedVaults.map(v => [v.id, v]));
        for (const v of allVaults) {
            const s = byId.get(v.id);
            if (s) v.dirty = s.dirty;
        }
    }
    if (syncedNotes.length) {
        const byId = new Map(syncedNotes.map(n => [n.id, n]));
        let touched = false;
        for (const n of vaultNotes) {
            const s = byId.get(n.id);
            if (!s) continue;
            n.remoteVersion = s.remoteVersion;
            n.baseContent = s.baseContent;
            n.basePath = s.basePath;
            n.baseDeletedAt = s.baseDeletedAt;
            n.dirty = s.dirty;
            touched = true;
        }
        if (touched) renderSidebarTree();
    }
}

async function switchVault(vaultId) {
    if (vaultId === activeVaultId) return;
    await flushPendingSave();
    const leaving = getActiveNote();
    if (leaving) await revisions.onLeaveNote(leaving);
    activeVaultId = vaultId;
    activeNoteId = settings.activeNoteByVault?.[vaultId] || '';
    navHistory.length = 0;
    navIndex = -1;
    filterQuery = '';
    els.sidebarFilter.value = '';
    els.btnFilterClear.hidden = true;
    saveSettingsPatch({ activeVaultId });
    await reloadVaultsAndNotes();
    if (activeNoteId) pushNavHistory(activeNoteId);
}

/* ---------- Navigation & Note Selection ---------- */

function pushNavHistory(noteId) {
    if (!noteId) return;
    if (navHistory[navIndex] === noteId) return;
    navHistory.splice(navIndex + 1);
    navHistory.push(noteId);
    if (navHistory.length > 50) navHistory.shift();
    navIndex = navHistory.length - 1;
    updateNavButtons();
}

function updateNavButtons() {
    els.btnHistBack.disabled = navIndex <= 0;
    els.btnHistFwd.disabled = navIndex < 0 || navIndex >= navHistory.length - 1;
}

async function selectNote(noteId, { recordHistory = true, focusEditor = false } = {}) {
    if (noteId === activeNoteId && getActiveNote()) {
        if (isMobileLayout()) closeMobileDrawers();
        if (focusEditor && els.workspace.getAttribute('data-mode') !== 'preview') editor?.focus();
        return;
    }
    await flushPendingSave();
    const leaving = getActiveNote();
    if (leaving) await revisions.onLeaveNote(leaving);
    hideWikilinkMenu();

    activeNoteId = noteId;
    settings.activeNoteByVault = { ...settings.activeNoteByVault, [activeVaultId]: noteId };
    writeSettings(settings);

    if (recordHistory && noteId) pushNavHistory(noteId);
    renderSidebarTree();
    renderActiveNote();
    updateNavButtons();
    if (isMobileLayout()) closeMobileDrawers();
    if (focusEditor && els.workspace.getAttribute('data-mode') !== 'preview') {
        editor?.focus();
    }
}

async function navigateHistory(delta) {
    const nextIdx = navIndex + delta;
    if (nextIdx < 0 || nextIdx >= navHistory.length) return;
    const targetId = navHistory[nextIdx];
    if (!vaultNotes.some(n => n.id === targetId)) return;
    navIndex = nextIdx;
    await selectNote(targetId, { recordHistory: false });
}

/* ---------- Note CRUD & Wikilink Rename Propagation ---------- */

function makeUniquePath(desiredPath, excludeNoteId = null) {
    const normalized = normalizeNotePath(desiredPath);
    const existing = new Set(
        vaultNotes
            .filter(n => n.id !== excludeNoteId && n.deletedAt == null)
            .map(n => n.path.toLowerCase())
    );
    if (!existing.has(normalized.toLowerCase())) return normalized;

    const stem = notePathWithoutExt(normalized);
    let idx = 2;
    while (existing.has(`${stem} ${idx}.md`.toLowerCase())) idx++;
    return `${stem} ${idx}.md`;
}

function getVaultExplicitFolders(vaultId = activeVaultId) {
    return settings.foldersByVault?.[vaultId] || [];
}

function setVaultExplicitFolders(nextList, vaultId = activeVaultId) {
    const seen = new Set();
    const clean = [];
    for (const raw of (nextList || [])) {
        const norm = normalizeFolderPath(raw);
        if (!norm) continue;
        const key = norm.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        clean.push(norm);
    }
    const nextMap = { ...(settings.foldersByVault || {}) };
    if (clean.length) nextMap[vaultId] = clean;
    else delete nextMap[vaultId];
    saveSettingsPatch({ foldersByVault: nextMap });
}

function addExplicitFolder(folderPath, vaultId = activeVaultId) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return '';
    const segments = clean.split('/');
    const toAdd = [];
    let acc = '';
    for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg;
        toAdd.push(acc);
    }
    setVaultExplicitFolders([...getVaultExplicitFolders(vaultId), ...toAdd], vaultId);
    return clean;
}

function removeExplicitFolderTree(folderPath, vaultId = activeVaultId) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    const targetLower = clean.toLowerCase();
    const prefixLower = `${targetLower}/`;
    const kept = getVaultExplicitFolders(vaultId).filter(f => {
        const fl = f.toLowerCase();
        return fl !== targetLower && !fl.startsWith(prefixLower);
    });
    setVaultExplicitFolders(kept, vaultId);
}

function getVaultNewNoteConfig(vaultId = activeVaultId) {
    const raw = settings.newNoteLocationByVault?.[vaultId];
    const mode = raw?.mode === 'current' || raw?.mode === 'folder' ? raw.mode : 'root';
    const folder = normalizeFolderPath(raw?.folder || '');
    return { mode, folder };
}

function setVaultNewNoteConfig(patch, vaultId = activeVaultId) {
    if (!vaultId) return;
    const prev = getVaultNewNoteConfig(vaultId);
    const mode = patch?.mode === 'root' || patch?.mode === 'current' || patch?.mode === 'folder'
        ? patch.mode
        : prev.mode;
    const folder = patch && Object.prototype.hasOwnProperty.call(patch, 'folder')
        ? normalizeFolderPath(patch.folder || '')
        : prev.folder;
    const nextMap = { ...(settings.newNoteLocationByVault || {}) };
    if (mode === 'root' && !folder) {
        delete nextMap[vaultId];
    } else {
        nextMap[vaultId] = { mode, folder };
    }
    saveSettingsPatch({ newNoteLocationByVault: nextMap });
}

function resolveDefaultNewNoteFolder(vaultId = activeVaultId) {
    const cfg = getVaultNewNoteConfig(vaultId);
    if (cfg.mode === 'current') {
        const active = getActiveNote();
        return active ? noteFolder(active.path) : '';
    }
    if (cfg.mode === 'folder') {
        return cfg.folder ? resolveExistingFolderCasing(cfg.folder) : '';
    }
    return '';
}

function syncNewNoteFolderControls() {
    if (!els.setNewNoteLocation) return;
    const cfg = getVaultNewNoteConfig(activeVaultId);
    const activeVault = vaults.find(v => v.id === activeVaultId);
    if (els.setNewNoteLocSub) {
        const vName = activeVault?.name || '当前库';
        els.setNewNoteLocSub.textContent = `控制当前 Vault（${vName}）新建笔记时的默认存放目录`;
    }
    els.setNewNoteLocation.value = cfg.mode;
    if (els.setNewNoteFolderRow) {
        els.setNewNoteFolderRow.hidden = cfg.mode !== 'folder';
    }
    if (els.setNewNoteFolder && document.activeElement !== els.setNewNoteFolder) {
        els.setNewNoteFolder.value = cfg.folder;
    }
    if (els.newNoteFolderOptions) {
        const folders = collectAllFolderPaths().sort((a, b) =>
            a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' })
        );
        els.newNoteFolderOptions.innerHTML = folders
            .map(f => `<option value="${escapeHtml(f)}"></option>`)
            .join('');
    }
}

function resolveExistingFolderCasing(rawFolderPath) {
    const clean = normalizeFolderPath(rawFolderPath);
    if (!clean) return '';
    const existingMap = new Map();
    for (const f of collectAllFolderPaths()) {
        existingMap.set(f.toLowerCase(), f);
    }
    const segments = clean.split('/');
    let acc = '';
    for (const seg of segments) {
        const candidate = acc ? `${acc}/${seg}` : seg;
        acc = existingMap.get(candidate.toLowerCase()) || candidate;
    }
    return acc;
}

function expandFolderPath(folderPath, { includeSelf = true } = {}) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    const segments = clean.split('/');
    const limit = includeSelf ? segments.length : segments.length - 1;
    let nextCollapsed = null;
    let acc = '';
    for (let i = 0; i < limit; i++) {
        acc = acc ? `${acc}/${segments[i]}` : segments[i];
        const key = `${activeVaultId}/${acc}`;
        if (settings.collapsedFolders?.[key]) {
            if (!nextCollapsed) nextCollapsed = { ...(settings.collapsedFolders || {}) };
            delete nextCollapsed[key];
        }
    }
    if (nextCollapsed) {
        saveSettingsPatch({ collapsedFolders: nextCollapsed });
    }
}

function expandFoldersForPath(notePath) {
    expandFolderPath(noteFolder(notePath), { includeSelf: true });
}

async function disambiguateExistingOwnerInVault(existingOwnerPath, excludeNoteIds = new Set()) {
    const now = Date.now();
    const patches = [];
    let updatedCount = 0;
    let activeContentChanged = false;

    for (const other of vaultNotes) {
        if (excludeNoteIds.has(other.id)) continue;
        const rewritten = disambiguateWikilinksForNote(other.content, existingOwnerPath);
        if (!rewritten.changed) continue;
        other.content = rewritten.content;
        other.contentHash = await sha256Hex(other.content);
        other.updatedAt = now;
        other.dirty = true;
        patches.push({
            id: other.id,
            patch: {
                content: other.content,
                contentHash: other.contentHash,
                updatedAt: now,
                dirty: true,
            },
        });
        updatedCount++;
        if (other.id === activeNoteId) activeContentChanged = true;
    }

    if (patches.length) {
        const savedNotes = await db.patchNotes(patches);
        const savedById = new Map(savedNotes.map(n => [n.id, n]));
        for (const item of vaultNotes) {
            const s = savedById.get(item.id);
            if (s) Object.assign(item, s);
        }
        if (activeContentChanged && editor) {
            const active = getActiveNote();
            if (active) {
                editor.setValue(active.content, { preserveSelection: true, resetHistory: false });
                updateNoteMetaStat(active.content);
            }
        }
    }

    return {
        updatedCount,
        existingFull: notePathWithoutExt(existingOwnerPath),
        base: noteDisplayName(existingOwnerPath),
    };
}

async function createNote(rawName = '', initialContent = null, { announceCreate = false, folder = null } = {}) {
    await flushPendingSave();
    const isUntitled = !String(rawName || '').trim();
    const rawTrimmed = String(rawName || '').trim() || `未命名笔记`;
    let baseName = rawTrimmed;
    if (rawTrimmed.includes('/')) {
        const normalized = normalizeNotePath(rawTrimmed);
        const f = noteFolder(normalized);
        const base = noteDisplayName(normalized);
        baseName = f ? `${resolveExistingFolderCasing(f)}/${base}` : base;
    } else {
        const targetFolder = folder !== null
            ? normalizeFolderPath(folder)
            : resolveDefaultNewNoteFolder();
        if (targetFolder) {
            baseName = `${resolveExistingFolderCasing(targetFolder)}/${rawTrimmed}`;
        }
    }
    const path = makeUniquePath(baseName);
    const title = noteDisplayName(path);
    const titleLower = title.toLowerCase();
    const priorSameBase = vaultNotes.filter(n => noteDisplayName(n.path).toLowerCase() === titleLower);

    const content = initialContent !== null ? initialContent : '';
    const now = Date.now();
    const note = {
        id: uid(),
        vaultId: activeVaultId,
        path,
        content,
        contentHash: await sha256Hex(content),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        remoteVersion: 0,
        baseContent: null,
        basePath: null,
        baseDeletedAt: null,
        dirty: true,
    };

    await db.putNote(note);
    vaultNotes.push(note);

    let disambig = null;
    if (priorSameBase.length === 1) {
        disambig = await disambiguateExistingOwnerInVault(priorSameBase[0].path, new Set([note.id]));
    }

    linkIndex = buildLinkIndex(vaultNotes);
    expandFoldersForPath(path);
    sync?.markDirty();

    await selectNote(note.id, { recordHistory: true, focusEditor: !isUntitled });
    if (els.workspace.getAttribute('data-mode') === 'preview') {
        setViewMode('live');
    }
    if (isUntitled) {
        if (settings.showInlineTitle !== false && els.inlineTitle) {
            els.editorWrap.scrollTop = 0;
            autoSizeInlineTitle();
            els.inlineTitle.focus();
            els.inlineTitle.select();
        } else if (els.noteTitleInput) {
            els.noteTitleInput.focus();
            els.noteTitleInput.select();
        }
    } else {
        editor?.focus(true);
    }

    if (disambig && disambig.updatedCount > 0) {
        showToast(
            `同名冲突：已将 ${disambig.updatedCount} 篇笔记中的 [[${disambig.base}]] 更新为 [[${disambig.existingFull}|${disambig.base}]]`,
            'info',
            4200
        );
    } else if (announceCreate) {
        showToast(`已创建笔记「${title}」`);
    }
    return note;
}

async function openOrCreateByTarget(target) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return;
    const resolved = resolveWikilink(cleanTarget, vaultNotes);
    if (resolved) {
        await selectNote(resolved.id, { recordHistory: true });
        return;
    }
    const check = validatePathInput(cleanTarget, { allowEmpty: false, kind: '笔记路径', isNotePath: true });
    if (!check.ok) {
        showToast(check.message, 'warn');
        return;
    }
    await createNote(check.value, null, { announceCreate: true });
}

async function renameNoteById(noteId, rawInput, { isFullPath = false, isMove = false } = {}) {
    const initialNote = vaultNotes.find(n => n.id === noteId);
    if (!initialNote) return false;

    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
        if (initialNote.id === activeNoteId) renderTitleBar(initialNote);
        return false;
    }

    const folder = noteFolder(initialNote.path);
    const candidate = isFullPath
        ? trimmed
        : (folder ? `${folder}/${trimmed}` : trimmed);
    const normalizedCandidate = normalizeNotePath(candidate);
    const candFolder = noteFolder(normalizedCandidate);
    const nextPath = candFolder
        ? normalizeNotePath(`${resolveExistingFolderCasing(candFolder)}/${noteDisplayName(normalizedCandidate)}`)
        : normalizedCandidate;

    if (nextPath === initialNote.path) {
        if (initialNote.id === activeNoteId) renderTitleBar(initialNote);
        return false;
    }

    const collision = vaultNotes.find(
        n => n.id !== initialNote.id && n.path.toLowerCase() === nextPath.toLowerCase()
    );
    if (collision) {
        showToast(`已存在同名笔记「${notePathWithoutExt(nextPath)}」`, 'warn');
        if (initialNote.id === activeNoteId) renderTitleBar(initialNote);
        return false;
    }

    await flushPendingSave({ includeTitle: false });
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return false;

    const oldPath = note.path;
    const oldFolder = noteFolder(oldPath);
    const nextFolder = noteFolder(nextPath);
    const oldBaseLower = noteDisplayName(oldPath).toLowerCase();
    const newBaseLower = noteDisplayName(nextPath).toLowerCase();

    const oldOtherSameBase = vaultNotes.filter(
        n => n.id !== note.id && noteDisplayName(n.path).toLowerCase() === oldBaseLower
    );
    const newOtherSameBase = vaultNotes.filter(
        n => n.id !== note.id && noteDisplayName(n.path).toLowerCase() === newBaseLower
    );
    const oldWasUnique = oldOtherSameBase.length === 0;
    const newIsUnique = newOtherSameBase.length === 0;
    const disambiguateOwnerPath = (oldBaseLower !== newBaseLower && newOtherSameBase.length === 1)
        ? newOtherSameBase[0].path
        : '';

    const now = Date.now();
    note.path = nextPath;
    note.updatedAt = now;
    note.dirty = true;

    const patchMap = new Map();
    const mergePatch = (id, partial) => {
        patchMap.set(id, { ...(patchMap.get(id) || {}), ...partial });
    };
    mergePatch(note.id, { path: nextPath, updatedAt: now, dirty: true });

    let updatedLinksCount = 0;
    let disambiguatedCount = 0;
    let activeContentChanged = false;

    // 1. Disambiguate any previously-unique owner if new basename collides
    // 2. Rewrite links pointing to the renamed/moved note using global-shortest-name rules
    for (const other of vaultNotes) {
        let content = other.content;
        let disambigChanged = false;
        let renameChanged = false;

        if (disambiguateOwnerPath) {
            const d = disambiguateWikilinksForNote(content, disambiguateOwnerPath);
            if (d.changed) {
                content = d.content;
                disambigChanged = true;
            }
        }
        const rewritten = rewriteWikilinksOnRename(content, oldPath, nextPath, {
            oldWasUnique,
            newIsUnique,
        });
        if (rewritten.changed) {
            content = rewritten.content;
            renameChanged = true;
        }

        if (disambigChanged || renameChanged) {
            other.content = content;
            other.contentHash = await sha256Hex(other.content);
            other.updatedAt = now;
            other.dirty = true;
            mergePatch(other.id, {
                content: other.content,
                contentHash: other.contentHash,
                updatedAt: now,
                dirty: true,
            });
            if (renameChanged) updatedLinksCount++;
            if (disambigChanged) disambiguatedCount++;
            if (other.id === activeNoteId) activeContentChanged = true;
        }
    }

    const notePatches = [...patchMap.entries()].map(([id, patch]) => ({ id, patch }));
    const savedNotes = await db.patchNotes(notePatches);
    const savedById = new Map(savedNotes.map(n => [n.id, n]));
    for (const item of vaultNotes) {
        const s = savedById.get(item.id);
        if (s) Object.assign(item, s);
    }
    if (oldFolder && oldFolder !== nextFolder) {
        addExplicitFolder(oldFolder);
    }
    expandFoldersForPath(nextPath);
    linkIndex = buildLinkIndex(vaultNotes);
    sync?.markDirty();

    const activeNote = getActiveNote();
    renderSidebarTree();
    if (activeNote) {
        if (note.id === activeNoteId) renderTitleBar(note);
        if (activeContentChanged && editor) {
            editor.setValue(activeNote.content, { preserveSelection: true, resetHistory: false });
            updateNoteMetaStat(activeNote.content);
        } else {
            editor?.refreshRendered();
        }
        renderPreview();
        renderLinksDock();
    }

    if (disambiguatedCount > 0) {
        const ownerFull = notePathWithoutExt(disambiguateOwnerPath);
        const base = noteDisplayName(nextPath);
        const extra = updatedLinksCount > 0 ? `，并同步更新 ${updatedLinksCount} 篇关联双链` : '';
        showToast(`同名冲突：已将 ${disambiguatedCount} 篇笔记中的 [[${base}]] 更新为 [[${ownerFull}|${base}]]${extra}`, 'info', 4200);
    } else if (isMove) {
        const destLabel = nextFolder ? `「${nextFolder}」` : '根目录';
        if (updatedLinksCount > 0) {
            showToast(`已移动至${destLabel}并更新 ${updatedLinksCount} 篇笔记中的双链`);
        } else {
            showToast(`已移动「${noteDisplayName(nextPath)}」至${destLabel}`);
        }
    } else if (updatedLinksCount > 0) {
        showToast(`已重命名并自动更新 ${updatedLinksCount} 篇笔记中的双链`);
    } else if (isFullPath) {
        showToast(`已重命名为「${noteDisplayName(nextPath)}」`);
    }
    return true;
}

async function renameActiveNote(rawInput) {
    const note = getActiveNote();
    if (!note) return;
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
        renderTitleBar(note);
        return;
    }
    const check = validateNoteFileName(trimmed);
    if (!check.ok) {
        showToast(check.message, 'warn');
        renderTitleBar(note);
        return;
    }
    if (check.name === noteDisplayName(note.path)) {
        renderTitleBar(note);
        return;
    }
    const folder = noteFolder(note.path);
    const nextPath = folder ? `${folder}/${check.name}` : check.name;
    await renameNoteById(note.id, nextPath, { isFullPath: true });
}

async function promptRenameNote(noteId) {
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const currentName = noteDisplayName(note.path);
    const next = await askPrompt({
        title: '重命名笔记',
        desc: `输入新的文件名（不能包含 ${INVALID_FILENAME_HINT}），关联双链会自动更新。`,
        value: currentName,
        placeholder: '例如：想法收件箱',
        okText: '保存',
        selectStart: 0,
        selectEnd: currentName.length,
    });
    if (next === null) return;
    const check = validateNoteFileName(next);
    if (!check.ok) {
        showToast(check.message, 'warn');
        return;
    }
    const folder = noteFolder(note.path);
    const nextPath = folder ? `${folder}/${check.name}` : check.name;
    await renameNoteById(noteId, nextPath, { isFullPath: true });
}

async function promptMoveNote(noteId) {
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const currentFolder = noteFolder(note.path);
    const next = await askPrompt({
        title: `移动「${noteDisplayName(note.path)}」到文件夹`,
        desc: '输入目标目录路径（支持多级目录如 工作/2026，留空则移动到根目录）。',
        value: currentFolder,
        placeholder: '留空表示根目录，或输入：工作/项目',
        okText: '移动',
    });
    if (next === null) return;
    const check = validatePathInput(next, { allowEmpty: true, kind: '文件夹路径' });
    if (!check.ok) {
        showToast(check.message, 'warn');
        return;
    }
    await moveNoteToFolder(noteId, check.value);
}

async function duplicateNoteById(noteId) {
    await flushPendingSave();
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const path = makeUniquePath(`${notePathWithoutExt(note.path)} 副本`);
    const baseLower = noteDisplayName(path).toLowerCase();
    const priorSameBase = vaultNotes.filter(n => noteDisplayName(n.path).toLowerCase() === baseLower);
    const now = Date.now();
    const copy = {
        id: uid(),
        vaultId: activeVaultId,
        path,
        content: note.content,
        contentHash: await sha256Hex(note.content),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        remoteVersion: 0,
        baseContent: null,
        basePath: null,
        baseDeletedAt: null,
        dirty: true,
    };
    await db.putNote(copy);
    vaultNotes.push(copy);
    let disambig = null;
    if (priorSameBase.length === 1) {
        disambig = await disambiguateExistingOwnerInVault(priorSameBase[0].path, new Set([copy.id]));
    }
    linkIndex = buildLinkIndex(vaultNotes);
    expandFoldersForPath(path);
    sync?.markDirty();
    await selectNote(copy.id, { recordHistory: true });
    if (disambig && disambig.updatedCount > 0) {
        showToast(
            `已创建副本；同名冲突已自动更新 ${disambig.updatedCount} 篇笔记中的 [[${disambig.base}]]`,
            'info',
            4000
        );
    } else {
        showToast(`已创建副本「${noteDisplayName(copy.path)}」`);
    }
}

async function copyNoteWikilink(noteId) {
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const snippet = `[[${formatWikilinkForNote(note, vaultNotes)}]]`;
    try {
        await navigator.clipboard.writeText(snippet);
        showToast(`已复制双链 ${snippet}`);
    } catch {
        showToast('复制失败，请检查剪贴板权限', 'error');
    }
}

async function exportNoteMarkdown(noteId) {
    await flushPendingSave();
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const filename = `${noteDisplayName(note.path)}.md`;
    const blob = new Blob([note.content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出「${filename}」`);
}

async function deleteNoteById(noteId, { anchor = null } = {}) {
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return;
    const ok = await askConfirm({
        title: `删除「${noteDisplayName(note.path)}」？`,
        desc: '笔记将从当前 Vault 中删除（同步后其他设备也会移除）。',
        okText: '删除笔记',
        danger: true,
        anchor,
    });
    if (!ok) return;

    await flushPendingSave();
    const target = vaultNotes.find(n => n.id === noteId);
    if (!target) return;
    const deletingActive = target.id === activeNoteId;
    const deletedFromFolder = noteFolder(target.path);
    const now = Date.now();
    await revisions.saveSnapshot(target, { reason: 'delete', timestamp: now });
    target.deletedAt = now;
    target.updatedAt = now;
    target.dirty = true;
    await db.patchNote(target.id, { deletedAt: now, updatedAt: now, dirty: true });

    vaultNotes = vaultNotes.filter(n => n.id !== target.id);
    deletedVaultCount++;
    updateTrashBadge();
    if (deletedFromFolder) addExplicitFolder(deletedFromFolder);
    pendingConflictMap.delete(target.id);
    linkIndex = buildLinkIndex(vaultNotes);
    sync?.markDirty();

    if (deletingActive) {
        const next = [...vaultNotes].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        activeNoteId = next ? next.id : '';
        settings.activeNoteByVault = { ...settings.activeNoteByVault, [activeVaultId]: activeNoteId };
        writeSettings(settings);
        renderSidebarTree();
        renderActiveNote();
    } else {
        renderSidebarTree();
        editor?.refreshRendered();
        renderPreview();
        renderLinksDock();
    }
    updateNavButtons();
    showToast('笔记已删除');
}

async function deleteActiveNote({ anchor = null } = {}) {
    if (!activeNoteId) return;
    await deleteNoteById(activeNoteId, { anchor });
}

function getNotesInFolder(folderPath) {
    const prefix = `${folderPath}/`;
    return vaultNotes.filter(n => {
        const f = noteFolder(n.path);
        return f === folderPath || f.startsWith(prefix);
    });
}

function collectAllFolderPaths() {
    const map = new Map();
    const addAncestors = (folderPath) => {
        const clean = normalizeFolderPath(folderPath);
        if (!clean) return;
        const parts = clean.split('/');
        let acc = '';
        for (const part of parts) {
            acc = acc ? `${acc}/${part}` : part;
            const key = acc.toLowerCase();
            if (!map.has(key)) map.set(key, acc);
        }
    };
    for (const n of vaultNotes) {
        addAncestors(noteFolder(n.path));
    }
    for (const f of getVaultExplicitFolders(activeVaultId)) {
        addAncestors(f);
    }
    return [...map.values()];
}

function getSubfoldersInFolder(folderPath) {
    const prefixLower = `${folderPath.toLowerCase()}/`;
    return collectAllFolderPaths().filter(f => f.toLowerCase().startsWith(prefixLower));
}

function setAllFoldersCollapsed(collapsed) {
    const folders = collectAllFolderPaths();
    if (!folders.length) return;
    const next = { ...(settings.collapsedFolders || {}) };
    for (const folder of folders) {
        const key = `${activeVaultId}/${folder}`;
        if (collapsed) next[key] = true;
        else delete next[key];
    }
    saveSettingsPatch({ collapsedFolders: next });
    renderSidebarTree();
}

function setSubtreeCollapsed(folderPath, collapsed) {
    const targets = [folderPath, ...getSubfoldersInFolder(folderPath)];
    const next = { ...(settings.collapsedFolders || {}) };
    for (const folder of targets) {
        const key = `${activeVaultId}/${folder}`;
        if (collapsed) next[key] = true;
        else delete next[key];
    }
    saveSettingsPatch({ collapsedFolders: next });
    renderSidebarTree();
}

function revealFolderInSidebar(folderPath) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    if (filterQuery) {
        filterQuery = '';
        els.sidebarFilter.value = '';
        els.btnFilterClear.hidden = true;
    }
    if (isMobileLayout()) toggleSidebar(true);
    else if (!settings.sidebarOpen) toggleSidebar(true);
    expandFolderPath(clean, { includeSelf: true });
    renderSidebarTree();
    requestAnimationFrame(() => {
        const row = [...els.fileTree.querySelectorAll('[data-folder-path]')]
            .find(el => el.dataset.folderPath === clean);
        if (!row) return;
        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        row.classList.remove('is-revealed');
        void row.offsetWidth;
        row.classList.add('is-revealed');
        setTimeout(() => row.classList.remove('is-revealed'), 1100);
    });
}

async function promptCreateFolder(parentFolder = '') {
    const cleanParent = normalizeFolderPath(parentFolder);
    const rawInput = await askPrompt({
        title: cleanParent ? '新建子文件夹' : '新建文件夹',
        desc: cleanParent
            ? `将在「${cleanParent}」下创建目录，支持使用「/」一次创建多级子目录。`
            : '支持使用「/」一次创建多级目录（例如：工作/项目/2026）。',
        value: '',
        placeholder: cleanParent ? '例如：子目录 或 2026/Q1' : '例如：工作/项目',
        okText: '创建',
    });
    if (rawInput === null) return '';
    const check = validatePathInput(rawInput, { allowEmpty: false, kind: '文件夹路径' });
    if (!check.ok) {
        showToast(check.message, 'warn');
        return '';
    }
    const rel = normalizeFolderPath(check.value);
    if (!rel) {
        showToast('请输入有效的文件夹名称', 'warn');
        return '';
    }
    const candidate = cleanParent ? `${cleanParent}/${rel}` : rel;
    const fullPath = resolveExistingFolderCasing(candidate);
    const existingLower = new Set(collectAllFolderPaths().map(f => f.toLowerCase()));
    if (existingLower.has(fullPath.toLowerCase())) {
        revealFolderInSidebar(fullPath);
        showToast(`文件夹「${fullPath}」已存在`);
        return fullPath;
    }
    addExplicitFolder(fullPath);
    expandFolderPath(fullPath, { includeSelf: true });
    renderSidebarTree();
    revealFolderInSidebar(fullPath);
    showToast(`已创建文件夹「${fullPath}」`);
    return fullPath;
}

async function moveNoteToFolder(noteId, targetFolderPath = '') {
    const note = vaultNotes.find(n => n.id === noteId);
    if (!note) return false;
    const cleanTarget = normalizeFolderPath(targetFolderPath);
    const currentFolder = noteFolder(note.path);
    if (currentFolder === cleanTarget) return false;
    const baseName = noteDisplayName(note.path);
    const nextPath = cleanTarget ? `${cleanTarget}/${baseName}` : baseName;
    return renameNoteById(noteId, nextPath, { isFullPath: true, isMove: true });
}

async function renameOrMoveFolder(oldFolderPath, rawNextFolder, { toastPrefix = '已重命名文件夹' } = {}) {
    const cleanOld = normalizeFolderPath(oldFolderPath);
    if (!cleanOld) return false;
    const nextFolder = normalizeFolderPath(rawNextFolder);
    if (!nextFolder) {
        showToast('文件夹名称无效', 'warn');
        return false;
    }
    if (nextFolder === cleanOld) return false;

    const oldLower = cleanOld.toLowerCase();
    const nextLower = nextFolder.toLowerCase();
    if (nextLower.startsWith(`${oldLower}/`)) {
        showToast('不能将文件夹移动到自身或其子目录中', 'warn');
        return false;
    }

    await flushPendingSave();
    const currentTargets = getNotesInFolder(cleanOld);
    const targetIds = new Set(currentTargets.map(n => n.id));
    const existingLower = new Set(
        vaultNotes
            .filter(n => !targetIds.has(n.id))
            .map(n => n.path.toLowerCase())
    );

    const moves = [];
    for (const note of currentTargets) {
        const rel = note.path.slice(cleanOld.length + 1);
        const nextPath = normalizeNotePath(`${nextFolder}/${rel}`);
        const nextPathLower = nextPath.toLowerCase();
        if (existingLower.has(nextPathLower)) {
            showToast(`目标目录已存在同名笔记「${notePathWithoutExt(nextPath)}」`, 'warn');
            return false;
        }
        existingLower.add(nextPathLower);
        moves.push({ note, oldPath: note.path, nextPath });
    }

    let updatedLinksCount = 0;
    let activeContentChanged = false;

    if (moves.length) {
        const now = Date.now();
        const patchMap = new Map();
        const mergePatch = (id, partial) => {
            patchMap.set(id, { ...(patchMap.get(id) || {}), ...partial });
        };

        for (const { note, nextPath } of moves) {
            note.path = nextPath;
            note.updatedAt = now;
            note.dirty = true;
            mergePatch(note.id, { path: nextPath, updatedAt: now, dirty: true });
        }

        const baseCountMap = new Map();
        for (const n of vaultNotes) {
            const bl = noteDisplayName(n.path).toLowerCase();
            baseCountMap.set(bl, (baseCountMap.get(bl) || 0) + 1);
        }

        for (const other of vaultNotes) {
            let content = other.content;
            let changed = false;
            for (const { oldPath, nextPath } of moves) {
                const isUnique = (baseCountMap.get(noteDisplayName(oldPath).toLowerCase()) || 0) === 1;
                const rewritten = rewriteWikilinksOnRename(content, oldPath, nextPath, {
                    oldWasUnique: isUnique,
                    newIsUnique: isUnique,
                });
                if (rewritten.changed) {
                    content = rewritten.content;
                    changed = true;
                }
            }
            if (changed) {
                other.content = content;
                other.contentHash = await sha256Hex(content);
                other.updatedAt = now;
                other.dirty = true;
                mergePatch(other.id, {
                    content: other.content,
                    contentHash: other.contentHash,
                    updatedAt: now,
                    dirty: true,
                });
                updatedLinksCount++;
                if (other.id === activeNoteId) activeContentChanged = true;
            }
        }

        const notePatches = [...patchMap.entries()].map(([id, patch]) => ({ id, patch }));
        const savedNotes = await db.patchNotes(notePatches);
        const savedById = new Map(savedNotes.map(n => [n.id, n]));
        for (const item of vaultNotes) {
            const s = savedById.get(item.id);
            if (s) Object.assign(item, s);
        }
    }

    // Update explicit folders: rename old subtree, preserve old parent, ensure new path + ancestors
    const oldParent = noteFolder(cleanOld);
    const oldPrefixLower = `${oldLower}/`;
    const nextExplicit = [];
    for (const f of getVaultExplicitFolders(activeVaultId)) {
        const fl = f.toLowerCase();
        if (fl === oldLower) {
            nextExplicit.push(nextFolder);
        } else if (fl.startsWith(oldPrefixLower)) {
            nextExplicit.push(`${nextFolder}${f.slice(cleanOld.length)}`);
        } else {
            nextExplicit.push(f);
        }
    }
    if (oldParent && oldParent.toLowerCase() !== nextLower) {
        let acc = '';
        for (const seg of oldParent.split('/')) {
            acc = acc ? `${acc}/${seg}` : seg;
            nextExplicit.push(acc);
        }
    }
    let nextAcc = '';
    for (const seg of nextFolder.split('/')) {
        nextAcc = nextAcc ? `${nextAcc}/${seg}` : seg;
        nextExplicit.push(nextAcc);
    }
    setVaultExplicitFolders(nextExplicit);

    // Update collapsed states
    const oldPrefixKey = `${activeVaultId}/${cleanOld}`;
    const nextCollapsed = { ...(settings.collapsedFolders || {}) };
    let collapsedChanged = false;
    for (const key of Object.keys(nextCollapsed)) {
        if (key === oldPrefixKey || key.startsWith(`${oldPrefixKey}/`)) {
            const suffix = key.slice(oldPrefixKey.length);
            delete nextCollapsed[key];
            nextCollapsed[`${activeVaultId}/${nextFolder}${suffix}`] = true;
            collapsedChanged = true;
        }
    }
    if (collapsedChanged) {
        saveSettingsPatch({ collapsedFolders: nextCollapsed });
    }
    const curNewNoteCfg = getVaultNewNoteConfig(activeVaultId);
    if (curNewNoteCfg.folder) {
        const cfgLower = curNewNoteCfg.folder.toLowerCase();
        if (cfgLower === oldLower) {
            setVaultNewNoteConfig({ folder: nextFolder }, activeVaultId);
        } else if (cfgLower.startsWith(oldPrefixLower)) {
            setVaultNewNoteConfig({ folder: `${nextFolder}${curNewNoteCfg.folder.slice(cleanOld.length)}` }, activeVaultId);
        }
    }
    expandFolderPath(nextFolder, { includeSelf: false });

    if (moves.length) {
        linkIndex = buildLinkIndex(vaultNotes);
        sync?.markDirty();
    }

    const activeNote = getActiveNote();
    renderSidebarTree();
    if (activeNote) {
        renderTitleBar(activeNote);
        if (activeContentChanged && editor) {
            editor.setValue(activeNote.content, { preserveSelection: true, resetHistory: false });
            updateNoteMetaStat(activeNote.content);
        } else {
            editor?.refreshRendered();
        }
        renderPreview();
        renderLinksDock();
    }

    if (updatedLinksCount > 0) {
        showToast(`${toastPrefix}并更新 ${updatedLinksCount} 篇笔记中的双链`);
    } else {
        showToast(`${toastPrefix}至「${nextFolder}」`);
    }
    return true;
}

async function promptRenameFolder(oldFolderPath) {
    const targets = getNotesInFolder(oldFolderPath);
    const subfolders = getSubfoldersInFolder(oldFolderPath);
    const lastSlash = oldFolderPath.lastIndexOf('/');
    let desc = '输入新名称；包含「/」可移动到任意多级目录（如 工作/项目/2026）。';
    if (targets.length > 0) {
        desc = `将同步更新该目录下 ${targets.length} 篇笔记的路径与相关双链；包含「/」可移动目录位置。`;
    } else if (subfolders.length > 0) {
        desc = `将同步移动其下 ${subfolders.length} 个子目录；包含「/」可更改层级位置。`;
    }
    const rawNext = await askPrompt({
        title: '重命名 / 移动文件夹',
        desc,
        value: oldFolderPath,
        placeholder: '例如：工作/项目',
        okText: '保存',
        selectStart: lastSlash >= 0 ? lastSlash + 1 : 0,
        selectEnd: oldFolderPath.length,
    });
    if (rawNext === null) return;
    const check = validatePathInput(rawNext, { allowEmpty: false, kind: '文件夹路径' });
    if (!check.ok) {
        showToast(check.message, 'warn');
        return;
    }
    await renameOrMoveFolder(oldFolderPath, check.value, { toastPrefix: '文件夹已更新' });
}

async function deleteFolder(folderPath, { anchor = null } = {}) {
    const clean = normalizeFolderPath(folderPath);
    if (!clean) return;
    const targets = getNotesInFolder(clean);
    const subfolders = getSubfoldersInFolder(clean);
    const folderName = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean;

    if (targets.length > 0 || subfolders.length > 0) {
        const descParts = [];
        if (subfolders.length > 0) descParts.push(`${subfolders.length} 个子文件夹`);
        if (targets.length > 0) descParts.push(`${targets.length} 篇笔记`);
        const ok = await askConfirm({
            title: `删除文件夹「${folderName}」？`,
            desc: `将删除该文件夹及其下共 ${descParts.join('和 ')}${targets.length > 0 ? '（同步后其他设备也会移除）' : ''}。`,
            okText: '删除文件夹',
            danger: true,
            anchor,
        });
        if (!ok) return;
    }

    await flushPendingSave();
    const currentTargets = getNotesInFolder(clean);
    const targetIds = new Set(currentTargets.map(n => n.id));
    const deletingActive = targetIds.has(activeNoteId);

    if (currentTargets.length > 0) {
        const now = Date.now();
        for (const n of currentTargets) {
            await revisions.saveSnapshot(n, { reason: 'delete', timestamp: now });
        }
        const patches = currentTargets.map(n => ({
            id: n.id,
            patch: { deletedAt: now, updatedAt: now, dirty: true },
        }));
        await db.patchNotes(patches);

        vaultNotes = vaultNotes.filter(n => !targetIds.has(n.id));
        deletedVaultCount += currentTargets.length;
        updateTrashBadge();
        for (const id of targetIds) pendingConflictMap.delete(id);
    }

    const parentFolder = noteFolder(clean);
    removeExplicitFolderTree(clean);
    if (parentFolder) addExplicitFolder(parentFolder);

    const prefixKey = `${activeVaultId}/${clean}`;
    const nextCollapsed = { ...(settings.collapsedFolders || {}) };
    let collapsedChanged = false;
    for (const key of Object.keys(nextCollapsed)) {
        if (key === prefixKey || key.startsWith(`${prefixKey}/`)) {
            delete nextCollapsed[key];
            collapsedChanged = true;
        }
    }
    if (collapsedChanged) saveSettingsPatch({ collapsedFolders: nextCollapsed });

    if (currentTargets.length > 0) {
        linkIndex = buildLinkIndex(vaultNotes);
        sync?.markDirty();
    }

    if (deletingActive) {
        const next = [...vaultNotes].sort((a, b) => b.updatedAt - a.updatedAt)[0];
        activeNoteId = next ? next.id : '';
        settings.activeNoteByVault = { ...settings.activeNoteByVault, [activeVaultId]: activeNoteId };
        writeSettings(settings);
        renderSidebarTree();
        renderActiveNote();
    } else {
        renderSidebarTree();
        editor?.refreshRendered();
        renderPreview();
        renderLinksDock();
    }
    updateNavButtons();
    if (currentTargets.length > 0) {
        showToast(`已删除文件夹及 ${currentTargets.length} 篇笔记`);
    } else {
        showToast(`已删除文件夹「${folderName}」`);
    }
}

/* ---------- Auto-save & Rendering ---------- */

async function persistEditorContentNow() {
    const note = getActiveNote();
    if (!note || !editor) return;
    const nextContent = editor.getValue();
    if (nextContent === note.content) return;

    const now = Date.now();
    const prevSnapshot = { ...note };
    try {
        await revisions.beforeContentChange(prevSnapshot, nextContent, { now });
    } catch { /* snapshot failure must never block saving */ }

    const nextHash = await sha256Hex(nextContent);
    note.content = nextContent;
    note.contentHash = nextHash;
    note.updatedAt = now;
    note.dirty = true;
    const saved = await db.patchNote(note.id, {
        content: nextContent,
        contentHash: nextHash,
        updatedAt: now,
        dirty: true,
    });
    if (saved) Object.assign(note, saved);

    try {
        await revisions.afterContentChange(note, { now });
    } catch { /* ignore */ }

    linkIndex = buildLinkIndex(vaultNotes);
    renderLinksDock();
    renderSidebarTree();
    sync?.markDirty();
}

async function flushPendingSave({ includeTitle = true } = {}) {
    if (includeTitle) {
        if (titleDraftDirty) {
            await commitPendingTitleRename();
        }
        if (pendingTitleRenamePromise) {
            await pendingTitleRenamePromise;
        }
    }
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
        await persistEditorContentNow();
    }
}

function autoSizeInlineTitle() {
    const el = els.inlineTitle;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
        el.style.height = `${el.scrollHeight}px`;
    }
}

function commitPendingTitleRename(rawOverride) {
    if (!titleDraftDirty) return pendingTitleRenamePromise || Promise.resolve();
    const raw = rawOverride !== undefined
        ? rawOverride
        : (document.activeElement === els.noteTitleInput
            ? els.noteTitleInput.value
            : (els.inlineTitle ? els.inlineTitle.value : els.noteTitleInput.value));
    titleDraftDirty = false;
    const p = renameActiveNote(raw).finally(() => {
        if (pendingTitleRenamePromise === p) pendingTitleRenamePromise = null;
    });
    pendingTitleRenamePromise = p;
    return p;
}

function scheduleEditorSave() {
    const note = getActiveNote();
    if (!note || !editor) return;

    const currentText = editor.getValue();
    if (els.workspace.getAttribute('data-mode') === 'preview') {
        renderPreview(currentText);
    }
    updateNoteMetaStat(currentText);

    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        persistEditorContentNow();
    }, 320);
}

function renderTitleBar(note) {
    titleDraftDirty = false;
    if (!note) {
        els.notePathBar.hidden = true;
        if (els.inlineTitle) els.inlineTitle.value = '';
        if (els.previewInlineTitle) els.previewInlineTitle.textContent = '';
        document.title = 'mini-ob';
        return;
    }
    els.notePathBar.hidden = false;
    const folder = noteFolder(note.path);
    if (folder) {
        const segments = folder.split('/');
        let acc = '';
        els.noteFolderCrumb.innerHTML = segments.map(seg => {
            acc = acc ? `${acc}/${seg}` : seg;
            return `<button type="button" class="crumb-seg" data-crumb-folder="${escapeHtml(acc)}" title="在文件树中定位「${escapeHtml(acc)}」">${escapeHtml(seg)}</button><span class="crumb-sep" aria-hidden="true">/</span>`;
        }).join('');
        els.noteFolderCrumb.hidden = false;
    } else {
        els.noteFolderCrumb.innerHTML = '';
        els.noteFolderCrumb.hidden = true;
    }
    const displayName = noteDisplayName(note.path);
    els.noteTitleInput.value = displayName;
    els.noteTitleInput.title = `${note.path}（点击修改文件名，不支持 ${INVALID_FILENAME_HINT}）`;
    if (els.inlineTitle) {
        els.inlineTitle.value = displayName;
        autoSizeInlineTitle();
    }
    if (els.previewInlineTitle) {
        els.previewInlineTitle.textContent = displayName;
    }
    document.title = `${displayName} — mini-ob`;
}

function updateNoteMetaStat(text) {
    const str = String(text || '');
    const chars = str.replace(/\s+/g, '').length;
    const lines = str ? str.split('\n').length : 0;
    els.noteMetaStat.textContent = `${chars} 字 · ${lines} 行`;
}

function renderConflictBanner() {
    const info = pendingConflictMap.get(activeNoteId);
    if (!info) {
        els.conflictBanner.hidden = true;
        return;
    }
    els.conflictBannerMsg.textContent = `检测到离线重叠编辑冲突：当前已保留远端版本，你的本地更改已另存为「${noteDisplayName(info.conflictPath)}」`;
    els.conflictBanner.hidden = false;
}

function renderActiveNote({ preserveEditorIfUnchanged = false, prevActiveContent = undefined } = {}) {
    const note = getActiveNote();
    const hasNote = Boolean(note);
    const isReading = settings.viewMode === 'preview';

    els.emptyState.hidden = hasNote;
    els.workspace.hidden = !hasNote;
    els.btnToggleRead.hidden = !hasNote;
    els.btnInsertImage.hidden = !hasNote || isReading;
    els.btnNoteHistory.hidden = !hasNote;
    els.btnDeleteNote.hidden = !hasNote;
    els.btnToggleLinks.hidden = !hasNote;
    els.linksDock.hidden = !hasNote;

    if (!note) {
        renderTitleBar(null);
        els.conflictBanner.hidden = true;
        if (isMobileLayout()) closeMobileDrawers();
        return;
    }

    const isEditingTitle = preserveEditorIfUnchanged
        && titleDraftDirty
        && (document.activeElement === els.inlineTitle || document.activeElement === els.noteTitleInput);
    if (!isEditingTitle) {
        renderTitleBar(note);
    }
    renderConflictBanner();

    const persistedUnchanged = preserveEditorIfUnchanged
        && prevActiveContent !== undefined
        && prevActiveContent === note.content;
    if (editor && !persistedUnchanged && (!preserveEditorIfUnchanged || editor.getValue() !== note.content)) {
        editor.setValue(note.content, {
            preserveSelection: preserveEditorIfUnchanged,
            resetHistory: !preserveEditorIfUnchanged,
        });
    } else if (editor && !persistedUnchanged) {
        editor.refreshRendered();
    }

    updateNoteMetaStat(note.content);
    if (isReading) {
        renderPreview(note.content);
    }
    renderLinksDock();
}

function renderPreview(contentOverride) {
    const note = getActiveNote();
    if (!note) return;
    const text = contentOverride !== undefined ? contentOverride : note.content;
    els.previewBody.innerHTML = renderMarkdown(text, {
        vaultNotes,
        getCachedImageUrl: (id) => images.getCachedUrl(id),
    });
    images.hydrateContainer(els.previewBody);
}

function renderLinksDock() {
    const note = getActiveNote();
    if (!note) return;
    const backlinks = linkIndex.backlinksById.get(note.id) || [];
    const outgoing = linkIndex.outgoingById.get(note.id) || [];

    els.linksDockTitle.textContent = `链接与反向链接 (${backlinks.length + outgoing.length})`;

    const backHtml = backlinks.length
        ? backlinks.map(entry => {
            const snippet = entry.snippets[0]?.text || '';
            const folder = noteFolder(entry.sourceNote.path);
            return `<button type="button" class="backlink-item" data-jump-note="${escapeHtml(entry.sourceNote.id)}">
                <div class="backlink-name">${escapeHtml(noteDisplayName(entry.sourceNote.path))}</div>
                ${folder ? `<div class="backlink-folder">${escapeHtml(folder)}</div>` : ''}
                ${snippet ? `<div class="backlink-snippet">${escapeHtml(snippet)}</div>` : ''}
            </button>`;
        }).join('')
        : '<div class="links-empty">暂无其他笔记链接到此页</div>';

    const outHtml = outgoing.length
        ? `<div class="outlink-chips">${outgoing.map(item => {
            const cls = item.resolvedNote ? 'outlink-chip' : 'outlink-chip is-unresolved';
            const label = item.alias || noteDisplayName(item.target);
            const fullTip = item.alias ? `[[${item.target}|${item.alias}]]` : `[[${item.target}]]`;
            return `<button type="button" class="${cls}" data-jump-wikilink="${escapeHtml(item.target)}" title="${escapeHtml(fullTip)}"><span>[[${escapeHtml(label)}]]</span></button>`;
        }).join('')}</div>`
        : '<div class="links-empty">当前笔记暂无 [[双链]]</div>';

    els.linksDockBody.innerHTML = `
        <section class="links-section">
            <div class="links-group-head">
                <span class="links-group-title">反向链接<span class="links-group-sub">引用此笔记</span></span>
                <span class="links-group-count">${backlinks.length}</span>
            </div>
            ${backHtml}
        </section>
        <section class="links-section">
            <div class="links-group-head">
                <span class="links-group-title">出链<span class="links-group-sub">此笔记引用</span></span>
                <span class="links-group-count">${outgoing.length}</span>
            </div>
            ${outHtml}
        </section>
    `;
}

function renderSidebarTree() {
    const q = filterQuery.trim();
    if (q) {
        const qLower = q.toLowerCase();
        const scored = [];
        for (const n of vaultNotes) {
            const pathNoExt = notePathWithoutExt(n.path);
            const titleScore = fuzzyScore(q, pathNoExt);
            const contentIdx = n.content.toLowerCase().indexOf(qLower);
            if (titleScore > 0 || contentIdx >= 0) {
                let snippet = '';
                if (contentIdx >= 0) {
                    const start = Math.max(0, contentIdx - 18);
                    snippet = n.content.slice(start, contentIdx + 56).replace(/\s+/g, ' ');
                }
                scored.push({
                    note: n,
                    score: titleScore * 2 + (contentIdx >= 0 ? 150 : 0),
                    snippet,
                });
            }
        }
        scored.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);

        if (!scored.length) {
            els.fileTree.innerHTML = `<div class="tree-empty">未找到匹配「${escapeHtml(q)}」的笔记</div>`;
            return;
        }
        els.fileTree.innerHTML = scored.map(({ note, snippet }) => {
            const active = note.id === activeNoteId ? ' is-active' : '';
            const folder = noteFolder(note.path);
            return `<button type="button" class="tree-note-row tree-search-item${active}" data-note-id="${escapeHtml(note.id)}">
                <div class="tree-search-top">
                    <svg class="file-ico"><use href="#i-file"/></svg>
                    <span class="tree-label">${escapeHtml(noteDisplayName(note.path))}</span>
                    ${note.dirty ? '<span class="tree-dirty-dot" title="待同步"></span>' : ''}
                </div>
                ${folder ? `<span class="tree-search-path">${escapeHtml(folder)}</span>` : ''}
                ${snippet ? `<span class="tree-snippet">${escapeHtml(snippet)}</span>` : ''}
            </button>`;
        }).join('');
        return;
    }

    const explicitFolders = getVaultExplicitFolders(activeVaultId);
    if (!vaultNotes.length && !explicitFolders.length) {
        els.fileTree.innerHTML = '<div class="tree-empty">当前 Vault 还没有笔记，按 ⌘K 或点击顶部按钮新建笔记或文件夹</div>';
        return;
    }

    const tree = buildFolderTree(vaultNotes, explicitFolders);
    const newNoteCfg = getVaultNewNoteConfig(activeVaultId);
    const defaultFolderLower = newNoteCfg.mode === 'folder' && newNoteCfg.folder
        ? newNoteCfg.folder.toLowerCase()
        : '';

    const renderChildrenHtml = (node) => {
        const parts = [];
        for (const folder of node.sortedFolders) {
            const key = `${activeVaultId}/${folder.path}`;
            const collapsed = Boolean(settings.collapsedFolders?.[key]);
            const isEmpty = folder.sortedFolders.length === 0 && folder.notes.length === 0;
            const isDefaultNewFolder = defaultFolderLower && folder.path.toLowerCase() === defaultFolderLower;
            const folderIcon = collapsed ? '#i-folder' : '#i-folder-open';
            const childrenHtml = collapsed
                ? ''
                : `<div class="tree-folder-children" data-folder-drop="${escapeHtml(folder.path)}">${
                    isEmpty
                        ? `<div class="tree-folder-empty" data-folder-drop="${escapeHtml(folder.path)}">空文件夹</div>`
                        : renderChildrenHtml(folder)
                }</div>`;
            parts.push(
                `<div class="tree-folder-group" data-folder-group="${escapeHtml(folder.path)}">
                    <div class="tree-folder-row${collapsed ? '' : ' is-open'}" role="button" tabindex="0" draggable="true" data-folder-key="${escapeHtml(key)}" data-folder-path="${escapeHtml(folder.path)}" title="${escapeHtml(folder.path)}">
                        <svg class="folder-chevron"><use href="#i-chevron-right"/></svg>
                        <svg class="folder-ico"><use href="${folderIcon}"/></svg>
                        <span class="tree-label">${escapeHtml(folder.name)}</span>
                        ${isDefaultNewFolder ? '<span class="tree-default-badge" title="新笔记默认目录">默认</span>' : ''}
                        <button type="button" class="tree-more-btn" data-folder-menu="${escapeHtml(folder.path)}" title="文件夹操作" aria-label="文件夹操作"><svg><use href="#i-more"/></svg></button>
                    </div>
                    ${childrenHtml}
                </div>`
            );
        }
        for (const note of node.notes) {
            const active = note.id === activeNoteId ? ' is-active' : '';
            parts.push(
                `<div class="tree-note-row${active}" role="button" tabindex="0" draggable="true" data-note-id="${escapeHtml(note.id)}" title="${escapeHtml(notePathWithoutExt(note.path))}">
                    <svg class="file-ico"><use href="#i-file"/></svg>
                    <span class="tree-label">${escapeHtml(noteDisplayName(note.path))}</span>
                    ${note.dirty ? '<span class="tree-dirty-dot" title="有本地未同步更改"></span>' : ''}
                    <button type="button" class="tree-more-btn" data-note-menu="${escapeHtml(note.id)}" title="笔记操作" aria-label="笔记操作"><svg><use href="#i-more"/></svg></button>
                </div>`
            );
        }
        return parts.join('');
    };

    els.fileTree.innerHTML = renderChildrenHtml(tree);
}

/* ---------- Quick Switcher (Cmd/Ctrl + K or O) ---------- */

function openSwitcher() {
    els.switcherModal.hidden = false;
    els.switcherInput.value = '';
    updateSwitcherList('');
    requestAnimationFrame(() => els.switcherInput.focus());
}

function closeSwitcher() {
    els.switcherModal.hidden = true;
}

function updateSwitcherList(query) {
    const q = String(query || '').trim();
    const results = [];

    for (const n of vaultNotes) {
        const pathNoExt = notePathWithoutExt(n.path);
        const s = q ? fuzzyScore(q, pathNoExt) : 1;
        if (s > 0) {
            results.push({ type: 'open', note: n, score: s });
        }
    }
    results.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);

    const exactExists = q
        ? vaultNotes.some(n => notePathWithoutExt(n.path).toLowerCase() === q.replace(/\.md$/i, '').toLowerCase()
            || noteDisplayName(n.path).toLowerCase() === q.replace(/\.md$/i, '').toLowerCase())
        : false;

    const list = results.slice(0, 24);
    if (q && !exactExists) {
        list.push({ type: 'create', query: q });
    }
    if (!q && list.length === 0) {
        list.push({ type: 'create', query: '未命名笔记' });
    }

    switcherItems = list;
    switcherSel = 0;
    renderSwitcherItems();
}

function renderSwitcherItems() {
    if (!switcherItems.length) {
        els.switcherList.innerHTML = '<div class="tree-empty">输入任意名称即可直接创建笔记</div>';
        return;
    }
    els.switcherList.innerHTML = switcherItems.map((item, idx) => {
        const sel = idx === switcherSel ? ' is-selected' : '';
        if (item.type === 'create') {
            const hasExplicitFolder = item.query.includes('/');
            const targetFolder = hasExplicitFolder ? '' : resolveDefaultNewNoteFolder();
            const createSub = hasExplicitFolder
                ? '新建 Markdown 文件于指定路径'
                : (targetFolder ? `新建 Markdown 文件于「${targetFolder}」` : '新建 Markdown 文件于 Vault 根目录');
            return `<button type="button" class="switcher-item${sel}" data-sw-idx="${idx}">
                <div class="switcher-item-main">
                    <div class="switcher-item-title">创建「${escapeHtml(item.query)}」</div>
                    <div class="switcher-item-sub">${escapeHtml(createSub)}</div>
                </div>
                <span class="switcher-badge">新建</span>
            </button>`;
        }
        const folder = noteFolder(item.note.path);
        return `<button type="button" class="switcher-item${sel}" data-sw-idx="${idx}">
            <div class="switcher-item-main">
                <div class="switcher-item-title">${escapeHtml(noteDisplayName(item.note.path))}</div>
                ${folder ? `<div class="switcher-item-sub">${escapeHtml(folder)}</div>` : ''}
            </div>
        </button>`;
    }).join('');
}

async function confirmSwitcherSelection(idx = switcherSel) {
    const item = switcherItems[idx];
    if (!item) return;
    if (item.type === 'create') {
        const check = validatePathInput(item.query, { allowEmpty: false, kind: '笔记路径', isNotePath: true });
        if (!check.ok) {
            showToast(check.message, 'warn');
            return;
        }
        closeSwitcher();
        await createNote(check.value);
    } else {
        closeSwitcher();
        await selectNote(item.note.id, { recordHistory: true, focusEditor: true });
    }
}

/* ---------- Inline [[ Wikilink Autocomplete ---------- */

function hideWikilinkMenu() {
    wlState = null;
    els.wikilinkMenu.hidden = true;
}

function checkWikilinkTrigger({ open = true } = {}) {
    if (!editor || els.workspace.getAttribute('data-mode') === 'preview') {
        hideWikilinkMenu();
        return;
    }
    if (!open && (!wlState || els.wikilinkMenu.hidden)) {
        return;
    }
    const sel = editor.getSelection();
    const pos = sel.start;
    if (pos !== sel.end) { hideWikilinkMenu(); return; }

    const val = editor.getValue();
    const trigger = findWikilinkTrigger(val, pos);
    if (!trigger) { hideWikilinkMenu(); return; }

    const query = trigger.query;
    const candidates = vaultNotes
        .map(n => ({ note: n, score: query ? fuzzyScore(query, notePathWithoutExt(n.path)) : 1 }))
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt)
        .slice(0, 8)
        .map(x => ({
            type: 'note',
            label: noteDisplayName(x.note.path),
            sub: noteFolder(x.note.path),
            insert: formatWikilinkForNote(x.note, vaultNotes),
            insertTargetOnly: formatWikilinkForNote(x.note, vaultNotes, { includeAlias: false }),
        }));

    if (query && !candidates.some(c => c.label.toLowerCase() === query.toLowerCase() || (c.insertTargetOnly || c.insert).toLowerCase() === query.toLowerCase())) {
        candidates.push({
            type: 'new',
            label: `链接到新笔记「${query}」`,
            sub: '点击双链时自动创建',
            insert: query,
            insertTargetOnly: query,
        });
    }

    if (!candidates.length) { hideWikilinkMenu(); return; }

    wlState = {
        start: trigger.start,
        end: trigger.end,
        items: candidates,
        selected: 0,
    };
    renderWikilinkMenu();
}

function positionWikilinkMenu() {
    const caretRect = editor?.getCaretClientRect?.();
    const wrapRect = els.editorWrap.getBoundingClientRect();
    if (!caretRect || !wrapRect || (!caretRect.top && !caretRect.left)) return;

    const menuW = Math.min(320, Math.max(200, wrapRect.width - 24));
    const left = Math.max(12, Math.min(wrapRect.width - menuW - 12, caretRect.left - wrapRect.left));
    const top = Math.max(12, caretRect.bottom - wrapRect.top + els.editorWrap.scrollTop + 6);
    els.wikilinkMenu.style.left = `${Math.round(left)}px`;
    els.wikilinkMenu.style.top = `${Math.round(top)}px`;
}

function renderWikilinkMenu() {
    if (!wlState) return;
    els.wikilinkMenu.innerHTML = wlState.items.map((item, idx) => `
        <button type="button" class="wikilink-opt${idx === wlState.selected ? ' is-selected' : ''}" data-wl-idx="${idx}">
            <span>${escapeHtml(item.label)}</span>
            ${item.sub ? `<span class="wikilink-opt-sub">${escapeHtml(item.sub)}</span>` : ''}
        </button>
    `).join('');
    els.wikilinkMenu.hidden = false;
    positionWikilinkMenu();
}

function applyWikilinkSelection(idx = wlState?.selected ?? 0) {
    if (!wlState || !editor) return;
    const item = wlState.items[idx];
    if (!item) return;
    const val = editor.getValue();
    const lineAfter = val.slice(wlState.end).split('\n')[0];
    let replaceEnd = wlState.end;
    let closing = ']]';
    let nextCaretOffset = 2;

    let hasExistingAlias = false;
    const closeMatch = lineAfter.match(/^([^[\]|]*)\]\]/);
    if (closeMatch) {
        replaceEnd = wlState.end + closeMatch[1].length;
        closing = '';
        nextCaretOffset = 2;
    } else {
        const aliasMatch = lineAfter.match(/^([^[\]|]*)\|[^[\]]*\]\]/);
        if (aliasMatch) {
            replaceEnd = wlState.end + aliasMatch[1].length;
            closing = '';
            nextCaretOffset = 0;
            hasExistingAlias = true;
        }
    }

    const insertText = hasExistingAlias ? (item.insertTargetOnly || item.insert) : item.insert;
    const nextCaret = wlState.start + insertText.length + nextCaretOffset;
    const start = wlState.start;
    hideWikilinkMenu();
    editor.replaceRange(start, replaceEnd, insertText + closing, nextCaret);
    editor.focus();
}

/* ---------- Editor Helpers & Image Upload ---------- */

function insertAtCursor(text, selectOffset = 0) {
    editor?.insertText(text, selectOffset);
}

function wrapSelection(wrapper) {
    editor?.wrapSelection(wrapper);
}

async function handleImageFiles(fileList) {
    const note = getActiveNote();
    if (!note || !editor) {
        showToast('请先打开或创建一篇笔记', 'warn');
        return;
    }
    const files = [...(fileList || [])].filter(f => f && (f.type || '').startsWith('image/'));
    if (!files.length) return;

    const snippets = [];
    for (const file of files) {
        try {
            const saved = await images.saveImageFile(file, { compress: Boolean(settings.compressImages) });
            snippets.push(saved.markdown);
        } catch (err) {
            showToast(err?.message || '图片处理失败', 'error');
        }
    }

    if (snippets.length) {
        if (els.workspace.getAttribute('data-mode') === 'preview') {
            setViewMode('live');
        }
        const sel = editor.getSelection();
        const val = editor.getValue();
        const needLeadingNewline = sel.start > 0 && val[sel.start - 1] !== '\n';
        const block = `${needLeadingNewline ? '\n' : ''}${snippets.join('\n')}\n`;
        editor.insertText(block);
        await persistEditorContentNow();
        showToast(`已插入 ${snippets.length} 张图片（已存本地${sync?.isConfigured() ? '，将自动同步' : ''}）`);
    }
}

/* ---------- Vault Manager Modal ---------- */

async function openVaultModal() {
    const allNotes = await db.getAllNotes();
    const countByVault = new Map();
    for (const n of allNotes) {
        if (n.deletedAt == null) {
            countByVault.set(n.vaultId, (countByVault.get(n.vaultId) || 0) + 1);
        }
    }

    els.vaultList.innerHTML = vaults.map(v => {
        const isCurrent = v.id === activeVaultId;
        const count = countByVault.get(v.id) || 0;
        return `<div class="vault-row${isCurrent ? ' is-current' : ''}" data-vault-id="${escapeHtml(v.id)}">
            <button type="button" class="vault-row-main" data-switch-vault="${escapeHtml(v.id)}">
                <svg><use href="#i-vault"/></svg>
                <span class="vault-row-title">${escapeHtml(v.name)}</span>
                <span class="vault-row-count">${count} 篇</span>
            </button>
            <div class="vault-row-actions">
                <button type="button" class="icon-btn" data-rename-vault="${escapeHtml(v.id)}" title="重命名"><svg><use href="#i-edit"/></svg></button>
                ${vaults.length > 1 ? `<button type="button" class="icon-btn" data-delete-vault="${escapeHtml(v.id)}" title="删除 Vault"><svg><use href="#i-trash"/></svg></button>` : ''}
            </div>
        </div>`;
    }).join('');
    els.newVaultName.value = '';
    els.vaultModal.hidden = false;
}

async function createVault(name) {
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) return;
    const now = Date.now();
    const v = {
        id: uid(),
        name: clean,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        dirty: true,
    };
    await db.putVault(v);
    sync?.markDirty();
    els.vaultModal.hidden = true;
    await switchVault(v.id);
    showToast(`已创建并切换至「${clean}」`);
}

async function renameVault(vaultId) {
    const v = vaults.find(x => x.id === vaultId);
    if (!v) return;
    const next = window.prompt('输入新的 Vault 名称：', v.name);
    if (!next || !next.trim() || next.trim() === v.name) return;
    const nextName = next.trim().slice(0, 40);
    const now = Date.now();
    v.name = nextName;
    v.updatedAt = now;
    v.dirty = true;
    await db.patchVault(v.id, { name: nextName, updatedAt: now, dirty: true });
    sync?.markDirty();
    await reloadVaultsAndNotes({ preserveEditorIfUnchanged: true });
    await openVaultModal();
    showToast(`Vault 已重命名为「${v.name}」`);
}

async function deleteVault(vaultId) {
    const v = vaults.find(x => x.id === vaultId);
    if (!v || vaults.length <= 1) return;
    const ok = await askConfirm({
        title: `删除 Vault「${v.name}」？`,
        desc: '该 Vault 下的所有笔记也会被标记删除并同步至云端，此操作不可撤销。',
        okText: '删除 Vault',
        danger: true,
    });
    if (!ok) return;

    const now = Date.now();
    v.deletedAt = now;
    v.updatedAt = now;
    v.dirty = true;
    await db.patchVault(v.id, { deletedAt: now, updatedAt: now, dirty: true });

    const notes = await db.getNotesByVault(vaultId);
    const activeInVault = notes.filter(n => n.deletedAt == null);
    for (const n of activeInVault) {
        await revisions.saveSnapshot(n, { reason: 'delete', timestamp: now });
    }
    const tombstonePatches = activeInVault
        .map(n => ({ id: n.id, patch: { deletedAt: now, updatedAt: now, dirty: true } }));
    if (tombstonePatches.length) await db.patchNotes(tombstonePatches);

    const nextFoldersByVault = { ...(settings.foldersByVault || {}) };
    delete nextFoldersByVault[vaultId];
    const nextNewNoteLocation = { ...(settings.newNoteLocationByVault || {}) };
    delete nextNewNoteLocation[vaultId];
    const nextCollapsed = { ...(settings.collapsedFolders || {}) };
    const vaultPrefix = `${vaultId}/`;
    for (const key of Object.keys(nextCollapsed)) {
        if (key.startsWith(vaultPrefix)) delete nextCollapsed[key];
    }
    saveSettingsPatch({
        foldersByVault: nextFoldersByVault,
        newNoteLocationByVault: nextNewNoteLocation,
        collapsedFolders: nextCollapsed,
    });

    sync?.markDirty();
    els.vaultModal.hidden = true;

    const remaining = vaults.filter(x => x.id !== vaultId);
    await switchVault(remaining[0].id);
    showToast(`已删除 Vault「${v.name}」`);
}

/* ---------- Global Settings & Sync Modal ---------- */

function switchSettingsTab(tabName) {
    els.settingsModal.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.tab === tabName);
    });
    els.settingsModal.querySelectorAll('.tab-panel').forEach(panel => {
        panel.hidden = panel.dataset.panel !== tabName;
    });
}

async function refreshSettingsModal() {
    els.appVersion.textContent = `v${APP_VERSION}`;
    const theme = settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : 'auto';
    els.setTheme.querySelectorAll('[data-theme-val]').forEach(btn => {
        btn.setAttribute('aria-pressed', String(btn.dataset.themeVal === theme));
    });
    els.setFontSize.value = settings.fontSize || 'md';
    if (els.setInlineTitle) els.setInlineTitle.checked = settings.showInlineTitle !== false;
    els.setCompress.checked = Boolean(settings.compressImages);
    els.setBacklinks.checked = Boolean(settings.showBacklinks);
    syncNewNoteFolderControls();

    const stats = await db.getStats();
    els.localStatsBox.innerHTML = `
        共 <strong>${stats.activeVaults}</strong> 个 Vault · <strong>${stats.activeNotes}</strong> 篇笔记 · <strong>${stats.deletedNotes}</strong> 篇已删除<br>
        历史快照：<strong>${stats.revisionCount}</strong> 条（${formatBytes(stats.totalRevisionBytes)}） · 本地缓存图片：<strong>${stats.imageCount}</strong> 张（${formatBytes(stats.totalImageBytes)}）<br>
        待同步队列：<strong>${stats.dirtyCount}</strong> 项（笔记 ${stats.dirtyNotes} · Vault ${stats.dirtyVaults} · 图片 ${stats.pendingImages}）
    `;

    renderSyncStatusInModal();
}

function renderSyncStatusInModal() {
    if (!sync) return;
    const st = sync.getStatus();
    const cfg = sync.getConfig();

    els.syncConnectForm.hidden = st.configured;
    els.syncConnectedActions.hidden = !st.configured;

    if (!st.configured) {
        els.syncStatusCard.innerHTML = `
            <div class="sync-status-line">
                <span>同步状态</span>
                <span class="sync-status-badge">未配置（纯本地离线模式）</span>
            </div>
        `;
        return;
    }

    let badgeText = '已同步';
    let badgeCls = 'is-ok';
    if (st.state === 'syncing') { badgeText = '正在同步…'; badgeCls = ''; }
    else if (st.state === 'offline') { badgeText = `离线（本地待同步 ${st.pendingCount} 项）`; badgeCls = 'is-warn'; }
    else if (st.state === 'dirty') { badgeText = `有 ${st.pendingCount} 项更改待同步`; badgeCls = 'is-warn'; }
    else if (st.state === 'error') { badgeText = `同步异常：${st.lastError}`; badgeCls = 'is-err'; }

    const imgStoreLabel = st.imageStorage === 'r2'
        ? 'Cloudflare R2（推荐，单图 10 MB）'
        : (st.imageStorage === 'd1' ? 'D1 回退存储（单图 1.3 MB，可绑定 R2 扩容）' : '连接后自动检测');

    els.syncStatusCard.innerHTML = `
        <div class="sync-status-line">
            <span>状态</span>
            <span class="sync-status-badge ${badgeCls}">${escapeHtml(badgeText)}</span>
        </div>
        <div class="sync-status-line">
            <span>Worker</span>
            <span><code>${escapeHtml(st.host)}</code></span>
        </div>
        <div class="sync-status-line">
            <span>图片存储</span>
            <span>${escapeHtml(imgStoreLabel)}</span>
        </div>
        <div class="sync-status-line">
            <span>上次同步</span>
            <span>${escapeHtml(formatSyncTime(st.lastSyncAt))}</span>
        </div>
    `;
    if (cfg) {
        els.syncEndpoint.value = cfg.endpoint;
        els.syncToken.value = cfg.token;
    }
}

async function openSettingsModal(tab = 'general') {
    switchSettingsTab(tab);
    await refreshSettingsModal();
    els.settingsModal.hidden = false;
}

function updateSyncButtons(status) {
    const iconMap = {
        unconfigured: '#i-cloud',
        idle: '#i-cloud',
        synced: '#i-cloud-check',
        dirty: '#i-cloud-up',
        syncing: '#i-sync',
        offline: '#i-cloud-off',
        error: '#i-cloud-alert',
    };
    const labelMap = {
        unconfigured: '云同步',
        idle: '云同步',
        synced: '已同步',
        dirty: status.pendingCount > 0 ? `待同步 (${status.pendingCount})` : '待同步',
        syncing: '同步中…',
        offline: status.pendingCount > 0 ? `离线 (${status.pendingCount})` : '离线',
        error: '同步失败',
    };
    const href = iconMap[status.state] || '#i-cloud';

    els.btnSyncSide.dataset.state = status.state;
    els.btnSyncTop.dataset.state = status.state;
    els.syncIconSide.innerHTML = `<use href="${href}"/>`;
    els.syncIconTop.innerHTML = `<use href="${href}"/>`;
    els.syncTextSide.textContent = labelMap[status.state] || '云同步';
    els.btnSyncSide.title = status.lastError || labelMap[status.state];
    els.btnSyncTop.title = status.lastError || labelMap[status.state];

    if (!els.settingsModal.hidden) {
        renderSyncStatusInModal();
    }
}

/* ---------- Import / Export ---------- */

async function exportCurrentVaultJson() {
    await flushPendingSave();
    const vault = vaults.find(v => v.id === activeVaultId);
    if (!vault) return;

    const payload = {
        format: 'mini_ob_vault_v1',
        exportedAt: new Date().toISOString(),
        vault: { name: vault.name },
        folders: getVaultExplicitFolders(activeVaultId),
        notes: vaultNotes.map(n => ({
            path: n.path,
            content: n.content,
            createdAt: n.createdAt,
            updatedAt: n.updatedAt,
        })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${vault.name}-mini-ob-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出「${vault.name}」（${vaultNotes.length} 篇笔记）`);
}

function snapshotUniqueOwnersByBasename() {
    const groups = new Map();
    for (const n of vaultNotes) {
        const key = noteDisplayName(n.path).toLowerCase();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(n.path);
    }
    const uniqueOwners = new Map();
    for (const [key, paths] of groups.entries()) {
        if (paths.length === 1) uniqueOwners.set(key, paths[0]);
    }
    return uniqueOwners;
}

async function importMarkdownFiles(fileList, targetFolder = '') {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const cleanTarget = normalizeFolderPath(targetFolder);
    const priorUniqueOwners = snapshotUniqueOwnersByBasename();
    const importedIds = new Set();
    const collidedOwners = new Set();
    let count = 0;
    let lastId = '';
    for (const file of files) {
        const text = await file.text();
        const relName = file.webkitRelativePath ? file.webkitRelativePath : file.name;
        const rawPath = cleanTarget ? `${cleanTarget}/${relName}` : relName;
        const path = makeUniquePath(rawPath);
        const baseLower = noteDisplayName(path).toLowerCase();
        if (priorUniqueOwners.has(baseLower)) {
            collidedOwners.add(priorUniqueOwners.get(baseLower));
        }
        const now = Date.now();
        const note = {
            id: uid(),
            vaultId: activeVaultId,
            path,
            content: text,
            contentHash: await sha256Hex(text),
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            remoteVersion: 0,
            baseContent: null,
            basePath: null,
            baseDeletedAt: null,
            dirty: true,
        };
        await db.putNote(note);
        vaultNotes.push(note);
        importedIds.add(note.id);
        expandFoldersForPath(path);
        lastId = note.id;
        count++;
    }
    if (count > 0) {
        for (const ownerPath of collidedOwners) {
            await disambiguateExistingOwnerInVault(ownerPath, importedIds);
        }
        linkIndex = buildLinkIndex(vaultNotes);
        sync?.markDirty();
        await selectNote(lastId, { recordHistory: true });
        showToast(cleanTarget
            ? `已导入 ${count} 个 Markdown 文件至「${cleanTarget}」`
            : `已导入 ${count} 个 Markdown 文件`);
    }
}

async function importVaultJson(file) {
    if (!file) return;
    let parsed;
    try {
        parsed = JSON.parse(await file.text());
    } catch {
        showToast('JSON 文件解析失败', 'error');
        return;
    }
    const incoming = Array.isArray(parsed?.notes) ? parsed.notes : [];
    const incomingFolders = Array.isArray(parsed?.folders) ? parsed.folders : [];
    if (!incoming.length && !incomingFolders.length) {
        showToast('备份中没有可导入的笔记或目录', 'warn');
        return;
    }
    for (const folder of incomingFolders) {
        addExplicitFolder(folder);
    }
    const priorUniqueOwners = snapshotUniqueOwnersByBasename();
    const collidedOwners = new Set();
    const importedIds = new Set();
    const now = Date.now();
    const created = [];
    for (const item of incoming) {
        if (!item || typeof item.content !== 'string') continue;
        const path = makeUniquePath(item.path || '导入笔记.md');
        const baseLower = noteDisplayName(path).toLowerCase();
        if (priorUniqueOwners.has(baseLower)) {
            collidedOwners.add(priorUniqueOwners.get(baseLower));
        }
        const note = {
            id: uid(),
            vaultId: activeVaultId,
            path,
            content: item.content,
            contentHash: await sha256Hex(item.content),
            createdAt: Number(item.createdAt) || now,
            updatedAt: Number(item.updatedAt) || now,
            deletedAt: null,
            remoteVersion: 0,
            baseContent: null,
            basePath: null,
            baseDeletedAt: null,
            dirty: true,
        };
        vaultNotes.push(note);
        created.push(note);
        importedIds.add(note.id);
    }
    if (created.length) {
        await db.putNotes(created);
        for (const ownerPath of collidedOwners) {
            await disambiguateExistingOwnerInVault(ownerPath, importedIds);
        }
        linkIndex = buildLinkIndex(vaultNotes);
        sync?.markDirty();
        await selectNote(created[0].id, { recordHistory: true });
        showToast(`已导入 ${created.length} 篇笔记至当前 Vault`);
    } else if (incomingFolders.length) {
        renderSidebarTree();
        showToast(`已导入 ${incomingFolders.length} 个目录至当前 Vault`);
    }
}

/* ---------- Version History & Trash Recovery ---------- */

let historyState = {
    noteId: '',
    note: null,
    items: [],
    selectedId: '',
    viewMode: 'diff', // 'diff' | 'preview' | 'raw'
    loadingCloud: false,
    loadingContentId: '',
};

let trashState = {
    notes: [],
    selectedId: '',
};

function updateTrashBadge() {
    if (!els.trashCountBadge) return;
    if (deletedVaultCount > 0) {
        els.trashCountBadge.textContent = deletedVaultCount > 99 ? '99+' : String(deletedVaultCount);
        els.trashCountBadge.hidden = false;
        els.btnTrashSide.title = `最近删除（${deletedVaultCount} 篇已删除笔记）`;
    } else {
        els.trashCountBadge.hidden = true;
        els.btnTrashSide.title = '最近删除（回收站）';
    }
}

function getSelectedHistoryItem() {
    return historyState.items.find(r => r.id === historyState.selectedId) || null;
}

function setHistoryViewMode(mode) {
    const clean = mode === 'preview' || mode === 'raw' ? mode : 'diff';
    historyState.viewMode = clean;
    els.historyModeSeg.querySelectorAll('[data-hist-mode]').forEach(btn => {
        btn.setAttribute('aria-pressed', String(btn.dataset.histMode === clean));
    });
    renderHistoryDetail();
}

function renderHistoryList() {
    const note = historyState.note;
    if (note) {
        const curChars = countChars(note.content);
        const curLabel = note.deletedAt != null ? '已删除' : '当前版本';
        els.historyCurrentCard.innerHTML = `
            <span class="history-current-dot">${curLabel}</span>
            <span>${curChars} 字${historyState.loadingCloud ? ' · 正在拉取云端…' : ''}</span>
        `;
    } else {
        els.historyCurrentCard.innerHTML = '';
    }

    if (!historyState.items.length) {
        els.historyList.innerHTML = `
            <div class="history-empty-list">
                暂无历史版本记录<br>
                编辑或点击右上角「保存当前快照」后，版本将自动保存在这里。
            </div>
        `;
        return;
    }

    const now = Date.now();
    const curPath = note?.path || '';
    const curHash = note?.contentHash || '';
    els.historyList.innerHTML = historyState.items.map(item => {
        const isSel = item.id === historyState.selectedId;
        const meta = getReasonMeta(item.reason);
        const chars = item.charCount || (typeof item.content === 'string' ? countChars(item.content) : 0);
        const sameAsCur = curHash && item.contentHash === curHash;
        const pathChanged = curPath && item.path && item.path !== curPath;
        const canDelete = item.source === 'local';
        const cloudTag = item.source === 'cloud'
            ? '<span class="history-badge is-cloud">云端</span>'
            : (item.alsoInCloud ? '<span class="history-badge is-cloud" title="本地与云端均有备份">本地+云</span>' : '');
        return `<div class="history-item${isSel ? ' is-selected' : ''}" role="option" tabindex="0" aria-selected="${isSel}" data-rev-id="${escapeHtml(item.id)}" title="${escapeHtml(formatFullTimestamp(item.createdAt))}">
            <div class="history-item-top">
                <span class="history-item-time">${escapeHtml(formatRevisionTime(item.createdAt, now))}</span>
                ${canDelete ? `<button type="button" class="history-item-del" data-del-rev="${escapeHtml(item.id)}" title="删除此快照" aria-label="删除此快照"><svg><use href="#i-trash"/></svg></button>` : ''}
            </div>
            <div class="history-item-meta">
                <span class="history-badge ${meta.cls}">${escapeHtml(meta.label)}</span>
                ${cloudTag}
                <span>${chars} 字${sameAsCur ? ' · 同当前' : ''}</span>
            </div>
            ${pathChanged ? `<div class="history-item-path">原路径：${escapeHtml(notePathWithoutExt(item.path))}</div>` : ''}
        </div>`;
    }).join('');
}

function renderHistoryDetail() {
    const rev = getSelectedHistoryItem();
    const note = historyState.note;

    if (!rev) {
        els.historyDetailBar.hidden = true;
        els.historyDiffMeta.hidden = true;
        els.historyViewer.innerHTML = `
            <div class="history-viewer-empty">
                <div>选择左侧任一历史快照以对比差异或恢复内容</div>
                <div style="font-size:12px;">系统会在大幅删减、切换笔记、删除与同步覆写前自动为你保留快照</div>
            </div>
        `;
        return;
    }

    els.historyDetailBar.hidden = false;
    const isLoading = historyState.loadingContentId === rev.id || !rev.hasContent;
    els.btnHistoryCopy.disabled = isLoading;
    els.btnHistorySaveCopy.disabled = isLoading;
    els.btnHistoryRestore.disabled = isLoading;
    els.btnHistoryRestore.innerHTML = note?.deletedAt != null
        ? '<svg><use href="#i-restore"/></svg>恢复为笔记'
        : '<svg><use href="#i-restore"/></svg>恢复此版本';

    if (isLoading) {
        els.historyDiffMeta.hidden = true;
        els.historyViewer.innerHTML = '<div class="history-viewer-empty">正在从云端加载该历史版本内容…</div>';
        return;
    }

    const revContent = String(rev.content ?? '');
    if (historyState.viewMode === 'diff') {
        const currentContent = String(note?.content ?? '');
        const { diff, html } = renderDiffHtml(revContent, currentContent);
        els.historyDiffMeta.hidden = false;
        els.historyDiffMeta.innerHTML = `
            <span>对比：该历史版本（${escapeHtml(formatFullTimestamp(rev.createdAt))}）→ 当前版本</span>
            <span class="diff-stat-group">
                ${diff.identical
                    ? '<span>无差异</span>'
                    : `<span class="diff-stat-del">−${diff.removed} 行（历史中有）</span><span class="diff-stat-ins">+${diff.added} 行（当前新增）</span>`
                }
            </span>
        `;
        els.historyViewer.innerHTML = html;
        return;
    }

    els.historyDiffMeta.hidden = true;
    if (historyState.viewMode === 'preview') {
        const rendered = renderMarkdown(revContent, {
            vaultNotes,
            getCachedImageUrl: (id) => images.getCachedUrl(id),
        });
        els.historyViewer.innerHTML = `<article class="markdown-body">${rendered}</article>`;
        images.hydrateContainer(els.historyViewer);
        return;
    }

    els.historyViewer.innerHTML = `<pre class="history-raw">${escapeHtml(revContent)}</pre>`;
}

async function selectHistoryRevision(revId) {
    historyState.selectedId = revId;
    const rev = getSelectedHistoryItem();
    renderHistoryList();
    if (!rev) {
        renderHistoryDetail();
        return;
    }
    if (rev.source === 'cloud' && !rev.hasContent) {
        historyState.loadingContentId = rev.id;
        renderHistoryDetail();
        const full = await sync?.fetchRevisionContent(rev.id);
        if (historyState.selectedId === rev.id) {
            historyState.loadingContentId = '';
        }
        if (full && typeof full.content === 'string') {
            rev.content = full.content;
            rev.charCount = countChars(full.content);
            rev.hasContent = true;
        } else {
            showToast('无法加载该云端版本内容，请检查网络', 'error');
        }
        if (!els.historyModal.hidden) {
            renderHistoryList();
            renderHistoryDetail();
        }
        return;
    }
    renderHistoryDetail();
}

async function openHistoryModal(noteId = activeNoteId) {
    if (!noteId) return;
    await flushPendingSave();
    const note = vaultNotes.find(n => n.id === noteId) || await db.getNote(noteId);
    if (!note) {
        showToast('未找到该笔记', 'warn');
        return;
    }

    const localRevs = await db.getRevisionsByNote(note.id);
    const items = mergeLocalAndCloudRevisions(localRevs, []);
    const firstDifferent = items.find(r => r.contentHash !== note.contentHash);
    const initialSel = firstDifferent ? firstDifferent.id : (items[0]?.id || '');

    historyState = {
        noteId: note.id,
        note: { ...note },
        items,
        selectedId: initialSel,
        viewMode: note.deletedAt != null ? 'preview' : 'diff',
        loadingCloud: Boolean(sync?.isConfigured()),
        loadingContentId: '',
    };

    els.historyModalTitle.textContent = `历史版本 · ${noteDisplayName(note.path)}`;
    els.historyNoteSub.textContent = note.deletedAt != null
        ? `${notePathWithoutExt(note.path)}（已于 ${formatFullTimestamp(note.deletedAt)} 删除）`
        : notePathWithoutExt(note.path);
    els.btnHistorySnapshot.hidden = note.deletedAt != null;
    els.historyModeSeg.querySelectorAll('[data-hist-mode]').forEach(btn => {
        btn.setAttribute('aria-pressed', String(btn.dataset.histMode === historyState.viewMode));
    });

    renderHistoryList();
    renderHistoryDetail();
    els.historyModal.hidden = false;

    if (sync?.isConfigured()) {
        const targetId = note.id;
        sync.fetchNoteRevisions(targetId).then((res) => {
            if (els.historyModal.hidden || historyState.noteId !== targetId) return;
            historyState.loadingCloud = false;
            if (res?.revisions?.length) {
                const prevSelected = historyState.selectedId;
                historyState.items = mergeLocalAndCloudRevisions(localRevs, res.revisions);
                if (!historyState.items.some(r => r.id === prevSelected)) {
                    const diffItem = historyState.items.find(r => r.contentHash !== historyState.note?.contentHash);
                    historyState.selectedId = diffItem ? diffItem.id : (historyState.items[0]?.id || '');
                }
            }
            renderHistoryList();
            if (historyState.selectedId && !getSelectedHistoryItem()?.hasContent) {
                selectHistoryRevision(historyState.selectedId);
            } else {
                renderHistoryDetail();
            }
        }).catch(() => {
            if (historyState.noteId === targetId) {
                historyState.loadingCloud = false;
                renderHistoryList();
            }
        });
    }
}

async function createManualSnapshotForHistory() {
    if (!historyState.noteId) return;
    await flushPendingSave();
    const note = vaultNotes.find(n => n.id === historyState.noteId) || await db.getNote(historyState.noteId);
    if (!note) return;
    const res = await revisions.saveSnapshot(note, { reason: 'manual', pinned: true, timestamp: Date.now() });
    const localRevs = await db.getRevisionsByNote(note.id);
    const cloudOnly = historyState.items.filter(r => r.source === 'cloud');
    historyState.note = { ...note };
    historyState.items = mergeLocalAndCloudRevisions(localRevs, cloudOnly);
    if (res.revision) historyState.selectedId = res.revision.id;
    renderHistoryList();
    renderHistoryDetail();
    if (res.promoted) {
        showToast('已将最新快照标记为手动快照（不会被自动清理）');
    } else if (res.duplicate) {
        showToast('当前内容已存在相同的手动快照');
    } else {
        showToast('已保存当前快照');
    }
}

async function deleteHistoryRevisionById(revId) {
    const rev = historyState.items.find(r => r.id === revId);
    if (!rev || rev.source !== 'local') return;
    if (rev.pinned || rev.reason === 'manual') {
        const ok = await askConfirm({
            title: '删除该手动快照？',
            desc: `将永久移除 ${formatFullTimestamp(rev.createdAt)} 的本地快照。`,
            okText: '删除快照',
            danger: true,
        });
        if (!ok) return;
    }
    await revisions.deleteRevision(historyState.noteId, revId);
    historyState.items = historyState.items.filter(r => r.id !== revId);
    if (historyState.selectedId === revId) {
        historyState.selectedId = historyState.items[0]?.id || '';
    }
    renderHistoryList();
    if (historyState.selectedId) {
        await selectHistoryRevision(historyState.selectedId);
    } else {
        renderHistoryDetail();
    }
    showToast('已删除该本地快照');
}

async function copySelectedHistoryRevision() {
    const rev = getSelectedHistoryItem();
    if (!rev || !rev.hasContent) return;
    try {
        await navigator.clipboard.writeText(rev.content);
        showToast('已复制该历史版本原文');
    } catch {
        showToast('复制失败，请检查剪贴板权限', 'error');
    }
}

async function saveSelectedHistoryRevisionAsCopy() {
    const rev = getSelectedHistoryItem();
    const note = historyState.note;
    if (!rev || !rev.hasContent || !note) return;
    await flushPendingSave();

    const baseStem = notePathWithoutExt(note.path);
    const path = makeUniquePath(`${baseStem} (历史版本 ${formatStampForCopy(rev.createdAt)})`);
    const baseLower = noteDisplayName(path).toLowerCase();
    const priorSameBase = vaultNotes.filter(n => noteDisplayName(n.path).toLowerCase() === baseLower);
    const now = Date.now();
    const copy = {
        id: uid(),
        vaultId: activeVaultId,
        path,
        content: rev.content,
        contentHash: await sha256Hex(rev.content),
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        remoteVersion: 0,
        baseContent: null,
        basePath: null,
        baseDeletedAt: null,
        dirty: true,
    };
    await db.putNote(copy);
    vaultNotes.push(copy);
    if (priorSameBase.length === 1) {
        await disambiguateExistingOwnerInVault(priorSameBase[0].path, new Set([copy.id]));
    }
    linkIndex = buildLinkIndex(vaultNotes);
    expandFoldersForPath(path);
    sync?.markDirty();
    els.historyModal.hidden = true;
    els.trashModal.hidden = true;
    await selectNote(copy.id, { recordHistory: true });
    showToast(`已另存为「${noteDisplayName(copy.path)}」`);
}

async function restoreSelectedHistoryRevision() {
    const rev = getSelectedHistoryItem();
    if (!rev || !rev.hasContent || !historyState.noteId) return;

    await flushPendingSave();
    const targetNote = vaultNotes.find(n => n.id === historyState.noteId) || await db.getNote(historyState.noteId);
    if (!targetNote) return;

    const isDeleted = targetNote.deletedAt != null;
    if (!isDeleted && targetNote.content === rev.content) {
        showToast('当前笔记内容已与该版本一致');
        return;
    }

    const ok = await askConfirm({
        title: isDeleted ? `恢复笔记「${noteDisplayName(targetNote.path)}」？` : '恢复到此历史版本？',
        desc: isDeleted
            ? `将把笔记以 ${formatFullTimestamp(rev.createdAt)} 的版本恢复到当前 Vault。`
            : `将用 ${formatFullTimestamp(rev.createdAt)} 的内容替换当前笔记。恢复前会自动备份当前版本，可随时回退。`,
        okText: isDeleted ? '恢复笔记' : '恢复此版本',
        danger: false,
    });
    if (!ok) return;

    const now = Date.now();
    if (!isDeleted) {
        await revisions.saveSnapshot(targetNote, { reason: 'before-restore', timestamp: now - 1 });
    }

    const restoredContent = String(rev.content ?? '');
    const restoredHash = await sha256Hex(restoredContent);

    if (isDeleted) {
        const restoredPath = makeUniquePath(targetNote.path, targetNote.id);
        const baseLower = noteDisplayName(restoredPath).toLowerCase();
        const priorSameBase = vaultNotes.filter(n => noteDisplayName(n.path).toLowerCase() === baseLower);
        const saved = await db.patchNote(targetNote.id, {
            path: restoredPath,
            content: restoredContent,
            contentHash: restoredHash,
            deletedAt: null,
            updatedAt: now,
            dirty: true,
        });
        if (saved && saved.vaultId === activeVaultId) {
            vaultNotes.push(saved);
            deletedVaultCount = Math.max(0, deletedVaultCount - 1);
            updateTrashBadge();
            if (priorSameBase.length === 1) {
                await disambiguateExistingOwnerInVault(priorSameBase[0].path, new Set([saved.id]));
            }
            linkIndex = buildLinkIndex(vaultNotes);
            expandFoldersForPath(saved.path);
            sync?.markDirty();
            els.historyModal.hidden = true;
            els.trashModal.hidden = true;
            await selectNote(saved.id, { recordHistory: true });
            showToast(`已恢复笔记「${noteDisplayName(saved.path)}」`);
        }
        return;
    }

    targetNote.content = restoredContent;
    targetNote.contentHash = restoredHash;
    targetNote.updatedAt = now;
    targetNote.dirty = true;
    const saved = await db.patchNote(targetNote.id, {
        content: restoredContent,
        contentHash: restoredHash,
        updatedAt: now,
        dirty: true,
    });
    if (saved) Object.assign(targetNote, saved);

    linkIndex = buildLinkIndex(vaultNotes);
    sync?.markDirty();

    if (targetNote.id === activeNoteId) {
        if (editor) {
            editor.setValue(targetNote.content, { preserveSelection: false, resetHistory: false });
        }
        updateNoteMetaStat(targetNote.content);
        renderPreview(targetNote.content);
        renderLinksDock();
    }
    renderSidebarTree();
    els.historyModal.hidden = true;
    showToast('已恢复到该历史版本（原内容已自动备份）');
}

/* ---------- Trash / Recently Deleted Notes Modal ---------- */

function getSelectedTrashNote() {
    return trashState.notes.find(n => n.id === trashState.selectedId) || null;
}

function renderTrashModal() {
    const count = trashState.notes.length;
    els.trashSub.textContent = count > 0
        ? `当前 Vault 共有 ${count} 篇已删除笔记，点击即可预览或恢复`
        : '误删的笔记与文件夹内容会保存在这里，随时可恢复';

    if (!count) {
        els.trashList.innerHTML = '<div class="history-empty-list">回收站为空<br>当前 Vault 没有已删除的笔记。</div>';
        els.trashDetailBar.hidden = true;
        els.trashViewer.innerHTML = '<div class="history-viewer-empty">暂无已删除的笔记</div>';
        return;
    }

    const now = Date.now();
    els.trashList.innerHTML = trashState.notes.map(note => {
        const isSel = note.id === trashState.selectedId;
        const folder = noteFolder(note.path);
        const chars = countChars(note.content);
        return `<div class="history-item${isSel ? ' is-selected' : ''}" role="option" tabindex="0" aria-selected="${isSel}" data-trash-id="${escapeHtml(note.id)}">
            <div class="history-item-top">
                <span class="history-item-time">${escapeHtml(noteDisplayName(note.path))}</span>
            </div>
            <div class="history-item-meta">
                <span class="history-badge is-danger">已删除</span>
                <span>${escapeHtml(formatRevisionTime(note.deletedAt, now))}</span>
                <span>${chars} 字</span>
            </div>
            ${folder ? `<div class="history-item-path">${escapeHtml(folder)}</div>` : ''}
        </div>`;
    }).join('');

    const sel = getSelectedTrashNote();
    if (!sel) {
        els.trashDetailBar.hidden = true;
        els.trashViewer.innerHTML = '<div class="history-viewer-empty">选择左侧已删除的笔记进行预览或恢复</div>';
        return;
    }

    els.trashDetailBar.hidden = false;
    els.trashDetailInfo.textContent = `${notePathWithoutExt(sel.path)} · 删除于 ${formatFullTimestamp(sel.deletedAt)}`;
    const rendered = renderMarkdown(sel.content || '', {
        vaultNotes,
        getCachedImageUrl: (id) => images.getCachedUrl(id),
    });
    els.trashViewer.innerHTML = `<article class="markdown-body">${rendered}</article>`;
    images.hydrateContainer(els.trashViewer);
}

async function openTrashModal() {
    await flushPendingSave();
    const rawNotes = await db.getNotesByVault(activeVaultId);
    const deleted = rawNotes
        .filter(n => n.deletedAt != null)
        .sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
    deletedVaultCount = deleted.length;
    updateTrashBadge();

    trashState = {
        notes: deleted,
        selectedId: deleted[0]?.id || '',
    };
    renderTrashModal();
    els.trashModal.hidden = false;
}

async function restoreDeletedNoteById(noteId) {
    const target = await db.getNote(noteId);
    if (!target || target.deletedAt == null) return;

    const now = Date.now();
    const restoredPath = makeUniquePath(target.path, target.id);
    const baseLower = noteDisplayName(restoredPath).toLowerCase();
    const priorSameBase = vaultNotes.filter(n => noteDisplayName(n.path).toLowerCase() === baseLower);

    const saved = await db.patchNote(target.id, {
        path: restoredPath,
        deletedAt: null,
        updatedAt: now,
        dirty: true,
    });
    if (!saved) return;

    if (saved.vaultId === activeVaultId) {
        vaultNotes.push(saved);
        deletedVaultCount = Math.max(0, deletedVaultCount - 1);
        updateTrashBadge();
        if (priorSameBase.length === 1) {
            await disambiguateExistingOwnerInVault(priorSameBase[0].path, new Set([saved.id]));
        }
        linkIndex = buildLinkIndex(vaultNotes);
        expandFoldersForPath(saved.path);
        sync?.markDirty();
        els.trashModal.hidden = true;
        await selectNote(saved.id, { recordHistory: true });
        showToast(`已恢复笔记「${noteDisplayName(saved.path)}」`);
    }
}

/* ---------- Pairing URL Auto-detection (#sync=...) ---------- */

async function checkPairingHash() {
    const hash = window.location.hash || '';
    if (!hash.includes('sync=')) return;
    try {
        const decoded = await decodePairingCode(hash);
        history.replaceState(null, '', window.location.pathname + window.location.search);
        const ok = await askConfirm({
            title: '检测到云同步配对链接',
            desc: `是否连接至 ${decoded.endpoint} 并开始同步 mini-ob？`,
            okText: '立即连接',
            danger: false,
        });
        if (!ok) return;
        await sync.connect(decoded);
        showToast('配对成功，已完成首次同步');
    } catch (err) {
        showToast(err?.message || '配对链接无效', 'error');
    }
}

/* ---------- Version Upgrade Toast & Service Worker ---------- */

function checkVersionUpgrade() {
    try {
        const prev = localStorage.getItem(VERSION_KEY);
        localStorage.setItem(VERSION_KEY, APP_VERSION);
        if (prev && prev !== APP_VERSION) {
            showToast(`mini-ob 已更新至 v${APP_VERSION}：${RELEASES[0].note}`, 'info', 4200);
        }
    } catch { /* ignore */ }
}

function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
    }
}

/* ---------- Event Wiring ---------- */

function bindEvents() {
    // Sidebar & Vault controls
    $('btn-toggle-sidebar').addEventListener('click', () => toggleSidebar());
    els.sidebarScrim.addEventListener('click', () => closeMobileDrawers());
    $('btn-vault-menu').addEventListener('click', () => openVaultModal());
    $('btn-new-note').addEventListener('click', () => createNote());
    $('btn-new-folder').addEventListener('click', () => promptCreateFolder());
    $('btn-empty-new').addEventListener('click', () => createNote());
    $('btn-quick-open-side').addEventListener('click', () => openSwitcher());
    $('btn-quick-open-top').addEventListener('click', () => openSwitcher());
    $('btn-empty-quick').addEventListener('click', () => openSwitcher());

    // Topbar clickable folder breadcrumb
    els.noteFolderCrumb.addEventListener('click', (e) => {
        const seg = e.target.closest('[data-crumb-folder]');
        if (seg) revealFolderInSidebar(seg.dataset.crumbFolder);
    });

    // History navigation
    els.btnHistBack.addEventListener('click', () => navigateHistory(-1));
    els.btnHistFwd.addEventListener('click', () => navigateHistory(1));

    // Sidebar filter
    els.sidebarFilter.addEventListener('input', () => {
        filterQuery = els.sidebarFilter.value;
        els.btnFilterClear.hidden = !filterQuery;
        renderSidebarTree();
    });
    els.btnFilterClear.addEventListener('click', () => {
        filterQuery = '';
        els.sidebarFilter.value = '';
        els.btnFilterClear.hidden = true;
        renderSidebarTree();
    });

    const openNoteContextMenu = (x, y, noteId, anchorEl) => {
        if (!vaultNotes.some(n => n.id === noteId)) return;
        openContextMenu(x, y, [
            { label: '重命名', icon: '#i-edit', run: () => promptRenameNote(noteId) },
            { label: '移动到文件夹…', icon: '#i-folder', run: () => promptMoveNote(noteId) },
            { label: '历史版本', icon: '#i-history', run: () => openHistoryModal(noteId) },
            { label: '创建副本', icon: '#i-copy', run: () => duplicateNoteById(noteId) },
            { label: '复制双链 [[...]]', icon: '#i-link', run: () => copyNoteWikilink(noteId) },
            { label: '导出为 .md', icon: '#i-download', run: () => exportNoteMarkdown(noteId) },
            { type: 'sep' },
            { label: '删除笔记', icon: '#i-trash', danger: true, run: ({ anchor } = {}) => deleteNoteById(noteId, { anchor }) },
        ], anchorEl);
    };

    const openFolderContextMenu = (x, y, folderPath, anchorEl) => {
        const hasSubfolders = getSubfoldersInFolder(folderPath).length > 0;
        const curNewNoteCfg = getVaultNewNoteConfig(activeVaultId);
        const isCurrentDefault = curNewNoteCfg.mode === 'folder'
            && curNewNoteCfg.folder.toLowerCase() === folderPath.toLowerCase();
        const items = [
            { label: '在此新建笔记', icon: '#i-plus', run: () => createNote('', null, { folder: folderPath }) },
            { label: '新建子文件夹', icon: '#i-folder-plus', run: () => promptCreateFolder(folderPath) },
            {
                label: '导入 .md 文件到此',
                icon: '#i-upload',
                run: () => {
                    pendingImportFolder = folderPath;
                    els.mdFileInput.click();
                },
            },
            { type: 'sep' },
            isCurrentDefault
                ? {
                    label: '取消新笔记默认目录',
                    icon: '#i-folder',
                    run: () => {
                        setVaultNewNoteConfig({ mode: 'root', folder: '' }, activeVaultId);
                        renderSidebarTree();
                        showToast('已恢复新笔记默认存放至 Vault 根目录');
                    },
                }
                : {
                    label: '设为新笔记默认目录',
                    icon: '#i-folder',
                    run: () => {
                        setVaultNewNoteConfig({ mode: 'folder', folder: folderPath }, activeVaultId);
                        renderSidebarTree();
                        showToast(`已将「${folderPath}」设为新笔记默认目录`);
                    },
                },
            { label: '重命名 / 移动文件夹', icon: '#i-edit', run: () => promptRenameFolder(folderPath) },
        ];
        if (hasSubfolders) {
            items.push(
                { label: '展开全部子目录', icon: '#i-folder-open', run: () => setSubtreeCollapsed(folderPath, false) },
                { label: '折叠全部子目录', icon: '#i-folder', run: () => setSubtreeCollapsed(folderPath, true) },
            );
        }
        items.push(
            { type: 'sep' },
            { label: '删除文件夹', icon: '#i-trash', danger: true, run: ({ anchor } = {}) => deleteFolder(folderPath, { anchor }) },
        );
        openContextMenu(x, y, items, anchorEl);
    };

    const openEmptyTreeContextMenu = (x, y) => {
        const hasFolders = collectAllFolderPaths().length > 0;
        const emptyItems = [
            { label: '新建笔记', icon: '#i-plus', run: () => createNote() },
            { label: '新建文件夹', icon: '#i-folder-plus', run: () => promptCreateFolder() },
            {
                label: '导入 .md 文件',
                icon: '#i-upload',
                run: () => {
                    pendingImportFolder = '';
                    els.mdFileInput.click();
                },
            },
        ];
        if (hasFolders) {
            emptyItems.push(
                { type: 'sep' },
                { label: '展开全部文件夹', icon: '#i-folder-open', run: () => setAllFoldersCollapsed(false) },
                { label: '折叠全部文件夹', icon: '#i-folder', run: () => setAllFoldersCollapsed(true) },
            );
        }
        emptyItems.push(
            { type: 'sep' },
            { label: '最近删除（回收站）', icon: '#i-trash', run: () => openTrashModal() },
        );
        openContextMenu(x, y, emptyItems, null);
    };

    const toggleFolderRow = (folderKey) => {
        const next = { ...(settings.collapsedFolders || {}) };
        if (next[folderKey]) delete next[folderKey];
        else next[folderKey] = true;
        saveSettingsPatch({ collapsedFolders: next });
        renderSidebarTree();
    };

    // File tree clicks (notes, folders, and ⋯ menu buttons)
    els.fileTree.addEventListener('click', (e) => {
        const noteMenuBtn = e.target.closest('[data-note-menu]');
        if (noteMenuBtn) {
            e.stopPropagation();
            const rect = noteMenuBtn.getBoundingClientRect();
            const row = noteMenuBtn.closest('[data-note-id]');
            openNoteContextMenu(rect.right - 160, rect.bottom + 4, noteMenuBtn.dataset.noteMenu, row);
            return;
        }
        const folderMenuBtn = e.target.closest('[data-folder-menu]');
        if (folderMenuBtn) {
            e.stopPropagation();
            const rect = folderMenuBtn.getBoundingClientRect();
            const row = folderMenuBtn.closest('[data-folder-path]');
            openFolderContextMenu(rect.right - 160, rect.bottom + 4, folderMenuBtn.dataset.folderMenu, row);
            return;
        }
        const noteBtn = e.target.closest('[data-note-id]');
        if (noteBtn) {
            selectNote(noteBtn.dataset.noteId, { recordHistory: true });
            return;
        }
        const folderBtn = e.target.closest('[data-folder-key]');
        if (folderBtn) {
            toggleFolderRow(folderBtn.dataset.folderKey);
        }
    });

    // Keyboard activation for tree rows
    els.fileTree.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.closest('button')) return;
        const noteRow = e.target.closest('[data-note-id]');
        if (noteRow) {
            e.preventDefault();
            selectNote(noteRow.dataset.noteId, { recordHistory: true });
            return;
        }
        const folderRow = e.target.closest('[data-folder-key]');
        if (folderRow) {
            e.preventDefault();
            toggleFolderRow(folderRow.dataset.folderKey);
        }
    });

    // File tree right-click context menu
    els.fileTree.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const noteBtn = e.target.closest('[data-note-id]');
        if (noteBtn) {
            openNoteContextMenu(e.clientX, e.clientY, noteBtn.dataset.noteId, noteBtn);
            return;
        }

        const folderBtn = e.target.closest('[data-folder-path]');
        if (folderBtn) {
            openFolderContextMenu(e.clientX, e.clientY, folderBtn.dataset.folderPath, folderBtn);
            return;
        }

        const emptyDrop = e.target.closest('[data-folder-drop]');
        if (emptyDrop) {
            const folderPath = emptyDrop.dataset.folderDrop;
            const groupRow = emptyDrop.closest('[data-folder-group]')?.querySelector(':scope > [data-folder-path]') || null;
            openFolderContextMenu(e.clientX, e.clientY, folderPath, groupRow);
            return;
        }

        openEmptyTreeContextMenu(e.clientX, e.clientY);
    });

    // File tree drag & drop (move notes/folders across multi-level directories or drop .md files)
    let treeDragState = null; // { type: 'note', id } | { type: 'folder', path }
    let dragExpandTimer = null;
    let dragExpandTarget = '';

    const clearTreeDropIndicators = () => {
        clearTimeout(dragExpandTimer);
        dragExpandTimer = null;
        dragExpandTarget = '';
        els.fileTree.classList.remove('is-root-drop-target');
        els.fileTree.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
    };

    const resolveDropTarget = (eventTarget) => {
        const folderRow = eventTarget.closest('[data-folder-path]');
        if (folderRow) {
            return { folderPath: folderRow.dataset.folderPath, highlightEl: folderRow };
        }
        const folderGroup = eventTarget.closest('[data-folder-group]');
        if (folderGroup) {
            const groupPath = folderGroup.dataset.folderGroup;
            const groupRow = folderGroup.querySelector(':scope > [data-folder-path]') || folderGroup;
            return { folderPath: groupPath, highlightEl: groupRow };
        }
        return { folderPath: '', highlightEl: null };
    };

    const canDropTreeItem = (dragItem, targetFolder) => {
        if (!dragItem) return false;
        const cleanTarget = normalizeFolderPath(targetFolder);
        if (dragItem.type === 'note') {
            const note = vaultNotes.find(n => n.id === dragItem.id);
            if (!note) return false;
            return noteFolder(note.path) !== cleanTarget;
        }
        if (dragItem.type === 'folder') {
            const src = normalizeFolderPath(dragItem.path);
            if (!src) return false;
            if (noteFolder(src) === cleanTarget) return false;
            const srcLower = src.toLowerCase();
            const tgtLower = cleanTarget.toLowerCase();
            if (tgtLower === srcLower || tgtLower.startsWith(`${srcLower}/`)) return false;
            return true;
        }
        return false;
    };

    els.fileTree.addEventListener('dragstart', (e) => {
        if (filterQuery.trim()) {
            e.preventDefault();
            return;
        }
        const noteRow = e.target.closest('[data-note-id]');
        if (noteRow) {
            treeDragState = { type: 'note', id: noteRow.dataset.noteId };
            noteRow.classList.add('is-dragging');
            els.fileTree.classList.add('is-tree-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('application/x-mini-ob-tree', JSON.stringify(treeDragState));
            e.dataTransfer.setData('text/plain', noteRow.dataset.noteId);
            closeContextMenu();
            return;
        }
        const folderRow = e.target.closest('[data-folder-path]');
        if (folderRow) {
            treeDragState = { type: 'folder', path: folderRow.dataset.folderPath };
            folderRow.classList.add('is-dragging');
            els.fileTree.classList.add('is-tree-dragging');
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('application/x-mini-ob-tree', JSON.stringify(treeDragState));
            e.dataTransfer.setData('text/plain', folderRow.dataset.folderPath);
            closeContextMenu();
        }
    });

    els.fileTree.addEventListener('dragover', (e) => {
        const isFileDrop = !treeDragState && [...(e.dataTransfer?.types || [])].includes('Files');
        if (!treeDragState && !isFileDrop) return;

        const { folderPath, highlightEl } = resolveDropTarget(e.target);
        if (treeDragState && !canDropTreeItem(treeDragState, folderPath)) {
            clearTreeDropIndicators();
            return;
        }

        e.preventDefault();
        e.dataTransfer.dropEffect = isFileDrop ? 'copy' : 'move';

        // Highlight drop target
        els.fileTree.querySelectorAll('.is-drop-target').forEach(el => {
            if (el !== highlightEl) el.classList.remove('is-drop-target');
        });
        if (highlightEl) {
            highlightEl.classList.add('is-drop-target');
            els.fileTree.classList.remove('is-root-drop-target');
        } else {
            els.fileTree.classList.add('is-root-drop-target');
        }

        // Auto-expand collapsed folder after brief hover while dragging
        const hoveredRow = e.target.closest('[data-folder-path]');
        const hoverPath = hoveredRow ? hoveredRow.dataset.folderPath : '';
        if (hoverPath && hoveredRow && !hoveredRow.classList.contains('is-open')) {
            if (dragExpandTarget !== hoverPath) {
                clearTimeout(dragExpandTimer);
                dragExpandTarget = hoverPath;
                const key = hoveredRow.dataset.folderKey;
                dragExpandTimer = setTimeout(() => {
                    dragExpandTimer = null;
                    if (!key || !settings.collapsedFolders?.[key]) return;
                    const next = { ...(settings.collapsedFolders || {}) };
                    delete next[key];
                    saveSettingsPatch({ collapsedFolders: next });
                    renderSidebarTree();
                }, 450);
            }
        } else if (dragExpandTarget) {
            clearTimeout(dragExpandTimer);
            dragExpandTimer = null;
            dragExpandTarget = '';
        }
    });

    els.fileTree.addEventListener('dragleave', (e) => {
        if (!els.fileTree.contains(e.relatedTarget)) {
            clearTreeDropIndicators();
        }
    });

    els.fileTree.addEventListener('dragend', () => {
        treeDragState = null;
        els.fileTree.classList.remove('is-tree-dragging');
        els.fileTree.querySelectorAll('.is-dragging').forEach(el => el.classList.remove('is-dragging'));
        clearTreeDropIndicators();
    });

    els.fileTree.addEventListener('drop', async (e) => {
        const dragItem = treeDragState;
        const { folderPath } = resolveDropTarget(e.target);
        treeDragState = null;
        els.fileTree.classList.remove('is-tree-dragging');
        els.fileTree.querySelectorAll('.is-dragging').forEach(el => el.classList.remove('is-dragging'));
        clearTreeDropIndicators();

        if (dragItem) {
            e.preventDefault();
            if (!canDropTreeItem(dragItem, folderPath)) return;
            if (dragItem.type === 'note') {
                await moveNoteToFolder(dragItem.id, folderPath);
            } else if (dragItem.type === 'folder') {
                const base = dragItem.path.includes('/')
                    ? dragItem.path.slice(dragItem.path.lastIndexOf('/') + 1)
                    : dragItem.path;
                const nextFolder = folderPath ? `${folderPath}/${base}` : base;
                await renameOrMoveFolder(dragItem.path, nextFolder, { toastPrefix: '已移动文件夹' });
            }
            return;
        }

        const files = e.dataTransfer?.files;
        if (files && files.length) {
            const mdFiles = [...files].filter(f => /\.(md|markdown|txt)$/i.test(f.name));
            if (mdFiles.length) {
                e.preventDefault();
                await importMarkdownFiles(mdFiles, folderPath);
            }
        }
    });

    els.fileTree.addEventListener('scroll', () => {
        if (ctxMenuState) closeContextMenu();
    }, { passive: true });

    els.contextMenu.addEventListener('contextmenu', (e) => e.preventDefault());
    els.contextMenu.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ctx-idx]');
        if (!btn) return;
        const idx = Number(btn.dataset.ctxIdx);
        const item = ctxMenuState?.actionItems?.[idx];
        const anchorEl = ctxMenuState?.anchorEl || null;
        const btnRect = btn.getBoundingClientRect();
        const isPointer = e.clientX !== 0 || e.clientY !== 0;
        const anchor = {
            x: isPointer ? e.clientX : btnRect.left + btnRect.width / 2,
            y: isPointer ? e.clientY : btnRect.top + btnRect.height / 2,
            anchorEl,
        };
        closeContextMenu();
        if (item?.run) item.run({ anchor });
    });
    els.contextMenu.addEventListener('keydown', (e) => {
        if (!ctxMenuState) return;
        const btns = [...els.contextMenu.querySelectorAll('[role="menuitem"]')];
        if (!btns.length) return;
        const curIdx = btns.indexOf(document.activeElement);
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            btns[(curIdx + 1) % btns.length].focus();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            btns[(curIdx - 1 + btns.length) % btns.length].focus();
        } else if (e.key === 'Home') {
            e.preventDefault();
            btns[0].focus();
        } else if (e.key === 'End') {
            e.preventDefault();
            btns[btns.length - 1].focus();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeContextMenu();
        }
    });
    document.addEventListener('pointerdown', (e) => {
        if (ctxMenuState && !els.contextMenu.contains(e.target)) {
            closeContextMenu();
        }
    });

    // Note title rename (Obsidian-style Inline Title + synced Topbar Title)
    if (els.inlineTitle) {
        els.inlineTitle.addEventListener('input', () => {
            const el = els.inlineTitle;
            if (/[\r\n]/.test(el.value)) {
                const start = el.selectionStart;
                const cleaned = el.value.replace(/[\r\n]+/g, ' ');
                const delta = el.value.length - cleaned.length;
                el.value = cleaned;
                const nextPos = Math.max(0, start - delta);
                el.setSelectionRange(nextPos, nextPos);
            }
            titleDraftDirty = true;
            els.noteTitleInput.value = el.value;
            if (els.previewInlineTitle) els.previewInlineTitle.textContent = el.value;
            autoSizeInlineTitle();
        });
        els.inlineTitle.addEventListener('keydown', async (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            const el = els.inlineTitle;
            const noMod = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
            if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey) {
                e.preventDefault();
                await commitPendingTitleRename(el.value);
                if (els.workspace.getAttribute('data-mode') !== 'preview') {
                    editor?.focus('start');
                }
                return;
            }
            if (e.key === 'ArrowDown' && noMod) {
                const collapsedAtEnd = el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length;
                const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 36;
                const isSingleLine = el.offsetHeight < lineHeight * 1.65;
                if (collapsedAtEnd || isSingleLine) {
                    e.preventDefault();
                    await commitPendingTitleRename(el.value);
                    if (els.workspace.getAttribute('data-mode') !== 'preview') {
                        editor?.focus('start');
                    }
                }
                return;
            }
            if (e.key === 'ArrowRight' && noMod) {
                if (el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length) {
                    e.preventDefault();
                    await commitPendingTitleRename(el.value);
                    if (els.workspace.getAttribute('data-mode') !== 'preview') {
                        editor?.focus('start');
                    }
                }
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                titleDraftDirty = false;
                renderTitleBar(getActiveNote());
                el.blur();
            }
        });
        els.inlineTitle.addEventListener('blur', () => {
            commitPendingTitleRename(els.inlineTitle.value);
        });
        if (typeof ResizeObserver !== 'undefined') {
            const titleRo = new ResizeObserver(() => autoSizeInlineTitle());
            titleRo.observe(els.inlineTitle);
        }
    }

    els.noteTitleInput.addEventListener('input', () => {
        titleDraftDirty = true;
        if (els.inlineTitle) {
            els.inlineTitle.value = els.noteTitleInput.value;
            autoSizeInlineTitle();
        }
        if (els.previewInlineTitle) {
            els.previewInlineTitle.textContent = els.noteTitleInput.value;
        }
    });
    els.noteTitleInput.addEventListener('keydown', async (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            await commitPendingTitleRename(els.noteTitleInput.value);
            els.noteTitleInput.blur();
            if (els.workspace.getAttribute('data-mode') !== 'preview') {
                editor?.focus();
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            titleDraftDirty = false;
            renderTitleBar(getActiveNote());
            els.noteTitleInput.blur();
        }
    });
    els.noteTitleInput.addEventListener('blur', () => {
        commitPendingTitleRename(els.noteTitleInput.value);
    });

    // Reading mode toggle
    els.btnToggleRead.addEventListener('click', () => cycleViewMode());

    // Image & delete buttons
    els.btnInsertImage.addEventListener('click', () => els.imageFileInput.click());
    $('btn-bar-image').addEventListener('click', () => els.imageFileInput.click());
    els.imageFileInput.addEventListener('change', async () => {
        await handleImageFiles(els.imageFileInput.files);
        els.imageFileInput.value = '';
    });
    els.btnDeleteNote.addEventListener('click', () => {
        const rect = els.btnDeleteNote.getBoundingClientRect();
        deleteActiveNote({
            anchor: {
                x: rect.right,
                y: rect.bottom + 8,
                placement: 'below-end',
            },
        });
    });
    els.btnNoteHistory.addEventListener('click', () => openHistoryModal(activeNoteId));
    els.btnTrashSide.addEventListener('click', () => openTrashModal());

    // Version History Modal events
    els.historyModal.addEventListener('click', (e) => {
        if (e.target === els.historyModal) { els.historyModal.hidden = true; return; }
        const delBtn = e.target.closest('[data-del-rev]');
        if (delBtn) {
            e.stopPropagation();
            deleteHistoryRevisionById(delBtn.dataset.delRev);
            return;
        }
        const item = e.target.closest('[data-rev-id]');
        if (item) {
            selectHistoryRevision(item.dataset.revId);
        }
    });
    els.historyList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const item = e.target.closest('[data-rev-id]');
        if (item) {
            e.preventDefault();
            selectHistoryRevision(item.dataset.revId);
        }
    });
    els.historyModeSeg.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-hist-mode]');
        if (btn) setHistoryViewMode(btn.dataset.histMode);
    });
    els.btnHistorySnapshot.addEventListener('click', () => createManualSnapshotForHistory());
    els.btnHistoryCopy.addEventListener('click', () => copySelectedHistoryRevision());
    els.btnHistorySaveCopy.addEventListener('click', () => saveSelectedHistoryRevisionAsCopy());
    els.btnHistoryRestore.addEventListener('click', () => restoreSelectedHistoryRevision());

    // Trash Modal events
    els.trashModal.addEventListener('click', (e) => {
        if (e.target === els.trashModal) { els.trashModal.hidden = true; return; }
        const item = e.target.closest('[data-trash-id]');
        if (item) {
            trashState.selectedId = item.dataset.trashId;
            renderTrashModal();
        }
    });
    els.trashList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const item = e.target.closest('[data-trash-id]');
        if (item) {
            e.preventDefault();
            trashState.selectedId = item.dataset.trashId;
            renderTrashModal();
        }
    });
    els.btnTrashRestore.addEventListener('click', () => {
        const sel = getSelectedTrashNote();
        if (sel) restoreDeletedNoteById(sel.id);
    });
    els.btnTrashHistory.addEventListener('click', () => {
        const sel = getSelectedTrashNote();
        if (sel) openHistoryModal(sel.id);
    });

    // Mobile format bar (preventDefault on mousedown keeps editor caret intact)
    const mobileBar = $('mobile-format-bar');
    mobileBar.addEventListener('mousedown', (e) => {
        if (e.target.closest('button')) e.preventDefault();
    });
    mobileBar.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn) return;
        if (btn.dataset.wrap) {
            wrapSelection(btn.dataset.wrap);
        } else if (btn.dataset.ins) {
            insertAtCursor(btn.dataset.ins);
            if (btn.dataset.triggerLink) checkWikilinkTrigger();
        }
    });

    // Conflict banner
    els.btnOpenConflictCopy.addEventListener('click', () => {
        const info = pendingConflictMap.get(activeNoteId);
        if (info) selectNote(info.conflictNoteId, { recordHistory: true });
    });
    els.btnDismissConflict.addEventListener('click', () => {
        pendingConflictMap.delete(activeNoteId);
        renderConflictBanner();
    });

    // Obsidian-style Live Preview Editor
    const openWikilink = async ({ target, noteId }) => {
        if (noteId && vaultNotes.some(n => n.id === noteId)) {
            await selectNote(noteId, { recordHistory: true });
        } else {
            await openOrCreateByTarget(target);
        }
    };

    const filterByTag = (tag) => {
        const q = `#${tag}`;
        filterQuery = q;
        els.sidebarFilter.value = q;
        els.btnFilterClear.hidden = false;
        if (isMobileLayout()) toggleSidebar(true);
        else if (!settings.sidebarOpen) toggleSidebar(true);
        renderSidebarTree();
    };

    editor = createLiveEditor({
        container: els.liveEditorEl,
        getVaultNotes: () => vaultNotes,
        getCachedImageUrl: (id) => images.getCachedUrl(id),
        hydrateImages: (el) => images.hydrateContainer(el),
        onChange: () => {
            scheduleEditorSave();
            checkWikilinkTrigger({ open: true });
        },
        onSelectionChange: () => {
            checkWikilinkTrigger({ open: false });
        },
        onWikilinkClick: (info) => { openWikilink(info); },
        onTagClick: (tag) => filterByTag(tag),
        onImageClick: (src) => {
            els.lightboxImg.src = src;
            els.lightbox.hidden = false;
        },
        onCopyCode: (code) => {
            navigator.clipboard?.writeText(code).then(() => showToast('已复制代码')).catch(() => {});
        },
        onImagePaste: (files) => handleImageFiles(files),
        onExitTop: () => {
            if (settings.showInlineTitle === false || !els.inlineTitle) return false;
            els.inlineTitle.focus();
            const len = els.inlineTitle.value.length;
            els.inlineTitle.setSelectionRange(len, len);
            els.editorWrap.scrollTop = 0;
            return true;
        },
        onKeyDown: (e) => {
            // Wikilink popup navigation
            if (wlState && !els.wikilinkMenu.hidden) {
                const noMod = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    if (!noMod || wlState.items.length <= 1) {
                        hideWikilinkMenu();
                        return false;
                    }
                    e.preventDefault();
                    const delta = e.key === 'ArrowDown' ? 1 : -1;
                    wlState.selected = (wlState.selected + delta + wlState.items.length) % wlState.items.length;
                    renderWikilinkMenu();
                    return true;
                }
                if ((e.key === 'Enter' || e.key === 'Tab') && noMod) {
                    e.preventDefault();
                    applyWikilinkSelection();
                    return true;
                }
                if (e.key === 'Escape') {
                    e.preventDefault();
                    hideWikilinkMenu();
                    return true;
                }
            }
            return false;
        },
    });

    els.liveEditorEl.addEventListener('blur', () => {
        setTimeout(() => {
            if (document.activeElement && els.wikilinkMenu.contains(document.activeElement)) return;
            hideWikilinkMenu();
        }, 140);
    });

    els.wikilinkMenu.addEventListener('mousedown', (e) => {
        const opt = e.target.closest('[data-wl-idx]');
        if (opt) {
            e.preventDefault();
            applyWikilinkSelection(Number(opt.dataset.wlIdx));
        }
    });

    // Clicking empty margin/bottom space inside editorWrap focuses the editor
    els.editorWrap.addEventListener('click', (e) => {
        if (e.target === els.editorWrap && els.workspace.getAttribute('data-mode') !== 'preview') {
            editor?.focus(true);
        }
    });

    // Drag & drop image onto editor
    let dragDepth = 0;
    els.editorWrap.addEventListener('dragenter', (e) => {
        if ([...(e.dataTransfer?.types || [])].includes('Files')) {
            dragDepth++;
            els.dropOverlay.hidden = false;
        }
    });
    els.editorWrap.addEventListener('dragover', (e) => {
        if ([...(e.dataTransfer?.types || [])].includes('Files')) {
            e.preventDefault();
        }
    });
    els.editorWrap.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) els.dropOverlay.hidden = true;
    });
    els.editorWrap.addEventListener('drop', (e) => {
        dragDepth = 0;
        els.dropOverlay.hidden = true;
        const files = e.dataTransfer?.files;
        if (files && files.length) {
            const imgs = [...files].filter(f => f.type.startsWith('image/'));
            if (imgs.length) {
                e.preventDefault();
                handleImageFiles(imgs);
            }
        }
    });

    // Reading View interactions: wikilinks, task checkboxes, tags, code copy, image lightbox
    els.previewBody.addEventListener('click', async (e) => {
        const wl = e.target.closest('.wikilink');
        if (wl) {
            e.preventDefault();
            await openWikilink({ target: wl.dataset.wikilink, noteId: wl.dataset.noteId || '' });
            return;
        }

        const cb = e.target.closest('.md-task-cb');
        if (cb) {
            const lineIdx = Number(cb.dataset.taskLine);
            const note = getActiveNote();
            if (note && Number.isInteger(lineIdx) && editor) {
                const updated = toggleTaskAtLine(editor.getValue(), lineIdx);
                editor.setValue(updated, { preserveSelection: false, resetHistory: false });
                await persistEditorContentNow();
                renderPreview(updated);
            }
            return;
        }

        const tag = e.target.closest('.md-tag');
        if (tag) {
            filterByTag(tag.dataset.tag);
            return;
        }

        const copyBtn = e.target.closest('.md-code-copy');
        if (copyBtn) {
            const code = copyBtn.parentElement?.querySelector('code')?.textContent || '';
            navigator.clipboard?.writeText(code).then(() => showToast('已复制代码')).catch(() => {});
            return;
        }

        const img = e.target.closest('.md-img');
        if (img && img.src) {
            els.lightboxImg.src = img.src;
            els.lightbox.hidden = false;
        }
    });

    // Right sidebar: Backlinks / Outgoing links
    els.btnToggleLinks.addEventListener('click', () => toggleLinksPanel());
    els.btnCloseLinksDock.addEventListener('click', () => toggleLinksPanel(false));
    els.linksDockBody.addEventListener('click', (e) => {
        const jumpNote = e.target.closest('[data-jump-note]');
        if (jumpNote) {
            selectNote(jumpNote.dataset.jumpNote, { recordHistory: true });
            return;
        }
        const jumpWl = e.target.closest('[data-jump-wikilink]');
        if (jumpWl) {
            openOrCreateByTarget(jumpWl.dataset.jumpWikilink);
        }
    });

    // Quick Switcher events
    els.switcherModal.addEventListener('click', (e) => {
        if (e.target === els.switcherModal) closeSwitcher();
    });
    els.switcherInput.addEventListener('input', () => updateSwitcherList(els.switcherInput.value));
    els.switcherInput.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (switcherItems.length) {
                switcherSel = (switcherSel + 1) % switcherItems.length;
                renderSwitcherItems();
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (switcherItems.length) {
                switcherSel = (switcherSel - 1 + switcherItems.length) % switcherItems.length;
                renderSwitcherItems();
            }
        } else if (e.key === 'Enter') {
            e.preventDefault();
            confirmSwitcherSelection();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeSwitcher();
        }
    });
    els.switcherList.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-sw-idx]');
        if (btn) confirmSwitcherSelection(Number(btn.dataset.swIdx));
    });

    // Vault Modal events
    els.vaultModal.addEventListener('click', (e) => {
        if (e.target === els.vaultModal) { els.vaultModal.hidden = true; return; }
        const sw = e.target.closest('[data-switch-vault]');
        if (sw) {
            els.vaultModal.hidden = true;
            switchVault(sw.dataset.switchVault);
            return;
        }
        const ren = e.target.closest('[data-rename-vault]');
        if (ren) { renameVault(ren.dataset.renameVault); return; }
        const del = e.target.closest('[data-delete-vault]');
        if (del) { deleteVault(del.dataset.deleteVault); }
    });
    els.formNewVault.addEventListener('submit', (e) => {
        e.preventDefault();
        createVault(els.newVaultName.value);
    });

    // Settings Modal & Sync Controls
    const openSyncOrSyncNow = () => {
        if (!sync?.isConfigured()) openSettingsModal('sync');
        else sync.syncNow({ manual: true });
    };
    els.btnSyncSide.addEventListener('click', openSyncOrSyncNow);
    els.btnSyncTop.addEventListener('click', openSyncOrSyncNow);
    $('btn-settings-side').addEventListener('click', () => openSettingsModal('general'));
    $('btn-settings-top').addEventListener('click', () => openSettingsModal('general'));

    els.settingsModal.addEventListener('click', (e) => {
        if (e.target === els.settingsModal) { els.settingsModal.hidden = true; return; }
        const tab = e.target.closest('[data-tab]');
        if (tab) switchSettingsTab(tab.dataset.tab);
    });

    document.querySelectorAll('[data-close-modal]').forEach(btn => {
        btn.addEventListener('click', () => {
            const target = $(btn.dataset.closeModal);
            if (target) target.hidden = true;
        });
    });

    els.setTheme.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-theme-val]');
        if (!btn) return;
        const val = btn.dataset.themeVal;
        saveSettingsPatch({ theme: val === 'light' || val === 'dark' ? val : 'auto' });
    });
    window.addEventListener('storage', (e) => {
        if (e.key === SETTINGS_KEY) {
            settings = readSettings();
            applyGlobalSettingsToDom();
            renderSidebarTree();
            if (!els.settingsModal.hidden) syncNewNoteFolderControls();
        }
    });
    els.setFontSize.addEventListener('change', () => saveSettingsPatch({ fontSize: els.setFontSize.value }));
    els.setInlineTitle?.addEventListener('change', () => saveSettingsPatch({ showInlineTitle: els.setInlineTitle.checked }));
    els.setCompress.addEventListener('change', () => saveSettingsPatch({ compressImages: els.setCompress.checked }));
    els.setBacklinks.addEventListener('change', () => saveSettingsPatch({ showBacklinks: els.setBacklinks.checked }));

    const commitDefaultNewNoteFolder = ({ silent = false } = {}) => {
        if (!els.setNewNoteFolder) return;
        const raw = els.setNewNoteFolder.value;
        const check = validatePathInput(raw, { allowEmpty: true, kind: '默认目录' });
        if (!check.ok) {
            if (!silent) {
                showToast(check.message, 'warn');
                els.setNewNoteFolder.value = getVaultNewNoteConfig(activeVaultId).folder;
            }
            return;
        }
        const resolved = check.value ? resolveExistingFolderCasing(check.value) : '';
        setVaultNewNoteConfig({ folder: resolved }, activeVaultId);
        if (!silent) {
            els.setNewNoteFolder.value = resolved;
        }
        renderSidebarTree();
    };

    els.setNewNoteLocation.addEventListener('change', () => {
        const mode = els.setNewNoteLocation.value;
        setVaultNewNoteConfig({ mode }, activeVaultId);
        syncNewNoteFolderControls();
        renderSidebarTree();
        if (mode === 'folder' && els.setNewNoteFolder && !els.setNewNoteFolder.value.trim()) {
            els.setNewNoteFolder.focus();
        }
    });
    els.setNewNoteFolder.addEventListener('input', () => {
        commitDefaultNewNoteFolder({ silent: true });
    });
    els.setNewNoteFolder.addEventListener('change', () => {
        commitDefaultNewNoteFolder({ silent: false });
    });
    els.setNewNoteFolder.addEventListener('blur', () => {
        commitDefaultNewNoteFolder({ silent: false });
    });
    els.setNewNoteFolder.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            commitDefaultNewNoteFolder({ silent: false });
            els.setNewNoteFolder.blur();
        }
    });

    $('btn-export-vault').addEventListener('click', () => exportCurrentVaultJson());
    $('btn-import-md').addEventListener('click', () => {
        pendingImportFolder = '';
        els.mdFileInput.click();
    });
    $('btn-import-json').addEventListener('click', () => els.jsonFileInput.click());
    $('btn-open-trash-settings').addEventListener('click', () => {
        els.settingsModal.hidden = true;
        openTrashModal();
    });
    $('btn-prune-history').addEventListener('click', async () => {
        const ok = await askConfirm({
            title: '清理旧的自动历史快照？',
            desc: '将为每篇笔记保留最近 5 条自动快照以及全部手动快照，更早的自动快照会被清除以释放本地空间。',
            okText: '清理旧快照',
            danger: true,
        });
        if (!ok) return;
        const removed = await db.clearAutoRevisions({ keepLatestPerNote: 5 });
        revisions.invalidate();
        await refreshSettingsModal();
        showToast(removed > 0 ? `已清理 ${removed} 条旧自动快照` : '暂无可清理的旧自动快照');
    });
    els.mdFileInput.addEventListener('change', async () => {
        const targetFolder = pendingImportFolder;
        pendingImportFolder = '';
        await importMarkdownFiles(els.mdFileInput.files, targetFolder);
        els.mdFileInput.value = '';
        refreshSettingsModal();
    });
    els.jsonFileInput.addEventListener('change', async () => {
        await importVaultJson(els.jsonFileInput.files?.[0]);
        els.jsonFileInput.value = '';
        refreshSettingsModal();
    });

    $('btn-sync-connect').addEventListener('click', async () => {
        const btn = $('btn-sync-connect');
        btn.disabled = true;
        btn.textContent = '连接中…';
        try {
            await sync.connect({
                endpoint: els.syncEndpoint.value,
                token: els.syncToken.value,
            });
            images.clearFailedCache();
            editor?.refreshRendered();
            renderPreview();
            await refreshSettingsModal();
        } catch (err) {
            showToast(err?.message || '连接失败', 'error', 4000);
        } finally {
            btn.disabled = false;
            btn.textContent = '测试并连接';
        }
    });

    $('btn-sync-pair-import').addEventListener('click', async () => {
        try {
            const parsed = await decodePairingCode(els.syncPairInput.value);
            els.syncEndpoint.value = parsed.endpoint;
            els.syncToken.value = parsed.token;
            els.syncPairInput.value = '';
            showToast('配对码已解析，点击「测试并连接」即可启用');
        } catch (err) {
            showToast(err?.message || '配对码解析失败', 'error');
        }
    });

    $('btn-sync-manual').addEventListener('click', async () => {
        await flushPendingSave();
        await sync.syncNow({ manual: true });
        await refreshSettingsModal();
    });

    $('btn-sync-copy-pair').addEventListener('click', async () => {
        const cfg = sync.getConfig();
        if (!cfg) return;
        try {
            const code = await encodePairingCode(cfg);
            const url = `${window.location.origin}${window.location.pathname}#sync=${encodeURIComponent(code)}`;
            await navigator.clipboard.writeText(url);
            showToast('已复制配对链接，在其他设备打开即可一键连接');
        } catch {
            showToast('复制失败，请检查剪贴板权限', 'error');
        }
    });

    $('btn-sync-disconnect').addEventListener('click', async () => {
        const ok = await askConfirm({
            title: '断开 Cloudflare 云同步？',
            desc: '本地笔记与图片不受影响；同域名下其他工具共用的配置也会一并清除。',
            okText: '断开同步',
            danger: true,
        });
        if (!ok) return;
        sync.disconnect();
        await refreshSettingsModal();
        showToast('已断开云同步');
    });

    // Lightbox, Confirm & Prompt
    els.lightbox.addEventListener('click', () => { els.lightbox.hidden = true; });
    els.confirmCancel.addEventListener('click', () => resolveConfirm(false));
    els.confirmOk.addEventListener('click', () => resolveConfirm(true));
    els.confirmModal.addEventListener('click', (e) => {
        if (e.target === els.confirmModal) resolveConfirm(false);
    });
    els.confirmModal.addEventListener('contextmenu', (e) => {
        if (e.target === els.confirmModal && els.confirmModal.classList.contains('is-anchored')) {
            e.preventDefault();
            resolveConfirm(false);
        }
    });
    els.promptCancel.addEventListener('click', () => resolvePrompt(null));
    els.promptForm.addEventListener('submit', (e) => {
        e.preventDefault();
        resolvePrompt(els.promptInput.value);
    });
    els.promptModal.addEventListener('click', (e) => {
        if (e.target === els.promptModal) resolvePrompt(null);
    });

    // Global Keyboard Shortcuts
    window.addEventListener('keydown', async (e) => {
        if (ctxMenuState && !els.contextMenu.hidden && !els.contextMenu.contains(document.activeElement)) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                const btns = [...els.contextMenu.querySelectorAll('[role="menuitem"]')];
                if (btns.length) {
                    e.preventDefault();
                    (e.key === 'ArrowDown' ? btns[0] : btns[btns.length - 1]).focus();
                    return;
                }
            }
        }
        if (e.key === 'Escape') {
            if (!els.contextMenu.hidden) { closeContextMenu(); return; }
            if (!els.lightbox.hidden) { els.lightbox.hidden = true; return; }
            if (!els.promptModal.hidden) { resolvePrompt(null); return; }
            if (!els.confirmModal.hidden) { resolveConfirm(false); return; }
            if (!els.switcherModal.hidden) { closeSwitcher(); return; }
            if (!els.historyModal.hidden) { els.historyModal.hidden = true; return; }
            if (!els.trashModal.hidden) { els.trashModal.hidden = true; return; }
            if (!els.vaultModal.hidden) { els.vaultModal.hidden = true; return; }
            if (!els.settingsModal.hidden) { els.settingsModal.hidden = true; return; }
            if (wlState) { hideWikilinkMenu(); return; }
            return;
        }

        const mod = e.metaKey || e.ctrlKey;
        const key = e.key.toLowerCase();
        const code = e.code;
        const hasBlockingModal = !els.promptModal.hidden
            || !els.confirmModal.hidden
            || !els.vaultModal.hidden
            || !els.settingsModal.hidden
            || !els.historyModal.hidden
            || !els.trashModal.hidden
            || !els.lightbox.hidden;

        // Quick Switcher: Cmd/Ctrl + K or O
        if (mod && !e.shiftKey && !e.altKey && (key === 'k' || key === 'o')) {
            e.preventDefault();
            if (els.switcherModal.hidden) openSwitcher();
            else closeSwitcher();
            return;
        }

        // New Note: Cmd/Ctrl + N, Option/Alt + N, or Option+Cmd/Ctrl+Alt + N
        // Note: On macOS, Option+N produces e.key === 'Dead' (tilde dead key), so match e.code === 'KeyN'.
        const isKeyN = key === 'n' || ((e.altKey || key === 'dead' || key === 'process') && code === 'KeyN');
        if (isKeyN && !e.shiftKey && (mod || e.altKey)) {
            if (hasBlockingModal) return;
            e.preventDefault();
            if (!els.switcherModal.hidden) closeSwitcher();
            await createNote();
            return;
        }

        // Toggle Live Edit / Reading Mode: Cmd/Ctrl + E
        if (mod && !e.shiftKey && !e.altKey && key === 'e') {
            e.preventDefault();
            if (getActiveNote()) cycleViewMode();
            return;
        }

        // Save & Sync: Cmd/Ctrl + S
        if (mod && !e.shiftKey && !e.altKey && key === 's') {
            e.preventDefault();
            await flushPendingSave();
            const active = getActiveNote();
            if (active) {
                try { await revisions.saveSnapshot(active, { reason: 'save' }); } catch { /* ignore */ }
            }
            if (sync?.isConfigured()) {
                sync.syncNow({ manual: true });
            } else {
                showToast('已保存并更新本地快照');
            }
            return;
        }

        // Note Version History: Shift + Cmd/Ctrl + H
        if (mod && e.shiftKey && !e.altKey && key === 'h') {
            e.preventDefault();
            if (getActiveNote()) openHistoryModal(activeNoteId);
            return;
        }

        // Toggle Sidebar: Cmd/Ctrl + \
        if (mod && !e.shiftKey && !e.altKey && (e.code === 'Backslash' || e.key === '\\')) {
            e.preventDefault();
            toggleSidebar();
            return;
        }

        // Toggle Right Links Panel: Shift + Cmd/Ctrl + \
        if (mod && e.shiftKey && !e.altKey && (e.code === 'Backslash' || e.key === '|' || e.key === '\\')) {
            e.preventDefault();
            toggleLinksPanel();
            return;
        }

        // Vault Full-text Search: Cmd/Ctrl + Shift + F
        if (mod && e.shiftKey && !e.altKey && key === 'f') {
            e.preventDefault();
            if (isMobileLayout()) toggleSidebar(true);
            else if (!settings.sidebarOpen) toggleSidebar(true);
            els.sidebarFilter.focus();
            els.sidebarFilter.select();
            return;
        }

        // History Back / Forward: Alt + ArrowLeft / ArrowRight
        if (e.altKey && !mod && !e.shiftKey && e.key === 'ArrowLeft') {
            e.preventDefault();
            navigateHistory(-1);
            return;
        }
        if (e.altKey && !mod && !e.shiftKey && e.key === 'ArrowRight') {
            e.preventDefault();
            navigateHistory(1);
        }
    });

    window.addEventListener('resize', () => {
        closeContextMenu();
        applyGlobalSettingsToDom();
    });
    window.addEventListener('blur', () => closeContextMenu());
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingSave().then(() => {
                const active = getActiveNote();
                if (active) revisions.onLeaveNote(active).catch(() => {});
            }).catch(() => {});
        }
    });
    window.addEventListener('beforeunload', () => {
        if (titleDraftDirty) commitPendingTitleRename();
        if (saveTimer) persistEditorContentNow();
    });
}

/* ---------- Bootstrap ---------- */

async function init() {
    applyGlobalSettingsToDom();
    bindEvents();
    registerServiceWorker();
    checkVersionUpgrade();

    await ensureDefaultVault();
    activeVaultId = settings.activeVaultId || vaults[0].id;
    await reloadVaultsAndNotes();
    if (activeNoteId) pushNavHistory(activeNoteId);

    sync = createMiniObSync({
        db,
        onStatusChange: (status) => updateSyncButtons(status),
        onToast: (msg, kind) => showToast(msg, kind),
        onConflict: (conflicts) => {
            for (const c of conflicts) {
                pendingConflictMap.set(c.originalId, {
                    conflictNoteId: c.conflictNote.id,
                    conflictPath: c.conflictNote.path,
                });
            }
            renderConflictBanner();
        },
        onPushApplied: (applied) => {
            applyPushedMetadata(applied);
        },
        onBeforeRemoteOverwrite: async (localNote) => {
            await revisions.saveSnapshot(localNote, { reason: 'sync', timestamp: Date.now() });
        },
        onDataChanged: async () => {
            images.clearFailedCache();
            await reloadVaultsAndNotes({ preserveEditorIfUnchanged: true });
        },
    });

    await sync.start();
    await checkPairingHash();
}

init().catch(err => {
    console.error('mini-ob init failed:', err);
    showToast(`初始化失败：${err?.message || err}`, 'error', 5000);
});
