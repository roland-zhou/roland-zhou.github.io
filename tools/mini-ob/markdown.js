/**
 * Markdown renderer, Obsidian-style [[wikilinks]] parser/rewriter,
 * backlinks index, and fuzzy matcher for mini-ob.
 *
 * Pure ES module (zero dependencies, XSS-safe, runs in browser & Node tests).
 */

import { noteDisplayName, notePathWithoutExt } from './db.js';

export const OB_IMG_RE = /^ob-img:\/\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i;

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function safeExternalUrl(raw) {
    try {
        const u = new URL(raw, 'https://example.com');
        if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
            return raw;
        }
    } catch { /* ignore */ }
    return null;
}

/* ---------- Plain-text Autolink Matching ---------- */

const URL_HOST_PART =
    '(?:\\[[0-9a-fA-F:]+\\]'
    + '|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+'
    + '|localhost(?![A-Za-z0-9-])'
    + '|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?=:\\d{1,5}))';

const URL_PATH_CHAR = "(?:[A-Za-z0-9\\-._~:/?#[\\]@!$&'()*+,;=%]|[\\p{L}\\p{N}])";

const SCHEME_URL_RE = new RegExp(
    `https?:\\/\\/${URL_HOST_PART}(?::\\d{1,5})?(?:[/?#]${URL_PATH_CHAR}*)?`,
    'iyu'
);

const WWW_URL_RE = new RegExp(
    `www\\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.)+(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]+)(?::\\d{1,5})?(?:[/?#]${URL_PATH_CHAR}*)?`,
    'iyu'
);

const MAILTO_URL_RE = /mailto:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/iy;
const ANGLE_AUTOLINK_RE = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;

function countChar(str, ch) {
    let n = 0;
    for (let i = 0; i < str.length; i++) if (str[i] === ch) n++;
    return n;
}

function hasUnclosedDelimBefore(before, delim) {
    if (!before || !before.includes(delim)) return false;
    if (delim === '*') {
        const stripped = before.replace(/\*{2,}/g, '');
        return countChar(stripped, '*') % 2 === 1;
    }
    let count = 0;
    let pos = 0;
    while ((pos = before.indexOf(delim, pos)) >= 0) {
        count++;
        pos += delim.length;
    }
    return count % 2 === 1;
}

function trimBareAutolinkUrl(raw, fullText, startIdx) {
    let url = raw;
    const lineStart = startIdx > 0 ? fullText.lastIndexOf('\n', startIdx - 1) + 1 : 0;
    const before = startIdx > lineStart ? fullText.slice(lineStart, startIdx) : '';

    while (url.length > 0) {
        let trimmed = false;

        for (const delim of ['***', '**', '~~', '==', '__', '*']) {
            if (url.endsWith(delim) && hasUnclosedDelimBefore(before, delim)) {
                url = url.slice(0, -delim.length);
                trimmed = true;
                break;
            }
        }
        if (trimmed) continue;

        const last = url[url.length - 1];
        if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?' || last === "'" || last === '"') {
            url = url.slice(0, -1);
            continue;
        }
        if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
            url = url.slice(0, -1);
            continue;
        }
        if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
            url = url.slice(0, -1);
            continue;
        }
        break;
    }

    return url;
}

/**
 * Attempt to match a Markdown angle-bracket autolink (`<https://...>`) or
 * plain-text URL (`https://...`, `http://...`, `www....`, `mailto:...`)
 * starting exactly at `index` in `text`.
 *
 * Returns `{ display, href, rawLength, bracketed }` or `null`.
 */
