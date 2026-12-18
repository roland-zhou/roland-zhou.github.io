import {
    MyListStore,
    mergeListStates,
    toDateStr,
    parseDue,
    parseTaskDue,
    parseNewTask,
    expandQuickDue,
    stripDue,
    dueDate,
    dueDayLabel,
    dueStatus,
    isFutureDue,
} from './model.js?v=8';
import { createCloudSync, formatSyncTime } from '../shared/cloud-sync.js?v=4';
import {
    AI_SETTINGS_KEY,
    getOpenAIApiKey,
    hasOpenAIApiKey,
    setOpenAIApiKey,
    exportAISettings,
    importAISettings,
    recognizeTasksFromImage,
} from './ai.js?v=4';

const store = new MyListStore();

// DOM references
const $ = (sel) => document.querySelector(sel);
const stageWrap = $('#stage-wrap');
const stage = $('#stage');
const canvasFlow = $('#canvas-flow');
const midDivider = $('#mid-divider');

const somedayList = $('#someday-list');
const scheduledList = $('#scheduled-list');
const nowList = $('#now-list');

const somedayEmpty = $('#someday-empty');
const scheduledEmpty = $('#scheduled-empty');
const nowEmpty = $('#now-empty');
const btnLoadSample = $('#btn-load-sample');

const somedayCount = $('#someday-count');
const scheduledCount = $('#scheduled-count');
const nowCount = $('#now-count');
const doneCount = $('#done-count');

const btnSync = $('#btn-sync');
const syncIcon = $('#sync-icon');
const syncLabel = $('#sync-label');
const btnUndo = $('#btn-undo');
const btnDone = $('#btn-done');
const btnMore = $('#btn-more');
const moreMenu = $('#more-menu');
const themeSeg = $('#theme-seg');

const composerForm = $('#composer-form');
const btnComposerAI = $('#btn-composer-ai');
const composerAIIcon = $('#composer-ai-icon');
const composerInput = $('#composer-input');
const composerDuePreview = $('#composer-due-preview');
const btnComposerAdd = $('#btn-composer-add');

const dropIndicator = $('#drop-indicator');

// Edit sheet
const editSheet = $('#edit-sheet');
const editText = $('#edit-text');
const editNote = $('#edit-note');
const editDuePreview = $('#edit-due-preview');
const editDateDest = $('#edit-date-dest');
const editZoneSwitch = $('#edit-zone-switch');
const editDeleteBtn = $('#edit-delete');
const editSaveBtn = $('#edit-save');
const editSubtaskList = $('#edit-subtask-list');
const editSubtaskProgress = $('#edit-subtask-progress');
const editSubtaskAdd = $('#edit-subtask-add');
const editSubtaskRow = $('#edit-subtask-row');

// Done sheet
const doneSheet = $('#done-sheet');
const doneListEl = $('#done-list');
const doneEmpty = $('#done-empty');
const btnClearDone = $('#btn-clear-done');

// Help sheet
const helpSheet = $('#help-sheet');

// AI settings & multi-task review sheets
const aiSettingsSheet = $('#ai-settings-sheet');
const aiSettingsForm = $('#ai-settings-form');
const aiApiKeyInput = $('#ai-api-key-input');
const btnAIToggleVis = $('#btn-ai-toggle-vis');
const btnAIClearKey = $('#btn-ai-clear-key');
const aiSettingsMsg = $('#ai-settings-msg');

const aiResultsSheet = $('#ai-results-sheet');
const aiResultsTitle = $('#ai-results-title');
const aiResultsList = $('#ai-results-list');
const btnAIAddAll = $('#btn-ai-add-all');

// Toast & file inputs
const toastEl = $('#toast');
const toastMsg = $('#toast-msg');
const toastAction = $('#toast-action');
const fileInput = $('#file-input');
const aiImageInput = $('#ai-image-input');

// Local UI state
let editingId = null;
let editDraftZone = 'now';
let toastTimer = null;
let toastCallback = null;
let isInitialRender = true;
let suppressedClickUntil = 0;
let isAIRecognizing = false;
const DEFAULT_COMPOSER_PLACEHOLDER = composerInput.placeholder;

// =========================================================================
// Mobile VisualViewport Pinning, Pinch-Zoom Prevention & 1/4+1/4+1/2 Sizing
// =========================================================================

// Prevent two-finger pinch zoom on mobile (including iOS Safari gesture events)
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
}
document.addEventListener('touchstart', (e) => {
    if (e.touches.length > 1) e.preventDefault();
}, { passive: false });
document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) e.preventDefault();
}, { passive: false });

const MOBILE_BP = 640;
let lastStageWidth = 0;
let isKeyboardOpen = false;
let baseViewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
let lastVvHeight = -1;
let lastVvTop = -1;
let stageWasAtBottom = true;
let anchorStageOnKb = false;
let vvSettleTimers = [];

function isEditableElement(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
}

function clearVvSettleTimers() {
    for (const id of vvSettleTimers) clearTimeout(id);
    vvSettleTimers = [];
}

function syncViewport() {
    if (window.innerWidth >= MOBILE_BP) {
        isKeyboardOpen = false;
        if (lastVvHeight !== -1) {
            lastVvHeight = -1;
            lastVvTop = -1;
            document.documentElement.style.setProperty('--vv-h', '100dvh');
            document.documentElement.style.setProperty('--vv-top', '0px');
            document.documentElement.classList.remove('kb-open');
        }
        return;
    }

    const vv = window.visualViewport;
    const h = Math.round(vv ? vv.height : window.innerHeight);
    // vv.pageTop = window.scrollY + vv.offsetTop (document coordinate of the visual viewport's top edge)
    const rawTop = vv
        ? (typeof vv.pageTop === 'number' ? vv.pageTop : (window.scrollY + vv.offsetTop))
        : window.scrollY;
    let top = Math.max(0, Math.round(rawTop));

    // If the layout viewport already shrank to match visualViewport (e.g. Android or
    // interactive-widget=resizes-content), clear any stray document scroll pushing the shell up
    if (window.scrollY > 0 && Math.abs(window.innerHeight - h) <= 12 && (!vv || Math.round(vv.offsetTop) === 0)) {
        window.scrollTo(0, 0);
        top = 0;
    }

    const editing = isEditableElement(document.activeElement);
    if (!editing) {
        baseViewportHeight = Math.max(h, window.innerHeight);
    } else if (h > baseViewportHeight || Math.abs(window.innerWidth - lastStageWidth) > 80) {
        baseViewportHeight = h;
    }

    const kbNow = (baseViewportHeight - h > 110) || (window.innerHeight - h > 110);
    const kbJustOpened = kbNow && !isKeyboardOpen;
    isKeyboardOpen = kbNow;

    if (h !== lastVvHeight) {
        lastVvHeight = h;
        document.documentElement.style.setProperty('--vv-h', `${h}px`);
    }
    if (top !== lastVvTop) {
        lastVvTop = top;
        document.documentElement.style.setProperty('--vv-top', `${top}px`);
    }
    document.documentElement.classList.toggle('kb-open', kbNow);

    if ((kbJustOpened || (kbNow && anchorStageOnKb)) && document.activeElement === composerInput) {
        stage.scrollTop = stage.scrollHeight;
        stageWasAtBottom = true;
    }
}

function scheduleViewportSettle({ resetScrollIfBlurred = false } = {}) {
    clearVvSettleTimers();
    requestAnimationFrame(syncViewport);
    for (const delay of [60, 160, 320, 520]) {
        vvSettleTimers.push(setTimeout(() => {
            if (resetScrollIfBlurred && !isEditableElement(document.activeElement) && window.scrollY !== 0) {
                window.scrollTo(0, 0);
            }
            syncViewport();
        }, delay));
    }
}

if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
        syncViewport();
        // WebKit often finishes focus-scrolling slightly after the last resize event without firing scroll
        if (isEditableElement(document.activeElement)) {
            scheduleViewportSettle();
        }
    });
    window.visualViewport.addEventListener('scroll', syncViewport);
}
window.addEventListener('scroll', syncViewport, { passive: true });
window.addEventListener('resize', syncViewport);
window.addEventListener('orientationchange', () => {
    setTimeout(() => {
        baseViewportHeight = window.visualViewport ? window.visualViewport.height : window.innerHeight;
        syncViewport();
        updateZoneSizes(true);
    }, 180);
});

