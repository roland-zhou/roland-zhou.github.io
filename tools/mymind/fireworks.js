// Tiered fireworks celebration overlay for MyMind task completion & batch clearing.
// Single completion:
//   Tier 1 (depth 0): quick small firework + compact pill banner
//   Tier 2 (depth 1): medium multi-wave show + ribbon banner
//   Tier 3 (depth 2+): grand starry finale + golden milestone banner
// Batch clear completed:
//   Every cleared node launches as its own firework (from its screen position when visible)
//   with a live ticking counter and task-name ticker in the center banner.

const BRANCH_HUES = [215, 16, 146, 272, 42, 186];
const FESTIVE_HUES = [44, 346, 198, 152, 276, 24, 316, 174];
const BATCH_STYLES = ['chrysanthemum', 'peony', 'ring', 'willow', 'crossette'];
const TWO_PI = Math.PI * 2;
const MAX_BATCH_NODE_SHELLS = 36;

const TIERS = {
    small: {
        name: 'small',
        duration: 2350,
        reducedDuration: 1500,
        fadeOut: 380,
        eyebrow: '已完成',
        stars: 16,
        flashAlpha: 0.28,
        hint: false,
    },
    medium: {
        name: 'medium',
        duration: 3900,
        reducedDuration: 2200,
        fadeOut: 460,
        eyebrow: '阶段完成',
        stars: 44,
        flashAlpha: 0.35,
        hint: true,
    },
    large: {
        name: 'large',
        duration: 5800,
        reducedDuration: 2800,
        fadeOut: 560,
        eyebrow: '大功告成',
        stars: 88,
        flashAlpha: 0.44,
        hint: true,
    },
};

let activeShow = null;

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const branchHue = colorIndex => BRANCH_HUES[((colorIndex % BRANCH_HUES.length) + BRANCH_HUES.length) % BRANCH_HUES.length];
const altHue = hue => (hue + pick([42, 130, 170, 215])) % 360;

export function tierForDepth(depth) {
    if (depth >= 2) return 'large';
    if (depth === 1) return 'medium';
    return 'small';
}

export function dismissCelebration(immediate = false) {
    activeShow?.stop(immediate);
}