export function matchAutolinkAt(text, index) {
    const str = String(text || '');
    if (index < 0 || index >= str.length) return null;
    const ch = str[index];

    if (ch === '<') {
        ANGLE_AUTOLINK_RE.lastIndex = index;
        const m = ANGLE_AUTOLINK_RE.exec(str);
        if (m) {
            const inner = m[1];
            const safe = safeExternalUrl(inner);
            if (safe) {
                return {
                    display: inner,
                    href: safe,
                    rawLength: m[0].length,
                    bracketed: true,
                };
            }
        }
        return null;
    }

    const prev = index > 0 ? str[index - 1] : '';

    if (ch === 'h' || ch === 'H') {
        if (prev && /[A-Za-z0-9_]/.test(prev)) return null;
        SCHEME_URL_RE.lastIndex = index;
        const m = SCHEME_URL_RE.exec(str);
        if (m) {
            const cleaned = trimBareAutolinkUrl(m[0], str, index);
            if (/^https?:\/\/[^/?#]+/i.test(cleaned)) {
                const safe = safeExternalUrl(cleaned);
                if (safe) {
                    return {
                        display: cleaned,
                        href: safe,
                        rawLength: cleaned.length,
                        bracketed: false,
                    };
                }
            }
        }
        return null;
    }

    if (ch === 'w' || ch === 'W') {
        if (prev && /[A-Za-z0-9_./-]/.test(prev)) return null;
        WWW_URL_RE.lastIndex = index;
        const m = WWW_URL_RE.exec(str);
        if (m) {
            const cleaned = trimBareAutolinkUrl(m[0], str, index);
            if (/^www\.[^/?#]+\.[^/?#]+/i.test(cleaned)) {
                const safe = safeExternalUrl(`https://${cleaned}`);
                if (safe) {
                    return {
                        display: cleaned,
                        href: safe,
                        rawLength: cleaned.length,
                        bracketed: false,
                    };
                }
            }
        }
        return null;
    }

    if (ch === 'm' || ch === 'M') {
        if (prev && /[A-Za-z0-9_]/.test(prev)) return null;
        MAILTO_URL_RE.lastIndex = index;
        const m = MAILTO_URL_RE.exec(str);
        if (m) {
            const cleaned = trimBareAutolinkUrl(m[0], str, index);
            const safe = safeExternalUrl(cleaned);
            if (safe) {
                return {
                    display: cleaned,
                    href: safe,
                    rawLength: cleaned.length,
                    bracketed: false,
                };
            }
        }
        return null;
    }

    return null;
}

function replaceAutolinks(str, replacer) {
    let out = '';
    let last = 0;
    let i = 0;
    while (i < str.length) {
        const ch = str[i];
        if (ch === '<' || ch === 'h' || ch === 'H' || ch === 'w' || ch === 'W' || ch === 'm' || ch === 'M') {
            const m = matchAutolinkAt(str, i);
            if (m) {
                out += str.slice(last, i) + replacer(m);
                i += m.rawLength;
                last = i;
                continue;
            }
        }
        i++;
    }
    if (last === 0) return str;
    return out + str.slice(last);
}

/* ---------- Wikilink Parsing & Resolution ---------- */

export function parseWikilinkInner(inner) {
    const raw = String(inner || '').trim();
    if (!raw) return null;
    const pipeIdx = raw.indexOf('|');
    const targetPart = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).trim();
    const alias = pipeIdx >= 0 ? raw.slice(pipeIdx + 1).trim() : '';
    const hashIdx = targetPart.indexOf('#');
    const target = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim().replace(/\.md$/i, '');
    const heading = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() : '';
    if (!target) return null;
    return { target, heading, alias };
}

export function resolveWikilink(target, vaultNotes) {
    const clean = String(target || '').trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '').toLowerCase();
    if (!clean || !Array.isArray(vaultNotes)) return null;

    // 1. Exact full-path match (without .md)
    for (const n of vaultNotes) {
        if (n.deletedAt != null) continue;
        if (notePathWithoutExt(n.path).toLowerCase() === clean) return n;
    }
    // 2. Suffix path match for multi-level directories (e.g. [[前端/React]] -> 工作/前端/React.md)
    if (clean.includes('/')) {
        const suffix = `/${clean}`;
        const suffixMatches = vaultNotes.filter(
            n => n.deletedAt == null && notePathWithoutExt(n.path).toLowerCase().endsWith(suffix)
        );
        if (suffixMatches.length === 1) return suffixMatches[0];
        if (suffixMatches.length > 1) {
            suffixMatches.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
            return suffixMatches[0];
        }
    }
    // 3. Basename match (shortest path, just like Obsidian)
    const matches = vaultNotes.filter(
        n => n.deletedAt == null && noteDisplayName(n.path).toLowerCase() === clean
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
        matches.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
        return matches[0];
    }
    return null;
}