document.addEventListener('focusin', (e) => {
    if (!isEditableElement(e.target)) return;
    if (e.target === composerInput) {
        anchorStageOnKb = stageWasAtBottom || (stage.scrollHeight - stage.clientHeight - stage.scrollTop) <= 24;
    }
    syncViewport();
    scheduleViewportSettle();
});

document.addEventListener('focusout', (e) => {
    if (!isEditableElement(e.target)) return;
    anchorStageOnKb = false;
    scheduleViewportSettle({ resetScrollIfBlurred: true });
});

stage.addEventListener('scroll', () => {
    stageWasAtBottom = (stage.scrollHeight - stage.clientHeight - stage.scrollTop) <= 20;
}, { passive: true });

stage.addEventListener('touchstart', () => {
    if (isKeyboardOpen) anchorStageOnKb = false;
}, { passive: true });

syncViewport();

function updateZoneSizes(force = false) {
    const h = stage.clientHeight;
    const w = stage.clientWidth;
    if (h <= 0) return;
    // Skip re-squashing min-heights while the mobile virtual keyboard is open
    if (!force && window.innerWidth < MOBILE_BP && w === lastStageWidth && (isKeyboardOpen || isEditableElement(document.activeElement))) {
        return;
    }
    lastStageWidth = w;
    const MID_H = 28;
    const WEAK_H = 24;
    const half = Math.max(160, (h - MID_H) / 2);
    const quarter = Math.max(80, (half - WEAK_H) / 2);
    stage.style.setProperty('--half-h', `${half}px`);
    stage.style.setProperty('--quarter-h', `${quarter}px`);
}

const stageRO = new ResizeObserver(() => {
    const keepBottom = stageWasAtBottom || (anchorStageOnKb && document.activeElement === composerInput);
    updateZoneSizes();
    if (keepBottom) {
        stage.scrollTop = stage.scrollHeight;
        stageWasAtBottom = true;
    }
});
stageRO.observe(stage);

// =========================================================================
// MyMind-style Due Badge Painting
// =========================================================================

const clamp01 = x => Math.min(1, Math.max(0, x));
const pad2 = n => String(n).padStart(2, '0');
const repeatLabels = { rd: '每天', rw: '每周', rm: '每月' };
const dueTime = due => due.timed ? ` ${pad2(due.hour)}:${pad2(due.minute)}` : '';

function paintDue(badge, due, { done = false, now = new Date() } = {}) {
    const { state, days, hours } = dueStatus(due, now);
    const date = dueDate(due, now);
    const md = `${pad2(due.month)}.${pad2(due.day)}`;
    const relativeDay = dueDayLabel(date, now);
    const label = relativeDay ? `${relativeDay} ${md}` : md;
    const time = dueTime(due);

    badge.textContent = `${due.repeat ? '↻ ' : ''}${label}${time}`;
    const exact = `${md} 周${'日一二三四五六'[date.getDay()]}${time}`;

    let strength = 1;
    if (state === 'overdue') strength = 1 - 0.85 * clamp01((days - 7) / 23);
    else if (state === 'upcoming') strength = 1 - clamp01((days - 3) / 11);
    if (done) strength = 0;

    badge.dataset.state = state;
    badge.classList.toggle('pale', strength < 0.7);
    badge.style.setProperty('--due-mix', `${Math.round(strength * 100)}%`);
    const status = done
        ? '已完成'
        : state === 'today'
            ? '今天到期'
            : state === 'overdue'
                ? (days ? `已过期 ${days} 天` : hours ? `已过期 ${hours} 小时` : '刚刚过期')
                : `还有 ${days} 天`;
    badge.title = due.repeat ? `${exact} · ${status} · ${repeatLabels[due.repeat]}循环` : `${exact} · ${status}`;
    return badge.textContent;
}

// =========================================================================
// Toast Notifications
// =========================================================================

function showToast(message, actionLabel = null, onAction = null, duration = 3200) {
    clearTimeout(toastTimer);
    toastMsg.textContent = message;
    if (actionLabel && onAction) {
        toastAction.textContent = actionLabel;
        toastAction.hidden = false;
        toastCallback = onAction;
    } else {
        toastAction.hidden = true;
        toastCallback = null;
    }
    toastEl.hidden = false;
    toastTimer = setTimeout(() => {
        toastEl.hidden = true;
        toastCallback = null;
    }, duration);
}

toastAction.addEventListener('click', () => {
    const fn = toastCallback;
    clearTimeout(toastTimer);
    toastEl.hidden = true;
    toastCallback = null;
    if (fn) fn();
});

// =========================================================================
// Rendering
// =========================================================================

function fillTaskText(el, text, { done = false } = {}) {
    const prefix = /^>{3,}\s*/.exec(text)?.[0];
    if (!prefix) {
        el.textContent = text;
        return false;
    }

    const badge = document.createElement('span');
    badge.className = 'run-badge';
    badge.textContent = '>>>';
    badge.title = done ? '已完成' : '执行中';
    el.append(badge, text.slice(prefix.length));
    return true;
}

function createTaskElement(item, now) {
    const li = document.createElement('li');
    const isScheduled = item.zone === 'scheduled';
    li.className = `task-item ${isScheduled ? 'is-scheduled' : 'is-draggable'}`;
    li.dataset.id = item.id;
    li.dataset.zone = item.zone;

    // Checkbox
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'task-check';
    check.setAttribute('aria-label', '标记完成');
    check.innerHTML = '<svg><use href="#i-check"/></svg>';
    check.addEventListener('click', (e) => {
        e.stopPropagation();
        completeWithAnimation(item.id, li);
    });
    li.appendChild(check);

    // Body (clean title + due badge / desktop hover actions)
    const body = document.createElement('div');
    body.className = 'task-body';

    const due = parseTaskDue(item);
    if (due?.repeat) li.dataset.repeat = due.repeat;
    const displayText = due ? stripDue(item.text) : item.text;

    const textEl = document.createElement('span');
    textEl.className = 'task-text';
    li.classList.toggle('is-running', fillTaskText(textEl, displayText || item.text));
    body.appendChild(textEl);

    const meta = document.createElement('div');
    meta.className = 'task-meta';

    // Desktop hover quick actions
    const quick = document.createElement('div');
    quick.className = 'task-quick-actions';

    if (item.zone === 'now' && !due?.repeat) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'task-mini-btn';
        upBtn.title = '飞到最上面（以后再做）';
        upBtn.setAttribute('aria-label', '移到以后再做');
        upBtn.innerHTML = '<svg><use href="#i-arrow-up"/></svg>';
        upBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            flyItemToSomeday(item.id, li);
        });
        quick.appendChild(upBtn);
    } else if (item.zone === 'someday') {
        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'task-mini-btn';
        downBtn.title = '移到「现在」';
        downBtn.setAttribute('aria-label', '移到现在');
        downBtn.innerHTML = '<svg><use href="#i-arrow-down"/></svg>';
        downBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            store.moveItem(item.id, 'now', null);
            showToast('已移到「现在」', '撤销', () => store.undo());
        });
        quick.appendChild(downBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'task-mini-btn danger';
    delBtn.title = '删除';
    delBtn.setAttribute('aria-label', '删除任务');
    delBtn.innerHTML = '<svg><use href="#i-trash"/></svg>';
    delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        store.deleteTask(item.id);
        showToast('已删除', '撤销', () => store.undo());
    });
    quick.appendChild(delBtn);
    meta.appendChild(quick);

    // Note presence indicator (only shown when item has a non-empty note)
    if (item.note) {
        const noteBtn = document.createElement('button');
        noteBtn.type = 'button';
        noteBtn.className = 'note-indicator';
        noteBtn.title = item.note;
        noteBtn.setAttribute('aria-label', '查看或编辑备注');
        noteBtn.innerHTML = '<svg><use href="#i-note"/></svg>';
        noteBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openEditSheet(item.id, { focusNote: true });
        });
        meta.appendChild(noteBtn);
    }

    if (item.subtasks?.length) {
        const total = item.subtasks.length;
        const done = item.subtasks.filter(subtask => subtask.done).length;
        const progress = document.createElement('span');
        progress.className = 'subtask-progress task-subtask-progress';
        progress.textContent = `${done}/${total}`;
        progress.title = `子任务已完成 ${done}/${total}`;
        progress.setAttribute('role', 'img');
        progress.setAttribute('aria-label', progress.title);
        meta.appendChild(progress);
    }

    // MyMind-style Due Badge (shown on both Scheduled future items and Now today/overdue items)
    if (due) {
        const badge = document.createElement('span');
        badge.className = 'due';
        badge._due = due;
        paintDue(badge, due, { done: false, now });
        meta.appendChild(badge);
    }

    body.appendChild(meta);
    li.appendChild(body);

    // Drag grip ONLY for non-scheduled items (Now & Someday)
    if (!isScheduled) {
        const grip = document.createElement('span');
        grip.className = 'task-grip';
        grip.title = due?.repeat ? '拖动排序' : item.zone === 'now'
            ? '拖动排序 · 往上拖过中线飞到「以后再做」'
            : '拖动排序 · 往下拖过中线移到「现在」';
        grip.innerHTML = '<svg><use href="#i-grip"/></svg>';
        li.appendChild(grip);
    }

    // Tap/click opens edit sheet (unless right after drag)
    li.addEventListener('click', (e) => {
        if (Date.now() < suppressedClickUntil) return;
        if (e.target.closest('button')) return;
        openEditSheet(item.id);
    });

    return li;
}