function buildSingleCueSheet(tier, { w, h, accentHue, descendants }) {
    const cues = [];
    const safeX = (minFrac, maxFrac) => rand(w * minFrac, w * maxFrac);
    const safeY = (minFrac, maxFrac) => rand(h * minFrac, h * maxFrac);

    if (tier === 'small') {
        const h1 = accentHue;
        const h2 = altHue(h1);
        cues.push(
            {
                delay: 110,
                x0: safeX(0.38, 0.48),
                y0: h + 16,
                x1: safeX(0.32, 0.43),
                y1: safeY(0.22, 0.33),
                flight: 0.28,
                hue: h1,
                hue2: 46,
                style: 'chrysanthemum',
                scale: 0.92,
            },
            {
                delay: 320,
                x0: safeX(0.54, 0.64),
                y0: h + 16,
                x1: safeX(0.58, 0.70),
                y1: safeY(0.24, 0.36),
                flight: 0.30,
                hue: h2,
                hue2: h1,
                style: 'peony',
                scale: 0.86,
            },
        );
        return cues;
    }

    if (tier === 'medium') {
        const extra = descendants >= 6 ? 1 : 0;
        const slots = [
            { delay: 140, x0: [0.22, 0.32], x1: [0.19, 0.30], y1: [0.22, 0.34], flight: 0.38, style: 'chrysanthemum', scale: 1.16, hue: accentHue },
            { delay: 340, x0: [0.68, 0.78], x1: [0.70, 0.81], y1: [0.21, 0.33], flight: 0.38, style: 'peony', scale: 1.16, hue: altHue(accentHue) },
            { delay: 680, x0: [0.44, 0.56], x1: [0.45, 0.55], y1: [0.16, 0.26], flight: 0.42, style: 'ring', scale: 1.24, hue: 45 },
            { delay: 1080, x0: [0.26, 0.38], x1: [0.22, 0.34], y1: [0.26, 0.38], flight: 0.42, style: 'willow', scale: 1.22, hue: 42 },
            { delay: 1420, x0: [0.62, 0.74], x1: [0.64, 0.78], y1: [0.22, 0.35], flight: 0.42, style: 'chrysanthemum', scale: 1.26, hue: pick(FESTIVE_HUES) },
        ];
        if (extra) {
            slots.push({
                delay: 1680,
                x0: [0.45, 0.55],
                x1: [0.43, 0.57],
                y1: [0.18, 0.28],
                flight: 0.40,
                style: 'peony',
                scale: 1.22,
                hue: pick(FESTIVE_HUES),
            });
        }
        for (const s of slots) {
            cues.push({
                delay: s.delay,
                x0: safeX(...s.x0),
                y0: h + 16,
                x1: safeX(...s.x1),
                y1: safeY(...s.y1),
                flight: s.flight,
                hue: s.hue,
                hue2: altHue(s.hue),
                style: s.style,
                scale: s.scale,
            });
        }
        return cues;
    }

    // Large (depth >= 2): dramatic multi-act firework show with crossettes and golden willow finale.
    const acts = [
        { delay: 140, x0: [0.16, 0.26], x1: [0.16, 0.27], y1: [0.22, 0.33], flight: 0.40, style: 'chrysanthemum', scale: 1.38, hue: accentHue },
        { delay: 200, x0: [0.74, 0.84], x1: [0.73, 0.84], y1: [0.22, 0.33], flight: 0.40, style: 'chrysanthemum', scale: 1.38, hue: altHue(accentHue) },
        { delay: 560, x0: [0.46, 0.54], x1: [0.46, 0.54], y1: [0.15, 0.24], flight: 0.44, style: 'crossette', scale: 1.50, hue: 46 },
        { delay: 1020, x0: [0.22, 0.32], x1: [0.20, 0.31], y1: [0.28, 0.42], flight: 0.42, style: 'ring', scale: 1.40, hue: 344 },
        { delay: 1260, x0: [0.68, 0.78], x1: [0.69, 0.80], y1: [0.28, 0.42], flight: 0.42, style: 'peony', scale: 1.44, hue: 196 },
        { delay: 1620, x0: [0.36, 0.46], x1: [0.33, 0.43], y1: [0.17, 0.28], flight: 0.44, style: 'crossette', scale: 1.46, hue: 278 },
        { delay: 1900, x0: [0.54, 0.64], x1: [0.57, 0.67], y1: [0.17, 0.28], flight: 0.44, style: 'peony', scale: 1.48, hue: 152 },
        { delay: 2450, x0: [0.16, 0.26], x1: [0.16, 0.28], y1: [0.18, 0.30], flight: 0.44, style: 'willow', scale: 1.54, hue: 44 },
        { delay: 2540, x0: [0.74, 0.84], x1: [0.72, 0.84], y1: [0.18, 0.30], flight: 0.44, style: 'willow', scale: 1.54, hue: 38 },
        { delay: 2720, x0: [0.46, 0.54], x1: [0.46, 0.54], y1: [0.14, 0.23], flight: 0.46, style: 'crossette', scale: 1.66, hue: 48 },
        { delay: 2920, x0: [0.28, 0.38], x1: [0.26, 0.37], y1: [0.26, 0.38], flight: 0.42, style: 'chrysanthemum', scale: 1.42, hue: 336 },
        { delay: 3000, x0: [0.62, 0.72], x1: [0.63, 0.74], y1: [0.26, 0.38], flight: 0.42, style: 'chrysanthemum', scale: 1.42, hue: 194 },
    ];
    if (descendants >= 12) {
        acts.push({
            delay: 3250,
            x0: [0.45, 0.55],
            x1: [0.45, 0.55],
            y1: [0.16, 0.26],
            flight: 0.44,
            style: 'willow',
            scale: 1.62,
            hue: 46,
        });
    }
    for (const a of acts) {
        cues.push({
            delay: a.delay,
            x0: safeX(...a.x0),
            y0: h + 16,
            x1: safeX(...a.x1),
            y1: safeY(...a.y1),
            flight: a.flight,
            hue: a.hue,
            hue2: altHue(a.hue),
            style: a.style,
            scale: a.scale,
        });
    }
    return cues;
}