/**
 * Extract all [[wikilinks]] from markdown text, skipping fenced code blocks and inline code.
 */
export function extractWikilinks(markdown) {
    const lines = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const links = [];
    let inFence = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!inFence) {
            if (trimmed.startsWith('```')) { inFence = '`'; continue; }
            if (trimmed.startsWith('~~~')) { inFence = '~'; continue; }
        } else {
            if ((inFence === '`' && trimmed.startsWith('```')) || (inFence === '~' && trimmed.startsWith('~~~'))) {
                inFence = null;
            }
            continue;
        }

        // Mask inline code spans
        const masked = line.replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
        const re = /(?<!!)\[\[([^[\]\n]+)\]\]/g;
        let match;
        while ((match = re.exec(masked)) !== null) {
            const parsed = parseWikilinkInner(match[1]);
            if (parsed) {
                links.push({
                    ...parsed,
                    raw: match[0],
                    lineIndex: i,
                    lineText: line.trim(),
                });
            }
        }
    }
    return links;
}

/**
 * Detect whether the caret at `cursorPos` inside `markdown` is in an active `[[wikilink`
 * autocomplete trigger, skipping fenced code blocks, inline code spans (closed or unclosed),
 * embeds (`![[`), escaped brackets (`\[[`), and alias sections (`|`).
 *
 * Returns `{ start, end, fragment, query }` or `null`.
 */
export function findWikilinkTrigger(markdown, cursorPos) {
    const text = String(markdown ?? '');
    if (typeof cursorPos !== 'number' || cursorPos < 2 || cursorPos > text.length) {
        return null;
    }

    const lineStart = text.lastIndexOf('\n', cursorPos - 1) + 1;
    const lineEndIdx = text.indexOf('\n', cursorPos);
    const lineEnd = lineEndIdx >= 0 ? lineEndIdx : text.length;
    const line = text.slice(lineStart, lineEnd);
    const col = cursorPos - lineStart;
    if (col < 2) return null;

    // 1. Skip fenced code blocks (``` or ~~~)
    let inFence = null;
    let scan = 0;
    while (scan < lineStart) {
        const nl = text.indexOf('\n', scan);
        const end = nl >= 0 && nl < lineStart ? nl : lineStart;
        const trimmed = text.slice(scan, end).trim();
        if (!inFence) {
            if (trimmed.startsWith('```')) inFence = '`';
            else if (trimmed.startsWith('~~~')) inFence = '~';
        } else if (
            (inFence === '`' && trimmed.startsWith('```'))
            || (inFence === '~' && trimmed.startsWith('~~~'))
        ) {
            inFence = null;
        }
        scan = end + 1;
    }
    const currentTrimmed = line.trim();
    if (inFence || currentTrimmed.startsWith('```') || currentTrimmed.startsWith('~~~')) {
        return null;
    }

    // 2. Mask closed inline code spans (`...` / ``...``) on the current line and
    //    suppress triggers when the caret is inside a closed or unclosed code span.
    const chars = line.split('');
    let i = 0;
    while (i < line.length) {
        if (line[i] === '`' && (i === 0 || line[i - 1] !== '\\')) {
            const tickStart = i;
            while (i < line.length && line[i] === '`') i++;
            const tickLen = i - tickStart;

            let closeStart = -1;
            let j = i;
            while (j < line.length) {
                if (line[j] === '`') {
                    const runStart = j;
                    while (j < line.length && line[j] === '`') j++;
                    if (j - runStart === tickLen) {
                        closeStart = runStart;
                        break;
                    }
                } else {
                    j++;
                }
            }

            if (closeStart >= 0) {
                const closeEnd = closeStart + tickLen;
                if (col > tickStart && col < closeEnd) {
                    return null;
                }
                for (let k = tickStart; k < closeEnd; k++) chars[k] = ' ';
                i = closeEnd;
                continue;
            }
            if (tickStart < col) {
                return null;
            }
            continue;
        }
        i++;
    }

    const maskedBefore = chars.slice(0, col).join('');
    const openCol = maskedBefore.lastIndexOf('[[');
    if (openCol < 0) return null;

    // Ignore embeds (`![[`), escaped brackets (`\[[`), and triple brackets (`[[[`)
    if (openCol > 0 && (line[openCol - 1] === '!' || line[openCol - 1] === '\\' || line[openCol - 1] === '[')) {
        return null;
    }

    const fragment = line.slice(openCol + 2, col);
    if (
        fragment.length > 80
        || fragment.includes('[')
        || fragment.includes(']')
        || fragment.includes('|')
        || fragment.includes('`')
        || fragment.includes('\n')
    ) {
        return null;
    }

    return {
        start: lineStart + openCol + 2,
        end: cursorPos,
        fragment,
        query: fragment.trim(),
    };
}

