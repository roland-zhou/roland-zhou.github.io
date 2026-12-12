/**
 * Obsidian-style Live Preview Markdown editor for mini-ob.
 *
 * Architecture:
 *   - Canonical source of truth is `lines: string[]` (raw Markdown split by '\n').
 *   - Active line renders live-styled Markdown with muted syntax markers (`.lp-fmt`),
 *     maintaining exact 1:1 character parity with the raw line so typing, Chinese IME
 *     (`isComposing`), and caret offsets work natively and accurately.
 *   - Inactive lines render clean rich Markdown (hidden markers, clickable wikilinks,
 *     external links, tags, interactive task checkboxes, blockquotes, dividers, and
 *     inline images). Each text run carries `data-md-start` so clicking anywhere maps
 *     the caret to the exact character in raw Markdown.
 *   - Multi-line blocks (fenced code blocks and GFM tables) render as rich widgets when
 *     the caret is outside them, and expand into editable lines when clicked or entered
 *     with arrow keys.
 *   - Cross-line selections, Enter, Backspace/Delete merges, Tab indent, Copy/Cut/Paste,
 *     and Undo/Redo operate directly on the canonical Markdown model.
 */

import { noteDisplayName, notePathWithoutExt } from './db.js';
import {
    OB_IMG_RE,
    escapeHtml,
    safeExternalUrl,
    matchAutolinkAt,
    parseWikilinkInner,
    resolveWikilink,
    toggleTaskAtLine,
} from './markdown.js';

/* ---------- Helpers ---------- */

function normalizeText(text) {
    return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function fenceMarker(trimmed) {
    if (trimmed.startsWith('```')) return '`';
    if (trimmed.startsWith('~~~')) return '~';
    return null;
}

function isThematicBreak(trimmed) {
    const compact = trimmed.replace(/\s+/g, '');
    if (compact.length < 3) return false;
    const ch = compact[0];
    if (ch !== '-' && ch !== '*' && ch !== '_') return false;
    for (let i = 1; i < compact.length; i++) if (compact[i] !== ch) return false;
    return true;
}

function isTableSeparator(line) {
    const t = line.trim();
    if (!t.includes('|') || !t.includes('-')) return false;
    const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    return cells.length >= 1 && cells.every(c => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
}

function leadingIndentWidth(line) {
    let w = 0;
    for (const ch of line) {
        if (ch === ' ') w += 1;
        else if (ch === '\t') w += 4;
        else break;
    }
    return w;
}

export function lineColToOffset(lines, line, col) {
    const clampedLine = Math.max(0, Math.min(lines.length - 1, line));
    let offset = 0;
    for (let i = 0; i < clampedLine; i++) {
        offset += lines[i].length + 1;
    }
    return offset + Math.max(0, Math.min(lines[clampedLine].length, col));
}

export function offsetToLineCol(lines, offset) {
    let rem = Math.max(0, offset);
    for (let i = 0; i < lines.length; i++) {
        const len = lines[i].length;
        if (rem <= len) return { line: i, col: rem };
        rem -= len + 1;
    }
    const last = Math.max(0, lines.length - 1);
    return { line: last, col: lines[last]?.length || 0 };
}

/* ---------- Block & Line Structure Analyzer ---------- */

function parseSingleLineMeta(line) {
    const trimmed = line.trim();
    if (!trimmed) {
        return { kind: 'empty', prefixLen: 0, text: '' };
    }

    if (isThematicBreak(trimmed)) {
        return { kind: 'hr', prefixLen: 0, text: line };
    }

    // Heading: ^(#{1,6})(?:[ \t]+(.*))?$
    const hMatch = line.match(/^([ \t]*#{1,6})([ \t]+)(.*)$/);
    if (hMatch) {
        const level = hMatch[1].trim().length;
        const prefixLen = hMatch[1].length + hMatch[2].length;
        return { kind: 'heading', level, prefixLen, text: hMatch[3] };
    }

    // Blockquote: ^[ \t]*>[ \t]?
    const qMatch = line.match(/^([ \t]*>[ \t]?)(.*)$/);
    if (qMatch) {
        return { kind: 'quote', prefixLen: qMatch[1].length, text: qMatch[2], isFirst: true, isLast: true };
    }

    // Task list: ^[ \t]*[-*+][ \t]+\[([ xX])\](?:[ \t]+|$)
    const tMatch = line.match(/^([ \t]*)([-*+][ \t]+\[([ xX])\][ \t]*)(.*)$/);
    if (tMatch) {
        const indent = Math.min(Math.floor(leadingIndentWidth(tMatch[1]) / 2), 4);
        const prefixLen = tMatch[1].length + tMatch[2].length;
        return {
            kind: 'task',
            indent,
            prefixLen,
            done: tMatch[3].toLowerCase() === 'x',
            text: tMatch[4],
        };
    }

    // Bullet list: ^[ \t]*[-*+][ \t]+
    const bMatch = line.match(/^([ \t]*)([-*+][ \t]+)(.*)$/);
    if (bMatch) {
        const indent = Math.min(Math.floor(leadingIndentWidth(bMatch[1]) / 2), 4);
        const prefixLen = bMatch[1].length + bMatch[2].length;
        return { kind: 'bullet', indent, prefixLen, text: bMatch[3] };
    }

    // Ordered list: ^[ \t]*\d+[.)][ \t]+
    const oMatch = line.match(/^([ \t]*)(\d{1,9})([.)][ \t]+)(.*)$/);
    if (oMatch) {
        const indent = Math.min(Math.floor(leadingIndentWidth(oMatch[1]) / 2), 4);
        const prefixLen = oMatch[1].length + oMatch[2].length + oMatch[3].length;
        return {
            kind: 'ordered',
            indent,
            num: Number(oMatch[2]) || 1,
            prefixLen,
            text: oMatch[4],
        };
    }

    // Pure image line (only images and optional whitespace)
    const strippedImgs = trimmed.replace(/!\[[^\]]*\]\([^)\s]+\)/g, '').trim();
    if (!strippedImgs && /!\[[^\]]*\]\([^)\s]+\)/.test(trimmed)) {
        return { kind: 'image-only', prefixLen: 0, text: line };
    }

    return { kind: 'paragraph', prefixLen: 0, text: line };
}

export function analyzeLines(lines) {
    const blocks = [];
    const lineInfo = new Array(lines.length);
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        // Fenced code block
        const fence = fenceMarker(trimmed);
        if (fence) {
            const startLine = i;
            const language = trimmed.slice(3).trim();
            i++;
            let closed = false;
            while (i < lines.length) {
                if (fenceMarker(lines[i].trim()) === fence) {
                    closed = true;
                    i++;
                    break;
                }
                i++;
            }
            const endLine = i - 1;
            const blockIndex = blocks.length;
            const block = { type: 'codeblock', startLine, endLine, language, fence, closed };
            blocks.push(block);
            for (let k = startLine; k <= endLine; k++) {
                lineInfo[k] = { blockIndex, blockType: 'codeblock', startLine, endLine, block };
            }
            continue;
        }

        // GFM Table
        if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const startLine = i;
            const headers = splitTableRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
                rows.push(splitTableRow(lines[i]));
                i++;
            }
            const endLine = i - 1;
            const blockIndex = blocks.length;
            const block = { type: 'table', startLine, endLine, headers, rows };
            blocks.push(block);
            for (let k = startLine; k <= endLine; k++) {
                lineInfo[k] = { blockIndex, blockType: 'table', startLine, endLine, block };
            }
            continue;
        }

        // Regular single line
        const meta = parseSingleLineMeta(line);
        const blockIndex = blocks.length;
        const block = { type: 'line', lineIndex: i, startLine: i, endLine: i, meta };
        blocks.push(block);
        lineInfo[i] = { blockIndex, blockType: 'line', startLine: i, endLine: i, block, meta };
        i++;
    }

    // Mark contiguous blockquote groups so they visually connect smoothly
    for (let b = 0; b < blocks.length; b++) {
        if (blocks[b].type === 'line' && blocks[b].meta.kind === 'quote') {
            const prevIsQuote = b > 0 && blocks[b - 1].type === 'line' && blocks[b - 1].meta.kind === 'quote';
            const nextIsQuote = b + 1 < blocks.length && blocks[b + 1].type === 'line' && blocks[b + 1].meta.kind === 'quote';
            blocks[b].meta.isFirst = !prevIsQuote;
            blocks[b].meta.isLast = !nextIsQuote;
        }
    }

    return { blocks, lineInfo };
}

/* ---------- Inline Markdown Tokenizer (Exact Raw Offset Tracking) ---------- */

const TAG_CHAR_RE = /^[\p{L}\p{N}_/-]{1,32}/u;

function findClosingDelim(text, from, delim) {
    let idx = text.indexOf(delim, from);
    while (idx >= 0) {
        // Ensure non-empty content
        if (idx > from) {
            // For single '*', don't match '**' unless it's closing '***'
            if (delim === '*' && text[idx + 1] === '*') {
                idx = text.indexOf(delim, idx + 2);
                continue;
            }
            // For '**' ending a nested '*italic*' like '**bold *em***', match the trailing '**'
            if (delim === '**' && text[idx + 2] === '*') {
                return idx + 1;
            }
            return idx;
        }
        idx = text.indexOf(delim, idx + 1);
    }
    return -1;
}