// Build a celebratory cue sheet where every cleared node launches its own firework.
function buildBatchCueSheet(items, { w, h }) {
    const total = items.length;
    const shellCount = Math.min(total, MAX_BATCH_NODE_SHELLS);
    // Sample evenly if there are more than MAX_BATCH_NODE_SHELLS cleared nodes.
    const chosen = [];
    for (let i = 0; i < shellCount; i++) {
        const idx = shellCount === total ? i : Math.min(total - 1, Math.floor((i * total) / shellCount));
        chosen.push({ item: items[idx], index: i });
    }

    // Spread launch window gracefully based on how many nodes were cleared.
    const launchWindow = total === 1
        ? 0
        : total <= 4
            ? 900 + (total - 2) * 380
            : total <= 12
                ? 2100 + (total - 4) * 190
                : clamp(3600 + (shellCount - 12) * 85, 3600, 4800);

    // Golden-ratio horizontal spread keeps bursts evenly distributed across the whole sky.
    const cues = [];
    const baseDelay = 160;
    const phi = 0.61803398875;
    let phase = rand(0, 1);

    for (let i = 0; i < chosen.length; i++) {
        const { item } = chosen[i];
        phase = (phase + phi) % 1;
        const fracX = 0.12 + phase * 0.76;
        // Keep bursts framing the center banner (upper sky or left/right flanks).
        const inCenterX = fracX > 0.34 && fracX < 0.66;
        const fracY = inCenterX ? rand(0.13, 0.30) : rand(0.16, 0.44);

        const targetX = w * fracX;
        const targetY = h * fracY;

        // If the node was visible on screen, launch its rocket right from the node's position!
        const hasVisibleOrigin = item.origin
            && item.origin.x >= -20 && item.origin.x <= w + 20
            && item.origin.y >= -20 && item.origin.y <= h + 20;
        const x0 = hasVisibleOrigin ? clamp(item.origin.x, 16, w - 16) : clamp(targetX + rand(-w * 0.08, w * 0.08), 24, w - 24);
        const y0 = hasVisibleOrigin ? clamp(item.origin.y, 24, h - 12) : h + 16;

        const progress = shellCount > 1 ? i / (shellCount - 1) : 0;
        const delay = Math.round(baseDelay + progress * launchWindow + (shellCount > 6 ? rand(-35, 35) : 0));
        const hue = branchHue(item.colorIndex ?? i);
        const style = BATCH_STYLES[i % BATCH_STYLES.length];
        const scale = item.isTopLevel ? rand(1.18, 1.42) : rand(0.95, 1.22);

        // Compute the cumulative count this burst advances the live counter to.
        const countValue = Math.min(total, Math.round(((i + 1) * total) / shellCount));

        cues.push({
            delay: Math.max(120, delay),
            x0,
            y0,
            x1: targetX,
            y1: targetY,
            flight: hasVisibleOrigin ? rand(0.32, 0.46) : rand(0.38, 0.50),
            hue,
            hue2: altHue(hue),
            style,
            scale,
            liftoffSpark: hasVisibleOrigin,
            nodeTitle: item.title,
            countValue,
        });
    }

    // Add a lush golden finale salvo when clearing 3+ nodes so the day ends on a high note.
    const lastLaunch = cues.reduce((m, c) => Math.max(m, c.delay), baseDelay);
    if (total >= 3) {
        const finaleStart = lastLaunch + 320;
        const finaleSlots = total >= 8
            ? [
                { dt: 0, x: 0.20, y: 0.20, style: 'willow', scale: 1.56, hue: 44 },
                { dt: 90, x: 0.80, y: 0.20, style: 'willow', scale: 1.56, hue: 38 },
                { dt: 220, x: 0.50, y: 0.15, style: 'crossette', scale: 1.68, hue: 48 },
            ]
            : [
                { dt: 0, x: 0.30, y: 0.20, style: 'willow', scale: 1.42, hue: 44 },
                { dt: 120, x: 0.70, y: 0.20, style: 'willow', scale: 1.42, hue: 48 },
            ];
        for (const f of finaleSlots) {
            cues.push({
                delay: finaleStart + f.dt,
                x0: w * f.x,
                y0: h + 16,
                x1: w * f.x,
                y1: h * f.y,
                flight: 0.46,
                hue: f.hue,
                hue2: altHue(f.hue),
                style: f.style,
                scale: f.scale,
                isFinale: true,
            });
        }
    }

    const finalCueTime = cues.reduce((m, c) => Math.max(m, c.delay + c.flight * 1000), baseDelay + 400);
    const tailBuffer = total >= 4 ? 2200 : 1750;
    const duration = Math.round(finalCueTime + tailBuffer);
    return { cues, duration };
}