function renderList(container, items, now) {
    const frag = document.createDocumentFragment();
    for (const item of items) {
        frag.appendChild(createTaskElement(item, now));
    }
    container.replaceChildren(frag);
}

function render(meta = {}) {
    const now = new Date();
    const somedayItems = store.getSomedayItems();
    const scheduledItems = store.getScheduledItems(now);
    const nowItems = store.getNowItems();
    const doneItems = store.getDoneItems();

    const prevScrollHeight = stage.scrollHeight;
    const prevScrollTop = stage.scrollTop;
    const wasAtBottom = (prevScrollHeight - stage.clientHeight - prevScrollTop) <= 16;

    renderList(somedayList, somedayItems, now);
    renderList(scheduledList, scheduledItems, now);
    renderList(nowList, nowItems, now);

    // Empty hints
    somedayEmpty.hidden = somedayItems.length > 0;
    scheduledEmpty.hidden = scheduledItems.length > 0;
    nowEmpty.hidden = nowItems.length > 0;

    // Sample button only when all active lists are empty
    const totalActive = somedayItems.length + scheduledItems.length + nowItems.length;
    btnLoadSample.hidden = totalActive > 0;

    // Counts
    somedayCount.textContent = somedayItems.length ? `${somedayItems.length}` : '';
    scheduledCount.textContent = scheduledItems.length ? `${scheduledItems.length}` : '';
    nowCount.textContent = nowItems.length ? `${nowItems.length}` : '';

    doneCount.textContent = String(doneItems.length);
    doneCount.hidden = doneItems.length === 0;
    btnUndo.disabled = !store.canUndo();

    if (!doneSheet.hidden) renderDoneList(doneItems);

    // Unified single-scroll anchoring & micro-animations
    if (isInitialRender || meta.type === 'sample' || meta.type === 'import') {
        isInitialRender = false;
        requestAnimationFrame(() => {
            updateZoneSizes();
            stage.scrollTop = stage.scrollHeight;
        });
    } else if (meta.type === 'add') {
        const el = document.querySelector(`.task-item[data-id="${CSS.escape(meta.id)}"]`);
        if (meta.zone === 'now') {
            if (el) el.classList.add('just-added');
            requestAnimationFrame(() => {
                stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
            });
        } else if (el) {
            if (wasAtBottom) stage.scrollTop = stage.scrollHeight;
            el.classList.add(meta.zone === 'someday' ? 'just-landed' : 'scheduled-pulse');
            requestAnimationFrame(() => {
                el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            });
        }
    } else if (meta.type === 'add-batch') {
        let hasNow = false;
        let lastEl = null;
        for (const id of meta.ids || []) {
            const el = document.querySelector(`.task-item[data-id="${CSS.escape(id)}"]`);
            if (!el) continue;
            lastEl = el;
            if (el.dataset.zone === 'now') {
                hasNow = true;
                el.classList.add('just-added');
            } else {
                el.classList.add(el.dataset.zone === 'someday' ? 'just-landed' : 'scheduled-pulse');
            }
        }
        if (hasNow) {
            requestAnimationFrame(() => {
                stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
            });
        } else if (lastEl) {
            if (wasAtBottom) stage.scrollTop = stage.scrollHeight;
            requestAnimationFrame(() => {
                lastEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            });
        }
    } else if ((meta.type === 'update' || meta.type === 'repeat') && meta.zone === 'scheduled') {
        const el = document.querySelector(`.task-item[data-id="${CSS.escape(meta.id)}"]`);
        if (wasAtBottom) stage.scrollTop = stage.scrollHeight;
        if (el) {
            el.classList.add('scheduled-pulse');
            requestAnimationFrame(() => {
                el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            });
        }
    } else if (meta.type === 'due-arrived') {
        for (const id of meta.ids || []) {
            const el = nowList.querySelector(`.task-item[data-id="${CSS.escape(id)}"]`);
            if (el) el.classList.add('just-added');
        }
        if (wasAtBottom) {
            requestAnimationFrame(() => {
                stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
            });
        }
    } else if (meta.type === 'move' && meta.zone === 'now' && meta.prevZone === 'someday') {
        requestAnimationFrame(() => {
            stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
        });
    } else {
        if (wasAtBottom) {
            stage.scrollTop = stage.scrollHeight;
        } else if (meta.type === 'move' && meta.zone === 'someday') {
            // Keep viewport visually steady if an item grew Someday above the current scroll position
            const delta = stage.scrollHeight - prevScrollHeight;
            if (delta > 0) stage.scrollTop = prevScrollTop + delta;
        }
    }
}

store.subscribe((meta) => {
    render(meta);
    if (meta?.type && meta.type !== 'remote-sync' && meta.type !== 'due-arrived') {
        sync.markDirty();
    }
});

// =========================================================================
// Completion with smooth exit
// =========================================================================

const completingItems = new Set();

function completeWithAnimation(id, li) {
    if (completingItems.has(id)) return;
    const originalText = store.getById(id)?.text;
    completingItems.add(id);
    li.classList.add('is-completing');
    setTimeout(() => {
        completingItems.delete(id);
        const current = store.getById(id);
        if (!current || current.done || current.text !== originalText) {
            li.classList.remove('is-completing');
            return;
        }
        const item = store.toggleDone(id);
        const due = parseTaskDue(item);
        const message = due?.repeat
            ? `本次已完成 · 下次 ${pad2(due.month)}.${pad2(due.day)}${dueTime(due)}`
            : '已完成';
        showToast(message, '撤销', () => store.undo());
    }, 200);
}

// =========================================================================
// Fly-to-Top Animation (from Now -> Top of Someday)
// =========================================================================

function flyItemToSomeday(id, sourceEl) {
    const startRect = sourceEl.getBoundingClientRect();
    const ghost = sourceEl.cloneNode(true);
    ghost.classList.add('drag-ghost', 'is-flying-ready');
    ghost.style.width = `${startRect.width}px`;
    ghost.style.left = `${startRect.left}px`;
    ghost.style.top = `${startRect.top}px`;
    document.body.appendChild(ghost);

    store.moveItem(id, 'someday', null);
    animateGhostToSomeday(ghost, startRect, id);
}