export function buildLinkIndex(vaultNotes) {
    const activeNotes = (vaultNotes || []).filter(n => n.deletedAt == null);
    const backlinksById = new Map();
    const outgoingById = new Map();

    for (const note of activeNotes) {
        const extracted = extractWikilinks(note.content);
        const outgoing = [];
        const seenOut = new Set();

        for (const link of extracted) {
            const resolved = resolveWikilink(link.target, activeNotes);
            const key = `${link.target.toLowerCase()}|${resolved?.id || ''}`;
            if (!seenOut.has(key)) {
                seenOut.add(key);
                outgoing.push({
                    target: link.target,
                    alias: link.alias,
                    heading: link.heading,
                    resolvedNote: resolved,
                });
            }
            if (resolved && resolved.id !== note.id) {
                if (!backlinksById.has(resolved.id)) backlinksById.set(resolved.id, []);
                const arr = backlinksById.get(resolved.id);
                let entry = arr.find(e => e.sourceNote.id === note.id);
                if (!entry) {
                    entry = { sourceNote: note, snippets: [] };
                    arr.push(entry);
                }
                if (entry.snippets.length < 3) {
                    entry.snippets.push({ lineIndex: link.lineIndex, text: link.lineText });
                }
            }
        }
        outgoingById.set(note.id, outgoing);
    }

    return { backlinksById, outgoingById };
}

export function hasDuplicateBasename(note, vaultNotes) {
    if (!note || !Array.isArray(vaultNotes)) return false;
    const baseLower = noteDisplayName(note.path).toLowerCase();
    return vaultNotes.some(
        n => n.deletedAt == null && n.id !== note.id && noteDisplayName(n.path).toLowerCase() === baseLower
    );
}

/**
 * Obsidian-style shortest wikilink target for a note:
 *   - Unique basename across the vault -> `[[filename]]` (regardless of folder)
 *   - Duplicate basename in different folders -> `[[vault/relative/path|filename]]`
 *     (or `[[filename]]` when the note itself sits at the vault root, since its relative path IS its filename)
 */
export function formatWikilinkForNote(note, vaultNotes, { heading = '', alias = '', includeAlias = true } = {}) {
    const base = noteDisplayName(note.path);
    const full = notePathWithoutExt(note.path);
    const dup = hasDuplicateBasename(note, vaultNotes);
    const needsPath = dup && full.toLowerCase() !== base.toLowerCase();
    const target = needsPath ? full : base;
    const headingPart = heading ? `#${heading}` : '';

    if (alias) {
        if (!needsPath && alias === base && !heading) {
            return target;
        }
        return `${target}${headingPart}|${alias}`;
    }
    if (needsPath && includeAlias) {
        return `${target}${headingPart}|${base}`;
    }
    return `${target}${headingPart}`;
}