function buildSingleOverlayDom(cfg, { title, depth, descendants }) {
    const root = document.createElement('div');
    root.className = `fw-overlay fw-${cfg.name}`;
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const backdrop = document.createElement('div');
    backdrop.className = 'fw-backdrop';

    const canvas = document.createElement('canvas');
    canvas.className = 'fw-canvas';
    canvas.setAttribute('aria-hidden', 'true');

    const stage = document.createElement('div');
    stage.className = 'fw-stage';

    const banner = document.createElement('div');
    banner.className = 'fw-banner';

    const badge = document.createElement('div');
    badge.className = 'fw-badge';
    if (cfg.name === 'large') {
        badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6 14.7 8.4 21 9.2 16.4 13.5 17.6 19.8 12 16.7 6.4 19.8 7.6 13.5 3 9.2 9.3 8.4Z"/></svg>`;
    } else if (cfg.name === 'medium') {
        badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 14.3 9.7 21 12 14.3 14.3 12 21 9.7 14.3 3 12 9.7 9.7Z"/></svg>`;
    } else {
        badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.2 12.4 3.8 3.8 7.8-8.2"/></svg>`;
    }

    const body = document.createElement('div');
    body.className = 'fw-banner-body';

    const eyebrow = document.createElement('div');
    eyebrow.className = 'fw-eyebrow';
    eyebrow.textContent = cfg.eyebrow;

    const heading = document.createElement('div');
    heading.className = 'fw-title';
    heading.textContent = title || '已完成任务';

    body.append(eyebrow, heading);

    if (descendants > 0) {
        const meta = document.createElement('div');
        meta.className = 'fw-meta';
        meta.textContent = depth >= 2
            ? `完成 ${depth} 层子任务 · 共 ${descendants} 项`
            : `含 ${descendants} 项子任务`;
        body.append(meta);
    }

    banner.append(badge, body);
    stage.append(banner);

    if (cfg.hint) {
        const hint = document.createElement('div');
        hint.className = 'fw-hint';
        hint.textContent = '点击任意处或按 Esc 跳过';
        stage.append(hint);
    }

    root.append(backdrop, canvas, stage);
    return { root, canvas };
}

function buildBatchOverlayDom({ total, undoKey, initialTitle }) {
    const root = document.createElement('div');
    root.className = 'fw-overlay fw-large fw-batch';
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');

    const backdrop = document.createElement('div');
    backdrop.className = 'fw-backdrop';

    const canvas = document.createElement('canvas');
    canvas.className = 'fw-canvas';
    canvas.setAttribute('aria-hidden', 'true');

    const stage = document.createElement('div');
    stage.className = 'fw-stage';

    const banner = document.createElement('div');
    banner.className = 'fw-banner';

    const badge = document.createElement('div');
    badge.className = 'fw-badge';
    badge.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6 14.7 8.4 21 9.2 16.4 13.5 17.6 19.8 12 16.7 6.4 19.8 7.6 13.5 3 9.2 9.3 8.4Z"/></svg>`;

    const body = document.createElement('div');
    body.className = 'fw-banner-body';

    const eyebrow = document.createElement('div');
    eyebrow.className = 'fw-eyebrow';
    eyebrow.textContent = total >= 10 ? '大丰收 · 批量清除' : total >= 4 ? '满载而归 · 批量清除' : '清除已完成';

    const heading = document.createElement('div');
    heading.className = 'fw-title';
    const countEl = document.createElement('span');
    countEl.className = 'fw-count';
    countEl.textContent = '0';
    heading.append('已清除 ', countEl, ' 项已完成');

    const ticker = document.createElement('div');
    ticker.className = 'fw-meta fw-ticker';
    ticker.textContent = initialTitle ? `✦ ${initialTitle}` : `${total} 朵烟花升空庆祝`;

    body.append(eyebrow, heading, ticker);
    banner.append(badge, body);
    stage.append(banner);

    const hint = document.createElement('div');
    hint.className = 'fw-hint';
    hint.textContent = `点击任意处或按 Esc 跳过 · 可 ${undoKey} 撤销清除`;
    stage.append(hint);

    root.append(backdrop, canvas, stage);
    return { root, canvas, countEl, ticker };
}