function animateGhostToSomeday(ghost, fromRect, id) {
    const targetEl = somedayList.querySelector(`.task-item[data-id="${CSS.escape(id)}"]`);
    const stageRect = stage.getBoundingClientRect();

    let destLeft = fromRect.left;
    let destTop = stageRect.top + 10;
    let destScale = 0.96;
    let targetAboveFold = false;

    if (targetEl) {
        targetEl.style.opacity = '0';
        const tRect = targetEl.getBoundingClientRect();
        if (tRect.bottom >= stageRect.top && tRect.top <= stageRect.bottom) {
            destLeft = tRect.left;
            destTop = tRect.top;
            destScale = 1;
        } else {
            destLeft = tRect.left;
            destTop = stageRect.top - 8;
            destScale = 0.9;
            targetAboveFold = true;
        }
    }

    const dx = destLeft - fromRect.left;
    const dy = destTop - fromRect.top;

    const anim = ghost.animate([
        { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
        { transform: `translate(${dx}px, ${dy}px) scale(${destScale})`, opacity: targetAboveFold ? 0.15 : 1 },
    ], {
        duration: 360,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
    });

    anim.onfinish = () => {
        ghost.remove();
        if (targetEl) {
            targetEl.style.opacity = '';
            targetEl.classList.add('just-landed');
        }
        if (targetAboveFold) {
            showToast('已放入「以后再做」', '查看', () => {
                const el = somedayList.querySelector(`.task-item[data-id="${CSS.escape(id)}"]`);
                if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
                else stage.scrollTo({ top: 0, behavior: 'smooth' });
            }, 3800);
        } else {
            showToast('已放入「以后再做」', '撤销', () => store.undo());
        }
    };
}

// =========================================================================
// Pointer Drag & Drop (Unified Single-Scroll + Long-Press Touch + Fly-to-Top)
// =========================================================================

let drag = null;
let autoScrollRaf = null;

function stopAutoScroll() {
    if (autoScrollRaf) {
        cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
    }
}

function getListDropTarget(listEl, clientY, draggingId) {
    const items = [...listEl.querySelectorAll('.task-item')].filter(el => el.dataset.id !== draggingId);
    const flowRect = canvasFlow.getBoundingClientRect();

    if (items.length === 0) {
        const listRect = listEl.getBoundingClientRect();
        return {
            index: 0,
            indicatorY: listRect.top - flowRect.top + Math.min(listRect.height, 8),
        };
    }

    for (let i = 0; i < items.length; i++) {
        const r = items[i].getBoundingClientRect();
        const mid = r.top + r.height / 2;
        if (clientY < mid) {
            return {
                index: i,
                indicatorY: r.top - flowRect.top - 4,
            };
        }
    }

    const lastRect = items[items.length - 1].getBoundingClientRect();
    return {
        index: items.length,
        indicatorY: lastRect.bottom - flowRect.top + 3,
    };
}

function activateDrag(state) {
    if (!state || state.active) return;
    state.active = true;
    clearTimeout(state.longPressTimer);

    if (state.pointerType === 'touch' && navigator.vibrate) {
        try { navigator.vibrate(12); } catch { /* ignore */ }
    }

    const rect = state.sourceEl.getBoundingClientRect();
    state.rect = rect;
    state.offsetX = state.curX - rect.left;
    state.offsetY = state.curY - rect.top;

    const ghost = state.sourceEl.cloneNode(true);
    ghost.classList.add('drag-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.transform = 'scale(1.025)';
    document.body.appendChild(ghost);
    state.ghost = ghost;

    state.sourceEl.classList.add('is-drag-source');
    document.body.style.userSelect = 'none';

    updateDragPosition(state);
    startAutoScroll();
}

function startAutoScroll() {
    stopAutoScroll();
    const tick = () => {
        if (!drag || !drag.active) return;
        const y = drag.curY;
        const r = stage.getBoundingClientRect();
        const edge = 48;

        if (y < r.top + edge && y > r.top - 30) {
            // Do not auto-scroll endlessly upward once fly-someday is already triggered
            if (drag.mode !== 'fly-someday') {
                stage.scrollTop -= Math.ceil((r.top + edge - y) / 5);
                updateDragPosition(drag);
            }
        } else if (y > r.bottom - edge && y < r.bottom + 30) {
            stage.scrollTop += Math.ceil((y - (r.bottom - edge)) / 5);
            updateDragPosition(drag);
        }
        autoScrollRaf = requestAnimationFrame(tick);
    };
    autoScrollRaf = requestAnimationFrame(tick);
}

function updateDragPosition(state) {
    const left = state.rect.left + (state.curX - state.startX) * 0.18;
    const top = state.curY - state.offsetY;
    state.ghost.style.left = `${left}px`;
    state.ghost.style.top = `${top}px`;

    const divRect = midDivider.getBoundingClientRect();
    const midY = divRect.top + divRect.height / 2;

    stageWrap.classList.remove('drag-fly-someday', 'drag-drop-now');
    state.ghost.classList.remove('is-flying-ready');

    if (state.originZone === 'now') {
        if (state.curY < midY && !state.sourceEl.dataset.repeat) {
            state.mode = 'fly-someday';
            state.targetZone = 'someday';
            state.targetIndex = null;
            stageWrap.classList.add('drag-fly-someday');
            state.ghost.classList.add('is-flying-ready');
            state.ghost.style.transform = 'scale(0.95)';
            dropIndicator.hidden = true;
        } else {
            state.mode = 'now-reorder';
            state.targetZone = 'now';
            state.ghost.style.transform = 'scale(1.025)';
            const target = getListDropTarget(nowList, state.curY, state.id);
            state.targetIndex = target.index;
            dropIndicator.style.top = `${target.indicatorY}px`;
            dropIndicator.hidden = false;
        }
    } else if (state.originZone === 'someday') {
        if (state.curY > midY) {
            state.mode = 'drop-now';
            state.targetZone = 'now';
            stageWrap.classList.add('drag-drop-now');
            state.ghost.style.transform = 'scale(1.02)';
            const target = getListDropTarget(nowList, state.curY, state.id);
            state.targetIndex = target.index;
            dropIndicator.style.top = `${target.indicatorY}px`;
            dropIndicator.hidden = false;
        } else {
            state.mode = 'someday-reorder';
            state.targetZone = 'someday';
            state.ghost.style.transform = 'scale(1.025)';
            const target = getListDropTarget(somedayList, state.curY, state.id);
            state.targetIndex = target.index;
            dropIndicator.style.top = `${target.indicatorY}px`;
            dropIndicator.hidden = false;
        }
    }
}

function cleanupDrag(commit = false) {
    if (!drag) return;
    const state = drag;
    drag = null;

    clearTimeout(state.longPressTimer);
    stopAutoScroll();
    stageWrap.classList.remove('drag-fly-someday', 'drag-drop-now');
    dropIndicator.hidden = true;
    document.body.style.userSelect = '';

    if (!state.active) return;

    suppressedClickUntil = Date.now() + 250;
    state.sourceEl.classList.remove('is-drag-source');

    if (!commit) {
        state.ghost?.remove();
        return;
    }

    const ghost = state.ghost;
    const ghostRect = ghost.getBoundingClientRect();

    if (state.mode === 'fly-someday') {
        ghost.style.transform = 'scale(1)';
        ghost.style.left = `${ghostRect.left}px`;
        ghost.style.top = `${ghostRect.top}px`;
        store.moveItem(state.id, 'someday', null);
        animateGhostToSomeday(ghost, ghostRect, state.id);
        return;
    }

    const moved = store.moveItem(state.id, state.targetZone, state.targetIndex);
    if (moved && state.mode === 'drop-now') {
        showToast('已移到「现在」', '撤销', () => store.undo());
    }

    const targetList = state.targetZone === 'now' ? nowList : somedayList;
    const landedEl = targetList.querySelector(`.task-item[data-id="${CSS.escape(state.id)}"]`);
    if (landedEl) {
        landedEl.style.opacity = '0';
        const dest = landedEl.getBoundingClientRect();
        const dx = dest.left - ghostRect.left;
        const dy = dest.top - ghostRect.top;
        ghost.style.transform = 'scale(1)';
        ghost.style.left = `${ghostRect.left}px`;
        ghost.style.top = `${ghostRect.top}px`;
        const anim = ghost.animate([
            { transform: 'translate(0px, 0px) scale(1.02)' },
            { transform: `translate(${dx}px, ${dy}px) scale(1)` },
        ], {
            duration: 160,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards',
        });
        anim.onfinish = () => {
            ghost.remove();
            landedEl.style.opacity = '';
        };
    } else {
        ghost.remove();
    }
}

stage.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    if (e.target.closest('button')) return;

    const itemEl = e.target.closest('.task-item.is-draggable');
    if (!itemEl) return;

    const id = itemEl.dataset.id;
    const originZone = itemEl.dataset.zone;
    const onGrip = Boolean(e.target.closest('.task-grip'));

    drag = {
        id,
        originZone,
        sourceEl: itemEl,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        onGrip,
        startX: e.clientX,
        startY: e.clientY,
        curX: e.clientX,
        curY: e.clientY,
        active: false,
        mode: null,
        targetZone: originZone,
        targetIndex: 0,
        ghost: null,
        longPressTimer: null,
    };

    if (e.pointerType === 'touch') {
        const delay = onGrip ? 100 : 250;
        drag.longPressTimer = setTimeout(() => {
            if (drag && drag.pointerId === e.pointerId && !drag.active) {
                activateDrag(drag);
            }
        }, delay);
    }
});

