import { effect } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { FxState } from '../../shared/fxTypes';
import { applyPreset, fxActivePreset, fxPresets, fxState, isFxNeutral, pushFx, resetFx, setFxDragging } from '../fx';
import { player } from '../player/player';
import { setPanel, setting } from '../state';
import { clamp } from '../util';
import type { ComponentChildren } from 'preact';
import { PanelHeader } from './common';
import { Button, cn, SegmentedControl, Switch } from './orbit';

const GAIN_MAX = 12;
const Q_RANGE: [number, number] = [0.3, 8];

interface Band {
    key: 'bass' | 'low' | 'mid' | 'high' | 'treble';
    name: string;
    type: BiquadFilterType;
    freqKey: 'bassFreq' | 'lowFreq' | 'midFreq' | 'highFreq' | 'trebleFreq';
    qKey?: 'lowQ' | 'midQ' | 'highQ';
    range: [number, number];
    freqDefault: number;
    qDefault?: number;
}

const BANDS: Band[] = [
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

const fmtHz = (hz: number) =>
    hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1).replace(/\.0$/, '')}k` : `${Math.round(hz)}`;
const fmtSt = (v: number) =>
    Math.abs(v) < 0.01 ? '0 st' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(Math.abs(v) % 1 ? 1 : 0)} st`;