function runShow({
    root,
    canvas,
    duration,
    reducedDuration,
    fadeOut,
    starCount,
    flashAlpha,
    buildCues,
    initialSparks = [],
    onBurst = null,
    onReducedStart = null,
}) {
    if (activeShow) activeShow.stop(true);

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    document.body.append(root);

    const ctx = canvas.getContext('2d');
    let w = window.innerWidth;
    let h = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
        w = window.innerWidth;
        h = window.innerHeight;
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.round(w * dpr));
        canvas.height = Math.max(1, Math.round(h * dpr));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const stars = Array.from({ length: starCount }, () => ({
        x: Math.random() * w,
        y: Math.random() * h * 0.78,
        r: rand(0.7, 1.9),
        phase: rand(0, TWO_PI),
        speed: rand(1.6, 3.8),
        hue: Math.random() < 0.25 ? rand(38, 52) : rand(205, 235),
    }));

    const rockets = [];
    const particles = [];
    const flashes = [];

    const spawnParticle = (p) => {
        particles.push({
            x: p.x,
            y: p.y,
            vx: p.vx,
            vy: p.vy,
            hue: p.hue,
            sat: p.sat ?? 92,
            light: p.light ?? 64,
            size: p.size ?? 2.2,
            drag: p.drag ?? 0.965,
            gravity: p.gravity ?? 125,
            life: p.life ?? 1.1,
            age: 0,
            twinkle: p.twinkle ?? false,
            split: p.split ?? false,
            trailLen: p.trailLen ?? 6,
            trail: [{ x: p.x, y: p.y }],
        });
    };

    const spawnOriginSpark = (ox, oy, hue, count = 16) => {
        for (let i = 0; i < count; i++) {
            const angle = (TWO_PI * i) / count + rand(-0.18, 0.18);
            const speed = rand(55, 165);
            spawnParticle({
                x: ox,
                y: oy,
                vx: Math.cos(angle) * speed,
                vy: Math.sin(angle) * speed - 24,
                hue: i % 3 === 0 ? 46 : hue,
                sat: 96,
                light: 70,
                size: rand(1.6, 2.8),
                drag: 0.93,
                gravity: 160,
                life: rand(0.42, 0.72),
                twinkle: true,
                trailLen: 4,
            });
        }
    };

    const explode = (x, y, cue) => {
        const { hue, hue2, style, scale } = cue;
        const baseSpeed = Math.min(w, h) * 0.33 * scale;
        flashes.push({
            x,
            y,
            hue,
            radius: Math.min(w, h) * (0.28 + 0.11 * scale),
            alpha: flashAlpha,
            decay: 1.75,
        });

        onBurst?.(cue);

        if (style === 'ring') {
            const count = Math.round(56 * scale);
            const tilt = rand(0.45, 0.72);
            const rot = rand(-0.35, 0.35);
            const cosR = Math.cos(rot);
            const sinR = Math.sin(rot);
            for (let i = 0; i < count; i++) {
                const a = (TWO_PI * i) / count;
                const rx = Math.cos(a) * baseSpeed * 1.06;
                const ry = Math.sin(a) * baseSpeed * 1.06 * tilt;
                spawnParticle({
                    x,
                    y,
                    vx: rx * cosR - ry * sinR,
                    vy: rx * sinR + ry * cosR,
                    hue: (hue + rand(-10, 10) + 360) % 360,
                    sat: 98,
                    light: 68,
                    size: rand(2.4, 3.4),
                    drag: 0.962,
                    gravity: 95,
                    life: rand(1.05, 1.48),
                    twinkle: true,
                    trailLen: 15,
                });
            }
            const coreCount = Math.round(30 * scale);
            for (let i = 0; i < coreCount; i++) {
                const a = rand(0, TWO_PI);
                const sp = rand(0.18, 0.56) * baseSpeed;
                spawnParticle({
                    x,
                    y,
                    vx: Math.cos(a) * sp,
                    vy: Math.sin(a) * sp,
                    hue: hue2,
                    sat: 96,
                    light: 76,
                    size: rand(1.9, 2.7),
                    drag: 0.955,
                    gravity: 110,
                    life: rand(0.85, 1.2),
                    twinkle: true,
                    trailLen: 11,
                });
            }
            return;
        }

        if (style === 'willow') {
            const count = Math.round(86 * scale);
            for (let i = 0; i < count; i++) {
                const a = rand(0, TWO_PI);
                const sp = rand(0.28, 1.08) * baseSpeed * 0.96;
                spawnParticle({
                    x,
                    y,
                    vx: Math.cos(a) * sp,
                    vy: Math.sin(a) * sp - 24,
                    hue: (hue + rand(-8, 12) + 360) % 360,
                    sat: 96,
                    light: rand(66, 82),
                    size: rand(2.1, 3.1),
                    drag: 0.946,
                    gravity: 165,
                    life: rand(1.55, 2.3),
                    twinkle: true,
                    trailLen: 22,
                });
            }
            return;
        }

        if (style === 'crossette') {
            const count = Math.round(42 * scale);
            for (let i = 0; i < count; i++) {
                const a = (TWO_PI * i) / count + rand(-0.07, 0.07);
                const sp = rand(0.65, 1.1) * baseSpeed;
                spawnParticle({
                    x,
                    y,
                    vx: Math.cos(a) * sp,
                    vy: Math.sin(a) * sp,
                    hue: i % 2 === 0 ? hue : hue2,
                    sat: 98,
                    light: 70,
                    size: rand(2.6, 3.6),
                    drag: 0.964,
                    gravity: 110,
                    life: rand(0.76, 0.98),
                    twinkle: false,
                    split: i % 2 === 0,
                    trailLen: 16,
                });
            }
            return;
        }

        if (style === 'peony') {
            const outerCount = Math.round(68 * scale);
            for (let i = 0; i < outerCount; i++) {
                const a = (TWO_PI * i) / outerCount + rand(-0.06, 0.06);
                const sp = rand(0.74, 1.1) * baseSpeed;
                spawnParticle({
                    x,
                    y,
                    vx: Math.cos(a) * sp,
                    vy: Math.sin(a) * sp,
                    hue: (hue + rand(-12, 12) + 360) % 360,
                    sat: 96,
                    light: 66,
                    size: rand(2.2, 3.3),
                    drag: 0.962,
                    gravity: 115,
                    life: rand(1.05, 1.5),
                    twinkle: i % 3 === 0,
                    trailLen: 15,
                });
            }
            const innerCount = Math.round(36 * scale);
            for (let i = 0; i < innerCount; i++) {
                const a = rand(0, TWO_PI);
                const sp = rand(0.26, 0.58) * baseSpeed;
                spawnParticle({
                    x,
                    y,
                    vx: Math.cos(a) * sp,
                    vy: Math.sin(a) * sp,
                    hue: (hue2 + rand(-10, 10) + 360) % 360,
                    sat: 98,
                    light: 76,
                    size: rand(1.9, 2.8),
                    drag: 0.956,
                    gravity: 105,
                    life: rand(0.88, 1.25),
                    twinkle: true,
                    trailLen: 12,
                });
            }
            return;
        }

        const count = Math.round(82 * scale);
        for (let i = 0; i < count; i++) {
            const a = rand(0, TWO_PI);
            const ringBias = Math.pow(Math.random(), 0.42);
            const sp = (0.30 + ringBias * 0.82) * baseSpeed;
            const useAlt = Math.random() < 0.24;
            spawnParticle({
                x,
                y,
                vx: Math.cos(a) * sp,
                vy: Math.sin(a) * sp,
                hue: ((useAlt ? hue2 : hue) + rand(-14, 14) + 360) % 360,
                sat: 96,
                light: useAlt ? 76 : 66,
                size: rand(2.1, 3.4),
                drag: 0.960,
                gravity: 120,
                life: rand(1.05, 1.55),
                twinkle: Math.random() < 0.45,
                trailLen: 18,
            });
        }
    };

    const spawnCrossetteSplit = (p) => {
        const sub = 6;
        const base = rand(0, TWO_PI);
        for (let i = 0; i < sub; i++) {
            const a = base + (TWO_PI * i) / sub + rand(-0.18, 0.18);
            const sp = rand(75, 132);
            spawnParticle({
                x: p.x,
                y: p.y,
                vx: Math.cos(a) * sp + p.vx * 0.22,
                vy: Math.sin(a) * sp + p.vy * 0.22,
                hue: i % 2 === 0 ? 48 : p.hue,
                sat: 98,
                light: 78,
                size: rand(1.6, 2.4),
                drag: 0.935,
                gravity: 130,
                life: rand(0.52, 0.82),
                twinkle: true,
                trailLen: 10,
            });
        }
    };

    const built = reducedMotion ? { cues: [], duration: reducedDuration } : buildCues({ w, h });
    const cues = Array.isArray(built) ? built : built.cues;
    const totalDuration = reducedMotion ? reducedDuration : (Array.isArray(built) ? duration : built.duration);

    const timers = [];
    let rafId = 0;
    let closing = false;
    let destroyed = false;
    let lastTime = performance.now();
    const startTime = lastTime;

    if (!reducedMotion) {
        for (const sp of initialSparks) {
            if (Number.isFinite(sp.x) && Number.isFinite(sp.y)) {
                spawnOriginSpark(sp.x, sp.y, sp.hue, sp.count);
            }
        }
        for (const cue of cues) {
            timers.push(setTimeout(() => {
                if (destroyed || closing) return;
                if (cue.liftoffSpark) spawnOriginSpark(cue.x0, cue.y0, cue.hue, 10);
                rockets.push({
                    ...cue,
                    x: cue.x0,
                    y: cue.y0,
                    age: 0,
                    trail: [{ x: cue.x0, y: cue.y0 }],
                });
            }, cue.delay));
        }
    } else {
        onReducedStart?.();
    }

    const drawReducedMotionSky = () => {
        ctx.clearRect(0, 0, w, h);
        for (const s of stars) {
            ctx.fillStyle = `hsla(${s.hue}, 80%, 88%, 0.55)`;
            ctx.beginPath();
            ctx.arc(s.x, s.y, s.r, 0, TWO_PI);
            ctx.fill();
        }
    };

    const tick = (now) => {
        if (destroyed) return;
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;
        const elapsed = (now - startTime) / 1000;
        const frameScale = dt * 60;

        ctx.clearRect(0, 0, w, h);

        if (stars.length) {
            ctx.save();
            for (const s of stars) {
                const alpha = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(elapsed * s.speed + s.phase));
                ctx.fillStyle = `hsla(${s.hue}, 75%, 90%, ${alpha.toFixed(3)})`;
                ctx.beginPath();
                ctx.arc(s.x, s.y, s.r, 0, TWO_PI);
                ctx.fill();
            }
            ctx.restore();
        }

        ctx.save();
        ctx.globalCompositeOperation = 'lighter';

        for (let i = flashes.length - 1; i >= 0; i--) {
            const f = flashes[i];
            f.alpha -= f.decay * dt;
            if (f.alpha <= 0.005) {
                flashes.splice(i, 1);
                continue;
            }
            const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.radius);
            g.addColorStop(0, `hsla(${f.hue}, 95%, 70%, ${f.alpha.toFixed(3)})`);
            g.addColorStop(0.45, `hsla(${f.hue}, 90%, 55%, ${(f.alpha * 0.35).toFixed(3)})`);
            g.addColorStop(1, `hsla(${f.hue}, 90%, 50%, 0)`);
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(f.x, f.y, f.radius, 0, TWO_PI);
            ctx.fill();
        }

        for (let i = rockets.length - 1; i >= 0; i--) {
            const r = rockets[i];
            r.age += dt;
            const u = Math.min(1, r.age / r.flight);
            const ease = 1 - (1 - u) * (1 - u);
            const prevX = r.x;
            const prevY = r.y;
            r.x = r.x0 + (r.x1 - r.x0) * u;
            r.y = r.y0 + (r.y1 - r.y0) * ease;
            r.trail.push({ x: r.x, y: r.y });
            if (r.trail.length > 9) r.trail.shift();

            const tailHue = r.liftoffSpark ? r.hue : 44;
            for (let j = 1; j < r.trail.length; j++) {
                const k = j / r.trail.length;
                ctx.strokeStyle = `hsla(${tailHue}, 100%, ${65 + k * 30}%, ${(k * 0.85).toFixed(3)})`;
                ctx.lineWidth = 1.2 + k * 2.2;
                ctx.lineCap = 'round';
                ctx.beginPath();
                ctx.moveTo(r.trail[j - 1].x, r.trail[j - 1].y);
                ctx.lineTo(r.trail[j].x, r.trail[j].y);
                ctx.stroke();
            }

            ctx.fillStyle = 'rgba(255, 250, 232, 0.95)';
            ctx.beginPath();
            ctx.arc(r.x, r.y, 2.6, 0, TWO_PI);
            ctx.fill();

            if (Math.random() < 0.55) {
                spawnParticle({
                    x: prevX,
                    y: prevY,
                    vx: rand(-26, 26),
                    vy: rand(12, 48),
                    hue: tailHue,
                    sat: 100,
                    light: 78,
                    size: rand(1.0, 1.7),
                    drag: 0.92,
                    gravity: 90,
                    life: rand(0.18, 0.32),
                    trailLen: 2,
                });
            }

            if (u >= 1) {
                rockets.splice(i, 1);
                explode(r.x1, r.y1, r);
            }
        }

        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            p.age += dt;
            if (p.age >= p.life) {
                if (p.split) spawnCrossetteSplit(p);
                particles.splice(i, 1);
                continue;
            }
            const damp = Math.pow(p.drag, frameScale);
            p.vx *= damp;
            p.vy = p.vy * damp + p.gravity * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.trail.push({ x: p.x, y: p.y });
            if (p.trail.length > p.trailLen) p.trail.shift();

            const t = p.age / p.life;
            let alpha = Math.pow(1 - t, 1.35);
            if (p.twinkle && t > 0.35) {
                alpha *= 0.45 + 0.55 * Math.abs(Math.sin(p.age * 28 + p.hue));
            }
            if (alpha <= 0.01) continue;

            const len = p.trail.length;
            if (len > 1) {
                for (let j = 1; j < len; j++) {
                    const k = j / len;
                    ctx.strokeStyle = `hsla(${p.hue}, ${p.sat}%, ${p.light + k * 14}%, ${(alpha * k * 0.78).toFixed(3)})`;
                    ctx.lineWidth = Math.max(0.6, p.size * k * 0.95);
                    ctx.lineCap = 'round';
                    ctx.beginPath();
                    ctx.moveTo(p.trail[j - 1].x, p.trail[j - 1].y);
                    ctx.lineTo(p.trail[j].x, p.trail[j].y);
                    ctx.stroke();
                }
            }

            const tipRadius = p.size * (0.65 + 0.45 * (1 - t));
            ctx.fillStyle = `hsla(${p.hue}, ${p.sat}%, ${p.light + 8}%, ${(alpha * 0.24).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(p.x, p.y, tipRadius * 2.8, 0, TWO_PI);
            ctx.fill();

            const tipLight = t < 0.18 ? 96 : p.light + 18;
            ctx.fillStyle = `hsla(${p.hue}, ${p.sat}%, ${Math.min(97, tipLight)}%, ${Math.min(1, alpha * 1.15).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(p.x, p.y, tipRadius, 0, TWO_PI);
            ctx.fill();
        }

        ctx.restore();
        rafId = requestAnimationFrame(tick);
    };

    const cleanup = () => {
        if (destroyed) return;
        destroyed = true;
        cancelAnimationFrame(rafId);
        for (const id of timers) clearTimeout(id);
        timers.length = 0;
        window.removeEventListener('resize', resize);
        window.removeEventListener('keydown', onKeyDown, true);
        root.remove();
        if (activeShow === handle) activeShow = null;
    };

    const stop = (immediate = false) => {
        if (destroyed) return;
        if (immediate) {
            cleanup();
            return;
        }
        if (closing) return;
        closing = true;
        root.classList.remove('fw-visible');
        root.classList.add('fw-leaving');
        timers.push(setTimeout(cleanup, fadeOut));
    };

    const onKeyDown = (event) => {
        if (event.key === 'Escape' || event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            event.stopImmediatePropagation();
            stop(false);
        }
    };

    root.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        stop(false);
    });
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKeyDown, true);

    const handle = { stop };
    activeShow = handle;

    requestAnimationFrame(() => {
        if (!destroyed) root.classList.add('fw-visible');
    });

    if (reducedMotion) {
        drawReducedMotionSky();
    } else {
        rafId = requestAnimationFrame(tick);
    }

    timers.push(setTimeout(() => stop(false), Math.max(400, totalDuration - fadeOut)));
    return handle;
}