window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.curX = e.clientX;
    drag.curY = e.clientY;

    const dist = Math.hypot(drag.curX - drag.startX, drag.curY - drag.startY);

    if (!drag.active) {
        if (drag.pointerType === 'touch') {
            if (dist > 8) cleanupDrag(false);
        } else {
            const threshold = drag.onGrip ? 3 : 6;
            if (dist > threshold) activateDrag(drag);
        }
        return;
    }

    e.preventDefault();
    updateDragPosition(drag);
}, { passive: false });

window.addEventListener('touchmove', (e) => {
    if (drag && drag.active) e.preventDefault();
}, { passive: false });

window.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    cleanupDrag(true);
});

window.addEventListener('pointercancel', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    cleanupDrag(false);
});

// =========================================================================
// Bottom Composer (Pure Text + Live Trailing Date Preview)
// =========================================================================

function syncComposerUI() {
    const { text, due } = parseNewTask(composerInput.value);
    btnComposerAdd.disabled = !text;

    if (due && stripDue(text).length > 0) {
        paintDue(composerDuePreview, due);
        composerDuePreview.hidden = false;
    } else {
        composerDuePreview.hidden = true;
    }
}

composerInput.addEventListener('input', syncComposerUI);

composerForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const item = store.addTask(composerInput.value);
    if (!item) return;
    composerInput.value = '';
    syncComposerUI();
    composerInput.focus();

    if (item.zone === 'someday') {
        showToast('已添加到「以后再做」');
    } else if (item.zone === 'scheduled') {
        const due = parseTaskDue(item);
        if (due) {
            const tmp = document.createElement('span');
            const label = paintDue(tmp, due);
            showToast(`已归入日程规划 · ${label}`);
        }
    }
});

// =========================================================================
// AI Image Recognition & API Key Settings
// =========================================================================

function syncAIButtonUI() {
    const configured = hasOpenAIApiKey();
    btnComposerAI.dataset.configured = configured ? 'true' : 'false';
    btnComposerAI.classList.toggle('is-loading', isAIRecognizing);
    btnComposerAI.disabled = isAIRecognizing;

    const useEl = composerAIIcon.querySelector('use');
    if (useEl) useEl.setAttribute('href', isAIRecognizing ? '#i-sync' : '#i-image');
    composerAIIcon.classList.toggle('csync-spinning', isAIRecognizing);

    if (isAIRecognizing) {
        btnComposerAI.title = 'AI 正在识别图片…';
        composerInput.placeholder = 'AI 正在识别图片…';
    } else {
        btnComposerAI.title = configured
            ? '上传图片 AI 识别待办（也支持直接粘贴/拖入截图）'
            : '上传图片 AI 识别待办（需先设置 ChatGPT API Key）';
        composerInput.placeholder = DEFAULT_COMPOSER_PLACEHOLDER;
    }
}

function setAISettingsMsg(text, cls = '') {
    aiSettingsMsg.textContent = text || '';
    aiSettingsMsg.className = 'ai-settings-msg' + (cls ? ` ${cls}` : '');
}

function openAISettingsSheet(hint = '') {
    closeMoreMenu();
    const existing = getOpenAIApiKey();
    aiApiKeyInput.value = existing;
    aiApiKeyInput.type = 'password';
    btnAIToggleVis.textContent = '显示';
    btnAIClearKey.hidden = !existing;
    setAISettingsMsg(hint, hint ? 'info' : '');
    aiSettingsSheet.hidden = false;
    requestAnimationFrame(() => {
        aiApiKeyInput.focus();
        aiApiKeyInput.setSelectionRange(aiApiKeyInput.value.length, aiApiKeyInput.value.length);
    });
}

btnAIToggleVis.addEventListener('click', () => {
    const showing = aiApiKeyInput.type === 'text';
    aiApiKeyInput.type = showing ? 'password' : 'text';
    btnAIToggleVis.textContent = showing ? '显示' : '隐藏';
});

aiSettingsForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = aiApiKeyInput.value.trim();
    if (!raw) {
        setOpenAIApiKey('');
        syncAIButtonUI();
        aiSettingsSheet.hidden = true;
        showToast('已清除 ChatGPT API Key');
        return;
    }
    setOpenAIApiKey(raw);
    syncAIButtonUI();
    aiSettingsSheet.hidden = true;
    showToast('已保存 ChatGPT API Key');
});

btnAIClearKey.addEventListener('click', () => {
    setOpenAIApiKey('');
    aiApiKeyInput.value = '';
    btnAIClearKey.hidden = true;
    syncAIButtonUI();
    setAISettingsMsg('已清除 API Key', 'info');
    showToast('已清除 ChatGPT API Key');
});

function fillComposerWithTask(taskText, toastText = '已识别并填入输入框，确认后添加') {
    composerInput.value = taskText;
    syncComposerUI();
    composerInput.focus();
    const len = composerInput.value.length;
    composerInput.setSelectionRange(len, len);
    if (toastText) showToast(toastText);
}

function updateAIResultsState() {
    const rows = [...aiResultsList.querySelectorAll('.ai-result-row')];
    const validCount = rows.filter(r => parseNewTask(r.querySelector('.ai-result-input').value).text.length > 0).length;
    aiResultsTitle.textContent = `识别到 ${rows.length} 条待办`;
    btnAIAddAll.textContent = validCount > 0 ? `全部添加 (${validCount})` : '全部添加';
    btnAIAddAll.disabled = validCount === 0;
}

