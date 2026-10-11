'use strict';

const REPO_URL = 'https://github.com/lynchet/soundcloud-client';

// ------------------------------------------------------------------ helpers

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key === 'html') node.innerHTML = value;
            else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
            else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
            else if (key in node && typeof value !== 'string') node[key] = value;
            else node.setAttribute(key, value === true ? '' : value);
        }
    }
    for (const child of children.flat()) {
        if (child === null || child === undefined || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
}

function icon(name, cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    if (cls) svg.setAttribute('class', cls);
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function parseTime(text) {
    if (!text) return 0;
    const neg = text.trim().startsWith('-');
    const parts = text.replace('-', '').split(':').map(Number);
    let s = 0;
    for (const p of parts) s = s * 60 + (isNaN(p) ? 0 : p);
    return neg ? -s : s;
}

function fmtHz(hz) {
    return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : `${Math.round(hz)}`;
}

function upscaleArt(url) {
    return url ? url.replace(/-(t\d+x\d+|large|small|badge|tiny|mini|crop)\.(jpg|png|webp)/, '-t500x500.$2') : '';
}

function throttleFrame(fn) {
    let queued = false;
    let lastArgs;
    return (...args) => {
        lastArgs = args;
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
            queued = false;
            fn(...lastArgs);
        });
    };
}

// ------------------------------------------------------------------ state

const app = {
    settings: {},
    track: null,
    trackAt: 0,
    presence: { state: 'disconnected', user: null, lastError: null, activity: null },
    fx: { state: null, presets: [], activePreset: null, status: { route: 'none', playing: false } },
    nav: { canGoBack: false, canGoForward: false, loading: true, url: '' },
    settingsOpen: false,
    settingsSection: 'general',
    modalOpen: false,
    restartPending: false,
    info: null,
};

// ------------------------------------------------------------------ view placement

const viewport = $('#viewport');

const syncBounds = throttleFrame(() => {
    const r = viewport.getBoundingClientRect();
    shell.send('view:bounds', { x: r.left, y: r.top, width: r.width, height: r.height });
});
new ResizeObserver(syncBounds).observe(viewport);
window.addEventListener('resize', syncBounds);

function updateViewVisibility() {
    shell.send('view:visible', !app.settingsOpen && !app.modalOpen);
}

// keep bounds in sync for every frame of the sidebar / panel transitions
document.body.addEventListener('transitionrun', (e) => {
    if (e.target !== document.body) return;
    const start = performance.now();
    const tick = () => {
        syncBounds();
        if (performance.now() - start < 320) requestAnimationFrame(tick);
    };
    tick();
});

// ------------------------------------------------------------------ theme

function applyTheme() {
    document.documentElement.dataset.theme = app.settings.theme === 'light' ? 'light' : 'dark';
}

// ------------------------------------------------------------------ toasts

const toastHost = $('#toast-host');
function toast(message, kind = 'info', ms = 3200) {
    const node = h('div', { class: `toast ${kind}` }, h('span', { class: 'dot' }), message);
    toastHost.replaceChildren(node);
    $('#search-form').style.visibility = 'hidden';
    setTimeout(() => {
        node.classList.add('out');
        setTimeout(() => {
            node.remove();
            if (!toastHost.childElementCount) $('#search-form').style.visibility = '';
        }, 220);
    }, ms);
}

// ------------------------------------------------------------------ titlebar + nav

$('#nav-back').addEventListener('click', () => shell.send('nav:back'));
$('#nav-forward').addEventListener('click', () => shell.send('nav:forward'));
$('#nav-reload').addEventListener('click', () => shell.send(app.nav.loading ? 'nav:stop' : 'nav:reload'));

$('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#search-input');
    if (!input.value.trim()) return;
    closeSettings();
    shell.send('nav:search', input.value);
    input.blur();
});
$('#search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') e.currentTarget.blur();
});

$('#discord-chip').addEventListener('click', () => openSettings('discord'));
$('#fx-chip').addEventListener('click', () => toggleFx());
$('#nav-fx').addEventListener('click', () => toggleFx());
$('#nav-settings').addEventListener('click', () => (app.settingsOpen ? closeSettings() : openSettings()));

for (const item of $$('.nav-item[data-path]')) {
    item.addEventListener('click', () => {
        closeSettings();
        shell.send('nav:go', item.dataset.path);
    });
}

$('#collapse-btn').addEventListener('click', () => {
    const collapsed = !document.body.classList.contains('sidebar-collapsed');
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    shell.invoke('settings:set', 'sidebarCollapsed', collapsed);
});

function renderNav() {
    $('#nav-back').disabled = !app.nav.canGoBack;
    $('#nav-forward').disabled = !app.nav.canGoForward;
    const reload = $('#nav-reload');
    reload.classList.toggle('loading', app.nav.loading);
    reload.title = app.nav.loading ? 'Stop' : 'Reload (Ctrl+R)';
    document.body.classList.toggle('page-busy', app.nav.loading);

    let pathname = '';
    try {
        pathname = new URL(app.nav.url).pathname;
    } catch {
        /* about:blank */
    }
    for (const item of $$('.nav-item[data-match]')) {
        item.classList.toggle('active', !app.settingsOpen && new RegExp(item.dataset.match).test(pathname));
    }
    $('#nav-settings').classList.toggle('active', app.settingsOpen);
    $('#nav-fx').classList.toggle('active', document.body.classList.contains('fx-open'));
}

shell.on('nav:state', (state) => {
    app.nav = state;
    if (!state.loading) $('#viewport-loading').hidden = true;
    renderNav();
});

// ------------------------------------------------------------------ now playing

const np = {
    root: $('#now-playing'),
    img: $('#np-img'),
    title: $('#np-title'),
    artist: $('#np-artist'),
    progress: $('#np-progress'),
    play: $('#np-play'),
    like: $('#np-like'),
};
$('#np-prev').addEventListener('click', () => shell.send('player:prev'));
$('#np-next').addEventListener('click', () => shell.send('player:next'));
np.play.addEventListener('click', () => shell.send('player:toggle'));
np.like.addEventListener('click', () => shell.send('player:like'));
$('#np-art').addEventListener('click', () => {
    closeSettings();
    shell.send('player:open-current');
});

function renderTrack() {
    const t = app.track;
    const has = !!(t && t.title);
    np.root.dataset.empty = String(!has);
    np.title.textContent = has ? t.title : 'Not playing';
    np.artist.textContent = has ? t.author : '';
    const art = has ? upscaleArt(t.artwork) : '';
    if (art && np.img.getAttribute('src') !== art) np.img.src = art;
    np.play.replaceChildren(icon(t && t.isPlaying ? 'pause' : 'play'));
    np.like.classList.toggle('liked', !!(t && t.isLiked));
    np.like.title = t && t.isLiked ? 'Unlike' : 'Like';
    tickProgress();
}

function trackPosition() {
    const t = app.track;
    if (!t) return { elapsed: 0, total: 0 };
    let elapsed = Math.max(0, parseTime(t.elapsed));
    const rawTotal = parseTime(t.duration);
    const total = rawTotal < 0 ? elapsed + Math.abs(rawTotal) : rawTotal;
    if (t.isPlaying) elapsed += ((Date.now() - app.trackAt) / 1000) * effectiveRate();
    return { elapsed: Math.min(elapsed, total || elapsed), total };
}

function tickProgress() {
    const { elapsed, total } = trackPosition();
    np.progress.style.width = total > 0 ? `${(elapsed / total) * 100}%` : '0%';
}
setInterval(tickProgress, 1000);