/**
 * Play a tiered fireworks celebration overlay with a center completion banner.
 */
export function celebrateCompletion({
    title = '',
    depth = 0,
    descendants = 0,
    colorIndex = 0,
    origin = null,
} = {}) {
    const tierName = tierForDepth(depth);
    const cfg = TIERS[tierName];
    const accentHue = branchHue(colorIndex);
    const { root, canvas } = buildSingleOverlayDom(cfg, { title, depth, descendants });

    return runShow({
        root,
        canvas,
        duration: cfg.duration,
        reducedDuration: cfg.reducedDuration,
        fadeOut: cfg.fadeOut,
        starCount: cfg.stars,
        flashAlpha: cfg.flashAlpha,
        buildCues: ({ w, h }) => buildSingleCueSheet(tierName, { w, h, accentHue, descendants }),
        initialSparks: origin
            ? [{ x: origin.x, y: origin.y, hue: accentHue, count: tierName === 'large' ? 24 : tierName === 'medium' ? 18 : 14 }]
            : [],
    });
}

/**
 * Play a grand batch-clear fireworks festival where each cleared node launches its own firework.
 * @param {Array<{ title: string, colorIndex?: number, origin?: { x: number, y: number } | null, isTopLevel?: boolean }>} items
 * @param {{ undoKey?: string }} [opts]
 */