function createAIResultRow(initialText) {
    const li = document.createElement('li');
    li.className = 'ai-result-row';

    const main = document.createElement('div');
    main.className = 'ai-result-main';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ai-result-input';
    input.maxLength = 300;
    input.value = initialText;
    input.setAttribute('aria-label', '识别出的待办内容');

    const meta = document.createElement('div');
    meta.className = 'ai-result-meta';

    const syncRowPreview = () => {
        meta.replaceChildren();
        const { text, due, someday } = parseNewTask(input.value);
        if (due && stripDue(text).length > 0) {
            const badge = document.createElement('span');
            badge.className = 'due';
            paintDue(badge, due);
            meta.appendChild(badge);
        } else if (someday && text.length > 0) {
            const pill = document.createElement('span');
            pill.className = 'ai-result-someday';
            pill.textContent = '以后再做';
            meta.appendChild(pill);
        }
        updateAIResultsState();
    };

    input.addEventListener('input', syncRowPreview);
    main.append(input, meta);

    const actions = document.createElement('div');
    actions.className = 'ai-result-actions';

    const fillBtn = document.createElement('button');
    fillBtn.type = 'button';
    fillBtn.className = 'task-mini-btn';
    fillBtn.title = '填入底部输入框';
    fillBtn.setAttribute('aria-label', '填入底部输入框');
    fillBtn.innerHTML = '<svg><use href="#i-fill-input"/></svg>';
    fillBtn.addEventListener('click', () => {
        const val = input.value.trim();
        aiResultsSheet.hidden = true;
        if (val) fillComposerWithTask(val, '已填入输入框');
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'task-mini-btn danger';
    removeBtn.title = '移除此条';
    removeBtn.setAttribute('aria-label', '移除此条');
    removeBtn.innerHTML = '<svg><use href="#i-close"/></svg>';
    removeBtn.addEventListener('click', () => {
        li.remove();
        if (aiResultsList.children.length === 0) {
            aiResultsSheet.hidden = true;
        } else {
            updateAIResultsState();
        }
    });

    actions.append(fillBtn, removeBtn);
    li.append(main, actions);
    syncRowPreview();
    return li;
}

function openAIResultsSheet(tasks) {
    const frag = document.createDocumentFragment();
    for (const t of tasks) frag.appendChild(createAIResultRow(t));
    aiResultsList.replaceChildren(frag);
    updateAIResultsState();
    aiResultsSheet.hidden = false;
}

btnAIAddAll.addEventListener('click', () => {
    const values = [...aiResultsList.querySelectorAll('.ai-result-input')]
        .map(el => el.value.trim())
        .filter(Boolean);
    if (!values.length) return;
    const created = store.addTasks(values);
    aiResultsSheet.hidden = true;
    if (created.length) {
        showToast(`已添加 ${created.length} 条任务`, '撤销', () => store.undo());
    }
});

async function handleImageFile(file) {
    if (!file) return;
    if (isAIRecognizing) {
        showToast('正在识别图片，请稍候…');
        return;
    }
    if (!hasOpenAIApiKey()) {
        openAISettingsSheet('请先设置 ChatGPT API Key，保存后即可上传图片识别。');
        return;
    }

    isAIRecognizing = true;
    syncAIButtonUI();
    try {
        const { tasks } = await recognizeTasksFromImage(file);
        if (!tasks.length) {
            showToast('未在图片中识别出待办事项');
            return;
        }
        if (tasks.length === 1) {
            fillComposerWithTask(tasks[0]);
        } else {
            openAIResultsSheet(tasks);
        }
    } catch (err) {
        if (err?.name === 'AbortError') return;
        const msg = err?.message || '图片识别失败';
        if (err?.code === 'NO_API_KEY' || err?.status === 401) {
            showToast(msg, '去设置', () => openAISettingsSheet(), 4500);
        } else {
            showToast(msg, null, null, 4200);
        }
    } finally {
        isAIRecognizing = false;
        syncAIButtonUI();
    }
}

btnComposerAI.addEventListener('click', () => {
    closeMoreMenu();
    if (isAIRecognizing) return;
    if (!hasOpenAIApiKey()) {
        openAISettingsSheet('请先设置 ChatGPT API Key，保存后即可上传图片识别。');
        return;
    }
    aiImageInput.value = '';
    aiImageInput.click();
});

aiImageInput.addEventListener('change', () => {
    const file = aiImageInput.files?.[0];
    aiImageInput.value = '';
    if (file) handleImageFile(file);
});

// Support pasting an image directly into the composer (or anywhere on the main canvas)
document.addEventListener('paste', (e) => {
    if (sync.isModalOpen() || !editSheet.hidden || !aiSettingsSheet.hidden || !aiResultsSheet.hidden || !doneSheet.hidden || !helpSheet.hidden) {
        return;
    }
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
                e.preventDefault();
                handleImageFile(file);
                return;
            }
        }
    }
});

// Support dragging & dropping an image file onto the composer bar (desktop)
composerForm.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types && [...e.dataTransfer.types].includes('Files')) {
        e.preventDefault();
        composerForm.classList.add('is-drag-over');
    }
});

composerForm.addEventListener('dragleave', (e) => {
    if (!composerForm.contains(e.relatedTarget)) {
        composerForm.classList.remove('is-drag-over');
    }
});

composerForm.addEventListener('drop', (e) => {
    composerForm.classList.remove('is-drag-over');
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    const imageFile = [...files].find(f => f.type.startsWith('image/'));
    if (imageFile) {
        e.preventDefault();
        handleImageFile(imageFile);
    }
});

window.addEventListener('storage', (e) => {
    if (e.key === AI_SETTINGS_KEY) syncAIButtonUI();
    if (e.key === THEME_KEY) {
        themeMode = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'auto';
        applyTheme();
    }
});

// =========================================================================
// Task Edit Sheet (Raw Text Editing with Live Trailing-Date Detection)
// =========================================================================

function autoResizeTextarea(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
}

function readEditSubtasks() {
    return Array.from(editSubtaskList.children, row => ({
        text: row.querySelector('textarea').value.trim(),
        done: row.querySelector('input').checked,
    })).filter(subtask => subtask.text);
}

function updateEditSubtaskProgress() {
    const subtasks = readEditSubtasks();
    const done = subtasks.filter(subtask => subtask.done).length;
    const text = subtasks.length ? `${done}/${subtasks.length} 已完成` : '';
    if (editSubtaskProgress.textContent !== text) editSubtaskProgress.textContent = text;
}

editSubtaskList.addEventListener('keydown', e => {
    const grip = e.target.closest('.subtask-grip');
    if (!grip || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const row = grip.closest('.editor-subtask');
    if (e.key === 'ArrowUp') row.previousElementSibling?.before(row);
    else row.nextElementSibling?.after(row);
    grip.focus();
});

let cancelSubtaskSort = null;

editSubtaskList.addEventListener('pointerdown', e => {
    const grip = e.target.closest('.subtask-grip');
    if (!grip || e.button !== 0 || !e.isPrimary || cancelSubtaskSort) return;
    e.preventDefault();
    const list = editSubtaskList;
    if (list.childElementCount < 2) return;
    const row = grip.closest('.editor-subtask');
    const originalNext = row.nextElementSibling;
    const body = list.closest('.editor-body');
    const offset = e.clientY - row.getBoundingClientRect().top;
    let y = e.clientY;
    let sorting = false;
    let frame;

    // Capture on the list so moving the row never interrupts the gesture.
    list.setPointerCapture(e.pointerId);
    const events = new AbortController();
    const options = { signal: events.signal };
    list.addEventListener('pointermove', move, options);
    list.addEventListener('pointerup', end, options);
    list.addEventListener('lostpointercapture', end, options);
    list.addEventListener('pointercancel', end, options);
    cancelSubtaskSort = () => finish(false);

    function move(event) {
        if (event.pointerId !== e.pointerId) return;
        y = event.clientY;
        if (!sorting && Math.abs(y - e.clientY) >= 4) {
            sorting = true;
            row.classList.add('is-sorting');
        }
        if (sorting && !frame) frame = requestAnimationFrame(position);
    }

    function position() {
        frame = null;
        const bounds = body.getBoundingClientRect();
        const edge = Math.max(0, y - bounds.bottom + 36) - Math.max(0, bounds.top + 36 - y);
        if (edge) {
            const top = body.scrollTop;
            body.scrollTop += Math.max(-12, Math.min(12, edge / 4));
            if (body.scrollTop !== top) frame = requestAnimationFrame(position);
        }

        row.style.transform = '';
        // Cross each neighbor's midpoint with the leading edge of the row.
        while (row.previousElementSibling) {
            const prev = row.previousElementSibling.getBoundingClientRect();
            if (y - offset >= prev.top + prev.height / 2) break;
            row.previousElementSibling.before(row);
        }
        while (row.nextElementSibling) {
            const next = row.nextElementSibling.getBoundingClientRect();
            if (y - offset + row.offsetHeight <= next.top + next.height / 2) break;
            row.nextElementSibling.after(row);
        }
        row.style.transform = `translateY(${y - offset - row.getBoundingClientRect().top}px)`;
    }

    function end(event) {
        if (event.pointerId === e.pointerId) finish(event.type === 'pointerup');
    }

    function finish(commit) {
        events.abort();
        cancelSubtaskSort = null;
        if (!sorting) return;
        cancelAnimationFrame(frame);
        if (commit && frame) {
            position();
            cancelAnimationFrame(frame);
        }
        row.style.transform = '';
        row.classList.remove('is-sorting');
        if (!commit && row.parentNode === list) {
            list.insertBefore(row, originalNext?.parentNode === list ? originalNext : null);
        }
    }
});

function appendEditSubtask({ text = '', done = false } = {}) {
    const row = editSubtaskRow.content.firstElementChild.cloneNode(true);
    const checkbox = row.querySelector('input');
    const field = row.querySelector('textarea');
    const remove = row.querySelector('.editor-subtask-remove');
    const grip = row.querySelector('.subtask-grip');
    field.value = text;
    checkbox.checked = done;

    function updateRowLabels() {
        const name = field.value.trim();
        grip.setAttribute('aria-label', name ? `移动子任务：${name}` : '移动子任务');
        checkbox.setAttribute('aria-label', name ? `完成子任务：${name}` : '完成子任务');
        remove.setAttribute('aria-label', name ? `删除子任务：${name}` : '删除子任务');
    }

    field.addEventListener('input', () => {
        autoResizeTextarea(field);
        updateRowLabels();
        updateEditSubtaskProgress();
    });
    field.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
            commitEdit();
        } else if (row.nextElementSibling) {
            row.nextElementSibling.querySelector('textarea').focus();
        } else if (field.value.trim()) {
            appendEditSubtask().focus();
        }
    });
    checkbox.addEventListener('change', updateEditSubtaskProgress);
    remove.addEventListener('click', () => {
        const neighbor = row.nextElementSibling ?? row.previousElementSibling;
        row.remove();
        updateEditSubtaskProgress();
        (neighbor?.querySelector('textarea') ?? editSubtaskAdd).focus();
    });

    updateRowLabels();
    editSubtaskList.appendChild(row);
    autoResizeTextarea(field);
    return field;
}