export function tokenizeInline(text, baseOffset = 0, depth = 0) {
    const tokens = [];
    const str = String(text || '');
    const len = str.length;
    let i = 0;
    let plainStart = 0;

    const flushPlain = (end) => {
        if (end > plainStart) {
            tokens.push({
                type: 'text',
                text: str.slice(plainStart, end),
                rawStart: baseOffset + plainStart,
                rawEnd: baseOffset + end,
            });
        }
    };

    while (i < len) {
        const ch = str[i];

        // 1. Inline code: `...`
        if (ch === '`') {
            const close = str.indexOf('`', i + 1);
            if (close > i + 1) {
                flushPlain(i);
                tokens.push({
                    type: 'code',
                    delim: '`',
                    code: str.slice(i + 1, close),
                    rawStart: baseOffset + i,
                    rawEnd: baseOffset + close + 1,
                    contentStart: baseOffset + i + 1,
                });
                i = close + 1;
                plainStart = i;
                continue;
            }
        }

        // 2. Image: ![alt](url)
        if (ch === '!' && str[i + 1] === '[') {
            const closeBracket = str.indexOf(']', i + 2);
            if (closeBracket >= i + 2 && str[closeBracket + 1] === '(') {
                const closeParen = str.indexOf(')', closeBracket + 2);
                if (closeParen > closeBracket + 2) {
                    const url = str.slice(closeBracket + 2, closeParen);
                    if (!/\s/.test(url)) {
                        flushPlain(i);
                        tokens.push({
                            type: 'image',
                            alt: str.slice(i + 2, closeBracket),
                            url,
                            rawStart: baseOffset + i,
                            rawEnd: baseOffset + closeParen + 1,
                        });
                        i = closeParen + 1;
                        plainStart = i;
                        continue;
                    }
                }
            }
        }

        // 3. Wikilink: [[inner]] (not preceded by '!')
        if (ch === '[' && str[i + 1] === '[' && (i === 0 || str[i - 1] !== '!')) {
            const close = str.indexOf(']]', i + 2);
            if (close > i + 2) {
                const inner = str.slice(i + 2, close);
                if (!inner.includes('[') && !inner.includes(']')) {
                    const parsed = parseWikilinkInner(inner);
                    if (parsed) {
                        flushPlain(i);
                        tokens.push({
                            type: 'wikilink',
                            inner,
                            parsed,
                            rawStart: baseOffset + i,
                            rawEnd: baseOffset + close + 2,
                            contentStart: baseOffset + i + 2,
                        });
                        i = close + 2;
                        plainStart = i;
                        continue;
                    }
                }
            }
        }

        // 4. External link: [label](url)
        if (ch === '[' && str[i + 1] !== '[') {
            const closeBracket = str.indexOf(']', i + 1);
            if (closeBracket > i + 1 && str[closeBracket + 1] === '(') {
                const closeParen = str.indexOf(')', closeBracket + 2);
                if (closeParen > closeBracket + 2) {
                    const url = str.slice(closeBracket + 2, closeParen);
                    if (!/\s/.test(url)) {
                        flushPlain(i);
                        tokens.push({
                            type: 'link',
                            label: str.slice(i + 1, closeBracket),
                            url,
                            rawStart: baseOffset + i,
                            rawEnd: baseOffset + closeParen + 1,
                            contentStart: baseOffset + i + 1,
                        });
                        i = closeParen + 1;
                        plainStart = i;
                        continue;
                    }
                }
            }
        }

        // 4.5. Autolink: <https://...> or plain-text URL (http(s)://, www., mailto:)
        if (ch === '<' || ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W' || ch === 'm' || ch === 'M') {
            const auto = matchAutolinkAt(str, i);
            if (auto) {
                flushPlain(i);
                tokens.push({
                    type: 'autolink',
                    bracketed: auto.bracketed,
                    display: auto.display,
                    url: auto.href,
                    rawStart: baseOffset + i,
                    rawEnd: baseOffset + i + auto.rawLength,
                    contentStart: baseOffset + i + (auto.bracketed ? 1 : 0),
                });
                i += auto.rawLength;
                plainStart = i;
                continue;
            }
        }

        // 5. Formatting delimiters (max nesting depth 3)
        if (depth < 3) {
            if (str.startsWith('***', i)) {
                const close = findClosingDelim(str, i + 3, '***');
                if (close > i + 3) {
                    flushPlain(i);
                    const inner = str.slice(i + 3, close);
                    tokens.push({
                        type: 'strong-em',
                        delim: '***',
                        children: tokenizeInline(inner, baseOffset + i + 3, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 3,
                    });
                    i = close + 3;
                    plainStart = i;
                    continue;
                }
            }
            if (str.startsWith('**', i)) {
                const close = findClosingDelim(str, i + 2, '**');
                if (close > i + 2) {
                    flushPlain(i);
                    const inner = str.slice(i + 2, close);
                    tokens.push({
                        type: 'strong',
                        delim: '**',
                        children: tokenizeInline(inner, baseOffset + i + 2, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 2,
                    });
                    i = close + 2;
                    plainStart = i;
                    continue;
                }
            }
            if (str.startsWith('__', i)) {
                const close = findClosingDelim(str, i + 2, '__');
                if (close > i + 2) {
                    flushPlain(i);
                    const inner = str.slice(i + 2, close);
                    tokens.push({
                        type: 'strong',
                        delim: '__',
                        children: tokenizeInline(inner, baseOffset + i + 2, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 2,
                    });
                    i = close + 2;
                    plainStart = i;
                    continue;
                }
            }
            if (ch === '*' && str[i + 1] !== '*') {
                const close = findClosingDelim(str, i + 1, '*');
                if (close > i + 1) {
                    flushPlain(i);
                    const inner = str.slice(i + 1, close);
                    tokens.push({
                        type: 'em',
                        delim: '*',
                        children: tokenizeInline(inner, baseOffset + i + 1, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 1,
                    });
                    i = close + 1;
                    plainStart = i;
                    continue;
                }
            }
            if (str.startsWith('~~', i)) {
                const close = findClosingDelim(str, i + 2, '~~');
                if (close > i + 2) {
                    flushPlain(i);
                    const inner = str.slice(i + 2, close);
                    tokens.push({
                        type: 'del',
                        delim: '~~',
                        children: tokenizeInline(inner, baseOffset + i + 2, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 2,
                    });
                    i = close + 2;
                    plainStart = i;
                    continue;
                }
            }
            if (str.startsWith('==', i)) {
                const close = findClosingDelim(str, i + 2, '==');
                if (close > i + 2) {
                    flushPlain(i);
                    const inner = str.slice(i + 2, close);
                    tokens.push({
                        type: 'mark',
                        delim: '==',
                        children: tokenizeInline(inner, baseOffset + i + 2, depth + 1),
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + close + 2,
                    });
                    i = close + 2;
                    plainStart = i;
                    continue;
                }
            }
        }

        // 6. Inline tag: #tag
        if (ch === '#' && (i === 0 || /[\s(（]/.test(str[i - 1]))) {
            const m = str.slice(i + 1).match(TAG_CHAR_RE);
            if (m) {
                const tag = m[0];
                if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(tag)) {
                    flushPlain(i);
                    tokens.push({
                        type: 'tag',
                        tag,
                        rawStart: baseOffset + i,
                        rawEnd: baseOffset + i + 1 + tag.length,
                    });
                    i = i + 1 + tag.length;
                    plainStart = i;
                    continue;
                }
            }
        }

        i++;
    }

    flushPlain(len);
    return tokens;
}

/* ---------- HTML Renderers (Active vs Inactive) ---------- */

function renderImageWidgetHtml(alt, rawUrl, ctx, { showEditBtn = false, lineIndex = -1 } = {}) {
    const editBtn = showEditBtn
        ? `<button type="button" class="lp-img-edit-btn" data-edit-line="${lineIndex}" title="编辑图片 Markdown">编辑</button>`
        : '';
    const imgMatch = rawUrl.match(OB_IMG_RE);
    if (imgMatch) {
        const id = imgMatch[1].toLowerCase();
        const cachedSrc = ctx.getCachedImageUrl ? ctx.getCachedImageUrl(id) : '';
        const srcAttr = cachedSrc ? ` src="${escapeHtml(cachedSrc)}"` : '';
        const stateClass = cachedSrc ? ' is-loaded' : ' is-loading';
        return `<span class="md-img-wrap${stateClass}" contenteditable="false"><img class="md-img" data-ob-img="${id}"${srcAttr} alt="${escapeHtml(alt || '图片')}" loading="lazy">${editBtn}</span>`;
    }
    const safe = safeExternalUrl(rawUrl);
    if (!safe) return `<span class="lp-invalid-img">${escapeHtml(alt || rawUrl)}</span>`;
    return `<span class="md-img-wrap is-loaded" contenteditable="false"><img class="md-img" src="${escapeHtml(safe)}" alt="${escapeHtml(alt || '图片')}" loading="lazy">${editBtn}</span>`;
}

function collectLineImages(tokens) {
    const imgs = [];
    for (const t of tokens) {
        if (t.type === 'image') imgs.push(t);
        else if (t.children) imgs.push(...collectLineImages(t.children));
    }
    return imgs;
}

function isLinkTokenExpanded(tok, colRange) {
    if (!colRange) return false;
    // Bare plain-text autolinks (without < >) expand inclusively at boundaries so typing at the end extends the URL seamlessly.
    if (tok.type === 'autolink' && !tok.bracketed) {
        if (colRange.start === colRange.end) {
            return colRange.start >= tok.rawStart && colRange.start <= tok.rawEnd;
        }
        return colRange.start <= tok.rawEnd && colRange.end >= tok.rawStart;
    }
    // Delimited links ([label](url) and <url>) stay collapsed when caret sits outside or directly behind them,
    // expanding only when the caret moves inside (rawStart, rawEnd).
    if (colRange.start === colRange.end) {
        return colRange.start > tok.rawStart && colRange.start < tok.rawEnd;
    }
    return colRange.start < tok.rawEnd && colRange.end > tok.rawStart;
}

function collectLinkTokens(tokens, out = []) {
    for (const t of tokens) {
        if (t.type === 'link') {
            if (safeExternalUrl(t.url)) out.push(t);
        } else if (t.type === 'autolink') {
            out.push(t);
        } else if (t.children) {
            collectLinkTokens(t.children, out);
        }
    }
    return out;
}

function computeExpandedLinkSig(tokens, colRange) {
    const links = collectLinkTokens(tokens);
    if (!links.length) return '';
    const expanded = [];
    for (const tok of links) {
        if (isLinkTokenExpanded(tok, colRange)) {
            expanded.push(`${tok.rawStart}:${tok.rawEnd}`);
        }
    }
    return expanded.join('|');
}

function renderCollapsedExtLinkHtml(tok, rawLine, { isInlineActive = false } = {}) {
    const isAuto = tok.type === 'autolink';
    const href = isAuto ? tok.url : safeExternalUrl(tok.url);
    if (!href) return null;
    const display = isAuto ? tok.display : tok.label;
    const cls = isInlineActive ? 'md-ext-link lp-inline-link' : 'md-ext-link';
    const activeAttrs = isInlineActive
        ? ` contenteditable="false" data-raw-md="${escapeHtml(rawLine.slice(tok.rawStart, tok.rawEnd))}"`
        : '';
    return `<a class="${cls}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${activeAttrs} data-md-start="${tok.rawStart}" data-md-content-start="${tok.contentStart}" data-md-end="${tok.rawEnd}" data-link-url="${escapeHtml(href)}" aria-label="${escapeHtml(display)} (${escapeHtml(href)})">${escapeHtml(display)}</a>`;
}

function renderActiveTokensHtml(tokens, ctx, rawLine = '', activeColRange = null) {
    return tokens.map(tok => {
        switch (tok.type) {
            case 'text':
                return escapeHtml(tok.text);
            case 'code':
                return `<span class="lp-fmt">\`</span><code class="lp-inline-code">${escapeHtml(tok.code)}</code><span class="lp-fmt">\`</span>`;
            case 'strong-em':
                return `<span class="lp-fmt">${tok.delim}</span><strong class="lp-strong"><em class="lp-em">${renderActiveTokensHtml(tok.children, ctx, rawLine, activeColRange)}</em></strong><span class="lp-fmt">${tok.delim}</span>`;
            case 'strong':
                return `<span class="lp-fmt">${tok.delim}</span><strong class="lp-strong">${renderActiveTokensHtml(tok.children, ctx, rawLine, activeColRange)}</strong><span class="lp-fmt">${tok.delim}</span>`;
            case 'em':
                return `<span class="lp-fmt">${tok.delim}</span><em class="lp-em">${renderActiveTokensHtml(tok.children, ctx, rawLine, activeColRange)}</em><span class="lp-fmt">${tok.delim}</span>`;
            case 'del':
                return `<span class="lp-fmt">${tok.delim}</span><del class="lp-del">${renderActiveTokensHtml(tok.children, ctx, rawLine, activeColRange)}</del><span class="lp-fmt">${tok.delim}</span>`;
            case 'mark':
                return `<span class="lp-fmt">${tok.delim}</span><mark class="lp-mark">${renderActiveTokensHtml(tok.children, ctx, rawLine, activeColRange)}</mark><span class="lp-fmt">${tok.delim}</span>`;
            case 'wikilink': {
                const pipeIdx = tok.inner.indexOf('|');
                const resolved = resolveWikilink(tok.parsed.target, ctx.vaultNotes);
                const cls = resolved ? 'lp-wl' : 'lp-wl is-unresolved';
                if (pipeIdx >= 0) {
                    const left = tok.inner.slice(0, pipeIdx);
                    const right = tok.inner.slice(pipeIdx + 1);
                    return `<span class="lp-fmt">[[</span><span class="${cls}">${escapeHtml(left)}</span><span class="lp-fmt">|</span><span class="${cls} lp-wl-alias">${escapeHtml(right)}</span><span class="lp-fmt">]]</span>`;
                }
                return `<span class="lp-fmt">[[</span><span class="${cls}">${escapeHtml(tok.inner)}</span><span class="lp-fmt">]]</span>`;
            }
            case 'link': {
                const safe = safeExternalUrl(tok.url);
                if (safe && !isLinkTokenExpanded(tok, activeColRange)) {
                    const collapsed = renderCollapsedExtLinkHtml(tok, rawLine, { isInlineActive: true });
                    if (collapsed) return collapsed;
                }
                const hrefAttr = safe ? ` data-href="${escapeHtml(safe)}"` : '';
                return `<span class="lp-fmt">[</span><span class="lp-link-label"${hrefAttr}>${escapeHtml(tok.label)}</span><span class="lp-fmt">](</span><span class="lp-url"${hrefAttr}>${escapeHtml(tok.url)}</span><span class="lp-fmt">)</span>`;
            }
            case 'autolink':
                if (!isLinkTokenExpanded(tok, activeColRange)) {
                    const collapsed = renderCollapsedExtLinkHtml(tok, rawLine, { isInlineActive: true });
                    if (collapsed) return collapsed;
                }
                if (tok.bracketed) {
                    return `<span class="lp-fmt">&lt;</span><span class="lp-link-label lp-autolink" data-href="${escapeHtml(tok.url)}">${escapeHtml(tok.display)}</span><span class="lp-fmt">&gt;</span>`;
                }
                return `<span class="lp-link-label lp-autolink" data-href="${escapeHtml(tok.url)}">${escapeHtml(tok.display)}</span>`;
            case 'image':
                return `<span class="lp-fmt">![</span><span class="lp-img-alt">${escapeHtml(tok.alt)}</span><span class="lp-fmt">](</span><span class="lp-url">${escapeHtml(tok.url)}</span><span class="lp-fmt">)</span>`;
            case 'tag':
                return `<span class="lp-tag-raw">#${escapeHtml(tok.tag)}</span>`;
            default:
                return '';
        }
    }).join('');
}

function renderInactiveTokensHtml(tokens, ctx, lineIndex, rawLine = '') {
    return tokens.map(tok => {
        switch (tok.type) {
            case 'text':
                return `<span data-md-start="${tok.rawStart}">${escapeHtml(tok.text)}</span>`;
            case 'code':
                return `<code data-md-start="${tok.contentStart}">${escapeHtml(tok.code)}</code>`;
            case 'strong-em':
                return `<strong><em>${renderInactiveTokensHtml(tok.children, ctx, lineIndex, rawLine)}</em></strong>`;
            case 'strong':
                return `<strong>${renderInactiveTokensHtml(tok.children, ctx, lineIndex, rawLine)}</strong>`;
            case 'em':
                return `<em>${renderInactiveTokensHtml(tok.children, ctx, lineIndex, rawLine)}</em>`;
            case 'del':
                return `<del>${renderInactiveTokensHtml(tok.children, ctx, lineIndex, rawLine)}</del>`;
            case 'mark':
                return `<mark>${renderInactiveTokensHtml(tok.children, ctx, lineIndex, rawLine)}</mark>`;
            case 'wikilink': {
                const { parsed } = tok;
                const resolved = resolveWikilink(parsed.target, ctx.vaultNotes);
                const display = parsed.alias || (parsed.heading ? `${noteDisplayName(parsed.target)} › ${parsed.heading}` : noteDisplayName(parsed.target));
                const cls = resolved ? 'wikilink' : 'wikilink is-unresolved';
                const noteIdAttr = resolved ? ` data-note-id="${escapeHtml(resolved.id)}"` : '';
                const title = resolved
                    ? `${notePathWithoutExt(resolved.path)}（点击跳转 · ⌥点击编辑）`
                    : `点击创建「${parsed.target}」（⌥点击编辑）`;
                return `<a href="#" class="${cls}" data-wikilink="${escapeHtml(parsed.target)}"${noteIdAttr} data-md-start="${tok.rawStart}" data-md-end="${tok.rawEnd}" title="${escapeHtml(title)}">${escapeHtml(display)}</a>`;
            }
            case 'link': {
                const collapsed = renderCollapsedExtLinkHtml(tok, rawLine, { isInlineActive: false });
                if (!collapsed) return `<span data-md-start="${tok.contentStart}">${escapeHtml(tok.label)}</span>`;
                return collapsed;
            }
            case 'autolink':
                return renderCollapsedExtLinkHtml(tok, rawLine, { isInlineActive: false });
            case 'image':
                return renderImageWidgetHtml(tok.alt, tok.url, ctx, { showEditBtn: true, lineIndex });
            case 'tag':
                return `<span class="md-tag" data-tag="${escapeHtml(tok.tag)}" data-md-start="${tok.rawStart}" title="点击过滤标签 #${escapeHtml(tok.tag)}（⌥点击编辑）">#${escapeHtml(tok.tag)}</span>`;
            default:
                return '';
        }
    }).join('');
}

function renderActiveLineInnerHtml(rawLine, meta, ctx, activeColRange = null) {
    if (!rawLine) return '<br>';
    if (meta.kind === 'hr') {
        return `<span class="lp-fmt lp-fmt-hr">${escapeHtml(rawLine)}</span>`;
    }
    if (meta.prefixLen > 0) {
        const prefix = rawLine.slice(0, meta.prefixLen);
        const body = rawLine.slice(meta.prefixLen);
        const tokens = tokenizeInline(body, meta.prefixLen);
        const fmtCls = meta.kind === 'heading'
            ? 'lp-fmt lp-fmt-h'
            : (meta.kind === 'quote' ? 'lp-fmt lp-fmt-quote' : 'lp-fmt lp-fmt-list');
        return `<span class="${fmtCls}">${escapeHtml(prefix)}</span>${renderActiveTokensHtml(tokens, ctx, rawLine, activeColRange)}`;
    }
    const tokens = tokenizeInline(rawLine, 0);
    return renderActiveTokensHtml(tokens, ctx, rawLine, activeColRange);
}

function renderInactiveLineHtml(rawLine, meta, lineIndex, ctx) {
    if (meta.kind === 'empty') {
        return '<div class="lp-line-text"><br></div>';
    }
    if (meta.kind === 'hr') {
        return `<div class="lp-hr-widget" contenteditable="false"><hr class="md-hr"></div>`;
    }
    if (meta.kind === 'image-only') {
        const tokens = tokenizeInline(rawLine, 0);
        const imgs = collectLineImages(tokens);
        const widgetsHtml = imgs.map(img =>
            renderImageWidgetHtml(img.alt, img.url, ctx, { showEditBtn: true, lineIndex })
        ).join('');
        return `<div class="lp-img-only-wrap" contenteditable="false">${widgetsHtml}</div>`;
    }
    const tokens = tokenizeInline(meta.text, meta.prefixLen);
    const bodyHtml = tokens.length
        ? renderInactiveTokensHtml(tokens, ctx, lineIndex, rawLine)
        : '<br>';

    if (meta.kind === 'task') {
        const checked = meta.done ? ' checked' : '';
        return `<span class="lp-gutter lp-task-gutter" contenteditable="false"><input type="checkbox" class="md-task-cb" data-task-line="${lineIndex}"${checked}></span><div class="lp-line-text">${bodyHtml}</div>`;
    }
    if (meta.kind === 'bullet') {
        return `<span class="lp-gutter lp-bullet-gutter" contenteditable="false"><span class="md-marker">•</span></span><div class="lp-line-text">${bodyHtml}</div>`;
    }
    if (meta.kind === 'ordered') {
        return `<span class="lp-gutter lp-ordered-gutter" contenteditable="false"><span class="md-marker">${meta.num}.</span></span><div class="lp-line-text">${bodyHtml}</div>`;
    }
    return `<div class="lp-line-text">${bodyHtml}</div>`;
}

function getLineClasses(meta, isActive) {
    const cls = ['lp-line'];
    if (isActive) cls.push('is-active');
    switch (meta.kind) {
        case 'empty':
            cls.push('lp-empty');
            break;
        case 'heading':
            cls.push('lp-h', `lp-h${Math.min(6, Math.max(1, meta.level))}`);
            break;
        case 'hr':
            cls.push('lp-hr');
            break;
        case 'quote':
            cls.push('lp-quote');
            if (meta.isFirst) cls.push('is-quote-first');
            if (meta.isLast) cls.push('is-quote-last');
            break;
        case 'task':
            cls.push('lp-list-item', 'lp-task');
            if (meta.done && !isActive) cls.push('is-done');
            break;
        case 'bullet':
            cls.push('lp-list-item', 'lp-bullet');
            break;
        case 'ordered':
            cls.push('lp-list-item', 'lp-ordered');
            break;
        case 'image-only':
            cls.push('lp-image-only');
            break;
        default:
            cls.push('lp-p');
            break;
    }
    return cls.join(' ');
}

/* ---------- DOM Caret & Selection Utilities ---------- */

function countRealChars(str, limit = str.length) {
    const end = Math.min(limit, str.length);
    let n = 0;
    for (let i = 0; i < end; i++) {
        if (str.charCodeAt(i) !== 0x200B) n++;
    }
    return n;
}

function getNodeRawLength(node) {
    if (!node) return 0;
    if (node.nodeType === Node.TEXT_NODE) {
        return countRealChars(node.nodeValue || '');
    }
    if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.dataset && node.dataset.rawMd != null) {
            return node.dataset.rawMd.length;
        }
        let sum = 0;
        for (let c = node.firstChild; c; c = c.nextSibling) {
            sum += getNodeRawLength(c);
        }
        return sum;
    }
    return 0;
}

function ensureCollapsedLinkCaretAnchors(textEl) {
    if (!textEl) return;
    const collapsedLinks = textEl.querySelectorAll('[data-raw-md]');
    if (!collapsedLinks.length) return;

    // Collect leaf units in document order: editable text nodes and atomic [data-raw-md] elements.
    const units = [];
    const collect = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            if (node.nodeValue && node.nodeValue.length > 0) {
                units.push({ type: 'text', node });
            }
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.dataset && node.dataset.rawMd != null) {
                units.push({ type: 'raw', node });
                return;
            }
            for (let c = node.firstChild; c; c = c.nextSibling) {
                collect(c);
            }
        }
    };
    collect(textEl);

    for (let i = 0; i < units.length; i++) {
        if (units[i].type !== 'raw') continue;
        const el = units[i].node;
        const prev = units[i - 1];
        const next = units[i + 1];
        if (!prev || prev.type === 'raw') {
            el.parentNode.insertBefore(document.createTextNode('\u200B'), el);
        }
        if (!next) {
            el.parentNode.insertBefore(document.createTextNode('\u200B'), el.nextSibling);
        }
    }
}