const fmtDb = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(Math.abs(v) % 1 ? 1 : 0)}`;

function fill(value: number, min: number, max: number, bipolar: boolean) {
    const pos = ((value - min) / (max - min)) * 100;
    if (!bipolar) return { '--from': '0%', '--to': `${pos}%` };
    const zero = ((0 - min) / (max - min)) * 100;
    return { '--from': `${Math.min(zero, pos)}%`, '--to': `${Math.max(zero, pos)}%` };
}

function Slider({
    value,
    min,
    max,
    step,
    bipolar = false,
    vertical = false,
    onChange,
    onReset,
    label,
}: {
    value: number;
    min: number;
    max: number;
    step: number;
    bipolar?: boolean;
    vertical?: boolean;
    onChange: (v: number) => void;
    onReset?: () => void;
    label: string;
}) {
    return (
        <input
            type="range"
            class={cn('range', vertical && 'vertical h-28')}
            aria-label={label}
            min={min}
            max={max}
            step={step}
            value={value}
            style={fill(value, min, max, bipolar)}
            onInput={(e) => onChange(Number((e.target as HTMLInputElement).value))}
            onPointerDown={() => setFxDragging(true)}
            onPointerUp={() => setFxDragging(false)}
            onPointerCancel={() => setFxDragging(false)}
            onLostPointerCapture={() => setFxDragging(false)}
            onDblClick={onReset}
        />
    );
}

function Row({ label, children, value }: { label: string; children: ComponentChildren; value: string }) {
    return (
        <div class="grid grid-cols-[64px_minmax(0,1fr)_52px] items-center gap-x-3">
            <label class="text-xs text-gray-500 dark:text-polar-400">{label}</label>
            {children}
            <output class="text-right text-xs text-black tabular-nums dark:text-white">{value}</output>
        </div>
    );
}

/** One effect: a title with its value, and the controls in Polar's bordered box. */
function FxGroup({
    title,
    value,
    action,
    children,
}: {
    title: string;
    value?: string;
    action?: ComponentChildren;
    children: ComponentChildren;
}) {
    return (
        <section class="flex flex-col gap-y-3">
            <div class="flex min-h-8 items-center justify-between gap-x-3">
                <h3 class="text-sm text-black dark:text-white">{title}</h3>
                {value && <output class="text-sm text-gray-500 tabular-nums dark:text-polar-400">{value}</output>}
                {action}
            </div>
            <div class="flex flex-col gap-y-4 rounded-xl border border-gray-200 p-4 dark:border-polar-800">
                {children}
            </div>
        </section>
    );
}

/** A value you can scroll, drag vertically, or double-click to reset. */
function DragValue({
    text,
    title,
    onStep,
    onReset,
}: {
    text: string;
    title: string;
    onStep: (dir: number) => void;
    onReset: () => void;
}) {
    const start = useRef<{ y: number; acc: number } | null>(null);
    const end = () => {
        start.current = null;
        setFxDragging(false);
    };
    return (
        <div
            class="cursor-ns-resize rounded-md px-1.5 py-0.5 text-center text-[10px] text-gray-500 tabular-nums transition-colors select-none hover:bg-gray-100 hover:text-black dark:text-polar-400 dark:hover:bg-polar-800 dark:hover:text-white"
            title={title}
            onWheel={(e) => {
                e.preventDefault();
                onStep(e.deltaY < 0 ? 1 : -1);
            }}
            onDblClick={onReset}
            onPointerDown={(e) => {
                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                start.current = { y: e.clientY, acc: 0 };
                setFxDragging(true);
            }}
            onPointerMove={(e) => {
                const s = start.current;
                if (!s) return;
                s.acc += s.y - e.clientY;
                s.y = e.clientY;
                while (Math.abs(s.acc) >= 6) {
                    const dir = Math.sign(s.acc);
                    onStep(dir);
                    s.acc -= dir * 6;
                }
            }}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
        >
            {text}
        </div>
    );
}

// ---------------------------------------------------------------- scope

const F_MIN = 30;
const F_MAX = 16000;
const DB_RANGE = 15;

function Scope() {
    const canvas = useRef<HTMLCanvasElement>(null);
    const [hover, setHoverState] = useState<Band | null>(null);
    // the draw loop reads the ref, so hovering doesn't tear down and rebuild the scope
    const hoverRef = useRef<Band | null>(null);
    // draws a frame when something changed; set up by the effect below
    const redraw = useRef<() => void>(() => {});
    const setHover = (band: Band | null) => {
        hoverRef.current = band;
        setHoverState(band);
        redraw.current();
    };
    const drag = useRef<Band | null>(null);
    const showSpectrum = setting('fxSpectrum', true);

    useEffect(() => {
        const c = canvas.current;
        if (!c) return;
        const g = c.getContext('2d')!;
        const offline = new OfflineAudioContext(1, 128, player.graph?.ctx.sampleRate ?? 48000);
        const filters = BANDS.map((b) => {
            const f = offline.createBiquadFilter();
            f.type = b.type;
            return f;
        });
        const points = 160;
        const freqs = new Float32Array(points);
        for (let i = 0; i < points; i++) freqs[i] = F_MIN * Math.pow(F_MAX / F_MIN, i / (points - 1));
        const mag = new Float32Array(points);
        const phase = new Float32Array(points);
        const bars = new Float32Array(48);
        let data: Uint8Array<ArrayBuffer> | null = null;
        let raf = 0;
        let last = 0;
        // colours change with the theme only; the curve only when a band does
        let colors = { accent: '', text: '', grid: '', bg: '', bars: '' };
        const readColors = () => {
            const css = getComputedStyle(c);
            const v = (name: string) => css.getPropertyValue(name).trim();
            colors = {
                accent: v('--scope-curve'),
                text: v('--scope-dot'),
                grid: v('--scope-grid'),
                bg: v('--scope-bg'),
                bars: v('--scope-bars'),
            };
        };
        readColors();
        let curveKey = '';
        let curve = new Float32Array(points);
        const response = (s: FxState) => {
            const key = BANDS.map((b) => `${s[b.freqKey]}/${b.qKey ? s[b.qKey] : ''}/${s.enabled ? s[b.key] : 0}`).join(
                ',',
            );
            if (key === curveKey) return curve;
            curveKey = key;
            curve = new Float32Array(points);
            BANDS.forEach((band, i) => {
                const f = filters[i];
                f.frequency.value = s[band.freqKey];
                if (band.qKey) f.Q.value = s[band.qKey];
                f.gain.value = s.enabled ? s[band.key] : 0;
                f.getFrequencyResponse(freqs, mag, phase);
                for (let k = 0; k < points; k++) curve[k] += 20 * Math.log10(Math.max(mag[k], 1e-6));
            });
            return curve;
        };

        const x = (f: number, w: number) => (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * w;
        const y = (db: number, h: number) => h * 0.46 - (db / DB_RANGE) * h * 0.4;

        const draw = (now: number) => {
            raf = 0;
            // however fast the display refreshes, the scope needs no more than 60 frames a second
            if (now - last < 1000 / 60 - 2) {
                raf = requestAnimationFrame(draw);
                return;
            }
            last = now;
            const s = fxState.value;
            const dpr = devicePixelRatio;
            const w = c.clientWidth;
            const h = c.clientHeight;
            if (!w) return;
            if (c.width !== Math.round(w * dpr)) {
                c.width = Math.round(w * dpr);
                c.height = Math.round(h * dpr);
            }
            g.setTransform(dpr, 0, 0, dpr, 0, 0);
            g.clearRect(0, 0, w, h);
            const { accent, text, grid, bg } = colors;

            g.strokeStyle = grid;
            g.lineWidth = 1;
            for (const f of [100, 300, 1000, 3000, 10000]) {
                const gx = Math.round(x(f, w)) + 0.5;
                g.beginPath();
                g.moveTo(gx, 6);
                g.lineTo(gx, h - 16);
                g.stroke();
            }

            // live spectrum, read straight from the player's analyser
            const analyser = player.graph?.spectrum;
            const live = showSpectrum && analyser && player.playing.value;
            if (live) {
                if (!data || data.length !== analyser.frequencyBinCount)
                    data = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(data);
            }
            const nyquist = player.graph?.ctx.sampleRate ? player.graph.ctx.sampleRate / 2 : 24000;
            const bw = w / bars.length;
            g.fillStyle = colors.bars;
            for (let b = 0; b < bars.length; b++) {
                let peak = 0;
                if (live && data) {
                    const f0 = F_MIN * Math.pow(F_MAX / F_MIN, b / bars.length);
                    const f1 = F_MIN * Math.pow(F_MAX / F_MIN, (b + 1) / bars.length);
                    const i0 = Math.floor((f0 / nyquist) * data.length);
                    const i1 = Math.max(i0 + 1, Math.ceil((f1 / nyquist) * data.length));
                    for (let i = i0; i < i1 && i < data.length; i++) peak = Math.max(peak, data[i]);
                }
                const target = peak / 255;
                bars[b] += (target - bars[b]) * (target > bars[b] ? 0.5 : 0.12);
                const bh = Math.pow(bars[b], 2.4) * (h - 18) * 0.8;
                if (bh > 0.5) g.fillRect(b * bw + 1, h - 14 - bh, Math.max(1, bw - 2), bh);
            }

            // eq response
            const total = response(s);
            g.beginPath();
            for (let k = 0; k < points; k++) {
                const px = (k / (points - 1)) * w;
                const py = y(clamp(total[k], -DB_RANGE * 1.1, DB_RANGE * 1.1), h);
                if (k === 0) g.moveTo(px, py);
                else g.lineTo(px, py);
            }
            g.lineWidth = 2;
            g.strokeStyle = accent;
            g.stroke();

            for (const band of BANDS) {
                const hx = x(s[band.freqKey], w);
                const hy = y(s[band.key], h);
                const hot = band === hoverRef.current || band === drag.current;
                g.beginPath();
                g.arc(hx, hy, hot ? 6 : 4.5, 0, Math.PI * 2);
                g.fillStyle = hot ? accent : text;
                g.fill();
                g.lineWidth = 2;
                g.strokeStyle = bg;
                g.stroke();
                if (hot) {
                    const q = band.qKey ? `  Q ${s[band.qKey].toFixed(1)}` : '';
                    const label = `${band.name}  ${fmtHz(s[band.freqKey])} Hz  ${fmtDb(s[band.key])} dB${q}`;
                    g.font = '400 10px Inter, sans-serif';
                    const tw = g.measureText(label).width + 14;
                    const lx = clamp(hx - tw / 2, 4, w - tw - 4);
                    const ly = hy < 34 ? hy + 12 : hy - 30;
                    g.fillStyle = text;
                    g.beginPath();
                    g.roundRect(lx, ly, tw, 20, 10);
                    g.fill();
                    g.fillStyle = bg;
                    g.fillText(label, lx + 7, ly + 14);
                }
            }
            // keep drawing only while something moves: the live spectrum, or bars still falling
            if (live || bars.some((v) => v > 0.002)) raf = requestAnimationFrame(draw);
        };
        const request = () => {
            if (!raf) raf = requestAnimationFrame(draw);
        };
        redraw.current = request;
        // a change of settings, or playback starting, draws again
        const unwatch = effect(() => {
            void fxState.value;
            void player.playing.value;
            request();
        });
        const resized = new ResizeObserver(request);
        resized.observe(c);
        const themed = new MutationObserver(() => {
            readColors();
            request();
        });
        themed.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        return () => {
            cancelAnimationFrame(raf);
            unwatch();
            resized.disconnect();
            themed.disconnect();
            redraw.current = () => {};
        };
    }, [showSpectrum]);

    const endDrag = () => {
        drag.current = null;
        setFxDragging(false);
        redraw.current();
    };

    const pick = (e: PointerEvent | WheelEvent): Band | null => {
        const c = canvas.current!;
        const r = c.getBoundingClientRect();
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;
        const s = fxState.value;
        let best: Band | null = null;
        let bestD = 16;
        for (const band of BANDS) {
            const hx = (Math.log(s[band.freqKey] / F_MIN) / Math.log(F_MAX / F_MIN)) * r.width;
            const hy = r.height * 0.46 - (s[band.key] / DB_RANGE) * r.height * 0.4;
            const d = Math.hypot(hx - px, hy - py);
            if (d < bestD) {
                best = band;
                bestD = d;
            }
        }
        return best;
    };

    return (
        <div
            class="flex flex-col gap-y-1 rounded-xl border border-gray-200 p-2 pb-1.5 dark:border-polar-800"
            title="Drag a point to move a band, scroll on it to change its width, double-click to reset"
        >
            <canvas
                ref={canvas}
                class="block h-36 w-full"
                style={{ cursor: hover ? 'move' : 'default' }}
                onPointerMove={(e) => {
                    const ev = e as unknown as PointerEvent;
                    if (drag.current) {
                        const band = drag.current;
                        const r = canvas.current!.getBoundingClientRect();
                        const db = ((r.height * 0.46 - (ev.clientY - r.top)) / (r.height * 0.4)) * DB_RANGE;
                        const f = F_MIN * Math.pow(F_MAX / F_MIN, clamp(ev.clientX - r.left, 0, r.width) / r.width);
                        pushFx({
                            [band.key]: Math.round(clamp(db, -GAIN_MAX, GAIN_MAX) * 2) / 2,
                            [band.freqKey]: Math.round(clamp(f, band.range[0], band.range[1])),
                        } as Partial<FxState>);
                        return;
                    }
                    const band = pick(ev);
                    if (band !== hover) setHover(band);
                }}
                onPointerDown={(e) => {
                    const band = pick(e as unknown as PointerEvent);
                    if (!band) return;
                    drag.current = band;
                    setFxDragging(true);
                    (e.target as HTMLElement).setPointerCapture(e.pointerId);
                }}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={endDrag}
                onPointerLeave={() => !drag.current && setHover(null)}
                onDblClick={(e) => {
                    const band = pick(e as unknown as PointerEvent);
                    if (band) pushFx({ [band.key]: 0 } as Partial<FxState>);
                }}
                onWheel={(e) => {
                    const band = hover ?? pick(e as unknown as WheelEvent);
                    if (!band?.qKey) return;
                    e.preventDefault();
                    const cur = fxState.value[band.qKey];
                    const next = clamp(cur * Math.pow(1.15, e.deltaY < 0 ? 1 : -1), Q_RANGE[0], Q_RANGE[1]);
                    pushFx({ [band.qKey]: Math.round(next * 100) / 100 } as Partial<FxState>);
                }}
            />
            <div class="flex justify-between px-1 text-[9px] text-gray-400 tabular-nums dark:text-polar-600">
                <span>30</span>
                <span>100</span>
                <span>300</span>
                <span>1k</span>
                <span>3k</span>
                <span>10k</span>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------- panel

/**
 * What the output stage is doing about a boost that doesn't fit, in words. It gives back
 * part of the boost first (so only the boosted band is affected) and limits the whole
 * signal only for what is left.
 */
function holdingBack(s: FxState, r: { relief: number; limit: number }): string | null {
    const parts: string[] = [];
    const boost = Math.max(0, s.bass, s.low, s.mid, s.high, s.treble);
    if (s.enabled && boost > 0 && r.relief > 0.02) {
        // the stage keeps a share of what the boost adds; turn that into dB of boost
        const kept = 20 * Math.log10(1 + (1 - r.relief) * (Math.pow(10, boost / 20) - 1));
        const eased = Math.round(boost - kept);
        if (eased >= 1) parts.push(`boost eased ${eased} dB to fit`);
    }
    if (r.limit >= 1) parts.push(`limiting ${Math.round(r.limit)} dB`);
    return parts.length ? parts.join(', ') : null;
}

export function Effects() {
    const s = fxState.value;
    const active = fxActivePreset.value;
    const neutral = isFxNeutral(s);
    const set = (patch: Partial<FxState>) => pushFx(patch);
    const speedPick = [0.75, 0.8, 0.9, 1, 1.1, 1.25].find((v) => Math.abs(s.speed - v) < 0.001) ?? -1;
    const pitchPick = [-5, -3, -2, 0, 2, 3].find((v) => Math.abs(s.pitch - v) < 0.001) ?? 99;
    const held = holdingBack(s, player.reduction.value);

    return (
        <div class="flex flex-col gap-y-6 p-6">
            <PanelHeader title="Effects" onClose={() => setPanel('none')}>
                <Switch checked={s.enabled} onChange={(v) => set({ enabled: v })} label="Effects on or off" />
            </PanelHeader>
            <p class="-mt-4 flex items-center gap-x-2 text-sm text-gray-500 dark:text-polar-400">
                <span
                    class={cn(
                        'size-1.5 rounded-full',
                        !s.enabled ? 'bg-gray-300 dark:bg-polar-600' : neutral ? 'bg-yellow-500' : 'bg-emerald-500',
                    )}
                />
                {!s.enabled ? 'Off' : neutral ? 'On, nothing applied' : 'On'}
                {held && <span class="text-gray-400 dark:text-polar-500">· {held}</span>}
            </p>

            <div class={cn('flex flex-col gap-y-6 transition-opacity', !s.enabled && 'opacity-50')}>
                <Scope />

                <div class="flex flex-wrap gap-2">
                    {fxPresets.value.map((p) => (
                        <Button
                            key={p.id}
                            size="sm"
                            variant={active === p.id ? 'default' : 'secondary'}
                            onClick={() => applyPreset(p.id)}
                        >
                            {p.name}
                        </Button>
                    ))}
                </div>

                <FxGroup title="Speed" value={`${s.speed.toFixed(2)}×`}>
                    <Slider
                        label="Speed"
                        value={s.speed}
                        min={0.5}
                        max={1.5}
                        step={0.01}
                        onChange={(v) => set({ speed: v })}
                        onReset={() => set({ speed: 1 })}
                    />
                    <SegmentedControl<number>
                        size="sm"
                        class="grid w-full grid-cols-6 [&>button]:px-0"
                        value={speedPick}
                        onChange={(v) => set({ speed: v })}
                        options={[0.75, 0.8, 0.9, 1, 1.1, 1.25].map((v) => ({ value: v, label: v.toFixed(2) }))}
                    />
                    <div class="flex items-center justify-between gap-x-4">
                        <div class="flex flex-col gap-y-0.5">
                            <span class="text-sm text-black dark:text-white">Pitch follows speed</span>
                            <span class="text-xs text-gray-500 dark:text-polar-500">
                                Like a record: slower means lower.
                            </span>
                        </div>
                        <Switch
                            checked={s.pitchFollowsSpeed}
                            onChange={(v) => set({ pitchFollowsSpeed: v })}
                            label="Pitch follows speed"
                        />
                    </div>
                </FxGroup>

                <FxGroup title="Pitch" value={fmtSt(s.pitch)}>
                    <Slider
                        label="Pitch"
                        value={s.pitch}
                        min={-12}
                        max={12}
                        step={0.5}
                        bipolar
                        onChange={(v) => set({ pitch: v })}
                        onReset={() => set({ pitch: 0 })}
                    />
                    <SegmentedControl<number>
                        size="sm"
                        class="grid w-full grid-cols-6 [&>button]:px-0"
                        value={pitchPick}
                        onChange={(v) => set({ pitch: v })}
                        options={[-5, -3, -2, 0, 2, 3].map((v) => ({
                            value: v,
                            label: v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0',
                        }))}
                    />
                    <p class="text-xs text-gray-500 dark:text-polar-500">Changes the key without changing speed.</p>
                </FxGroup>

                <FxGroup title="Reverb">
                    <Row label="Mix" value={`${Math.round(s.reverbMix * 100)}%`}>
                        <Slider
                            label="Reverb mix"
                            value={Math.round(s.reverbMix * 100)}
                            min={0}
                            max={100}
                            step={1}
                            onChange={(v) => set({ reverbMix: v / 100 })}
                            onReset={() => set({ reverbMix: 0 })}
                        />
                    </Row>
                    <Row label="Size" value={`${s.reverbDecay.toFixed(1)} s`}>
                        <Slider
                            label="Reverb size"
                            value={s.reverbDecay}
                            min={0.4}
                            max={8}
                            step={0.1}
                            onChange={(v) => set({ reverbDecay: v })}
                            onReset={() => set({ reverbDecay: 2.8 })}
                        />
                    </Row>
                    <Row label="Pre-delay" value={`${Math.round(s.reverbPreDelay)} ms`}>
                        <Slider
                            label="Pre-delay"
                            value={s.reverbPreDelay}
                            min={0}
                            max={120}
                            step={1}
                            onChange={(v) => set({ reverbPreDelay: v })}
                            onReset={() => set({ reverbPreDelay: 20 })}
                        />
                    </Row>
                    <Row label="Tone" value={s.reverbTone < 0.34 ? 'Dark' : s.reverbTone < 0.67 ? 'Warm' : 'Bright'}>
                        <Slider
                            label="Reverb tone"
                            value={Math.round(s.reverbTone * 100)}
                            min={0}
                            max={100}
                            step={1}
                            onChange={(v) => set({ reverbTone: v / 100 })}
                            onReset={() => set({ reverbTone: 0.45 })}
                        />
                    </Row>
                </FxGroup>

                <FxGroup
                    title="Equalizer"
                    action={
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                                set({
                                    bass: 0,
                                    low: 0,
                                    mid: 0,
                                    high: 0,
                                    treble: 0,
                                    ...Object.fromEntries(BANDS.map((b) => [b.freqKey, b.freqDefault])),
                                    ...Object.fromEntries(
                                        BANDS.filter((b) => b.qKey).map((b) => [b.qKey!, b.qDefault!]),
                                    ),
                                })
                            }
                        >
                            Flatten
                        </Button>
                    }
                >
                    <div class="grid grid-cols-5 gap-x-1">
                        {BANDS.map((band) => {
                            const g = s[band.key];
                            return (
                                <div class="flex flex-col items-center gap-y-2" key={band.key}>
                                    <output
                                        class={cn(
                                            'text-[10px] tabular-nums',
                                            Math.abs(g) >= 0.05
                                                ? 'text-black dark:text-white'
                                                : 'text-gray-400 dark:text-polar-600',
                                        )}
                                    >
                                        {fmtDb(g)}
                                    </output>
                                    <Slider
                                        label={`${band.name} gain`}
                                        vertical
                                        bipolar
                                        value={g}
                                        min={-GAIN_MAX}
                                        max={GAIN_MAX}
                                        step={0.5}
                                        onChange={(v) => set({ [band.key]: v } as Partial<FxState>)}
                                        onReset={() => set({ [band.key]: 0 } as Partial<FxState>)}
                                    />
                                    <div class="text-xs text-black dark:text-white">{band.name}</div>
                                    <div class="flex flex-col items-center">
                                        <DragValue
                                            text={fmtHz(s[band.freqKey])}
                                            title="Frequency: scroll or drag, double-click to reset"
                                            onStep={(dir) =>
                                                set({
                                                    [band.freqKey]: Math.round(
                                                        clamp(
                                                            s[band.freqKey] * Math.pow(2, dir / 12),
                                                            band.range[0],
                                                            band.range[1],
                                                        ),
                                                    ),
                                                } as Partial<FxState>)
                                            }
                                            onReset={() =>
                                                set({ [band.freqKey]: band.freqDefault } as Partial<FxState>)
                                            }
                                        />
                                        {band.qKey ? (
                                            <DragValue
                                                text={`Q ${s[band.qKey].toFixed(1)}`}
                                                title="Width (Q): scroll or drag, double-click to reset"
                                                onStep={(dir) =>
                                                    set({
                                                        [band.qKey!]:
                                                            Math.round(
                                                                clamp(
                                                                    s[band.qKey!] * Math.pow(1.15, dir),
                                                                    Q_RANGE[0],
                                                                    Q_RANGE[1],
                                                                ) * 100,
                                                            ) / 100,
                                                    } as Partial<FxState>)
                                                }
                                                onReset={() =>
                                                    set({ [band.qKey!]: band.qDefault! } as Partial<FxState>)
                                                }
                                            />
                                        ) : (
                                            <div class="px-1.5 py-0.5 text-[10px] text-gray-400 dark:text-polar-600">
                                                shelf
                                            </div>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </FxGroup>

                <FxGroup title="Output">
                    <Row label="Volume" value={`${s.outputGain > 0 ? '+' : ''}${s.outputGain.toFixed(1)} dB`}>
                        <Slider
                            label="Output volume"
                            value={s.outputGain}
                            min={-12}
                            max={12}
                            step={0.5}
                            bipolar
                            onChange={(v) => set({ outputGain: v })}
                            onReset={() => set({ outputGain: 0 })}
                        />
                    </Row>
                </FxGroup>

                <Button variant="secondary" class="w-full" onClick={() => resetFx()}>
                    Reset all effects
                </Button>
            </div>
        </div>
    );
}