shell.on('track:update', (track) => {
    app.track = track;
    app.trackAt = Date.now();
    renderTrack();
    if (app.settingsOpen && app.settingsSection === 'discord') renderDiscordPreview();
});

// ------------------------------------------------------------------ presence chip

function renderPresenceChip() {
    const chip = $('#discord-chip');
    const p = app.presence;
    chip.dataset.state = p.state;
    const labels = {
        connected: p.user ? p.user.username : 'Connected',
        connecting: 'Connecting…',
        disconnected: 'Offline',
        disabled: 'Off',
    };
    chip.querySelector('.label').textContent = labels[p.state] || 'Discord';
    chip.title =
        p.state === 'connected'
            ? 'Rich Presence is live'
            : p.lastError
              ? `Rich Presence: ${p.lastError}`
              : 'Discord Rich Presence';
}

shell.on('presence:status', (status) => {
    const was = app.presence.state;
    app.presence = status;
    renderPresenceChip();
    if (was !== 'connected' && status.state === 'connected' && status.user) {
        toast(`Rich Presence connected as ${status.user.username}`, 'success');
    }
    if (app.settingsOpen && app.settingsSection === 'discord') {
        renderDiscordStatus();
        renderDiscordPreview();
    }
});

// ------------------------------------------------------------------ audio effects panel

const GAIN_MAX = 24;
const Q_RANGE = [0.3, 8];
const FX_BANDS = [
    { key: 'bass', name: 'Bass', type: 'lowshelf', freqKey: 'bassFreq', range: [30, 250], freqDefault: 90 },
    {
        key: 'low',
        name: 'Low',
        type: 'peaking',
        freqKey: 'lowFreq',
        qKey: 'lowQ',
        range: [30, 800],
        freqDefault: 250,
        qDefault: 0.9,
    },
    {
        key: 'mid',
        name: 'Mid',
        type: 'peaking',
        freqKey: 'midFreq',
        qKey: 'midQ',
        range: [300, 5000],
        freqDefault: 1000,
        qDefault: 0.8,
    },
    {
        key: 'high',
        name: 'High',
        type: 'peaking',
        freqKey: 'highFreq',
        qKey: 'highQ',
        range: [1500, 14000],
        freqDefault: 4000,
        qDefault: 0.9,
    },
    {
        key: 'treble',
        name: 'Treble',
        type: 'highshelf',
        freqKey: 'trebleFreq',
        range: [3000, 16000],
        freqDefault: 9000,
    },
];

function fmtSt(v) {
    if (Math.abs(v) < 0.01) return '0 st';
    return `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(Math.abs(v) % 1 ? 1 : 0)} st`;
}

// A value pill you can scroll, drag vertically, or double-click to reset
function dragPill(cls, title, { get, set, step, reset }) {
    const pill = h('div', { class: cls, title });
    pill.addEventListener('wheel', (e) => {
        e.preventDefault();
        set(step(get(), e.deltaY < 0 ? 1 : -1));
    });
    pill.addEventListener('dblclick', reset);
    pill.addEventListener('pointerdown', (e) => {
        pill.setPointerCapture(e.pointerId);
        let lastY = e.clientY;
        let acc = 0;
        const move = (ev) => {
            acc += lastY - ev.clientY;
            lastY = ev.clientY;
            while (Math.abs(acc) >= 6) {
                const dir = Math.sign(acc);
                set(step(get(), dir));
                acc -= dir * 6;
            }
        };
        const up = () => {
            pill.removeEventListener('pointermove', move);
            pill.removeEventListener('pointerup', up);
        };
        pill.addEventListener('pointermove', move);
        pill.addEventListener('pointerup', up);
    });
    return pill;
}

const fxEls = {};
let fxDragging = false;

function fx() {
    return app.fx.state;
}

function effectiveRate() {
    const s = fx();
    return s && s.enabled ? s.speed : 1;
}

const pushFx = (() => {
    let pending = {};
    const flush = throttleFrame(() => {
        const patch = pending;
        pending = {};
        shell.invoke('fx:update', patch);
    });
    return (patch) => {
        Object.assign(pending, patch);
        Object.assign(app.fx.state, patch);
        flush();
        renderFx();
    };
})();

function setFill(input, bipolar) {
    const min = Number(input.min);
    const max = Number(input.max);
    const pos = ((Number(input.value) - min) / (max - min)) * 100;
    if (bipolar) {
        const zero = ((0 - min) / (max - min)) * 100;
        input.style.setProperty('--fill-from', `${Math.min(zero, pos)}%`);
        input.style.setProperty('--fill-to', `${Math.max(zero, pos)}%`);
    } else {
        input.style.setProperty('--fill-from', '0%');
        input.style.setProperty('--fill-to', `${pos}%`);
    }
}

function sliderRow({ key, label, min, max, step, format, bipolar, toUi = (v) => v, fromUi = (v) => v }) {
    const input = h('input', { type: 'range', class: 'slider', min, max, step });
    const out = h('output');
    input.addEventListener('input', () => pushFx({ [key]: fromUi(Number(input.value)) }));
    input.addEventListener('dblclick', () => {
        const defaults = { reverbMix: 0, reverbDecay: 2.8, reverbPreDelay: 20, reverbTone: 0.45, outputGain: 0 };
        if (key in defaults) pushFx({ [key]: defaults[key] });
    });
    fxEls[key] = {
        render(s) {
            if (document.activeElement !== input || !fxDragging) input.value = toUi(s[key]);
            setFill(input, bipolar);
            out.textContent = format(s[key]);
        },
    };
    return h('div', { class: 'slider-row' }, h('label', { text: label }), input, out);
}