function getPlainCharOffsetIn(rootEl, targetNode, targetOffset) {
    if (!rootEl) return 0;
    if (targetNode === rootEl) {
        let acc = 0;
        const limit = Math.min(targetOffset, rootEl.childNodes.length);
        for (let i = 0; i < limit; i++) {
            acc += countRealChars(rootEl.childNodes[i].textContent || '');
        }
        return acc;
    }
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let acc = 0;
    let node;
    while ((node = walker.nextNode())) {
        if (node === targetNode) {
            return acc + countRealChars(node.nodeValue || '', targetOffset);
        }
        if (targetNode.nodeType === Node.ELEMENT_NODE) {
            const rel = targetNode.compareDocumentPosition(node);
            if (rel & Node.DOCUMENT_POSITION_FOLLOWING) {
                if (targetOffset === 0) return acc;
            }
        }
        acc += countRealChars(node.nodeValue || '');
    }
    try {
        const range = document.createRange();
        range.setStart(rootEl, 0);
        range.setEnd(targetNode, targetOffset);
        return countRealChars(range.toString());
    } catch {
        return acc;
    }
}

function getCharOffsetIn(rootEl, targetNode, targetOffset) {
    if (!rootEl) return 0;
    if (!rootEl.querySelector?.('[data-raw-md]')) {
        return getPlainCharOffsetIn(rootEl, targetNode, targetOffset);
    }

    // If targetNode falls inside a collapsed [data-raw-md] element (e.g. vertical caret probing),
    // map proportionally into the raw token range.
    const targetEl = targetNode.nodeType === Node.ELEMENT_NODE ? targetNode : targetNode.parentElement;
    const rawHost = targetEl?.closest?.('[data-raw-md]');
    if (rawHost && rootEl.contains(rawHost)) {
        let beforeAcc = 0;
        let foundHost = false;
        const measureBefore = (node) => {
            if (foundHost) return;
            if (node === rawHost) {
                foundHost = true;
                return;
            }
            if (node.nodeType === Node.TEXT_NODE) {
                beforeAcc += countRealChars(node.nodeValue || '');
                return;
            }
            if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.dataset && node.dataset.rawMd != null) {
                    beforeAcc += node.dataset.rawMd.length;
                    return;
                }
                for (let c = node.firstChild; c && !foundHost; c = c.nextSibling) {
                    measureBefore(c);
                }
            }
        };
        measureBefore(rootEl);

        const rawLen = rawHost.dataset.rawMd.length;
        const dispLen = (rawHost.textContent || '').length;
        const innerOff = getPlainCharOffsetIn(rawHost, targetNode, targetOffset);
        if (dispLen === 0 || innerOff <= 0) return beforeAcc;
        if (innerOff >= dispLen) return beforeAcc + rawLen;
        const mapped = Math.round((innerOff / dispLen) * rawLen);
        return beforeAcc + Math.max(1, Math.min(rawLen - 1, mapped));
    }

    let acc = 0;
    let found = false;
    const walk = (node) => {
        if (found) return;
        if (node === targetNode) {
            if (node.nodeType === Node.TEXT_NODE) {
                acc += countRealChars(node.nodeValue || '', targetOffset);
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                const limit = Math.min(targetOffset, node.childNodes.length);
                for (let i = 0; i < limit; i++) {
                    acc += getNodeRawLength(node.childNodes[i]);
                }
            }
            found = true;
            return;
        }
        if (node.nodeType === Node.TEXT_NODE) {
            acc += countRealChars(node.nodeValue || '');
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.dataset && node.dataset.rawMd != null) {
                acc += node.dataset.rawMd.length;
                return;
            }
            for (let c = node.firstChild; c && !found; c = c.nextSibling) {
                walk(c);
            }
        }
    };
    walk(rootEl);
    return acc;
}

function findDomPointForOffset(rootEl, targetOffset) {
    if (!rootEl) return null;
    if (!rootEl.querySelector?.('[data-raw-md]')) {
        const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
        let acc = 0;
        let lastText = null;
        let node;
        while ((node = walker.nextNode())) {
            const len = node.nodeValue.length;
            if (acc + len >= targetOffset) {
                return { node, offset: Math.max(0, targetOffset - acc) };
            }
            acc += len;
            lastText = node;
        }
        if (lastText) {
            return { node: lastText, offset: lastText.nodeValue.length };
        }
        return { node: rootEl, offset: 0 };
    }

    let acc = 0;
    let lastText = null;
    let result = null;
    const walk = (node) => {
        if (result) return;
        if (node.nodeType === Node.TEXT_NODE) {
            const val = node.nodeValue || '';
            const realLen = countRealChars(val);
            if (realLen === 0) {
                if (acc === targetOffset) {
                    const afterRaw = Boolean(node.previousSibling?.dataset?.rawMd != null);
                    result = { node, offset: afterRaw ? val.length : 0 };
                    return;
                }
                lastText = node;
                return;
            }
            if (acc + realLen >= targetOffset) {
                const need = Math.max(0, targetOffset - acc);
                let seen = 0;
                let domIdx = 0;
                while (domIdx < val.length && seen < need) {
                    if (val.charCodeAt(domIdx) !== 0x200B) seen++;
                    domIdx++;
                }
                result = { node, offset: domIdx };
                return;
            }
            acc += realLen;
            lastText = node;
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.dataset && node.dataset.rawMd != null) {
                const rawLen = node.dataset.rawMd.length;
                if (acc >= targetOffset) {
                    if (lastText) {
                        result = { node: lastText, offset: lastText.nodeValue.length };
                    } else if (node.parentNode) {
                        const idx = Array.prototype.indexOf.call(node.parentNode.childNodes, node);
                        result = { node: node.parentNode, offset: Math.max(0, idx) };
                    }
                    return;
                }
                acc += rawLen;
                return;
            }
            for (let c = node.firstChild; c && !result; c = c.nextSibling) {
                walk(c);
            }
        }
    };
    walk(rootEl);
    if (result) return result;
    if (lastText) {
        return { node: lastText, offset: lastText.nodeValue.length };
    }
    return { node: rootEl, offset: 0 };
}

function extractLineText(lineTextEl) {
    if (!lineTextEl) return '';
    // Empty line placeholder is a single <br>
    if (lineTextEl.childNodes.length === 1 && lineTextEl.firstChild.nodeName === 'BR') {
        return '';
    }
    if (!lineTextEl.querySelector?.('[data-raw-md]')) {
        return (lineTextEl.textContent || '').replace(/\u200B/g, '');
    }
    let out = '';
    const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            out += (node.nodeValue || '').replace(/\u200B/g, '');
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.dataset && node.dataset.rawMd != null) {
                out += node.dataset.rawMd;
                return;
            }
            for (let c = node.firstChild; c; c = c.nextSibling) {
                walk(c);
            }
        }
    };
    walk(lineTextEl);
    return out;
}