function transformWikilinksInMarkdown(content, replacer) {
    const lines = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    let inFence = null;
    let changed = false;

    const updated = lines.map(line => {
        const trimmed = line.trim();
        if (!inFence) {
            if (trimmed.startsWith('```')) { inFence = '`'; return line; }
            if (trimmed.startsWith('~~~')) { inFence = '~'; return line; }
        } else {
            if ((inFence === '`' && trimmed.startsWith('```')) || (inFence === '~' && trimmed.startsWith('~~~'))) {
                inFence = null;
            }
            return line;
        }

        // Preserve inline code spans
        const codeSlots = [];
        let working = line.replace(/`[^`\n]+`/g, (m) => {
            const idx = codeSlots.length;
            codeSlots.push(m);
            return `\u0000IC${idx}\u0000`;
        });

        working = working.replace(/(?<!!)\[\[([^[\]\n]+)\]\]/g, (full, inner) => {
            const parsed = parseWikilinkInner(inner);
            if (!parsed) return full;
            const next = replacer(full, parsed);
            if (!next || next === full) return full;
            changed = true;
            return next;
        });

        return working.replace(/\u0000IC(\d+)\u0000/g, (_, idx) => codeSlots[Number(idx)] || '');
    });

    return { content: updated.join('\n'), changed };
}

/**
 * When a previously unique note (e.g. `foo/index.md`) collides with a newly created/renamed
 * note of the same basename (`foo/bar/index.md`), rewrite existing bare `[[index]]` links
 * to `[[foo/index|index]]` (preserving any heading or custom alias).
 */
export function disambiguateWikilinksForNote(content, existingNotePath) {
    const full = notePathWithoutExt(existingNotePath);
    const base = noteDisplayName(existingNotePath);
    // Notes at vault root already have relative path === basename (`[[index]]`)
    if (!full || full.toLowerCase() === base.toLowerCase()) {
        return { content, changed: false };
    }
    const baseLower = base.toLowerCase();

    return transformWikilinksInMarkdown(content, (fullMatch, parsed) => {
        if (parsed.target.includes('/')) return fullMatch;
        if (parsed.target.toLowerCase() !== baseLower) return fullMatch;
        const headingPart = parsed.heading ? `#${parsed.heading}` : '';
        const aliasPart = parsed.alias ? `|${parsed.alias}` : `|${base}`;
        return `[[${full}${headingPart}${aliasPart}]]`;
    });
}

/**
 * Rewrite [[wikilinks]] in `content` when a note is renamed or moved from `oldPath` to `newPath`.
 * Uses Obsidian-style global shortest names when unique, and `[[path|name]]` when basenames collide.
 * Skips fenced code blocks and inline code spans.
 */
export function rewriteWikilinksOnRename(content, oldPath, newPath, options = {}) {
    const oldFull = notePathWithoutExt(oldPath);
    const newFull = notePathWithoutExt(newPath);
    const oldBase = noteDisplayName(oldPath);
    const newBase = noteDisplayName(newPath);
    if (oldFull === newFull) return { content, changed: false };

    const oldWasUnique = options.oldWasUnique !== false;
    const newIsUnique = options.newIsUnique !== false;
    const oldFullLower = oldFull.toLowerCase();
    const oldBaseLower = oldBase.toLowerCase();
    const newNeedsPath = !newIsUnique && newFull.toLowerCase() !== newBase.toLowerCase();
    const nextTargetBase = newNeedsPath ? newFull : newBase;

    return transformWikilinksInMarkdown(content, (fullMatch, parsed) => {
        const targetLower = parsed.target.toLowerCase();
        const matchedFull = targetLower === oldFullLower;
        const matchedSuffix = !matchedFull
            && parsed.target.includes('/')
            && oldFullLower.endsWith(`/${targetLower}`);
        const matchedBase = !matchedFull
            && !parsed.target.includes('/')
            && targetLower === oldBaseLower
            && oldWasUnique;

        if (!matchedFull && !matchedSuffix && !matchedBase) return fullMatch;

        const headingPart = parsed.heading ? `#${parsed.heading}` : '';
        const hadCustomAlias = Boolean(parsed.alias) && parsed.alias.toLowerCase() !== oldBaseLower;
        let aliasPart = '';
        if (hadCustomAlias) {
            aliasPart = `|${parsed.alias}`;
        } else if (newNeedsPath) {
            aliasPart = `|${newBase}`;
        }
        return `[[${nextTargetBase}${headingPart}${aliasPart}]]`;
    });
}