editSubtaskAdd.addEventListener('click', () => {
    const last = editSubtaskList.lastElementChild?.querySelector('textarea');
    (last && !last.value.trim() ? last : appendEditSubtask()).focus();
});

function syncEditSheetUI() {
    const expanded = expandQuickDue(editText.value);
    const item = store.getById(editingId);
    let due = parseDue(expanded);
    if (due?.repeat && parseDue(editText.value) && item?.repeatYear) {
        const previous = parseTaskDue(item);
        if (due.month === previous?.month && due.day === previous.day) {
            due = parseTaskDue({ text: expanded, repeatYear: item.repeatYear });
        }
    }

    if (due) {
        paintDue(editDuePreview, due);
        editDuePreview.hidden = false;
        editDateDest.textContent = isFutureDue(due) ? '→ 日程规划' : '→ 现在';
        editDateDest.hidden = false;
        editZoneSwitch.hidden = true;
    } else {
        editDuePreview.hidden = true;
        editDateDest.hidden = true;
        editZoneSwitch.hidden = false;
        editZoneSwitch.querySelectorAll('[data-edit-zone]').forEach(btn => {
            btn.classList.toggle('is-active', btn.dataset.editZone === editDraftZone);
        });
    }
    autoResizeTextarea(editText);
    autoResizeTextarea(editNote);
}

function openEditSheet(id, { focusNote = false } = {}) {
    const item = store.getById(id);
    if (!item) return;
    editingId = id;
    editText.value = item.text;
    editNote.value = item.note || '';
    editDraftZone = item.zone === 'someday' ? 'someday' : 'now';
    closeMoreMenu();
    editSheet.hidden = false;
    editSubtaskList.replaceChildren();
    for (const subtask of item.subtasks ?? []) appendEditSubtask(subtask);
    updateEditSubtaskProgress();
    syncEditSheetUI();
    requestAnimationFrame(() => {
        autoResizeTextarea(editText);
        autoResizeTextarea(editNote);
        const field = focusNote ? editNote : editText;
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
    });
}

function closeEditSheet() {
    cancelSubtaskSort?.();
    editSheet.hidden = true;
    editingId = null;
}

editText.addEventListener('input', syncEditSheetUI);
editNote.addEventListener('input', () => autoResizeTextarea(editNote));

editZoneSwitch.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-edit-zone]');
    if (!btn) return;
    editDraftZone = btn.dataset.editZone;
    syncEditSheetUI();
});

function commitEdit() {
    if (!editingId) return;
    const raw = editText.value.trim();
    if (!raw) {
        editText.focus();
        return;
    }
    store.updateTask(editingId, {
        text: raw,
        note: editNote.value,
        zone: editDraftZone,
        subtasks: readEditSubtasks(),
    });
    closeEditSheet();
}

editSaveBtn.addEventListener('click', commitEdit);

for (const field of [editText, editNote]) {
    field.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            commitEdit();
        }
    });
}

editDeleteBtn.addEventListener('click', () => {
    if (!editingId) return;
    const id = editingId;
    closeEditSheet();
    store.deleteTask(id);
    showToast('已删除', '撤销', () => store.undo());
});

// =========================================================================
// Completed Archive Sheet
// =========================================================================

function formatDoneTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const today = toDateStr();
    const ds = toDateStr(d);
    const hh = pad2(d.getHours());
    const mm = pad2(d.getMinutes());
    if (ds === today) return `今天 ${hh}:${mm}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

function renderDoneList(items) {
    doneEmpty.hidden = items.length > 0;
    btnClearDone.hidden = items.length === 0;

    const frag = document.createDocumentFragment();
    for (const item of items) {
        const li = document.createElement('li');
        li.className = 'done-item';

        const check = document.createElement('button');
        check.type = 'button';
        check.className = 'done-check';
        check.title = '恢复待办';
        check.setAttribute('aria-label', '恢复待办');
        check.innerHTML = '<svg><use href="#i-check"/></svg>';
        check.addEventListener('click', () => {
            store.toggleDone(item.id);
            showToast('已恢复任务', '撤销', () => store.undo());
        });

        const info = document.createElement('div');
        info.className = 'done-info';
        const txt = document.createElement('span');
        txt.className = 'done-text';
        fillTaskText(txt, item.text, { done: true });
        const meta = document.createElement('span');
        meta.className = 'done-meta';
        const zoneLabel = item.zone === 'scheduled' ? '日程规划' : (item.zone === 'someday' ? '以后再做' : '现在');
        const noteTag = item.note ? ' · 含备注' : '';
        meta.textContent = `${zoneLabel}${noteTag} · ${formatDoneTime(item.doneAt)}`;
        if (item.note) meta.title = item.note;
        info.append(txt, meta);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'task-mini-btn danger';
        del.title = '永久删除';
        del.setAttribute('aria-label', '永久删除');
        del.innerHTML = '<svg><use href="#i-trash"/></svg>';
        del.addEventListener('click', () => {
            store.deleteTask(item.id);
        });

        li.append(check, info, del);
        frag.appendChild(li);
    }
    doneListEl.replaceChildren(frag);
}

btnDone.addEventListener('click', () => {
    closeMoreMenu();
    renderDoneList(store.getDoneItems());
    doneSheet.hidden = false;
});

btnClearDone.addEventListener('click', () => {
    if (store.clearDone()) {
        showToast('已清空已完成列表', '撤销', () => store.undo());
    }
});

// =========================================================================
// Topbar, More Menu, Import / Export & Modals
// =========================================================================

function closeMoreMenu() {
    moreMenu.hidden = true;
    btnMore.setAttribute('aria-expanded', 'false');
}

btnUndo.addEventListener('click', () => {
    const label = store.undo();
    if (label) showToast(`已撤销：${label}`);
});

btnMore.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = moreMenu.hidden;
    closeMoreMenu();
    if (!opening) return;

    const rect = btnMore.getBoundingClientRect();
    moreMenu.style.top = `${Math.round(rect.bottom + 6)}px`;
    moreMenu.style.right = `${Math.max(10, Math.round(window.innerWidth - rect.right))}px`;
    moreMenu.hidden = false;
    btnMore.setAttribute('aria-expanded', 'true');
});

function downloadFile(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const THEME_KEY = 'mylist:v1:theme';
let themeMode = (() => {
    try {
        const v = localStorage.getItem(THEME_KEY);
        return v === 'light' || v === 'dark' ? v : 'auto';
    } catch { return 'auto'; }
})();

function applyTheme() {
    const root = document.documentElement;
    const metas = document.querySelectorAll('meta[name="theme-color"]');
    if (themeMode === 'light' || themeMode === 'dark') {
        root.setAttribute('data-theme', themeMode);
        const color = themeMode === 'dark' ? '#16171a' : '#f5f5f2';
        metas.forEach(m => { m.content = color; });
    } else {
        root.removeAttribute('data-theme');
        metas.forEach(m => {
            m.content = m.media.includes('dark') ? '#16171a' : '#f5f5f2';
        });
    }
    if (themeSeg) {
        themeSeg.querySelectorAll('[data-theme-val]').forEach(btn => {
            btn.setAttribute('aria-pressed', String(btn.dataset.themeVal === themeMode));
        });
    }
}

function setTheme(next) {
    themeMode = next === 'light' || next === 'dark' ? next : 'auto';
    try {
        if (themeMode === 'auto') localStorage.removeItem(THEME_KEY);
        else localStorage.setItem(THEME_KEY, themeMode);
    } catch { /* not critical */ }
    applyTheme();
}

themeSeg?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-val]');
    if (btn) setTheme(btn.dataset.themeVal);
});

moreMenu.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmd]');
    if (!btn) return;
    const cmd = btn.dataset.cmd;
    closeMoreMenu();

    switch (cmd) {
        case 'sync-settings':
            sync.openSettings();
            break;
        case 'ai-settings':
            openAISettingsSheet();
            break;
        case 'help':
            helpSheet.hidden = false;
            break;
        case 'sample':
            store.loadSamples();
            showToast('已载入示例数据', '撤销', () => store.undo());
            break;
        case 'export-md':
            downloadFile(store.exportMarkdown(), `mylist-${toDateStr()}.md`, 'text/markdown;charset=utf-8');
            showToast('已导出 Markdown');
            break;
        case 'export-json':
            downloadFile(store.exportJSON(exportAISettings()), `mylist-${toDateStr()}.json`, 'application/json;charset=utf-8');
            showToast('已导出 JSON 备份');
            break;
        case 'import-json':
            fileInput.value = '';
            fileInput.click();
            break;
    }
});

fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        const prevKey = getOpenAIApiKey();
        const count = store.importJSON(text);
        const importedKey = importAISettings(parsed?.settings);
        if (importedKey) syncAIButtonUI();
        const msg = importedKey ? `已导入 ${count} 条任务及 API Key` : `已导入 ${count} 条任务`;
        showToast(msg, '撤销', () => {
            store.undo();
            if (importedKey) {
                setOpenAIApiKey(prevKey);
                syncAIButtonUI();
            }
        });
    } catch (err) {
        showToast(`导入失败：${err.message || '格式不正确'}`);
    }
});

btnLoadSample.addEventListener('click', () => {
    store.loadSamples();
    showToast('已载入示例，试试往上拖过中线！', '撤销', () => store.undo(), 4000);
});

// Close sheets / menu via backdrop or close button
document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-sheet]');
    if (closeBtn) {
        const sheet = document.getElementById(closeBtn.dataset.closeSheet);
        if (sheet) sheet.hidden = true;
        if (sheet === editSheet) editingId = null;
        return;
    }

    if (e.target.classList.contains('sheet-backdrop')) {
        e.target.hidden = true;
        if (e.target === editSheet) editingId = null;
        return;
    }

    if (!moreMenu.hidden && !e.target.closest('#more-menu') && !e.target.closest('#btn-more')) {
        closeMoreMenu();
    }
});

// =========================================================================
// Optional Cloudflare Cloud Sync
// =========================================================================

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const SYNC_UI = {
    unconfigured: { icon: '#i-cloud', label: '', spin: false },
    synced: { icon: '#i-cloud-check', label: '已同步', spin: false },
    dirty: { icon: '#i-cloud-up', label: '待同步', spin: false },
    syncing: { icon: '#i-sync', label: '同步中', spin: true },
    error: { icon: '#i-cloud-alert', label: '失败', spin: false },
};

function updateSyncUI(info) {
    const cfg = SYNC_UI[info.state] || SYNC_UI.unconfigured;
    btnSync.dataset.state = info.state;
    syncIcon.querySelector('use').setAttribute('href', cfg.icon);
    syncIcon.classList.toggle('csync-spinning', cfg.spin);
    syncLabel.textContent = cfg.label;
    syncLabel.hidden = !cfg.label;

    const saveKey = isMac ? '⌘S' : 'Ctrl+S';
    if (!info.configured) {
        btnSync.title = '配置 Cloudflare 云同步（可选）';
    } else if (info.state === 'syncing') {
        btnSync.title = `正在与 ${info.host} 同步…`;
    } else if (info.state === 'error') {
        btnSync.title = `同步失败：${info.lastError || '网络错误'} · 点击重试`;
    } else if (info.state === 'dirty') {
        btnSync.title = `本地有未同步改动 · 点击立即同步 (${saveKey})`;
    } else {
        btnSync.title = `已同步 (${formatSyncTime(info.lastSyncAt)}) · 点击立即同步 (${saveKey})`;
    }
}

const sync = createCloudSync({
    appId: 'mylist',
    appName: 'MyList',
    pushWorkerUrl: './sw.js',
    autoSyncIntervalMs: 5 * 60 * 1000,
    getLocalData: () => store.getSyncSnapshot(),
    mergeData: (local, remote) => mergeListStates(local, remote),
    applyMergedData: (merged) => store.applyRemoteState(merged),
    isBusy: () => Boolean(!editSheet.hidden || !aiSettingsSheet.hidden || !aiResultsSheet.hidden || drag),
    getPairingExtras: () => exportAISettings(),
    applyPairingExtras: (extras) => {
        if (importAISettings(extras)) syncAIButtonUI();
    },
    onStatusChange: updateSyncUI,
    onToast: (msg, opts) => showToast(msg, opts?.actionLabel || null, opts?.onAction || null, opts?.duration || 2800),
});

btnSync.addEventListener('click', () => {
    closeMoreMenu();
    if (sync.isConfigured()) {
        sync.syncNow({ manual: true });
    } else {
        sync.openSettings();
    }
});

// ⌘S / Ctrl+S: save active edit (if any) and trigger forced cloud sync when enabled.
window.addEventListener('keydown', (e) => {
    if ((isMac ? e.metaKey : e.ctrlKey) && !e.altKey && e.code === 'KeyS') {
        e.preventDefault();
        if (sync.isModalOpen()) return;
        if (!editSheet.hidden && editingId) commitEdit();
        if (sync.isConfigured()) sync.syncNow({ manual: true });
        else showToast('已保存到本地');
    }
}, true);

// Keyboard shortcuts
document.addEventListener('keydown', (e) => {
    if (sync.isModalOpen()) return;
    const inField = e.target.matches('input, textarea, [contenteditable="true"]');

    if (e.key === 'Escape') {
        if (!editSheet.hidden) closeEditSheet();
        else if (!aiSettingsSheet.hidden) aiSettingsSheet.hidden = true;
        else if (!aiResultsSheet.hidden) aiResultsSheet.hidden = true;
        else if (!doneSheet.hidden) doneSheet.hidden = true;
        else if (!helpSheet.hidden) helpSheet.hidden = true;
        else closeMoreMenu();
        return;
    }

    if (!inField && e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        composerInput.focus();
        return;
    }

    if (!inField && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        if (store.canUndo()) {
            e.preventDefault();
            const label = store.undo();
            if (label) showToast(`已撤销：${label}`);
        }
    }
});

// Check due rollovers & repaint due badges (midnight rollover + tab resume + timed overdue)
let lastDay = toDateStr();

function checkTimeTransitions() {
    const now = new Date();
    const today = toDateStr(now);
    const arrived = store.syncDueZones(now);
    if (arrived.length) {
        lastDay = today;
        showToast(arrived.length === 1 ? '有 1 项日程已到今天，已自动落入「现在」' : `有 ${arrived.length} 项日程已到今天，已自动落入「现在」`);
        return;
    }
    if (today !== lastDay) {
        lastDay = today;
        render();
        return;
    }
    for (const badge of stage.querySelectorAll('.due')) {
        if (badge._due) paintDue(badge, badge._due, { done: false, now });
    }
}

setInterval(checkTimeTransitions, 60000);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkTimeTransitions();
});

// Initial render
applyTheme();
syncComposerUI();
syncAIButtonUI();
render();
sync.start();

// Register the offline/push service worker once the app is loaded. This is
// independent of cloud-sync setup so the cached shell works even without push.
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register(new URL('./sw.js', import.meta.url))
        .then(() => navigator.serviceWorker.ready)
        .then(() => {
            // ready resolves only after install (which precaches the shell) succeeded.
            const key = 'mylist.offline.ready.v1';
            if (!localStorage.getItem(key)) {
                localStorage.setItem(key, '1');
                showToast('离线已就绪，断网也能打开');
            }
        })
        .catch(error => {
            console.warn('MyList service worker registration failed', error);
        });
}