export function celebrateBatchClear(items, { undoKey = '⌘Z' } = {}) {
    if (!Array.isArray(items) || !items.length) return null;

    const total = items.length;
    const { root, canvas, countEl, ticker } = buildBatchOverlayDom({
        total,
        undoKey,
        initialTitle: items[0]?.title,
    });

    let displayed = 0;

    return runShow({
        root,
        canvas,
        duration: 4500,
        reducedDuration: 2800,
        fadeOut: 580,
        starCount: total >= 6 ? 96 : 64,
        flashAlpha: 0.42,
        buildCues: ({ w, h }) => buildBatchCueSheet(items, { w, h }),
        onBurst: (cue) => {
            if (cue.countValue && cue.countValue > displayed) {
                displayed = cue.countValue;
                countEl.textContent = String(displayed);
                countEl.classList.remove('fw-count-pop');
                void countEl.offsetWidth;
                countEl.classList.add('fw-count-pop');
            }
            if (cue.nodeTitle) {
                ticker.textContent = `✦ ${cue.nodeTitle}`;
            } else if (cue.isFinale) {
                ticker.textContent = `✦ 今日收工，辛苦了！共完成 ${total} 项`;
            }
        },
        onReducedStart: () => {
            countEl.textContent = String(total);
            ticker.textContent = total === 1
                ? `✦ ${items[0].title}`
                : `✦ 共清除 ${total} 项已完成任务`;
        },
    });
}