/* ---------- Fuzzy Matching (Quick Switcher & Autocomplete) ---------- */

export function fuzzyScore(query, target) {
    const q = String(query || '').trim().toLowerCase();
    const t = String(target || '').toLowerCase();
    if (!q) return 1;
    if (t === q) return 1000;
    if (t.startsWith(q)) return 600 - Math.min(200, t.length - q.length);
    const idx = t.indexOf(q);
    if (idx >= 0) {
        const boundary = idx === 0 || '/ _-.'.includes(t[idx - 1]);
        return (boundary ? 420 : 300) - idx;
    }

    // Subsequence match
    let qi = 0;
    let score = 0;
    let consecutive = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
        if (t[ti] === q[qi]) {
            consecutive++;
            const boundary = ti === 0 || '/ _-.'.includes(t[ti - 1]);
            score += 12 + consecutive * 6 + (boundary ? 15 : 0);
            qi++;
        } else {
            consecutive = 0;
        }
    }
    if (qi < q.length) return 0;
    return Math.max(1, score - Math.floor((t.length - q.length) * 0.5));
}

/* ---------- Markdown Block + Inline Renderer ---------- */

function renderInline(text, ctx) {
    const slots = [];
    const stash = (html) => {
        const idx = slots.length;
        slots.push(html);
        return `\u0000SL${idx}\u0000`;
    };

    let working = String(text || '');

    // 1. Inline code spans first
    working = working.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));

    // 2. Images: ![alt](url)
    working = working.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, rawUrl) => {
        const imgMatch = rawUrl.match(OB_IMG_RE);
        if (imgMatch) {
            const id = imgMatch[1].toLowerCase();
            const cachedSrc = ctx.getCachedImageUrl ? ctx.getCachedImageUrl(id) : '';
            const srcAttr = cachedSrc ? ` src="${escapeHtml(cachedSrc)}"` : '';
            const stateClass = cachedSrc ? ' is-loaded' : ' is-loading';
            return stash(
                `<span class="md-img-wrap${stateClass}"><img class="md-img" data-ob-img="${id}"${srcAttr} alt="${escapeHtml(alt || '图片')}" loading="lazy"></span>`
            );
        }
        const safe = safeExternalUrl(rawUrl);
        if (!safe) return escapeHtml(alt || '');
        return stash(
            `<span class="md-img-wrap is-loaded"><img class="md-img" src="${escapeHtml(safe)}" alt="${escapeHtml(alt || '图片')}" loading="lazy"></span>`
        );
    });

    // 3. Wikilinks: [[target|alias]]
    working = working.replace(/\[\[([^[\]\n]+)\]\]/g, (full, inner) => {
        const parsed = parseWikilinkInner(inner);
        if (!parsed) return escapeHtml(full);
        const resolved = resolveWikilink(parsed.target, ctx.vaultNotes);
        const display = parsed.alias || (parsed.heading ? `${noteDisplayName(parsed.target)} › ${parsed.heading}` : noteDisplayName(parsed.target));
        const cls = resolved ? 'wikilink' : 'wikilink is-unresolved';
        const noteIdAttr = resolved ? ` data-note-id="${escapeHtml(resolved.id)}"` : '';
        return stash(
            `<a href="#" class="${cls}" data-wikilink="${escapeHtml(parsed.target)}"${noteIdAttr} title="${escapeHtml(resolved ? notePathWithoutExt(resolved.path) : `点击创建「${parsed.target}」`)}">${escapeHtml(display)}</a>`
        );
    });

    // 4. Standard links: [label](url)
    working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
        const safe = safeExternalUrl(rawUrl);
        if (!safe) return escapeHtml(label);
        return stash(`<a class="md-ext-link" href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
    });

    // 4.5. Autolinks: <https://...>, <mailto:...>, and bare http(s):// / www. / mailto: URLs
    working = replaceAutolinks(working, (match) =>
        stash(`<a class="md-ext-link" href="${escapeHtml(match.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(match.display)}</a>`)
    );

    // Escape remaining raw HTML
    working = escapeHtml(working);

    // 5. Formatting: ==highlight==, ***bold italic***, **bold**, __bold__, *italic*, ~~strike~~
    working = working.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
    working = working.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    working = working.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    working = working.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    working = working.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    working = working.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    // 6. Inline tags like #idea or #学习/前端 (must start at boundary, not hex color)
    working = working.replace(/(^|[\s(（])#([\p{L}\p{N}_/-]{1,32})/gu, (full, lead, tag) => {
        if (/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(tag)) return full;
        return `${lead}<span class="md-tag" data-tag="${tag}">#${tag}</span>`;
    });

    // Restore stashed HTML
    working = working.replace(/\u0000SL(\d+)\u0000/g, (_, idx) => slots[Number(idx)] || '');
    working = working.replace(/\n/g, '<br>');
    return working;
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