function caretRangeFromPoint(x, y) {
    if (document.caretRangeFromPoint) {
        return document.caretRangeFromPoint(x, y);
    }
    if (document.caretPositionFromPoint) {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos) {
            const r = document.createRange();
            r.setStart(pos.offsetNode, pos.offset);
            r.collapse(true);
            return r;
        }
    }
    return null;
}

/* ---------- Live Preview Editor Controller ---------- */

export function createLiveEditor({
    container,
    placeholder = '开始写作… 支持 Markdown、[[双链]]，直接粘贴或拖入图片',
    getVaultNotes = () => [],
    getCachedImageUrl = () => '',
    hydrateImages = () => {},
    onChange = () => {},
    onSelectionChange = () => {},
    onWikilinkClick = () => {},
    onTagClick = () => {},
    onImageClick = () => {},
    onCopyCode = () => {},
    onImagePaste = () => {},
    onKeyDown = () => false,
    onExitTop = () => false,
}) {
    container.classList.add('lp-editor', 'markdown-body');
    container.setAttribute('contenteditable', 'true');
    container.setAttribute('spellcheck', 'false');
    container.setAttribute('role', 'textbox');
    container.setAttribute('aria-multiline', 'true');
    container.dataset.placeholder = placeholder;

    let lines = [''];
    let analysis = analyzeLines(lines);
    let activeRange = null; // { startLine, endLine } | null
    let lastSelection = { start: 0, end: 0 };
    let isComposing = false;
    let isPointerDown = false;
    let suppressSelChange = false;
    let preferredCaretX = null;

    // Lightweight Undo / Redo stack
    const history = {
        undo: [],
        redo: [],
        lastPushAt: 0,
    };

    function getCtx() {
        return {
            vaultNotes: getVaultNotes(),
            getCachedImageUrl,
        };
    }

    function getValue() {
        return lines.join('\n');
    }

    function updateEmptyClass() {
        const empty = lines.length === 1 && lines[0] === '';
        container.classList.toggle('is-empty', empty);
    }

    function pushHistory(force = false) {
        const now = Date.now();
        const snapshot = {
            content: getValue(),
            start: lastSelection.start,
            end: lastSelection.end,
        };
        const top = history.undo[history.undo.length - 1];
        if (top && top.content === snapshot.content) return;
        if (!force && top && now - history.lastPushAt < 450) {
            history.undo[history.undo.length - 1] = snapshot;
        } else {
            history.undo.push(snapshot);
            if (history.undo.length > 150) history.undo.shift();
        }
        history.redo.length = 0;
        history.lastPushAt = now;
    }

    function resetHistory() {
        history.undo = [{ content: getValue(), start: lastSelection.start, end: lastSelection.end }];
        history.redo = [];
        history.lastPushAt = 0;
    }

    function computeActiveRangeForLine(lineIndex) {
        if (lineIndex == null || lineIndex < 0 || lineIndex >= lines.length) return null;
        const info = analysis.lineInfo[lineIndex];
        if (!info) return { startLine: lineIndex, endLine: lineIndex };
        return { startLine: info.startLine, endLine: info.endLine };
    }

    function isLineInActiveRange(lineIndex) {
        return Boolean(activeRange && lineIndex >= activeRange.startLine && lineIndex <= activeRange.endLine);
    }

    /* ---------- DOM Builders ---------- */

    function createRegularLineEl(lineIndex, meta, isActive, ctx, activeColRange = null) {
        const el = document.createElement('div');
        el.dataset.line = String(lineIndex);
        updateRegularLineEl(el, lineIndex, meta, isActive, ctx, activeColRange);
        return el;
    }

    function updateRegularLineEl(el, lineIndex, meta, isActive, ctx, activeColRange = null) {
        const rawLine = lines[lineIndex] ?? '';
        el.className = getLineClasses(meta, isActive);
        el.dataset.line = String(lineIndex);

        if ((meta.kind === 'bullet' || meta.kind === 'ordered' || meta.kind === 'task') && !isActive) {
            el.style.paddingLeft = `${meta.indent * 18}px`;
        } else {
            el.style.paddingLeft = '';
        }

        if (isActive) {
            // Preserve existing .lp-line-widgets if image signature hasn't changed (prevents flicker while editing)
            const tokens = tokenizeInline(meta.prefixLen > 0 ? rawLine.slice(meta.prefixLen) : rawLine, meta.prefixLen);
            const imgs = collectLineImages(tokens);
            const imgSig = imgs.map(im => `${im.url}|${im.alt}`).join('\n');
            const expandedSig = computeExpandedLinkSig(tokens, activeColRange);

            let textEl = el.querySelector(':scope > .lp-line-text');
            let widgetsEl = el.querySelector(':scope > .lp-line-widgets');

            if (!textEl || el.querySelector(':scope > .lp-gutter, :scope > .lp-hr-widget, :scope > .lp-img-only-wrap')) {
                el.innerHTML = '';
                textEl = document.createElement('div');
                textEl.className = 'lp-line-text';
                el.appendChild(textEl);
                widgetsEl = null;
            }
            textEl.innerHTML = renderActiveLineInnerHtml(rawLine, meta, ctx, activeColRange);
            ensureCollapsedLinkCaretAnchors(textEl);
            el.dataset.expandedLinks = expandedSig;

            if (imgs.length > 0) {
                if (!widgetsEl || widgetsEl.dataset.imgSig !== imgSig) {
                    if (!widgetsEl) {
                        widgetsEl = document.createElement('div');
                        widgetsEl.className = 'lp-line-widgets';
                        widgetsEl.setAttribute('contenteditable', 'false');
                        el.appendChild(widgetsEl);
                    }
                    widgetsEl.dataset.imgSig = imgSig;
                    widgetsEl.innerHTML = imgs.map(im => renderImageWidgetHtml(im.alt, im.url, ctx)).join('');
                    hydrateImages(widgetsEl);
                }
            } else if (widgetsEl) {
                widgetsEl.remove();
            }
        } else {
            delete el.dataset.expandedLinks;
            el.innerHTML = renderInactiveLineHtml(rawLine, meta, lineIndex, ctx);
            if (el.querySelector('img[data-ob-img]')) {
                hydrateImages(el);
            }
        }
    }

    function createCodeBlockWidgetEl(block) {
        const el = document.createElement('div');
        el.className = 'lp-block-widget lp-code-widget';
        el.setAttribute('contenteditable', 'false');
        el.dataset.lineStart = String(block.startLine);
        el.dataset.lineEnd = String(block.endLine);
        el.dataset.blockType = 'codeblock';

        const innerEnd = block.closed ? block.endLine : block.endLine + 1;
        const codeText = lines.slice(block.startLine + 1, innerEnd).join('\n');
        const langLabel = block.language
            ? `<span class="md-code-lang">${escapeHtml(block.language)}</span>`
            : '';
        el.innerHTML = `<div class="md-code-block">${langLabel}<button type="button" class="md-code-copy" title="复制代码">复制</button><pre class="md-code"><code>${escapeHtml(codeText)}</code></pre></div>`;
        return el;
    }

    function createExpandedCodeLineEl(lineIndex, block) {
        const el = document.createElement('div');
        const isFence = lineIndex === block.startLine || (block.closed && lineIndex === block.endLine);
        el.className = `lp-line is-active lp-code-line${isFence ? ' is-fence' : ''}${lineIndex === block.startLine ? ' is-block-first' : ''}${lineIndex === block.endLine ? ' is-block-last' : ''}`;
        el.dataset.line = String(lineIndex);
        const textEl = document.createElement('div');
        textEl.className = 'lp-line-text';
        const raw = lines[lineIndex] ?? '';
        textEl.innerHTML = raw ? (isFence ? `<span class="lp-fmt">${escapeHtml(raw)}</span>` : escapeHtml(raw)) : '<br>';
        el.appendChild(textEl);
        return el;
    }

    function createTableWidgetEl(block, ctx) {
        const el = document.createElement('div');
        el.className = 'lp-block-widget lp-table-widget';
        el.setAttribute('contenteditable', 'false');
        el.dataset.lineStart = String(block.startLine);
        el.dataset.lineEnd = String(block.endLine);
        el.dataset.blockType = 'table';

        const renderCell = (text, lineIdx) => {
            const tokens = tokenizeInline(text, 0);
            return renderInactiveTokensHtml(tokens, ctx, lineIdx) || '&nbsp;';
        };

        const thead = `<thead><tr data-table-line="${block.startLine}">${block.headers.map(h => `<th>${renderCell(h, block.startLine)}</th>`).join('')}</tr></thead>`;
        const tbody = `<tbody>${block.rows.map((r, rIdx) => {
            const lineIdx = block.startLine + 2 + rIdx;
            return `<tr data-table-line="${lineIdx}">${block.headers.map((_, cIdx) => `<td>${renderCell(r[cIdx] || '', lineIdx)}</td>`).join('')}</tr>`;
        }).join('')}</tbody>`;
        el.innerHTML = `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
        if (el.querySelector('img[data-ob-img]')) hydrateImages(el);
        return el;
    }

    function createExpandedTableLineEl(lineIndex, block) {
        const el = document.createElement('div');
        const isSep = lineIndex === block.startLine + 1;
        el.className = `lp-line is-active lp-table-line${isSep ? ' is-sep' : ''}${lineIndex === block.startLine ? ' is-block-first' : ''}${lineIndex === block.endLine ? ' is-block-last' : ''}`;
        el.dataset.line = String(lineIndex);
        const textEl = document.createElement('div');
        textEl.className = 'lp-line-text';
        const raw = lines[lineIndex] ?? '';
        textEl.innerHTML = raw ? (isSep ? `<span class="lp-fmt">${escapeHtml(raw)}</span>` : escapeHtml(raw)) : '<br>';
        el.appendChild(textEl);
        return el;
    }

    function renderAll(activeColRange = null) {
        analysis = analyzeLines(lines);
        const ctx = getCtx();
        const frag = document.createDocumentFragment();

        for (const block of analysis.blocks) {
            if (block.type === 'codeblock') {
                const expanded = activeRange && activeRange.startLine <= block.endLine && activeRange.endLine >= block.startLine;
                if (expanded) {
                    for (let k = block.startLine; k <= block.endLine; k++) {
                        frag.appendChild(createExpandedCodeLineEl(k, block));
                    }
                } else {
                    frag.appendChild(createCodeBlockWidgetEl(block));
                }
            } else if (block.type === 'table') {
                const expanded = activeRange && activeRange.startLine <= block.endLine && activeRange.endLine >= block.startLine;
                if (expanded) {
                    for (let k = block.startLine; k <= block.endLine; k++) {
                        frag.appendChild(createExpandedTableLineEl(k, block));
                    }
                } else {
                    frag.appendChild(createTableWidgetEl(block, ctx));
                }
            } else {
                const isActive = isLineInActiveRange(block.lineIndex);
                frag.appendChild(createRegularLineEl(block.lineIndex, block.meta, isActive, ctx, isActive ? activeColRange : null));
            }
        }

        suppressSelChange = true;
        container.innerHTML = '';
        container.appendChild(frag);
        updateEmptyClass();
        hydrateImages(container);
        suppressSelChange = false;
    }

    function getLineEl(lineIndex) {
        return container.querySelector(`.lp-line[data-line="${lineIndex}"]`);
    }

    function getCollapsedLinkBounds(lineIndex) {
        const lineEl = getLineEl(lineIndex);
        if (!lineEl || !lineEl.classList.contains('is-active')) return [];
        const out = [];
        lineEl.querySelectorAll('[data-raw-md]').forEach((el) => {
            const start = Number(el.dataset.mdStart);
            const end = Number(el.dataset.mdEnd);
            if (Number.isInteger(start) && Number.isInteger(end) && end > start) {
                out.push({ start, end });
            }
        });
        return out;
    }

    function syncActiveLineLinkExpansion(lineIndex, colStart, colEnd = colStart) {
        const info = analysis.lineInfo[lineIndex];
        if (!info || info.blockType !== 'line' || !info.meta) return false;
        const lineEl = getLineEl(lineIndex);
        if (!lineEl || !lineEl.classList.contains('is-active')) return false;

        const rawLine = lines[lineIndex] ?? '';
        const tokens = tokenizeInline(
            info.meta.prefixLen > 0 ? rawLine.slice(info.meta.prefixLen) : rawLine,
            info.meta.prefixLen
        );
        const colRange = { start: Math.min(colStart, colEnd), end: Math.max(colStart, colEnd) };
        const nextSig = computeExpandedLinkSig(tokens, colRange);
        const prevSig = lineEl.dataset.expandedLinks || '';
        if (nextSig === prevSig) return false;

        suppressSelChange = true;
        updateRegularLineEl(lineEl, lineIndex, info.meta, true, getCtx(), colRange);
        suppressSelChange = false;
        return true;
    }

    function switchActiveRange(nextRange, activeColRange = null) {
        const prev = activeRange;
        if (prev && nextRange && prev.startLine === nextRange.startLine && prev.endLine === nextRange.endLine) {
            return false;
        }
        if (!prev && !nextRange) return false;

        // Check if either prev or next involves a multi-line block widget (codeblock/table)
        const prevInvolvesWidget = prev && (
            analysis.lineInfo[prev.startLine]?.blockType === 'codeblock'
            || analysis.lineInfo[prev.startLine]?.blockType === 'table'
        );
        const nextInvolvesWidget = nextRange && (
            analysis.lineInfo[nextRange.startLine]?.blockType === 'codeblock'
            || analysis.lineInfo[nextRange.startLine]?.blockType === 'table'
        );

        activeRange = nextRange;

        if (prevInvolvesWidget || nextInvolvesWidget) {
            renderAll(activeColRange);
            return true;
        }

        // Fast-path: swap only the previous single line and the new single line in place!
        const ctx = getCtx();
        suppressSelChange = true;
        if (prev) {
            for (let k = prev.startLine; k <= prev.endLine; k++) {
                const el = getLineEl(k);
                const info = analysis.lineInfo[k];
                if (el && info?.meta) {
                    updateRegularLineEl(el, k, info.meta, false, ctx);
                }
            }
        }
        if (nextRange) {
            for (let k = nextRange.startLine; k <= nextRange.endLine; k++) {
                const el = getLineEl(k);
                const info = analysis.lineInfo[k];
                if (el && info?.meta) {
                    updateRegularLineEl(el, k, info.meta, true, ctx, activeColRange);
                }
            }
        }
        suppressSelChange = false;
        return true;
    }

    /* ---------- Caret / Selection Mapping ---------- */

    function mapDomPointToLineCol(node, offset, preferEnd = false) {
        if (!node) return { line: 0, col: 0 };
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        if (!el || !container.contains(el)) return null;

        // Directly on root container
        if (el === container) {
            if (offset <= 0) return { line: 0, col: 0 };
            if (offset >= container.childNodes.length) {
                const last = lines.length - 1;
                return { line: last, col: lines[last].length };
            }
            const child = container.childNodes[offset];
            if (child?.dataset?.line != null) return { line: Number(child.dataset.line), col: 0 };
            if (child?.dataset?.lineStart != null) return { line: Number(child.dataset.lineStart), col: 0 };
            return { line: 0, col: 0 };
        }

        // Inside a collapsed multi-line widget
        const widget = el.closest('.lp-block-widget');
        if (widget) {
            const s = Number(widget.dataset.lineStart);
            const e = Number(widget.dataset.lineEnd);
            return preferEnd ? { line: e, col: lines[e]?.length || 0 } : { line: s, col: 0 };
        }

        const lineEl = el.closest('.lp-line');
        if (!lineEl) return null;
        const lineIndex = Number(lineEl.dataset.line);
        const rawLine = lines[lineIndex] ?? '';

        // Active line (or expanded code/table line): 1:1 exact character offset from live DOM!
        if (lineEl.classList.contains('is-active')) {
            const textEl = lineEl.querySelector(':scope > .lp-line-text');
            if (!textEl) return { line: lineIndex, col: 0 };
            const liveLen = extractLineText(textEl).length;
            if (!textEl.contains(node)) {
                return { line: lineIndex, col: liveLen };
            }
            if (liveLen === 0) return { line: lineIndex, col: 0 };
            const col = getCharOffsetIn(textEl, node, offset);
            return { line: lineIndex, col: Math.min(liveLen, col) };
        }

        // Inactive rendered line: map via data-md-start
        const mdEl = el.closest('[data-md-start]');
        if (mdEl && lineEl.contains(mdEl)) {
            const mdStart = Number(mdEl.dataset.mdStart);
            const mdEnd = mdEl.dataset.mdEnd != null ? Number(mdEl.dataset.mdEnd) : null;
            const innerOffset = node.nodeType === Node.TEXT_NODE
                ? offset
                : getCharOffsetIn(mdEl, node, offset);

            if (mdEnd != null) {
                const dispLen = (mdEl.textContent || '').length;
                if (dispLen === 0) return { line: lineIndex, col: mdStart };
                const ratio = Math.min(1, Math.max(0, innerOffset / dispLen));
                const col = Math.round(mdStart + ratio * (mdEnd - mdStart));
                return { line: lineIndex, col: Math.min(rawLine.length, col) };
            }
            return { line: lineIndex, col: Math.min(rawLine.length, mdStart + innerOffset) };
        }

        // Clicked on gutter/empty part of inactive line
        const info = analysis.lineInfo[lineIndex];
        const prefixLen = info?.meta?.prefixLen || 0;
        if (el.closest('.lp-gutter')) {
            return { line: lineIndex, col: prefixLen };
        }
        const textEl = lineEl.querySelector(':scope > .lp-line-text');
        if (textEl && node === textEl) {
            if (offset <= 0) return { line: lineIndex, col: Math.min(rawLine.length, prefixLen) };
            return { line: lineIndex, col: rawLine.length };
        }
        return { line: lineIndex, col: preferEnd ? rawLine.length : Math.min(rawLine.length, prefixLen) };
    }

    function readDomSelection() {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return null;
        const range = sel.getRangeAt(0);
        if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
            return null;
        }
        const startLC = mapDomPointToLineCol(range.startContainer, range.startOffset, false);
        const endLC = range.collapsed
            ? startLC
            : mapDomPointToLineCol(range.endContainer, range.endOffset, true);
        if (!startLC || !endLC) return null;

        const start = lineColToOffset(lines, startLC.line, startLC.col);
        const end = lineColToOffset(lines, endLC.line, endLC.col);
        return {
            start: Math.min(start, end),
            end: Math.max(start, end),
            startLC,
            endLC,
            collapsed: range.collapsed,
        };
    }

    function setDomCaret(lineIndex, col) {
        const clampedLine = Math.max(0, Math.min(lines.length - 1, lineIndex));
        const clampedCol = Math.max(0, Math.min(lines[clampedLine].length, col));
        const nextRange = computeActiveRangeForLine(clampedLine);
        const colRange = { start: clampedCol, end: clampedCol };
        if (!switchActiveRange(nextRange, colRange)) {
            syncActiveLineLinkExpansion(clampedLine, clampedCol, clampedCol);
        }

        const lineEl = getLineEl(clampedLine);
        const textEl = lineEl?.querySelector(':scope > .lp-line-text');
        if (!textEl) return;

        const pt = findDomPointForOffset(textEl, clampedCol);
        if (!pt) return;

        suppressSelChange = true;
        try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.setStart(pt.node, pt.offset);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
        } catch { /* ignore */ }
        suppressSelChange = false;

        const off = lineColToOffset(lines, clampedLine, clampedCol);
        lastSelection = { start: off, end: off };
        emitSelectionChange();
    }

    function setSelection(start, end = start) {
        const total = getValue().length;
        const s = Math.max(0, Math.min(total, start));
        const e = Math.max(0, Math.min(total, end));
        const sLC = offsetToLineCol(lines, Math.min(s, e));
        const eLC = offsetToLineCol(lines, Math.max(s, e));

        if (s === e) {
            setDomCaret(sLC.line, sLC.col);
            return;
        }

        // Non-collapsed selection within same line
        if (sLC.line === eLC.line) {
            const nextRange = computeActiveRangeForLine(sLC.line);
            const colRange = { start: sLC.col, end: eLC.col };
            if (!switchActiveRange(nextRange, colRange)) {
                syncActiveLineLinkExpansion(sLC.line, sLC.col, eLC.col);
            }
            const textEl = getLineEl(sLC.line)?.querySelector(':scope > .lp-line-text');
            if (textEl) {
                const ptA = findDomPointForOffset(textEl, sLC.col);
                const ptB = findDomPointForOffset(textEl, eLC.col);
                if (ptA && ptB) {
                    suppressSelChange = true;
                    try {
                        const sel = window.getSelection();
                        const range = document.createRange();
                        range.setStart(ptA.node, ptA.offset);
                        range.setEnd(ptB.node, ptB.offset);
                        sel.removeAllRanges();
                        sel.addRange(range);
                    } catch { /* ignore */ }
                    suppressSelChange = false;
                }
            }
            lastSelection = { start: Math.min(s, e), end: Math.max(s, e) };
            emitSelectionChange();
            return;
        }

        // Cross-line selection: collapse active caret to end line
        setDomCaret(eLC.line, eLC.col);
        lastSelection = { start: Math.min(s, e), end: Math.max(s, e) };
    }

    function getCaretClientRect() {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return null;
        const range = sel.getRangeAt(0).cloneRange();
        range.collapse(true);
        const rects = range.getClientRects();
        if (rects && rects.length > 0) return rects[0];
        const rect = range.getBoundingClientRect();
        if (rect && (rect.width || rect.height || rect.top || rect.left)) return rect;
        const activeEl = activeRange ? getLineEl(activeRange.startLine) : null;
        return activeEl ? activeEl.getBoundingClientRect() : container.getBoundingClientRect();
    }

    function emitSelectionChange() {
        onSelectionChange({
            start: lastSelection.start,
            end: lastSelection.end,
            caretRect: getCaretClientRect(),
        });
    }

    function scrollCaretIntoView() {
        const rect = getCaretClientRect();
        if (!rect) return;
        const scrollPane = container.closest('.editor-wrap') || container.closest('.editor-pane') || container.parentElement;
        if (!scrollPane) return;
        const paneRect = scrollPane.getBoundingClientRect();
        const pad = 44;
        if (rect.bottom > paneRect.bottom - pad) {
            scrollPane.scrollTop += rect.bottom - (paneRect.bottom - pad);
        } else if (rect.top < paneRect.top + pad) {
            scrollPane.scrollTop -= (paneRect.top + pad) - rect.top;
        }
    }

    /* ---------- Canonical Mutation Helper ---------- */

    function replaceRange(start, end, replacement, nextCaretOffset = null, { recordUndo = true } = {}) {
        if (recordUndo) pushHistory(true);
        const full = getValue();
        const s = Math.max(0, Math.min(full.length, start));
        const e = Math.max(s, Math.min(full.length, end));
        const nextFull = full.slice(0, s) + replacement + full.slice(e);
        const caretOff = nextCaretOffset != null ? nextCaretOffset : (s + replacement.length);

        lines = normalizeText(nextFull).split('\n');
        analysis = analyzeLines(lines);
        const caretLC = offsetToLineCol(lines, caretOff);
        activeRange = computeActiveRangeForLine(caretLC.line);
        renderAll();
        setDomCaret(caretLC.line, caretLC.col);
        scrollCaretIntoView();

        if (recordUndo) pushHistory(true);
        onChange(nextFull);
    }

    function undo() {
        if (history.undo.length <= 1) return;
        const current = history.undo.pop();
        history.redo.push(current);
        const prev = history.undo[history.undo.length - 1];
        applyHistorySnapshot(prev);
    }

    function redo() {
        if (!history.redo.length) return;
        const next = history.redo.pop();
        history.undo.push(next);
        applyHistorySnapshot(next);
    }

    function applyHistorySnapshot(snap) {
        lines = normalizeText(snap.content).split('\n');
        analysis = analyzeLines(lines);
        const lc = offsetToLineCol(lines, snap.end);
        activeRange = computeActiveRangeForLine(lc.line);
        renderAll();
        setSelection(snap.start, snap.end);
        scrollCaretIntoView();
        onChange(snap.content);
    }

    /* ---------- Visual Line Boundary Helpers for ArrowUp/ArrowDown ---------- */

    function isCaretOnVisualEdge(edge) {
        if (!activeRange) return true;
        const sel = readDomSelection();
        if (!sel || !sel.collapsed) return false;
        const lineEl = getLineEl(sel.startLC.line);
        const textEl = lineEl?.querySelector(':scope > .lp-line-text');
        if (!textEl) return true;

        const caretRect = getCaretClientRect();
        const textRect = textEl.getBoundingClientRect();
        if (!caretRect || !textRect || textRect.height === 0) return true;

        const lineHeight = parseFloat(getComputedStyle(textEl).lineHeight) || 24;
        const tolerance = Math.max(8, lineHeight * 0.6);
        if (edge === 'top') {
            return caretRect.top - textRect.top <= tolerance;
        }
        return textRect.bottom - caretRect.bottom <= tolerance;
    }

    function moveVertically(delta) {
        const sel = readDomSelection();
        const curLC = sel ? sel.startLC : offsetToLineCol(lines, lastSelection.end);
        const targetLine = curLC.line + delta;
        if (targetLine < 0 || targetLine >= lines.length) return false;

        if (preferredCaretX == null) {
            const rect = getCaretClientRect();
            preferredCaretX = rect ? rect.left : null;
        }

        const nextRange = computeActiveRangeForLine(targetLine);
        switchActiveRange(nextRange);

        const targetEl = getLineEl(targetLine);
        const targetTextEl = targetEl?.querySelector(':scope > .lp-line-text');
        let targetCol = Math.min(curLC.col, lines[targetLine].length);

        if (targetTextEl && preferredCaretX != null && lines[targetLine].length > 0) {
            const box = targetTextEl.getBoundingClientRect();
            const probeY = delta > 0 ? box.top + 8 : box.bottom - 8;
            const probeX = Math.max(box.left + 1, Math.min(box.right - 1, preferredCaretX));
            const r = caretRangeFromPoint(probeX, probeY);
            if (r && targetTextEl.contains(r.startContainer)) {
                targetCol = Math.min(lines[targetLine].length, getCharOffsetIn(targetTextEl, r.startContainer, r.startOffset));
            }
        }

        setDomCaret(targetLine, targetCol);
        scrollCaretIntoView();
        return true;
    }

    /* ---------- Sync Active Line After Native Typing / IME ---------- */

    function syncActiveLineFromDom() {
        if (!activeRange) return;
        const sel = readDomSelection();
        const curLine = sel ? sel.startLC.line : activeRange.startLine;
        const lineEl = getLineEl(curLine);
        const textEl = lineEl?.querySelector(':scope > .lp-line-text');
        if (!textEl) return;

        const nextText = extractLineText(textEl);
        const caretCol = sel ? sel.startLC.col : nextText.length;

        // Handle unexpected embedded newlines (e.g. mobile keyboards inserting '\n')
        if (nextText.includes('\n')) {
            const parts = normalizeText(nextText).split('\n');
            lines.splice(curLine, 1, ...parts);
            analysis = analyzeLines(lines);
            const newLine = curLine + parts.length - 1;
            const newCol = parts[parts.length - 1].length;
            activeRange = computeActiveRangeForLine(newLine);
            renderAll();
            setDomCaret(newLine, newCol);
            pushHistory(true);
            onChange(getValue());
            return;
        }

        const prevText = lines[curLine] ?? '';
        if (nextText === prevText) {
            if (sel) {
                lastSelection = { start: sel.start, end: sel.end };
                emitSelectionChange();
            }
            return;
        }

        lines[curLine] = nextText;

        // While IME is composing, NEVER mutate DOM nodes — wait for compositionend!
        if (isComposing) {
            onChange(getValue());
            return;
        }

        // Check if block structure changed (code fence, table separator, quote neighbors, etc.)
        const prevAnalysis = analysis;
        const nextAnalysis = analyzeLines(lines);
        const prevBlockTypes = prevAnalysis.blocks.map(b => `${b.type}:${b.startLine}-${b.endLine}:${b.meta?.kind || ''}:${b.meta?.isFirst || ''}:${b.meta?.isLast || ''}`).join('|');
        const nextBlockTypes = nextAnalysis.blocks.map(b => `${b.type}:${b.startLine}-${b.endLine}:${b.meta?.kind || ''}:${b.meta?.isFirst || ''}:${b.meta?.isLast || ''}`).join('|');

        analysis = nextAnalysis;
        const nextActive = computeActiveRangeForLine(curLine);
        const activeChanged = !activeRange || activeRange.startLine !== nextActive.startLine || activeRange.endLine !== nextActive.endLine;

        if (prevBlockTypes !== nextBlockTypes || activeChanged) {
            activeRange = nextActive;
            renderAll();
            setDomCaret(curLine, caretCol);
        } else {
            const info = analysis.lineInfo[curLine];
            if (info?.blockType === 'codeblock') {
                const isFence = curLine === info.startLine || (info.block.closed && curLine === info.endLine);
                suppressSelChange = true;
                textEl.innerHTML = nextText ? (isFence ? `<span class="lp-fmt">${escapeHtml(nextText)}</span>` : escapeHtml(nextText)) : '<br>';
                suppressSelChange = false;
                setDomCaret(curLine, caretCol);
            } else if (info?.blockType === 'table') {
                const isSep = curLine === info.startLine + 1;
                suppressSelChange = true;
                textEl.innerHTML = nextText ? (isSep ? `<span class="lp-fmt">${escapeHtml(nextText)}</span>` : escapeHtml(nextText)) : '<br>';
                suppressSelChange = false;
                setDomCaret(curLine, caretCol);
            } else if (info?.meta) {
                suppressSelChange = true;
                updateRegularLineEl(lineEl, curLine, info.meta, true, getCtx(), { start: caretCol, end: caretCol });
                suppressSelChange = false;
                setDomCaret(curLine, caretCol);
            }
        }

        updateEmptyClass();
        pushHistory(false);
        onChange(getValue());
    }

    /* ---------- Event Listeners ---------- */

    container.addEventListener('compositionstart', () => {
        isComposing = true;
    });

    container.addEventListener('compositionend', () => {
        isComposing = false;
        // Let browser finalize the composed text node before re-tokenizing
        queueMicrotask(() => syncActiveLineFromDom());
    });

    container.addEventListener('beforeinput', (e) => {
        if (isComposing) return;
        const sel = readDomSelection() || {
            start: lastSelection.start,
            end: lastSelection.end,
            collapsed: lastSelection.start === lastSelection.end,
            startLC: offsetToLineCol(lines, lastSelection.start),
            endLC: offsetToLineCol(lines, lastSelection.end),
        };

        // Always intercept cross-line replacements/deletions cleanly on canonical string
        const isMultiLine = !sel.collapsed && sel.startLC.line !== sel.endLC.line;
        if (isMultiLine) {
            if (e.inputType === 'insertText' && typeof e.data === 'string') {
                e.preventDefault();
                replaceRange(sel.start, sel.end, e.data);
                return;
            }
            if (e.inputType.startsWith('delete')) {
                e.preventDefault();
                replaceRange(sel.start, sel.end, '');
                return;
            }
            if (e.inputType === 'insertCompositionText') {
                // Collapse multi-line selection first so IME composes cleanly on single line
                replaceRange(sel.start, sel.end, '');
                return;
            }
        }

        // Prevent native browser insertParagraph/insertLineBreak from splitting divs unpredictably
        if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
            e.preventDefault();
            handleEnterKey();
            return;
        }

        // Prevent native browser history from corrupting custom DOM
        if (e.inputType === 'historyUndo') {
            e.preventDefault();
            undo();
            return;
        }
        if (e.inputType === 'historyRedo') {
            e.preventDefault();
            redo();
        }
    });

    container.addEventListener('input', () => {
        preferredCaretX = null;
        syncActiveLineFromDom();
    });

    function handleEnterKey() {
        const sel = readDomSelection() || {
            start: lastSelection.start,
            end: lastSelection.end,
            collapsed: lastSelection.start === lastSelection.end,
            startLC: offsetToLineCol(lines, lastSelection.start),
            endLC: offsetToLineCol(lines, lastSelection.end),
        };

        if (!sel.collapsed) {
            replaceRange(sel.start, sel.end, '\n');
            return;
        }

        const { line, col } = sel.startLC;
        const curLine = lines[line] ?? '';
        const before = curLine.slice(0, col);
        const info = analysis.lineInfo[line];

        // Inside fenced code block: preserve leading indentation
        if (info?.blockType === 'codeblock' && line > info.startLine && (!info.block.closed || line < info.endLine)) {
            const indentMatch = before.match(/^([ \t]*)/);
            const indent = indentMatch ? indentMatch[1] : '';
            replaceRange(sel.start, sel.end, `\n${indent}`);
            return;
        }

        // Smart task continuation
        const taskM = before.match(/^([ \t]*)([-*+])[ \t]+\[[ xX]\][ \t]+(.*)$/);
        if (taskM) {
            if (!taskM[3].trim() && col === curLine.length) {
                const lineStartOff = lineColToOffset(lines, line, 0);
                replaceRange(lineStartOff, sel.start, '');
            } else {
                replaceRange(sel.start, sel.end, `\n${taskM[1]}${taskM[2]} [ ] `);
            }
            return;
        }

        // Smart bullet continuation
        const bulletM = before.match(/^([ \t]*)([-*+])[ \t]+(.*)$/);
        if (bulletM) {
            if (!bulletM[3].trim() && col === curLine.length) {
                const lineStartOff = lineColToOffset(lines, line, 0);
                replaceRange(lineStartOff, sel.start, '');
            } else {
                replaceRange(sel.start, sel.end, `\n${bulletM[1]}${bulletM[2]} `);
            }
            return;
        }

        // Smart ordered list continuation
        const ordM = before.match(/^([ \t]*)(\d+)([.)])[ \t]+(.*)$/);
        if (ordM) {
            if (!ordM[4].trim() && col === curLine.length) {
                const lineStartOff = lineColToOffset(lines, line, 0);
                replaceRange(lineStartOff, sel.start, '');
            } else {
                replaceRange(sel.start, sel.end, `\n${ordM[1]}${Number(ordM[2]) + 1}${ordM[3]} `);
            }
            return;
        }

        // Smart blockquote continuation
        const quoteM = before.match(/^([ \t]*>[ \t]?)(.*)$/);
        if (quoteM) {
            if (!quoteM[2].trim() && col === curLine.length) {
                const lineStartOff = lineColToOffset(lines, line, 0);
                replaceRange(lineStartOff, sel.start, '');
            } else {
                replaceRange(sel.start, sel.end, `\n${quoteM[1]}`);
            }
            return;
        }

        // Standard newline
        replaceRange(sel.start, sel.end, '\n');
    }

    container.addEventListener('keydown', (e) => {
        if (e.isComposing || isComposing) return;

        // Allow parent (e.g. wikilink autocomplete popup) to intercept keys first
        if (onKeyDown(e) === true) return;

        const mod = e.metaKey || e.ctrlKey;
        const keyLower = e.key.toLowerCase();
        const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
        const isWordMod = isMac
            ? (e.altKey && !e.metaKey && !e.ctrlKey)
            : (e.ctrlKey && !e.metaKey && !e.altKey);
        const hasWordChar = (str) => /[\p{L}\p{N}_]/u.test(str);

        // Undo / Redo
        if (mod && !e.altKey && keyLower === 'z') {
            e.preventDefault();
            if (e.shiftKey) redo();
            else undo();
            return;
        }
        if (e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && keyLower === 'y') {
            e.preventDefault();
            redo();
            return;
        }

        // Select All
        if (mod && !e.shiftKey && !e.altKey && keyLower === 'a') {
            e.preventDefault();
            const full = getValue();
            lastSelection = { start: 0, end: full.length };
            suppressSelChange = true;
            try {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(container);
                sel.removeAllRanges();
                sel.addRange(range);
            } catch { /* ignore */ }
            suppressSelChange = false;
            emitSelectionChange();
            return;
        }

        // Bold / Italic shortcuts
        if (mod && !e.shiftKey && !e.altKey && keyLower === 'b') {
            e.preventDefault();
            wrapSelection('**');
            return;
        }
        if (mod && !e.shiftKey && !e.altKey && keyLower === 'i') {
            e.preventDefault();
            wrapSelection('*');
            return;
        }

        // Enter
        if (e.key === 'Enter' && !mod && !e.altKey) {
            e.preventDefault();
            preferredCaretX = null;
            handleEnterKey();
            return;
        }

        // Tab / Shift+Tab
        if (e.key === 'Tab') {
            e.preventDefault();
            preferredCaretX = null;
            const sel = readDomSelection() || {
                start: lastSelection.start,
                end: lastSelection.end,
                startLC: offsetToLineCol(lines, lastSelection.start),
                endLC: offsetToLineCol(lines, lastSelection.end),
            };
            const { startLC, endLC } = sel;
            pushHistory(true);
            if (e.shiftKey) {
                let firstDelta = 0;
                let totalDelta = 0;
                for (let l = startLC.line; l <= endLC.line; l++) {
                    const line = lines[l];
                    const remove = line.startsWith('\t') ? 1 : (line.startsWith('  ') ? 2 : (line.startsWith(' ') ? 1 : 0));
                    if (remove > 0) {
                        lines[l] = line.slice(remove);
                        if (l === startLC.line) firstDelta = remove;
                        totalDelta += remove;
                    }
                }
                if (totalDelta > 0) {
                    const nextStart = Math.max(lineColToOffset(lines, startLC.line, 0), sel.start - firstDelta);
                    const nextEnd = Math.max(nextStart, sel.end - totalDelta);
                    analysis = analyzeLines(lines);
                    activeRange = computeActiveRangeForLine(endLC.line);
                    renderAll();
                    setSelection(nextStart, nextEnd);
                    pushHistory(true);
                    onChange(getValue());
                }
            } else if (startLC.line === endLC.line && sel.start === sel.end) {
                replaceRange(sel.start, sel.end, '  ', null, { recordUndo: false });
                pushHistory(true);
            } else {
                for (let l = startLC.line; l <= endLC.line; l++) {
                    lines[l] = `  ${lines[l]}`;
                }
                const lineCount = endLC.line - startLC.line + 1;
                analysis = analyzeLines(lines);
                activeRange = computeActiveRangeForLine(endLC.line);
                renderAll();
                setSelection(sel.start + 2, sel.end + lineCount * 2);
                pushHistory(true);
                onChange(getValue());
            }
            return;
        }

        // Backspace at col 0, word/line boundary, or across multi-line selection
        if (e.key === 'Backspace' && ((!mod && !e.altKey) || isWordMod || (isMac && e.metaKey && !e.altKey && !e.ctrlKey))) {
            preferredCaretX = null;
            const sel = readDomSelection() || {
                start: lastSelection.start,
                end: lastSelection.end,
                collapsed: lastSelection.start === lastSelection.end,
                startLC: offsetToLineCol(lines, lastSelection.start),
                endLC: offsetToLineCol(lines, lastSelection.end),
            };
            if (!sel.collapsed && sel.startLC.line !== sel.endLC.line) {
                e.preventDefault();
                replaceRange(sel.start, sel.end, '');
                return;
            }
            if (sel.collapsed && sel.startLC.col === 0) {
                e.preventDefault();
                // Cmd+Backspace at line start on macOS is a no-op; plain/word Backspace joins with previous line
                if (!(isMac && e.metaKey) && sel.startLC.line > 0) {
                    replaceRange(sel.start - 1, sel.start, '');
                }
                return;
            }
            if (sel.collapsed && sel.startLC.col > 0 && !(isMac && e.metaKey)) {
                const touching = getCollapsedLinkBounds(sel.startLC.line).find(b => b.end === sel.startLC.col);
                if (touching) {
                    e.preventDefault();
                    if (isWordMod) {
                        const linkStartOff = lineColToOffset(lines, sel.startLC.line, touching.start);
                        replaceRange(linkStartOff, sel.start, '');
                    } else {
                        replaceRange(sel.start - 1, sel.start, '');
                    }
                    return;
                }
            }
            if (isWordMod && sel.collapsed && sel.startLC.col > 0) {
                const before = (lines[sel.startLC.line] || '').slice(0, sel.startLC.col);
                if (!hasWordChar(before)) {
                    e.preventDefault();
                    const lineStart = lineColToOffset(lines, sel.startLC.line, 0);
                    replaceRange(lineStart, sel.start, '');
                    return;
                }
            }
        }

        // Delete at end of line, word boundary, or across multi-line selection
        if (e.key === 'Delete' && ((!mod && !e.altKey) || isWordMod)) {
            preferredCaretX = null;
            const sel = readDomSelection() || {
                start: lastSelection.start,
                end: lastSelection.end,
                collapsed: lastSelection.start === lastSelection.end,
                startLC: offsetToLineCol(lines, lastSelection.start),
                endLC: offsetToLineCol(lines, lastSelection.end),
            };
            if (!sel.collapsed && sel.startLC.line !== sel.endLC.line) {
                e.preventDefault();
                replaceRange(sel.start, sel.end, '');
                return;
            }
            const lineLen = lines[sel.startLC.line]?.length || 0;
            if (sel.collapsed && sel.startLC.col >= lineLen) {
                e.preventDefault();
                if (sel.startLC.line < lines.length - 1) {
                    replaceRange(sel.start, sel.start + 1, '');
                }
                return;
            }
            if (sel.collapsed && sel.startLC.col < lineLen) {
                const touching = getCollapsedLinkBounds(sel.startLC.line).find(b => b.start === sel.startLC.col);
                if (touching) {
                    e.preventDefault();
                    if (isWordMod) {
                        const linkEndOff = lineColToOffset(lines, sel.startLC.line, touching.end);
                        replaceRange(sel.start, linkEndOff, '');
                    } else {
                        replaceRange(sel.start, sel.start + 1, '');
                    }
                    return;
                }
            }
            if (isWordMod && sel.collapsed && sel.startLC.col < lineLen) {
                const after = (lines[sel.startLC.line] || '').slice(sel.startLC.col);
                if (!hasWordChar(after)) {
                    e.preventDefault();
                    const lineEnd = lineColToOffset(lines, sel.startLC.line, lineLen);
                    replaceRange(sel.start, lineEnd, '');
                    return;
                }
            }
        }

        // Word-by-word ArrowLeft / ArrowRight across line boundaries (Option+Left/Right on macOS, Ctrl+Left/Right on Win/Linux)
        if (isWordMod && !e.shiftKey && e.key === 'ArrowLeft') {
            preferredCaretX = null;
            const sel = readDomSelection();
            if (sel && !sel.collapsed && sel.startLC.line !== sel.endLC.line) {
                e.preventDefault();
                setDomCaret(sel.startLC.line, sel.startLC.col);
                scrollCaretIntoView();
                return;
            }
            if (sel && sel.collapsed) {
                const { line, col } = sel.startLC;
                if (col === 0) {
                    e.preventDefault();
                    if (line > 0) {
                        const prevLine = line - 1;
                        setDomCaret(prevLine, lines[prevLine].length);
                        scrollCaretIntoView();
                    }
                    return;
                }
                const touching = getCollapsedLinkBounds(line).find(b => b.end === col);
                if (touching) {
                    e.preventDefault();
                    setDomCaret(line, touching.start);
                    scrollCaretIntoView();
                    return;
                }
                const before = (lines[line] || '').slice(0, col);
                if (!hasWordChar(before)) {
                    e.preventDefault();
                    setDomCaret(line, 0);
                    scrollCaretIntoView();
                    return;
                }
            }
        }

        if (isWordMod && !e.shiftKey && e.key === 'ArrowRight') {
            preferredCaretX = null;
            const sel = readDomSelection();
            if (sel && !sel.collapsed && sel.startLC.line !== sel.endLC.line) {
                e.preventDefault();
                setDomCaret(sel.endLC.line, sel.endLC.col);
                scrollCaretIntoView();
                return;
            }
            if (sel && sel.collapsed) {
                const { line, col } = sel.startLC;
                const lineText = lines[line] || '';
                if (col >= lineText.length) {
                    e.preventDefault();
                    if (line < lines.length - 1) {
                        setDomCaret(line + 1, 0);
                        scrollCaretIntoView();
                    }
                    return;
                }
                const touching = getCollapsedLinkBounds(line).find(b => b.start === col);
                if (touching) {
                    e.preventDefault();
                    setDomCaret(line, touching.end);
                    scrollCaretIntoView();
                    return;
                }
                const after = lineText.slice(col);
                if (!hasWordChar(after)) {
                    e.preventDefault();
                    setDomCaret(line, lineText.length);
                    scrollCaretIntoView();
                    return;
                }
            }
        }

        // ArrowLeft across line boundary or into a collapsed inline link
        if (e.key === 'ArrowLeft' && !e.shiftKey && !mod && !e.altKey) {
            preferredCaretX = null;
            const sel = readDomSelection();
            if (sel && sel.collapsed) {
                const { line, col } = sel.startLC;
                if (col === 0) {
                    if (line > 0) {
                        e.preventDefault();
                        const prevLine = line - 1;
                        setDomCaret(prevLine, lines[prevLine].length);
                        scrollCaretIntoView();
                        return;
                    }
                    if (onExitTop({ trigger: 'ArrowLeft' }) === true) {
                        e.preventDefault();
                        return;
                    }
                } else {
                    const touching = getCollapsedLinkBounds(line).find(b => b.end === col);
                    if (touching) {
                        e.preventDefault();
                        setDomCaret(line, Math.max(touching.start + 1, touching.end - 1));
                        scrollCaretIntoView();
                        return;
                    }
                }
            }
        }

        // ArrowRight across line boundary or into a collapsed inline link
        if (e.key === 'ArrowRight' && !e.shiftKey && !mod && !e.altKey) {
            preferredCaretX = null;
            const sel = readDomSelection();
            if (sel && sel.collapsed) {
                const { line, col } = sel.startLC;
                const lineLen = lines[line]?.length || 0;
                if (col >= lineLen && line < lines.length - 1) {
                    e.preventDefault();
                    setDomCaret(line + 1, 0);
                    scrollCaretIntoView();
                    return;
                }
                const touching = getCollapsedLinkBounds(line).find(b => b.start === col);
                if (touching) {
                    e.preventDefault();
                    setDomCaret(line, Math.min(touching.end - 1, touching.start + 1));
                    scrollCaretIntoView();
                    return;
                }
            }
        }

        // ArrowUp / ArrowDown across lines & widgets
        if (e.key === 'ArrowUp' && !e.shiftKey && !mod && !e.altKey) {
            if (isCaretOnVisualEdge('top')) {
                e.preventDefault();
                if (!moveVertically(-1)) {
                    onExitTop({ trigger: 'ArrowUp' });
                }
                return;
            }
        }
        if (e.key === 'ArrowDown' && !e.shiftKey && !mod && !e.altKey) {
            if (isCaretOnVisualEdge('bottom')) {
                e.preventDefault();
                moveVertically(1);
                return;
            }
        }

        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
            preferredCaretX = null;
        }
    });

    // Copy / Cut / Paste
    container.addEventListener('copy', (e) => {
        const sel = readDomSelection();
        const range = sel || lastSelection;
        if (range.start === range.end) return;
        e.preventDefault();
        const slice = getValue().slice(range.start, range.end);
        e.clipboardData?.setData('text/plain', slice);
    });

    container.addEventListener('cut', (e) => {
        const sel = readDomSelection();
        const range = sel || lastSelection;
        if (range.start === range.end) return;
        e.preventDefault();
        const slice = getValue().slice(range.start, range.end);
        e.clipboardData?.setData('text/plain', slice);
        replaceRange(range.start, range.end, '');
    });

    container.addEventListener('paste', (e) => {
        const items = e.clipboardData?.items;
        if (items) {
            const imgFiles = [];
            for (const it of items) {
                if (it.kind === 'file' && it.type.startsWith('image/')) {
                    const f = it.getAsFile();
                    if (f) imgFiles.push(f);
                }
            }
            if (imgFiles.length) {
                e.preventDefault();
                onImagePaste(imgFiles);
                return;
            }
        }
        const text = e.clipboardData?.getData('text/plain');
        if (typeof text === 'string') {
            e.preventDefault();
            const sel = readDomSelection() || lastSelection;
            replaceRange(sel.start, sel.end, normalizeText(text));
        }
    });

    // Floating Hover Preview Tooltip for Collapsed External Links
    let linkTooltipEl = null;
    let hoveredLinkEl = null;

    function formatLinkPreviewUrl(rawUrl) {
        const clean = String(rawUrl || '')
            .replace(/^https?:\/\//i, '')
            .replace(/^mailto:/i, '')
            .replace(/\/+$/, '');
        if (clean.length <= 46) return clean;
        return `${clean.slice(0, 32)}…${clean.slice(-11)}`;
    }

    function ensureLinkTooltipEl() {
        if (linkTooltipEl && document.body.contains(linkTooltipEl)) return linkTooltipEl;
        linkTooltipEl = document.createElement('div');
        linkTooltipEl.className = 'lp-link-tooltip';
        linkTooltipEl.setAttribute('role', 'tooltip');
        linkTooltipEl.hidden = true;
        document.body.appendChild(linkTooltipEl);
        return linkTooltipEl;
    }

    function hideLinkTooltip() {
        hoveredLinkEl = null;
        if (linkTooltipEl) {
            linkTooltipEl.hidden = true;
            linkTooltipEl.classList.remove('is-visible');
        }
    }

    function showLinkTooltip(linkEl, clientY) {
        if (!linkEl) return;
        const href = linkEl.getAttribute('href') || linkEl.dataset.linkUrl || '';
        const safe = safeExternalUrl(href);
        if (!safe) return;

        const tip = ensureLinkTooltipEl();
        const displayUrl = formatLinkPreviewUrl(safe);
        tip.innerHTML = `<span class="lp-link-tip-icon" aria-hidden="true">↗</span><span class="lp-link-tip-url">${escapeHtml(displayUrl)}</span><span class="lp-link-tip-action">点击打开</span>`;
        tip.hidden = false;

        // Pick the exact line fragment rect closest to the pointer (handles wrapped multi-line links cleanly)
        const rects = Array.from(linkEl.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        let anchorRect = linkEl.getBoundingClientRect();
        if (rects.length > 0 && typeof clientY === 'number') {
            anchorRect = rects.reduce((best, r) => {
                const dBest = Math.abs((best.top + best.bottom) / 2 - clientY);
                const dCur = Math.abs((r.top + r.bottom) / 2 - clientY);
                return dCur < dBest ? r : best;
            }, rects[0]);
        }

        const tipRect = tip.getBoundingClientRect();
        const pad = 10;
        const gap = 7;
        let left = anchorRect.left;
        if (left + tipRect.width > window.innerWidth - pad) {
            left = Math.max(pad, window.innerWidth - pad - tipRect.width);
        }
        left = Math.max(pad, left);

        let top = anchorRect.bottom + gap;
        if (top + tipRect.height > window.innerHeight - pad) {
            top = Math.max(pad, anchorRect.top - tipRect.height - gap);
        }

        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
        tip.classList.add('is-visible');
        hoveredLinkEl = linkEl;
    }

    container.addEventListener('pointerover', (e) => {
        if (e.pointerType === 'touch') return;
        const ext = e.target?.closest?.('.md-ext-link');
        if (ext && container.contains(ext)) {
            if (hoveredLinkEl !== ext) {
                showLinkTooltip(ext, e.clientY);
            }
        }
    });

    container.addEventListener('pointerout', (e) => {
        if (!hoveredLinkEl) return;
        const nextExt = e.relatedTarget?.closest?.('.md-ext-link');
        if (nextExt !== hoveredLinkEl) {
            hideLinkTooltip();
        }
    });

    container.addEventListener('keydown', () => {
        if (hoveredLinkEl) hideLinkTooltip();
    }, true);

    const scrollHost = container.closest('.editor-wrap') || container.closest('.editor-pane');
    if (scrollHost) {
        scrollHost.addEventListener('scroll', hideLinkTooltip, { passive: true });
    }

    // Pointer & Click Interactions
    let skipPointerUpActivate = false;
    let pointerDownPos = null;
    container.addEventListener('pointerdown', (e) => {
        isPointerDown = true;
        preferredCaretX = null;
        pointerDownPos = { x: e.clientX, y: e.clientY };
        hideLinkTooltip();

        // Interactive elements inside rendered lines should NOT trigger line edit before `click` fires
        skipPointerUpActivate = Boolean(
            e.target.closest('.md-task-cb, .md-code-copy, .lp-img-edit-btn, .lp-block-widget, .lp-hr-widget')
            || (!e.altKey && e.target.closest('.wikilink, .md-ext-link, .md-tag, .md-img'))
        );
    });

    container.addEventListener('mousedown', (e) => {
        // Prevent contenteditable from moving caret / triggering selectionchange before `click`
        // when clicking interactive links or tags (on inactive lines or collapsed inline links).
        if (!e.altKey && e.target.closest('.wikilink, .md-ext-link, .md-tag')) {
            e.preventDefault();
        }
    });

    window.addEventListener('pointerup', () => {
        if (!isPointerDown) return;
        isPointerDown = false;
        const skipActivate = skipPointerUpActivate;
        skipPointerUpActivate = false;
        if (skipActivate) return;
        // Delay 1 tick so browser settles final click selection
        queueMicrotask(() => {
            if (document.activeElement !== container) return;
            const sel = readDomSelection();
            if (!sel) return;
            lastSelection = { start: sel.start, end: sel.end };
            if (sel.collapsed) {
                const nextRange = computeActiveRangeForLine(sel.startLC.line);
                const colRange = { start: sel.startLC.col, end: sel.startLC.col };
                if (switchActiveRange(nextRange, colRange)) {
                    setDomCaret(sel.startLC.line, sel.startLC.col);
                    return;
                }
                if (syncActiveLineLinkExpansion(sel.startLC.line, sel.startLC.col, sel.startLC.col)) {
                    setDomCaret(sel.startLC.line, sel.startLC.col);
                    return;
                }
            }
            emitSelectionChange();
        });
    });

    container.addEventListener('click', (e) => {
        // 1. Task checkbox toggle
        const cb = e.target.closest('.md-task-cb');
        if (cb) {
            e.stopPropagation();
            const lineIdx = Number(cb.dataset.taskLine);
            if (Number.isInteger(lineIdx)) {
                toggleTaskLine(lineIdx);
            }
            return;
        }

        // 2. Code copy button
        const copyBtn = e.target.closest('.md-code-copy');
        if (copyBtn) {
            e.preventDefault();
            e.stopPropagation();
            const code = copyBtn.parentElement?.querySelector('code')?.textContent || '';
            onCopyCode(code);
            return;
        }

        // 3. Explicit "Edit image" button on rendered image
        const editImgBtn = e.target.closest('.lp-img-edit-btn');
        if (editImgBtn) {
            e.preventDefault();
            e.stopPropagation();
            const lineIdx = Number(editImgBtn.dataset.editLine);
            if (Number.isInteger(lineIdx) && lineIdx >= 0 && lineIdx < lines.length) {
                container.focus();
                setDomCaret(lineIdx, lines[lineIdx].length);
            }
            return;
        }

        // 4. Wikilink click (normal click opens; Alt+Click edits line)
        const wl = e.target.closest('.wikilink');
        if (wl) {
            e.preventDefault();
            if (e.altKey) {
                const lineEl = wl.closest('.lp-line');
                if (lineEl) {
                    const lineIdx = Number(lineEl.dataset.line);
                    const col = Number(wl.dataset.mdStart) || 0;
                    container.focus();
                    setDomCaret(lineIdx, col + 2);
                }
                return;
            }
            onWikilinkClick({
                target: wl.dataset.wikilink,
                noteId: wl.dataset.noteId || '',
            });
            return;
        }

        // 5. External link click (normal click opens in browser; Alt+Click expands & edits)
        const ext = e.target.closest('.md-ext-link');
        if (ext) {
            if (e.altKey) {
                e.preventDefault();
                const lineEl = ext.closest('.lp-line');
                if (lineEl) {
                    const lineIdx = Number(lineEl.dataset.line);
                    const mdStart = Number(ext.dataset.mdStart) || 0;
                    const contentStart = ext.dataset.mdContentStart != null
                        ? Number(ext.dataset.mdContentStart)
                        : mdStart + 1;
                    container.focus();
                    setDomCaret(lineIdx, contentStart);
                }
                return;
            }
            // Ignore only if user actually dragged across text during this pointer gesture
            if (pointerDownPos && Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y) > 6) {
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            hideLinkTooltip();
            const safeHref = safeExternalUrl(ext.getAttribute('href') || ext.dataset.linkUrl || '');
            if (safeHref) {
                ext.classList.add('is-opening');
                setTimeout(() => ext.classList.remove('is-opening'), 260);
                window.open(safeHref, '_blank', 'noopener,noreferrer');
            }
            return;
        }

        // 5b. Cmd/Ctrl+Click on an expanded link opens URL directly (plain click edits normally)
        const activeLink = (e.metaKey || e.ctrlKey) ? e.target.closest('[data-href]') : null;
        if (activeLink) {
            e.preventDefault();
            const safeHref = safeExternalUrl(activeLink.dataset.href || '');
            if (safeHref) {
                window.open(safeHref, '_blank', 'noopener,noreferrer');
            }
            return;
        }

        // 6. Tag click (normal click filters; Alt+Click edits line)
        const tag = e.target.closest('.md-tag');
        if (tag) {
            e.preventDefault();
            if (e.altKey) {
                const lineEl = tag.closest('.lp-line');
                if (lineEl) {
                    const lineIdx = Number(lineEl.dataset.line);
                    const col = Number(tag.dataset.mdStart) || 0;
                    container.focus();
                    setDomCaret(lineIdx, col);
                }
                return;
            }
            onTagClick(tag.dataset.tag);
            return;
        }

        // 7. Image click -> lightbox (Alt+Click edits line)
        const img = e.target.closest('.md-img');
        if (img) {
            e.preventDefault();
            if (e.altKey) {
                const lineEl = img.closest('.lp-line');
                if (lineEl) {
                    const lineIdx = Number(lineEl.dataset.line);
                    container.focus();
                    setDomCaret(lineIdx, lines[lineIdx].length);
                }
                return;
            }
            if (img.src) onImageClick(img.src);
            return;
        }

        // 8. Click on collapsed HR widget -> activate raw `---` line
        const hrWidget = e.target.closest('.lp-hr-widget');
        if (hrWidget) {
            const lineEl = hrWidget.closest('.lp-line');
            if (lineEl) {
                const lineIdx = Number(lineEl.dataset.line);
                container.focus();
                setDomCaret(lineIdx, lines[lineIdx].length);
            }
            return;
        }

        // 9. Click on collapsed codeblock or table widget -> expand it for editing!
        const blockWidget = e.target.closest('.lp-block-widget');
        if (blockWidget) {
            const startLine = Number(blockWidget.dataset.lineStart);
            const endLine = Number(blockWidget.dataset.lineEnd);
            let targetLine = startLine;
            if (blockWidget.dataset.blockType === 'codeblock') {
                // Jump directly onto the first code line inside the fence if available
                targetLine = startLine + 1 <= endLine ? startLine + 1 : startLine;
            } else if (blockWidget.dataset.blockType === 'table') {
                const tr = e.target.closest('tr[data-table-line]');
                if (tr) targetLine = Number(tr.dataset.tableLine);
            }
            container.focus();
            setDomCaret(targetLine, lines[targetLine]?.length || 0);
            return;
        }

        // 10. Click on empty padding below the last line -> focus end of last line
        if (e.target === container) {
            const lastIdx = lines.length - 1;
            const lastEl = container.lastElementChild;
            if (!lastEl || e.clientY >= lastEl.getBoundingClientRect().bottom) {
                container.focus();
                setDomCaret(lastIdx, lines[lastIdx].length);
            }
            return;
        }

        // 11. Click on inactive image-only line margin -> activate raw line
        const imgOnly = e.target.closest('.lp-image-only');
        if (imgOnly && !imgOnly.classList.contains('is-active')) {
            const lineIdx = Number(imgOnly.dataset.line);
            container.focus();
            setDomCaret(lineIdx, lines[lineIdx].length);
            return;
        }

        // 12. Click anywhere in an inactive regular line (including right empty space)
        const lineEl = e.target.closest('.lp-line');
        if (lineEl && !lineEl.classList.contains('is-active')) {
            const lineIdx = Number(lineEl.dataset.line);
            const sel = readDomSelection();
            if (sel && !sel.collapsed) return; // keep drag selection intact
            const r = caretRangeFromPoint(e.clientX, e.clientY);
            let col = lines[lineIdx]?.length || 0;
            if (r && lineEl.contains(r.startContainer)) {
                const mapped = mapDomPointToLineCol(r.startContainer, r.startOffset, false);
                if (mapped && mapped.line === lineIdx) col = mapped.col;
            }
            container.focus();
            setDomCaret(lineIdx, col);
        }
    });

    // Track keyboard/programmatic selection changes
    document.addEventListener('selectionchange', () => {
        if (suppressSelChange || isComposing || isPointerDown) return;
        if (document.activeElement !== container) return;
        const sel = readDomSelection();
        if (!sel) return;
        lastSelection = { start: sel.start, end: sel.end };
        if (sel.collapsed) {
            const nextRange = computeActiveRangeForLine(sel.startLC.line);
            const colRange = { start: sel.startLC.col, end: sel.startLC.col };
            if (switchActiveRange(nextRange, colRange)) {
                setDomCaret(sel.startLC.line, sel.startLC.col);
                return;
            }
            if (syncActiveLineLinkExpansion(sel.startLC.line, sel.startLC.col, sel.startLC.col)) {
                setDomCaret(sel.startLC.line, sel.startLC.col);
                return;
            }
        }
        emitSelectionChange();
    });

    container.addEventListener('blur', () => {
        hideLinkTooltip();
        // Delay slightly so clicks on mobile format bar / wikilink menu still know active selection
        setTimeout(() => {
            if (document.activeElement === container) return;
            const focused = document.activeElement;
            if (focused && (focused.closest?.('#wikilink-menu') || focused.closest?.('#mobile-format-bar'))) {
                return;
            }
            if (activeRange) {
                switchActiveRange(null);
            }
        }, 120);
    });

    /* ---------- Public Controller API ---------- */

    function setValue(markdown, { preserveSelection = false, resetHistory: shouldReset = true } = {}) {
        const norm = normalizeText(markdown);
        const wasFocused = document.activeElement === container;
        const prevSel = { ...lastSelection };

        lines = norm.split('\n');
        analysis = analyzeLines(lines);

        if (preserveSelection && wasFocused) {
            const maxOff = norm.length;
            const s = Math.min(prevSel.start, maxOff);
            const e = Math.min(prevSel.end, maxOff);
            const lc = offsetToLineCol(lines, e);
            activeRange = computeActiveRangeForLine(lc.line);
            renderAll();
            setSelection(s, e);
        } else {
            activeRange = null;
            lastSelection = { start: 0, end: 0 };
            renderAll();
        }
        if (shouldReset) resetHistory();
    }

    function refreshRendered() {
        if (isComposing) return;
        const wasFocused = document.activeElement === container;
        const prevSel = { ...lastSelection };
        renderAll();
        if (wasFocused && activeRange) {
            setSelection(prevSel.start, prevSel.end);
        }
    }

    function insertText(text, selectOffset = 0) {
        const sel = (document.activeElement === container ? readDomSelection() : null) || lastSelection;
        const norm = normalizeText(text);
        const nextCaret = Math.max(0, sel.start + norm.length + selectOffset);
        container.focus();
        replaceRange(sel.start, sel.end, norm, nextCaret);
    }

    function wrapSelection(wrapper, placeholderText = '文本') {
        const sel = (document.activeElement === container ? readDomSelection() : null) || lastSelection;
        const full = getValue();
        const wLen = wrapper.length;
        // Toggle off if selection is already wrapped with the same delimiter
        if (
            sel.start >= wLen
            && full.slice(sel.start - wLen, sel.start) === wrapper
            && full.slice(sel.end, sel.end + wLen) === wrapper
        ) {
            const inner = full.slice(sel.start, sel.end);
            container.focus();
            replaceRange(sel.start - wLen, sel.end + wLen, inner, sel.start - wLen + inner.length);
            setSelection(sel.start - wLen, sel.start - wLen + inner.length);
            return;
        }
        const selected = full.slice(sel.start, sel.end) || placeholderText;
        const replacement = `${wrapper}${selected}${wrapper}`;
        container.focus();
        replaceRange(sel.start, sel.end, replacement, sel.start + wLen + selected.length);
        setSelection(sel.start + wLen, sel.start + wLen + selected.length);
    }

    function toggleTaskLine(lineIndex) {
        if (lineIndex < 0 || lineIndex >= lines.length) return;
        pushHistory(true);
        const updated = toggleTaskAtLine(getValue(), lineIndex);
        lines = normalizeText(updated).split('\n');
        analysis = analyzeLines(lines);
        renderAll();
        pushHistory(true);
        onChange(updated);
    }

    function focus(position = false) {
        container.focus();
        if (position === 'start') {
            setDomCaret(0, 0);
            scrollCaretIntoView();
        } else if (position === true || position === 'end') {
            const last = lines.length - 1;
            setDomCaret(last, lines[last].length);
            scrollCaretIntoView();
        } else if (!activeRange) {
            const lc = offsetToLineCol(lines, lastSelection.end);
            setDomCaret(lc.line, lc.col);
        }
    }

    function getSelection() {
        const sel = document.activeElement === container ? readDomSelection() : null;
        if (sel) {
            lastSelection = { start: sel.start, end: sel.end };
        }
        return { ...lastSelection };
    }

    // Initial empty render
    renderAll();
    resetHistory();

    return {
        el: container,
        getValue,
        setValue,
        getSelection,
        setSelection,
        replaceRange,
        insertText,
        wrapSelection,
        toggleTaskLine,
        refreshRendered,
        getCaretClientRect,
        focus,
        undo,
        redo,
    };
}