function buildFxPanel() {
    // presets
    const presetHost = $('#fx-presets');
    presetHost.replaceChildren(
        ...app.fx.presets.map((p) =>
            h('button', {
                class: 'preset',
                'data-id': p.id,
                text: p.name,
                onclick: () => shell.invoke('fx:preset', p.id),
            }),
        ),
    );

    // speed
    const speed = $('#fx-speed');
    speed.addEventListener('input', () => pushFx({ speed: Number(speed.value) }));
    speed.addEventListener('dblclick', () => pushFx({ speed: 1 }));
    for (const btn of $$('#fx-speed-quick button')) {
        btn.addEventListener('click', () => pushFx({ speed: Number(btn.dataset.v) }));
    }
    $('#fx-pitch').addEventListener('change', (e) => pushFx({ pitchFollowsSpeed: e.target.checked }));
    const pitch = $('#fx-pitch-amount');
    pitch.addEventListener('input', () => pushFx({ pitch: Number(pitch.value) }));
    pitch.addEventListener('dblclick', () => pushFx({ pitch: 0 }));
    for (const btn of $$('#fx-pitch-quick button')) {
        btn.addEventListener('click', () => pushFx({ pitch: Number(btn.dataset.v) }));
    }
    $('#fx-enabled').addEventListener('change', (e) => pushFx({ enabled: e.target.checked }));

    // reverb
    $('#fx-reverb').replaceChildren(
        sliderRow({
            key: 'reverbMix',
            label: 'Mix',
            min: 0,
            max: 100,
            step: 1,
            toUi: (v) => Math.round(v * 100),
            fromUi: (v) => v / 100,
            format: (v) => `${Math.round(v * 100)}%`,
        }),
        sliderRow({
            key: 'reverbDecay',
            label: 'Size',
            min: 0.4,
            max: 8,
            step: 0.1,
            format: (v) => `${v.toFixed(1)} s`,
        }),
        sliderRow({
            key: 'reverbPreDelay',
            label: 'Pre-delay',
            min: 0,
            max: 120,
            step: 1,
            format: (v) => `${Math.round(v)} ms`,
        }),
        sliderRow({
            key: 'reverbTone',
            label: 'Tone',
            min: 0,
            max: 100,
            step: 1,
            toUi: (v) => Math.round(v * 100),
            fromUi: (v) => v / 100,
            format: (v) => (v < 0.34 ? 'Dark' : v < 0.67 ? 'Warm' : 'Bright'),
        }),
    );

    // eq faders
    $('#fx-eq').replaceChildren(
        ...FX_BANDS.map((band) => {
            const out = h('output');
            const input = h('input', { type: 'range', class: 'vslider', min: -GAIN_MAX, max: GAIN_MAX, step: 0.5 });
            input.addEventListener('input', () => pushFx({ [band.key]: Number(input.value) }));
            input.addEventListener('dblclick', () => pushFx({ [band.key]: 0 }));
            const freq = dragPill('pill-val', 'Frequency: scroll or drag, double-click to reset', {
                get: () => fx()[band.freqKey],
                set: (v) => pushFx({ [band.freqKey]: v }),
                step: (v, dir) => Math.round(clamp(v * Math.pow(2, dir / 12), band.range[0], band.range[1])),
                reset: () => pushFx({ [band.freqKey]: band.freqDefault }),
            });
            const q = band.qKey
                ? dragPill('pill-val', 'Width (Q): scroll or drag, double-click to reset', {
                      get: () => fx()[band.qKey],
                      set: (v) => pushFx({ [band.qKey]: v }),
                      step: (v, dir) => Math.round(clamp(v * Math.pow(1.15, dir), Q_RANGE[0], Q_RANGE[1]) * 100) / 100,
                      reset: () => pushFx({ [band.qKey]: band.qDefault }),
                  })
                : h('div', { class: 'pill-val ghost', text: 'shelf' });
            fxEls[band.key] = {
                render(s) {
                    input.value = s[band.key];
                    setFill(input, true);
                    const g = s[band.key];
                    out.textContent = `${g > 0 ? '+' : ''}${g.toFixed(Math.abs(g) % 1 ? 1 : 0)}`;
                    out.classList.toggle('pos', Math.abs(g) >= 0.05);
                    freq.textContent = fmtHz(s[band.freqKey]);
                    if (band.qKey) q.textContent = `Q ${s[band.qKey].toFixed(1)}`;
                },
            };
            return h('div', { class: 'eq-band' }, out, input, h('div', { class: 'name', text: band.name }), freq, q);
        }),
    );
    $('#fx-eq-reset').addEventListener('click', () =>
        pushFx({
            bass: 0,
            low: 0,
            mid: 0,
            high: 0,
            treble: 0,
            ...Object.fromEntries(FX_BANDS.map((b) => [b.freqKey, b.freqDefault])),
            ...Object.fromEntries(FX_BANDS.filter((b) => b.qKey).map((b) => [b.qKey, b.qDefault])),
        }),
    );

    // output
    $('#fx-output').replaceChildren(
        sliderRow({
            key: 'outputGain',
            label: 'Volume',
            min: -12,
            max: 12,
            step: 0.5,
            bipolar: true,
            format: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`,
        }),
    );

    $('#fx-reset').addEventListener('click', () => shell.invoke('fx:reset'));
    $('#fx-close').addEventListener('click', () => toggleFx(false));

    setupScope();
}

function isFxNeutral(s) {
    return (
        !s.enabled ||
        (s.speed === 1 &&
            Math.abs(s.pitch) < 0.01 &&
            s.reverbMix < 0.005 &&
            [s.bass, s.treble, s.low, s.mid, s.high, s.outputGain].every((g) => Math.abs(g) < 0.05))
    );
}

function renderFx() {
    const s = fx();
    if (!s) return;
    document.body.classList.toggle('fx-disabled', !s.enabled);
    $('#fx-enabled').checked = s.enabled;
    $('#fx-pitch').checked = s.pitchFollowsSpeed;

    const speed = $('#fx-speed');
    speed.value = s.speed;
    setFill(speed, false);
    $('#fx-speed-out').textContent = `${s.speed.toFixed(2)}×`;
    for (const btn of $$('#fx-speed-quick button')) {
        btn.classList.toggle('active', Math.abs(Number(btn.dataset.v) - s.speed) < 0.001);
    }
    const pitch = $('#fx-pitch-amount');
    pitch.value = s.pitch;
    setFill(pitch, true);
    $('#fx-pitch-out').textContent = fmtSt(s.pitch);
    for (const btn of $$('#fx-pitch-quick button')) {
        btn.classList.toggle('active', Math.abs(Number(btn.dataset.v) - s.pitch) < 0.001);
    }
    for (const el of Object.values(fxEls)) el.render(s);
    for (const btn of $$('#fx-presets .preset')) btn.classList.toggle('active', btn.dataset.id === app.fx.activePreset);

    // sidebar / titlebar indicators
    const active = !isFxNeutral(s);
    const badge = $('#fx-badge');
    badge.hidden = !active;
    badge.textContent = s.speed !== 1 ? `${s.speed.toFixed(2)}×` : Math.abs(s.pitch) >= 0.01 ? fmtSt(s.pitch) : 'On';
    $('#fx-chip').classList.toggle('on', active);
    $('#fx-chip .label').textContent = active
        ? app.fx.presets.find((p) => p.id === app.fx.activePreset)?.name || 'Custom'
        : 'Effects';

    renderFxStatus();
    scopeDirty = true;
}

function renderFxStatus() {
    const s = fx();
    const st = app.fx.status || {};
    const host = $('#fx-status');
    let kind = 'off';
    let text;
    if (!s.enabled) {
        text = 'Off';
    } else if (!st.playing && st.route === 'none' && !st.reason) {
        text = 'Not playing';
    } else if (st.reason) {
        kind = 'warn';
        text = st.reason;
    } else if (isFxNeutral(s)) {
        kind = 'live';
        text = 'On · nothing applied';
    } else {
        kind = 'live';
        text = 'On';
    }
    host.dataset.kind = kind;
    host.querySelector('.text').textContent = text;
}

function toggleFx(force) {
    const open = typeof force === 'boolean' ? force : !document.body.classList.contains('fx-open');
    document.body.classList.toggle('fx-open', open);
    $('#fx-panel').setAttribute('aria-hidden', String(!open));
    shell.send('fx:spectrum-enabled', open && app.settings.fxSpectrum !== false);
    shell.invoke('settings:set', 'fxPanelOpen', open);
    renderNav();
    if (open) startScope();
}

shell.on('fx:state', ({ state, activePreset }) => {
    if (fxDragging) {
        app.fx.activePreset = activePreset;
        return;
    }
    app.fx.state = state;
    app.fx.activePreset = activePreset;
    renderFx();
});
shell.on('fx:engine-status', (status) => {
    app.fx.status = status;
    renderFxStatus();
});

// ---- scope: spectrum + EQ response, with draggable band handles

const scope = { canvas: $('#fx-canvas'), ctx: null, bands: new Array(48).fill(0), target: null, running: false };
let scopeDirty = true;
let offline = null;
let curveFilters = null;
let hoverBand = null;
let dragBand = null;

const F_MIN = 30;
const F_MAX = 16000;
const DB_RANGE = 24;

function freqToX(f, w) {
    return (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * w;
}
function xToFreq(x, w) {
    return F_MIN * Math.pow(F_MAX / F_MIN, x / w);
}
function dbToY(db, hgt) {
    return hgt * 0.46 - (db / DB_RANGE) * hgt * 0.4;
}
function yToDb(y, hgt) {
    return ((hgt * 0.46 - y) / (hgt * 0.4)) * DB_RANGE;
}

function bandFreq(band, s) {
    return s[band.freqKey];
}

function computeCurve(points) {
    const s = fx();
    if (!offline) offline = new OfflineAudioContext(1, 128, 48000);
    if (!curveFilters) {
        curveFilters = FX_BANDS.map((b) => {
            const f = offline.createBiquadFilter();
            f.type = b.type;
            return f;
        });
    }
    const freqs = new Float32Array(points);
    for (let i = 0; i < points; i++) freqs[i] = F_MIN * Math.pow(F_MAX / F_MIN, i / (points - 1));
    const total = new Float32Array(points).fill(0);
    const mag = new Float32Array(points);
    const phase = new Float32Array(points);
    FX_BANDS.forEach((b, i) => {
        const f = curveFilters[i];
        f.frequency.value = bandFreq(b, s);
        if (b.qKey) f.Q.value = s[b.qKey];
        f.gain.value = s.enabled ? s[b.key] : 0;
        f.getFrequencyResponse(freqs, mag, phase);
        for (let k = 0; k < points; k++) total[k] += 20 * Math.log10(Math.max(mag[k], 1e-6));
    });
    // output gain is left out so the curve passes through the band handles
    return total;
}

function setupScope() {
    const c = scope.canvas;
    scope.ctx = c.getContext('2d');
    new ResizeObserver(() => {
        const r = c.getBoundingClientRect();
        c.width = Math.round(r.width * devicePixelRatio);
        c.height = Math.round(r.height * devicePixelRatio);
        scopeDirty = true;
    }).observe(c);

    const handlePos = (band, w, hgt) => ({
        x: freqToX(bandFreq(band, fx()), w),
        y: dbToY(fx()[band.key], hgt),
    });

    const pick = (e) => {
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        let best = null;
        let bestD = 16;
        for (const band of FX_BANDS) {
            const p = handlePos(band, r.width, r.height);
            const d = Math.hypot(p.x - x, p.y - y);
            if (d < bestD) {
                best = band;
                bestD = d;
            }
        }
        return best;
    };

    c.addEventListener('pointermove', (e) => {
        if (dragBand) {
            const r = c.getBoundingClientRect();
            const patch = {
                [dragBand.key]: Math.round(clamp(yToDb(e.clientY - r.top, r.height), -GAIN_MAX, GAIN_MAX) * 2) / 2,
            };
            const f = xToFreq(clamp(e.clientX - r.left, 0, r.width), r.width);
            patch[dragBand.freqKey] = Math.round(clamp(f, dragBand.range[0], dragBand.range[1]));
            pushFx(patch);
            return;
        }
        const band = pick(e);
        if (band !== hoverBand) {
            hoverBand = band;
            c.style.cursor = band ? 'move' : 'default';
            scopeDirty = true;
        }
    });
    c.addEventListener('pointerdown', (e) => {
        const band = pick(e);
        if (!band) return;
        dragBand = band;
        fxDragging = true;
        c.setPointerCapture(e.pointerId);
    });
    const end = () => {
        dragBand = null;
        fxDragging = false;
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => {
        if (!dragBand && hoverBand) {
            hoverBand = null;
            scopeDirty = true;
        }
    });
    c.addEventListener('dblclick', (e) => {
        const band = pick(e);
        if (band) pushFx({ [band.key]: 0 });
    });
    // scrolling over a peaking band's point changes its width
    c.addEventListener(
        'wheel',
        (e) => {
            const band = hoverBand || pick(e);
            if (!band || !band.qKey) return;
            e.preventDefault();
            const cur = fx()[band.qKey];
            const next = clamp(cur * Math.pow(1.15, e.deltaY < 0 ? 1 : -1), Q_RANGE[0], Q_RANGE[1]);
            pushFx({ [band.qKey]: Math.round(next * 100) / 100 });
        },
        { passive: false },
    );
}

shell.on('fx:spectrum', (bands) => {
    scope.target = Array.isArray(bands) ? bands : null;
});

function startScope() {
    if (scope.running) return;
    scope.running = true;
    const loop = () => {
        if (!document.body.classList.contains('fx-open')) {
            scope.running = false;
            return;
        }
        drawScope();
        requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
}

function drawScope() {
    const c = scope.canvas;
    const g = scope.ctx;
    if (!g || !fx() || !c.width) return;

    // ease bars toward the latest analyser frame, decay to silence without one
    let moving = false;
    for (let i = 0; i < scope.bands.length; i++) {
        const target = scope.target ? scope.target[i] || 0 : 0;
        const cur = scope.bands[i];
        const next = target > cur ? cur + (target - cur) * 0.55 : cur * 0.88 + target * 0.12;
        if (Math.abs(next - cur) > 0.3) moving = true;
        scope.bands[i] = next;
    }
    if (!moving && !scopeDirty) return;
    scopeDirty = false;

    const dpr = devicePixelRatio;
    const w = c.width / dpr;
    const hgt = c.height / dpr;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, hgt);
    const styles = getComputedStyle(document.documentElement);
    const accent = styles.getPropertyValue('--accent').trim() || '#ff5500';
    const faint = styles.getPropertyValue('--border').trim();
    const text = styles.getPropertyValue('--text').trim();
    const surface = styles.getPropertyValue('--bg').trim();
    const dark = document.documentElement.dataset.theme !== 'light';

    // grid
    g.strokeStyle = faint;
    g.lineWidth = 1;
    for (const f of [100, 300, 1000, 3000, 10000]) {
        const x = Math.round(freqToX(f, w)) + 0.5;
        g.beginPath();
        g.moveTo(x, 6);
        g.lineTo(x, hgt - 16);
        g.stroke();
    }
    g.setLineDash([3, 4]);
    g.beginPath();
    g.moveTo(0, Math.round(dbToY(0, hgt)) + 0.5);
    g.lineTo(w, Math.round(dbToY(0, hgt)) + 0.5);
    g.stroke();
    g.setLineDash([]);

    // spectrum
    const n = scope.bands.length;
    const bw = w / n;
    g.fillStyle = dark ? 'rgba(255,255,255,0.13)' : 'rgba(0,0,0,0.1)';
    for (let i = 0; i < n; i++) {
        const v = scope.bands[i] / 255;
        const bh = Math.pow(v, 2.4) * (hgt - 18) * 0.8;
        if (bh < 0.5) continue;
        g.beginPath();
        g.rect(i * bw + 1, hgt - 14 - bh, Math.max(1, bw - 2), bh);
        g.fill();
    }

    // eq curve
    const pts = 160;
    const curve = computeCurve(pts);
    g.beginPath();
    for (let i = 0; i < pts; i++) {
        const x = (i / (pts - 1)) * w;
        const y = dbToY(clamp(curve[i], -DB_RANGE * 1.1, DB_RANGE * 1.1), hgt);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
    }
    g.lineWidth = 1.75;
    g.strokeStyle = accent;
    g.stroke();

    // handles
    const s = fx();
    for (const band of FX_BANDS) {
        const x = freqToX(bandFreq(band, s), w);
        const y = dbToY(s[band.key], hgt);
        const hot = band === hoverBand || band === dragBand;
        g.beginPath();
        g.arc(x, y, hot ? 6 : 4.5, 0, Math.PI * 2);
        g.fillStyle = hot ? accent : text;
        g.fill();
        g.lineWidth = 2;
        g.strokeStyle = surface;
        g.stroke();
        if (hot) {
            const q = band.qKey ? `  Q ${s[band.qKey].toFixed(1)}` : '';
            const label = `${band.name}  ${fmtHz(bandFreq(band, s))} Hz  ${s[band.key] > 0 ? '+' : ''}${s[band.key].toFixed(1)} dB${q}`;
            g.font = '500 11px "Geist Mono", monospace';
            const tw = g.measureText(label).width + 12;
            const lx = clamp(x - tw / 2, 4, w - tw - 4);
            const ly = y < 34 ? y + 12 : y - 30;
            g.fillStyle = text;
            g.beginPath();
            g.roundRect(lx, ly, tw, 20, 4);
            g.fill();
            g.fillStyle = surface;
            g.fillText(label, lx + 6, ly + 14);
        }
    }
    g.fillStyle = text;
}

// ------------------------------------------------------------------ settings

const SECTIONS = [
    { id: 'general', title: 'General', icon: 'settings' },
    { id: 'discord', title: 'Discord', icon: 'discord' },
    { id: 'audio', title: 'Audio', icon: 'wave' },
    { id: 'content', title: 'SoundCloud', icon: 'shield' },
    { id: 'lastfm', title: 'Last.fm', icon: 'radio' },
    { id: 'webhooks', title: 'Webhooks', icon: 'webhook' },
    { id: 'proxy', title: 'Proxy', icon: 'globe' },
    { id: 'themes', title: 'Themes and plugins', icon: 'palette' },
    { id: 'accounts', title: 'Accounts', icon: 'user' },
    { id: 'shortcuts', title: 'Shortcuts', icon: 'keyboard' },
    { id: 'about', title: 'About', icon: 'info' },
];

function openSettings(section) {
    if (section) app.settingsSection = section;
    app.settingsOpen = true;
    document.body.classList.add('settings-open');
    $('#settings').hidden = false;
    updateViewVisibility();
    renderSettingsNav();
    renderSettingsPage();
    renderNav();
}

function closeSettings() {
    if (!app.settingsOpen) return;
    app.settingsOpen = false;
    document.body.classList.remove('settings-open');
    $('#settings').hidden = true;
    updateViewVisibility();
    renderNav();
}

$('#settings-close').addEventListener('click', closeSettings);
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && app.settingsOpen && !app.modalOpen) closeSettings();
});

function renderSettingsNav() {
    $('#settings-nav').replaceChildren(
        h('h1', { text: 'Settings' }),
        ...SECTIONS.map((s) =>
            h(
                'button',
                {
                    class: s.id === app.settingsSection ? 'active' : '',
                    onclick: () => {
                        app.settingsSection = s.id;
                        renderSettingsNav();
                        renderSettingsPage();
                    },
                },
                icon(s.icon),
                s.title,
            ),
        ),
    );
}

async function setSetting(key, value) {
    app.settings[key] = value;
    const res = await shell.invoke('settings:set', key, value);
    if (res && res.restartRequired && !app.restartPending) {
        app.restartPending = true;
        renderSettingsPage();
    }
    return res;
}

// ---- controls

function row(title, desc, control, opts = {}) {
    return h(
        'div',
        { class: `row${opts.disabled ? ' disabled' : ''}` },
        h(
            'div',
            { class: 'row-text' },
            h('div', { class: 'row-title', text: title }),
            desc ? h('div', { class: 'row-desc' }, desc) : null,
        ),
        control ? h('div', { class: 'control' }, control) : null,
    );
}

function switchCtl(key, onChange) {
    const input = h('input', { type: 'checkbox', checked: !!app.settings[key] });
    input.addEventListener('change', async () => {
        await setSetting(key, input.checked);
        if (onChange) onChange(input.checked);
    });
    return h('label', { class: 'switch' }, input, h('span'));
}

function segmentedCtl(key, options, onChange) {
    const wrap = h('div', { class: 'segmented' });
    const paint = () => {
        for (const b of wrap.children) b.classList.toggle('active', b.dataset.v === String(app.settings[key]));
    };
    for (const [value, label] of options) {
        wrap.append(
            h('button', {
                'data-v': String(value),
                text: label,
                onclick: async () => {
                    await setSetting(key, value);
                    paint();
                    if (onChange) onChange(value);
                },
            }),
        );
    }
    paint();
    return wrap;
}

function selectCtl(key, options, onChange) {
    const sel = h(
        'select',
        { class: 'field' },
        ...options.map(([value, label]) => h('option', { value, text: label })),
    );
    sel.value = app.settings[key];
    sel.addEventListener('change', async () => {
        await setSetting(key, sel.value);
        if (onChange) onChange(sel.value);
    });
    return sel;
}

function textCtl(key, { placeholder = '', secret = false, width } = {}) {
    const input = h('input', {
        class: 'field',
        type: secret ? 'password' : 'text',
        placeholder,
        spellcheck: false,
        value: app.settings[key] ?? '',
    });
    if (width) input.style.width = width;
    input.addEventListener('change', () => setSetting(key, input.value.trim()));
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') input.blur();
    });
    return input;
}

function rangeCtl(key, { min, max, step, format }) {
    const input = h('input', { type: 'range', class: 'slider', min, max, step, value: app.settings[key] });
    const out = h('output', { text: format(Number(app.settings[key])) });
    const paint = () => {
        setFill(input, false);
        out.textContent = format(Number(input.value));
    };
    input.addEventListener('input', paint);
    input.addEventListener('change', () => setSetting(key, Number(input.value)));
    requestAnimationFrame(paint);
    return h('div', { class: 'range-wrap' }, input, out);
}

function link(text, url) {
    return h('a', { text, onclick: () => shell.invoke('app:open-external', url) });
}

function group(title, ...rows) {
    return h('div', { class: 'group' }, title ? h('h3', { text: title }) : null, h('div', { class: 'card' }, ...rows));
}

function page(title, ...content) {
    const nodes = [];
    if (app.restartPending) {
        nodes.push(
            h(
                'div',
                { class: 'restart-bar' },
                h('span', { text: 'Restart to apply changes.' }),
                h('button', { class: 'btn primary', text: 'Restart', onclick: () => shell.send('app:restart') }),
            ),
        );
    }
    return h('div', { class: 'settings-page' }, ...nodes, title ? h('h2', { text: title }) : null, ...content);
}

function confirmModal(title, message, confirmLabel, danger) {
    return new Promise((resolve) => {
        app.modalOpen = true;
        const close = (result) => {
            app.modalOpen = false;
            backdrop.remove();
            updateViewVisibility();
            resolve(result);
        };
        const backdrop = h(
            'div',
            { class: 'modal-backdrop', onclick: (e) => e.target === backdrop && close(false) },
            h(
                'div',
                { class: 'modal' },
                h('h3', { text: title }),
                h('p', { text: message }),
                h(
                    'div',
                    { class: 'actions' },
                    h('button', { class: 'btn ghost', text: 'Cancel', onclick: () => close(false) }),
                    h('button', {
                        class: `btn ${danger ? 'danger' : 'primary'}`,
                        text: confirmLabel,
                        onclick: () => close(true),
                    }),
                ),
            ),
        );
        document.body.append(backdrop);
        updateViewVisibility();
    });
}

// ---- pages

const PAGES = {
    general() {
        return page(
            'General',
            group(
                'Appearance',
                row(
                    'Theme',
                    null,
                    segmentedCtl(
                        'theme',
                        [
                            ['dark', 'Dark'],
                            ['light', 'Light'],
                        ],
                        applyTheme,
                    ),
                ),
                row(
                    'Page zoom',
                    'Ctrl + and Ctrl − also work.',
                    rangeCtl('uiScale', { min: 0.5, max: 2, step: 0.05, format: (v) => `${Math.round(v * 100)}%` }),
                ),
            ),
            group(
                'Startup',
                row(
                    'Open on',
                    null,
                    selectCtl('startPage', [
                        ['/discover', 'Home'],
                        ['/feed', 'Feed'],
                        ['/you/library', 'Library'],
                        ['/you/likes', 'Likes'],
                        ['/you/history', 'History'],
                    ]),
                ),
            ),
            group(
                'Window',
                row(
                    'When I close the window',
                    null,
                    segmentedCtl('closeAction', [
                        ['ask', 'Ask'],
                        ['tray', 'Go to tray'],
                        ['quit', 'Quit'],
                    ]),
                ),
                row(
                    'Minimize to tray',
                    'The minimize button hides the window into the tray.',
                    switchCtl('minimizeToTray'),
                ),
                row('Install updates automatically', null, switchCtl('autoUpdaterEnabled')),
            ),
        );
    },

    discord() {
        const on = !!app.settings.discordRichPresence;
        const node = page(
            'Discord',
            h(
                'div',
                { class: 'group' },
                h('div', { class: 'card' }, h('div', { id: 'dc-status-host' }), h('div', { id: 'dc-preview-host' })),
            ),
            group(
                'Rich Presence',
                row(
                    'Show what I’m listening to',
                    'Needs the Discord desktop app running.',
                    switchCtl('discordRichPresence', rerender),
                ),
                row(
                    'Member list shows',
                    'The text after “Listening to”.',
                    segmentedCtl('statusDisplayType', [
                        [0, 'SoundCloud'],
                        [1, 'Artist'],
                        [2, 'Track'],
                    ]),
                    { disabled: !on },
                ),
                row(
                    'Show active effects',
                    'Adds a line like “Slowed + Reverb · 0.82×”.',
                    switchCtl('discordShowEffects'),
                    { disabled: !on },
                ),
                row('Keep it up while paused', null, switchCtl('displayWhenIdling'), { disabled: !on }),
                row('SoundCloud icon on the artwork', null, switchCtl('displaySCSmallIcon'), { disabled: !on }),
                row(
                    '“Listen on SoundCloud” button',
                    'Friends see it. Discord hides your own buttons from you.',
                    switchCtl('displayButtons'),
                    {
                        disabled: !on,
                    },
                ),
                row(
                    'Split “Artist - Title” uploads',
                    'For reposts that put the artist in the title.',
                    switchCtl('trackParserEnabled'),
                    {
                        disabled: !on,
                    },
                ),
            ),
            group(
                'Advanced',
                row(
                    'Application ID',
                    h(
                        'span',
                        null,
                        'Use your own app from the ',
                        link('developer portal', 'https://discord.com/developers/applications'),
                        '. Leave empty for the default.',
                    ),
                    textCtl('discordClientId', { placeholder: 'Default', width: '200px' }),
                    { disabled: !on },
                ),
            ),
        );
        requestAnimationFrame(() => {
            renderDiscordStatus();
            renderDiscordPreview();
        });
        return node;
    },

    audio() {
        return page(
            'Audio',
            group(
                null,
                row(
                    'Effects panel',
                    'Speed, reverb, EQ and presets. Ctrl+E toggles it.',
                    h(
                        'button',
                        {
                            class: 'btn',
                            onclick: () => {
                                closeSettings();
                                toggleFx(true);
                            },
                        },
                        'Open',
                    ),
                ),
                row('Remember effects', 'Restore them next time the app starts.', switchCtl('fxRemember')),
                row(
                    'Spectrum',
                    'Live frequency bars behind the EQ curve.',
                    switchCtl('fxSpectrum', (v) =>
                        shell.send('fx:spectrum-enabled', v && document.body.classList.contains('fx-open')),
                    ),
                ),
            ),
            group(
                'Good to know',
                row(
                    'Speed works on every track',
                    'It uses the player’s own playback rate, so Go+ streams are covered too.',
                ),
                row(
                    'Reverb and EQ need an unprotected stream',
                    'A few DRM tracks can only be slowed. The panel says when that happens.',
                ),
            ),
        );
    },

    content() {
        return page(
            'SoundCloud',
            group(
                null,
                row('Block ads', 'Ghostery filter lists. Applies immediately.', switchCtl('adBlocker')),
                row('Hide promoted banners', null, switchCtl('hidePromotions')),
                row('Hide “Events near you”', null, switchCtl('hideEventsNearYou')),
                row('Hide Artist Pro prompts', null, switchCtl('hideArtistUpsells')),
            ),
        );
    },

    lastfm() {
        const on = !!app.settings.lastFmEnabled;
        const connected = !!app.settings.lastFmConnected;
        return page(
            'Last.fm',
            group(
                null,
                row('Scrobble to Last.fm', null, switchCtl('lastFmEnabled', rerender)),
                row(
                    'API key',
                    h(
                        'span',
                        null,
                        'Make one at ',
                        link('last.fm/api/account/create', 'https://www.last.fm/api/account/create'),
                        '. No callback URL needed.',
                    ),
                    textCtl('lastFmApiKey', { placeholder: 'API key' }),
                    { disabled: !on },
                ),
                row('Shared secret', null, textCtl('lastFmSecret', { placeholder: 'Shared secret', secret: true }), {
                    disabled: !on,
                }),
                row(
                    'Account',
                    connected ? 'Connected.' : 'Not connected. The Last.fm login opens in the main view.',
                    connected
                        ? h('button', {
                              class: 'btn danger',
                              text: 'Disconnect',
                              onclick: async () => {
                                  await shell.invoke('lastfm:disconnect');
                                  app.settings.lastFmConnected = false;
                                  rerender();
                              },
                          })
                        : h('button', {
                              class: 'btn',
                              text: 'Connect',
                              onclick: async () => {
                                  const res = await shell.invoke('lastfm:connect');
                                  if (res && !res.ok) toast(res.error, 'error');
                                  else closeSettings();
                              },
                          }),
                    { disabled: !on },
                ),
            ),
        );
    },

    webhooks() {
        const on = !!app.settings.webhookEnabled;
        return page(
            'Webhooks',
            group(
                null,
                row(
                    'Send tracks to a webhook',
                    'Posts the track as JSON once playback passes the threshold.',
                    switchCtl('webhookEnabled', rerender),
                ),
                row('URL', 'Discord webhooks work.', textCtl('webhookUrl', { placeholder: 'https://' }), {
                    disabled: !on,
                }),
                row(
                    'Send after',
                    null,
                    rangeCtl('webhookTriggerPercentage', { min: 1, max: 100, step: 1, format: (v) => `${v}%` }),
                    { disabled: !on },
                ),
            ),
        );
    },

    proxy() {
        const on = !!app.settings.proxyEnabled;
        return page(
            'Proxy',
            group(
                null,
                row(
                    'Use an HTTP proxy',
                    'Only SoundCloud traffic goes through it.',
                    switchCtl('proxyEnabled', rerender),
                ),
                row('Host', null, textCtl('proxyHost', { placeholder: '127.0.0.1' }), { disabled: !on }),
                row('Port', null, textCtl('proxyPort', { placeholder: '8080', width: '110px' }), { disabled: !on }),
                row('Username', null, textCtl('proxyUser', { placeholder: 'Optional' }), { disabled: !on }),
                row('Password', null, textCtl('proxyPassword', { placeholder: 'Optional', secret: true }), {
                    disabled: !on,
                }),
            ),
        );
    },

    themes() {
        const themeCard = h('div', { class: 'card' }, h('div', { class: 'empty', text: 'Loading…' }));
        const pluginCard = h('div', { class: 'card' }, h('div', { class: 'empty', text: 'Loading…' }));

        const loadThemes = async (refresh) => {
            const list = refresh
                ? { themes: await shell.invoke('themes:refresh'), current: app.settings.customTheme }
                : await shell.invoke('themes:list');
            const options = [['none', 'None'], ...list.themes.map((t) => [t.name, t.metadata?.name || t.name])];
            themeCard.replaceChildren(
                row('Theme', 'CSS applied inside SoundCloud. Edits reload live.', selectCtl('customTheme', options)),
                row(
                    'Themes folder',
                    null,
                    h(
                        'div',
                        { class: 'control' },
                        h('button', { class: 'btn ghost', onclick: () => loadThemes(true) }, 'Rescan'),
                        h(
                            'button',
                            { class: 'btn', onclick: () => shell.invoke('app:open-folder', 'themes') },
                            icon('folder'),
                            'Open',
                        ),
                    ),
                ),
            );
        };

        const loadPlugins = async (refresh) => {
            const plugins = await shell.invoke(refresh ? 'plugins:refresh' : 'plugins:list');
            const items = plugins.length
                ? plugins.map((p) => {
                      const input = h('input', { type: 'checkbox', checked: p.enabled });
                      input.addEventListener('change', () => shell.invoke('plugins:set-enabled', p.id, input.checked));
                      const meta = p.metadata || {};
                      return h(
                          'div',
                          { class: 'list-item' },
                          h(
                              'div',
                              { class: 'grow' },
                              h(
                                  'div',
                                  { class: 'row-title' },
                                  meta.name || p.id,
                                  meta.version
                                      ? h('span', { class: 'tag', style: { marginLeft: '8px' }, text: meta.version })
                                      : null,
                              ),
                              h('div', {
                                  class: 'row-desc',
                                  text:
                                      [meta.description, meta.author && `by ${meta.author}`]
                                          .filter(Boolean)
                                          .join(' · ') || p.id,
                              }),
                          ),
                          meta.homepage && /^https:\/\//.test(meta.homepage)
                              ? h(
                                    'button',
                                    {
                                        class: 'icon-btn',
                                        title: 'Homepage',
                                        onclick: () => shell.invoke('app:open-external', meta.homepage),
                                    },
                                    icon('external'),
                                )
                              : null,
                          h('label', { class: 'switch' }, input, h('span')),
                      );
                  })
                : [h('div', { class: 'empty', text: 'No plugins yet.' })];
            pluginCard.replaceChildren(
                ...items,
                row(
                    'Plugins folder',
                    'Plugins run inside the SoundCloud page. Only add ones you trust.',
                    h(
                        'div',
                        { class: 'control' },
                        h('button', { class: 'btn ghost', onclick: () => loadPlugins(true) }, 'Rescan'),
                        h(
                            'button',
                            { class: 'btn', onclick: () => shell.invoke('app:open-folder', 'plugins') },
                            icon('folder'),
                            'Open',
                        ),
                    ),
                ),
            );
        };

        loadThemes(false);
        loadPlugins(false);
        return page(
            'Themes and plugins',
            h('div', { class: 'group' }, h('h3', { text: 'Theme' }), themeCard),
            h('div', { class: 'group' }, h('h3', { text: 'Plugins' }), pluginCard),
        );
    },

    accounts() {
        const card = h('div', { class: 'card' });
        shell.invoke('accounts:get').then(({ accounts, currentAccountId }) => {
            card.replaceChildren(
                ...accounts.map((a) =>
                    h(
                        'div',
                        { class: 'list-item' },
                        h('div', { class: 'avatar', text: (a.name || '?').slice(0, 1).toUpperCase() }),
                        h(
                            'div',
                            { class: 'grow' },
                            h('div', { class: 'row-title', text: a.name }),
                            h('div', {
                                class: 'row-desc',
                                text: a.id === 'default' ? 'Main profile' : 'Separate login',
                            }),
                        ),
                        a.id === currentAccountId
                            ? h('span', { class: 'tag on', text: 'Current' })
                            : h('button', {
                                  class: 'btn',
                                  text: 'Switch',
                                  onclick: async () => {
                                      if (
                                          await confirmModal(
                                              'Switch account?',
                                              `The app restarts as ${a.name}.`,
                                              'Restart',
                                          )
                                      )
                                          shell.send('accounts:switch', a.id);
                                  },
                              }),
                    ),
                ),
                h(
                    'div',
                    { class: 'list-item' },
                    h('div', { class: 'grow' }),
                    h(
                        'button',
                        {
                            class: 'btn ghost danger',
                            onclick: async () => {
                                if (
                                    await confirmModal(
                                        'Log out?',
                                        'This clears the current account’s SoundCloud login on this PC.',
                                        'Log out',
                                        true,
                                    )
                                )
                                    shell.send('accounts:logout');
                            },
                        },
                        'Log out',
                    ),
                    h(
                        'button',
                        {
                            class: 'btn',
                            onclick: async () => {
                                if (
                                    await confirmModal(
                                        'Add an account?',
                                        'The app restarts with a fresh login.',
                                        'Restart',
                                    )
                                )
                                    shell.send('accounts:add');
                            },
                        },
                        icon('plus'),
                        'Add account',
                    ),
                ),
            );
        });
        return page('Accounts', h('div', { class: 'group' }, card));
    },

    shortcuts() {
        const pretty = (acc) =>
            acc
                .replace('CommandOrControl', 'Ctrl')
                .replace('ArrowLeft', '←')
                .replace('ArrowRight', '→')
                .split('+')
                .map((k) => h('kbd', { text: k }));
        const rows = (app.info?.shortcuts || []).map((s) =>
            h('tr', null, h('td', { text: s.description }), h('td', null, ...pretty(s.accelerator))),
        );
        return page(
            'Shortcuts',
            h('div', { class: 'card' }, h('table', { class: 'kbd-table' }, h('tbody', null, ...rows))),
        );
    },

    about() {
        const i = app.info || {};
        return page(
            'About',
            h(
                'div',
                { class: 'group' },
                h(
                    'div',
                    { class: 'card' },
                    h(
                        'div',
                        { class: 'about-hero' },
                        icon('logo'),
                        h(
                            'div',
                            null,
                            h('h3', { text: 'SoundCloud Client' }),
                            h('p', {
                                text: `v${i.version || '?'} · Electron ${i.electron || '?'} · Chromium ${i.chrome || '?'}`,
                            }),
                        ),
                    ),
                    row(
                        'Source',
                        null,
                        h(
                            'button',
                            { class: 'btn', onclick: () => shell.invoke('app:open-external', REPO_URL) },
                            icon('external'),
                            'GitHub',
                        ),
                    ),
                ),
            ),
        );
    },
};

function rerender() {
    renderSettingsPage();
}

function renderSettingsPage() {
    const body = $('#settings-body');
    const scroll = body.dataset.section === app.settingsSection ? body.scrollTop : 0;
    body.dataset.section = app.settingsSection;
    const builder = PAGES[app.settingsSection] || PAGES.general;
    body.replaceChildren(builder());
    body.scrollTop = scroll;
}

// ---- discord live bits

function renderDiscordStatus() {
    const host = $('#dc-status-host');
    if (!host) return;
    const p = app.presence;
    const headline = {
        connected: p.user ? p.user.username : 'Connected',
        connecting: 'Connecting…',
        disconnected: 'Not connected',
        disabled: 'Off',
    }[p.state];
    const sub =
        p.state === 'connected'
            ? 'Rich Presence is live.'
            : p.state === 'disabled'
              ? 'Turn it on below.'
              : p.lastError || 'Retrying in the background.';
    const avatar = h('div', { class: 'dc-avatar' });
    if (p.user && p.user.avatarUrl) avatar.style.backgroundImage = `url("${p.user.avatarUrl}")`;
    else avatar.append(icon('discord'));
    host.replaceChildren(
        h(
            'div',
            { class: 'dc-status', 'data-state': p.state },
            avatar,
            h(
                'div',
                { style: { flex: 1, minWidth: 0 } },
                h('div', { class: 'row-title', text: headline }),
                h('div', { class: 'row-desc', text: sub }),
            ),
            p.state !== 'disabled'
                ? h('button', { class: 'btn ghost', onclick: () => shell.send('presence:reconnect') }, 'Reconnect')
                : null,
        ),
    );
}

// Discord pads both sides to mm:ss
const dcTime = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const hh = Math.floor(sec / 3600);
    const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
};

let dcTimer = null;
function renderDiscordPreview() {
    const host = $('#dc-preview-host');
    if (!host) {
        clearInterval(dcTimer);
        dcTimer = null;
        return;
    }
    const a = app.presence.activity;
    const card = h('div', { class: 'dc-preview' }, h('div', { class: 'dc-head', text: 'Listening to SoundCloud' }));
    if (!a) {
        card.append(
            h('div', {
                class: 'dc-empty',
                text: app.settings.discordRichPresence ? 'Nothing showing. Play a track.' : 'Rich Presence is off.',
            }),
        );
        host.replaceChildren(card);
        return;
    }
    const art = h('div', { class: 'dc-art' });
    if (a.largeImage) art.style.backgroundImage = `url("${a.largeImage}")`;
    if (a.smallImage) art.append(h('div', { class: 'badge' }, icon(a.paused ? 'pause' : 'logo')));
    const text = h(
        'div',
        { class: 'dc-text' },
        h('div', { class: 'l1', text: a.details }),
        h('div', { class: 'l2', text: a.state }),
        a.effects ? h('div', { class: 'l3', text: a.effects }) : null,
    );
    card.append(h('div', { class: 'dc-body' }, art, text));

    clearInterval(dcTimer);
    if (a.startTimestamp && a.endTimestamp) {
        const fill = h('div', { class: 'fill' });
        const left = h('span');
        const right = h('span', { text: dcTime((a.endTimestamp - a.startTimestamp) / 1000) });
        const paint = () => {
            const total = a.endTimestamp - a.startTimestamp;
            const done = clamp(Date.now() - a.startTimestamp, 0, total);
            fill.style.width = `${(done / total) * 100}%`;
            left.textContent = dcTime(done / 1000);
        };
        paint();
        text.append(h('div', { class: 'dc-bar' }, left, h('div', { class: 'track' }, fill), right));
        dcTimer = setInterval(() => (document.contains(fill) ? paint() : clearInterval(dcTimer)), 1000);
    }
    if (a.buttons && a.buttons.length) {
        card.append(h('div', { class: 'dc-buttons' }, ...a.buttons.map((b) => h('div', { text: b }))));
    }
    host.replaceChildren(card);
}

// ---- first close: tray or quit

function closePrompt() {
    if (document.querySelector('.modal-backdrop[data-kind="close"]')) return;
    app.modalOpen = true;
    const remember = h('input', { type: 'checkbox', checked: true });
    const finish = (action) => {
        app.modalOpen = false;
        backdrop.remove();
        updateViewVisibility();
        if (action) shell.invoke('app:close-choice', { action, remember: remember.checked });
    };
    const choice = (action, iconName, title, desc) =>
        h(
            'button',
            { class: 'choice', onclick: () => finish(action) },
            icon(iconName),
            h('span', null, h('strong', { text: title }), h('small', { text: desc })),
        );
    const backdrop = h(
        'div',
        { class: 'modal-backdrop', 'data-kind': 'close', onclick: (e) => e.target === backdrop && finish(null) },
        h(
            'div',
            { class: 'modal' },
            h('h3', { text: 'Close SoundCloud Client?' }),
            h('p', { text: 'Keep it in the tray so your music and Discord status keep going, or quit completely.' }),
            h(
                'div',
                { class: 'choices' },
                choice(
                    'tray',
                    'panel',
                    'Keep running in the tray',
                    'Music keeps playing. Click the tray icon to come back.',
                ),
                choice('quit', 'logout', 'Quit', 'Stops playback and closes the app.'),
            ),
            h(
                'div',
                { class: 'actions' },
                h(
                    'label',
                    { class: 'remember', style: { marginRight: 'auto' } },
                    h('span', { class: 'switch' }, remember, h('span')),
                    'Don’t ask again',
                ),
                h('button', { class: 'btn ghost', text: 'Cancel', onclick: () => finish(null) }),
            ),
        ),
    );
    document.body.append(backdrop);
    updateViewVisibility();
}

document.addEventListener('keydown', (e) => {
    const prompt = document.querySelector('.modal-backdrop[data-kind="close"]');
    if (e.key === 'Escape' && prompt) prompt.querySelector('.btn.ghost').click();
});

// ------------------------------------------------------------------ main-process events

shell.on('settings:changed', ({ key, value }) => {
    app.settings[key] = value;
    if (key === 'theme') applyTheme();
});
shell.on('toast', ({ message, kind }) => toast(message, kind));
shell.on('ui:open-settings', (section) => openSettings(typeof section === 'string' ? section : undefined));
shell.on('ui:toggle-settings', () => (app.settingsOpen ? closeSettings() : openSettings()));
shell.on('ui:open-fx', () => toggleFx(true));
shell.on('ui:close-prompt', closePrompt);
shell.on('ui:toggle-fx', () => toggleFx());
shell.on('ui:focus-search', () => {
    const input = $('#search-input');
    input.focus();
    input.select();
});
shell.on('accounts:updated', () => {
    if (app.settingsOpen && app.settingsSection === 'accounts') renderSettingsPage();
});

// ------------------------------------------------------------------ boot

(async function boot() {
    const [settings, presence, fxInfo, track, info, nav] = await Promise.all([
        shell.invoke('settings:get-all'),
        shell.invoke('presence:status'),
        shell.invoke('fx:get'),
        shell.invoke('track:current'),
        shell.invoke('app:info'),
        shell.invoke('nav:get'),
    ]);
    app.nav = nav;
    if (!nav.loading) $('#viewport-loading').hidden = true;
    app.settings = settings;
    app.presence = presence;
    app.fx = fxInfo;
    app.info = info;
    app.track = track;
    app.trackAt = Date.now();

    applyTheme();
    document.body.classList.toggle('sidebar-collapsed', !!settings.sidebarCollapsed);
    buildFxPanel();
    renderFx();
    renderTrack();
    renderPresenceChip();
    renderNav();
    if (settings.fxPanelOpen) toggleFx(true);

    // first layout pass, then reveal the SoundCloud view
    requestAnimationFrame(() => {
        syncBounds();
        updateViewVisibility();
    });
})();