function parseHeading(trimmed) {
    const m = trimmed.match(/^(#{1,6})(?:\s+(.*))?$/);
    if (!m) return null;
    return { type: 'heading', level: m[1].length, text: (m[2] || '').replace(/\s+#+\s*$/, '').trim() };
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

function parseListItem(line, lineIndex) {
    const indentWidth = leadingIndentWidth(line);
    const rest = line.replace(/^[ \t]+/, '');
    const bulletMatch = rest.match(/^([-*+])[ \t]+(.*)$/);
    if (bulletMatch) {
        let text = bulletMatch[2].trim();
        let marker = { kind: 'bullet' };
        const taskMatch = text.match(/^\[([ xX])\]\s*(.*)$/);
        if (taskMatch) {
            marker = { kind: 'task', done: taskMatch[1].toLowerCase() === 'x', lineIndex };
            text = taskMatch[2];
        }
        return { marker, indent: Math.min(Math.floor(indentWidth / 2), 4), text };
    }
    const orderedMatch = rest.match(/^(\d{1,9})[.)][ \t]+(.*)$/);
    if (orderedMatch) {
        return {
            marker: { kind: 'ordered', num: Number(orderedMatch[1]) || 1 },
            indent: Math.min(Math.floor(indentWidth / 2), 4),
            text: orderedMatch[2].trim(),
        };
    }
    return null;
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

function parseLines(lines, lineOffset = 0) {
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) { i++; continue; }

        const fence = fenceMarker(trimmed);
        if (fence) {
            const language = trimmed.slice(3).trim();
            const indent = leadingIndentWidth(line);
            i++;
            const codeLines = [];
            while (i < lines.length) {
                if (fenceMarker(lines[i].trim()) === fence) { i++; break; }
                const drop = Math.min(indent, leadingIndentWidth(lines[i]));
                codeLines.push(lines[i].slice(drop));
                i++;
            }
            blocks.push({ type: 'code', language, content: codeLines.join('\n') });
            continue;
        }

        if (isThematicBreak(trimmed)) {
            blocks.push({ type: 'divider' });
            i++;
            continue;
        }

        const heading = parseHeading(trimmed);
        if (heading) {
            blocks.push(heading);
            i++;
            continue;
        }

        // GFM Table
        if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const headers = splitTableRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
                rows.push(splitTableRow(lines[i]));
                i++;
            }
            blocks.push({ type: 'table', headers, rows });
            continue;
        }

        if (trimmed.startsWith('>')) {
            const inner = [];
            const startOffset = lineOffset + i;
            while (i < lines.length && lines[i].trim().startsWith('>')) {
                let c = lines[i].trim().slice(1);
                if (c.startsWith(' ')) c = c.slice(1);
                inner.push(c);
                i++;
            }
            blocks.push({ type: 'quote', blocks: parseLines(inner, startOffset) });
            continue;
        }

        if (parseListItem(line, lineOffset + i)) {
            const items = [];
            while (i < lines.length) {
                const cur = lines[i];
                const t = cur.trim();
                if (!t) {
                    const nextNonEmpty = lines.slice(i + 1).find(l => l.trim().length > 0);
                    if (!nextNonEmpty || !parseListItem(nextNonEmpty, 0)) break;
                    i++;
                    continue;
                }
                const item = parseListItem(cur, lineOffset + i);
                if (item) {
                    items.push(item);
                    i++;
                } else if (items.length && leadingIndentWidth(cur) >= 2) {
                    items[items.length - 1].text += `\n${t}`;
                    i++;
                } else {
                    break;
                }
            }
            blocks.push({ type: 'list', items });
            continue;
        }

        // Paragraph
        const para = [];
        while (i < lines.length) {
            const cur = lines[i];
            const t = cur.trim();
            if (!t) break;
            if (para.length > 0) {
                if (
                    fenceMarker(t) || isThematicBreak(t) || parseHeading(t) || t.startsWith('>')
                    || parseListItem(cur, 0)
                    || (t.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
                ) {
                    break;
                }
            }
            para.push(t);
            i++;
        }
        blocks.push({ type: 'paragraph', text: para.join('\n') });
    }

    return blocks;
}

function renderBlocks(blocks, ctx) {
    return blocks.map(block => {
        switch (block.type) {
            case 'heading': {
                const lvl = Math.min(6, Math.max(1, block.level));
                return `<h${lvl} class="md-h md-h${lvl}">${renderInline(block.text, ctx)}</h${lvl}>`;
            }
            case 'paragraph':
                return `<p class="md-p">${renderInline(block.text, ctx)}</p>`;
            case 'divider':
                return '<hr class="md-hr">';
            case 'code': {
                const langLabel = block.language
                    ? `<span class="md-code-lang">${escapeHtml(block.language)}</span>`
                    : '';
                return `<div class="md-code-block">${langLabel}<button type="button" class="md-code-copy" title="复制代码">复制</button><pre class="md-code"><code>${escapeHtml(block.content)}</code></pre></div>`;
            }
            case 'quote':
                return `<blockquote class="md-quote">${renderBlocks(block.blocks, ctx)}</blockquote>`;
            case 'table': {
                const thead = `<thead><tr>${block.headers.map(h => `<th>${renderInline(h, ctx)}</th>`).join('')}</tr></thead>`;
                const tbody = `<tbody>${block.rows.map(r => `<tr>${block.headers.map((_, idx) => `<td>${renderInline(r[idx] || '', ctx)}</td>`).join('')}</tr>`).join('')}</tbody>`;
                return `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
            }
            case 'list': {
                const itemsHtml = block.items.map(item => {
                    const pad = item.indent * 18;
                    if (item.marker.kind === 'task') {
                        const checked = item.marker.done ? ' checked' : '';
                        const doneClass = item.marker.done ? ' is-done' : '';
                        return `<li class="md-li md-task-li${doneClass}" style="padding-left:${pad}px"><label class="md-task-label"><input type="checkbox" class="md-task-cb" data-task-line="${item.marker.lineIndex}"${checked}><span class="md-li-body">${renderInline(item.text, ctx)}</span></label></li>`;
                    }
                    const markerHtml = item.marker.kind === 'ordered'
                        ? `<span class="md-marker">${item.marker.num}.</span>`
                        : '<span class="md-marker">•</span>';
                    return `<li class="md-li" style="padding-left:${pad}px">${markerHtml}<span class="md-li-body">${renderInline(item.text, ctx)}</span></li>`;
                }).join('');
                return `<ul class="md-list">${itemsHtml}</ul>`;
            }
            default:
                return '';
        }
    }).join('');
}

export function renderMarkdown(text, ctx = {}) {
    const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = parseLines(normalized.split('\n'), 0);
    return renderBlocks(blocks, ctx);
}

/**
 * Toggle a markdown checkbox on line `lineIndex` (0-based).
 */
export function toggleTaskAtLine(markdown, lineIndex) {
    const lines = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    if (lineIndex < 0 || lineIndex >= lines.length) return markdown;
    lines[lineIndex] = lines[lineIndex].replace(
        /^([ \t]*[-*+][ \t]+\[)([ xX])(\])/,
        (_, pre, ch, post) => `${pre}${ch.toLowerCase() === 'x' ? ' ' : 'x'}${post}`
    );
    return lines.join('\n');
}
