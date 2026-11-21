import { useEffect, useRef } from 'preact/hooks';
import { player } from '../player/player';
import { setting } from '../state';
import { artPalette, trackArt } from '../util';

const DEFAULT_COLORS: [string, string, string] = ['#ff5500', '#ff2d6f', '#7a5cff'];

/**
 * A soft bowl of light along the bottom of the window. It rests low when nothing is
 * playing, rises a little when music starts, and only breathes with it after that: bass
 * pulses the first color, mids widen the second, and the two trade places slowly so the
 * light keeps shifting.
 * Only transform/opacity change per frame, so it stays on the compositor, and the loop
 * goes quiet once it has settled.
 */
export function Glow() {
    const root = useRef<HTMLDivElement>(null);
    const track = player.current.value;
    const enabled = setting('glow', true);

    useEffect(() => {
        const el = root.current;
        if (!el) return;
        const url = trackArt(track, 't120x120');
        let alive = true;
        const apply = (colors: [string, string, string]) =>
            colors.forEach((c, i) => el.style.setProperty(`--glow-${i + 1}`, c));
        if (!url) apply(DEFAULT_COLORS);
        else
            artPalette(url).then((p) => {
                if (alive) apply((p && glowColors(p)) || DEFAULT_COLORS);
            });
        return () => {
            alive = false;
        };
    }, [track?.id]);

    useEffect(() => {
        const el = root.current;
        if (!el || !enabled) return;
        const [a, b] = Array.from(el.children) as HTMLElement[];
        const bands = [new Band(0, 2), new Band(2, 12), new Band(12, 48)]; // fft 256 at 48 kHz: ~187 Hz per bin
        let raf = 0;
        let data: Uint8Array<ArrayBuffer> | null = null;
        let lift = 0;
        let phase = Math.random() * Math.PI * 2;
        let last = performance.now();
        let settled = false;
        const frame = (now: number) => {
            raf = requestAnimationFrame(frame);
            const dt = Math.min(0.1, (now - last) / 1000);
            last = now;
            const analyser = player.graph?.glow;
            const playing = player.playing.value && !document.hidden;
            if (!playing && settled) return;
            if (analyser && playing) {
                if (!data || data.length !== analyser.frequencyBinCount)
                    data = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(data);
            }
            for (const band of bands) band.update(playing ? data : null, dt);
            // no reduced-motion damping here: it's a slow ambient pulse, and Settings can turn it off
            const [bass, mid, high] = bands.map((x) => x.level);
            // rises in ~1s on play, sinks a little slower on pause
            lift += ((playing ? 1 : 0) - lift) * ease(playing ? 0.045 : 0.03, dt);
            // the two colors trade places every ~10s, and mids tip the balance
            phase += dt * (0.3 + mid * 0.4) * lift;
            const swing = 0.5 + 0.5 * Math.sin(phase);
            const wa = 0.45 + 0.55 * swing;
            const wb = 0.45 + 0.55 * (1 - swing);
            // the low point of the curve wanders a little side to side
            const sway = Math.sin(phase * 0.7) * 3 * lift;

            // music only nudges it: bass breathes the first layer, mids widen and lift the second
            a.style.opacity = ((0.42 + lift * 0.14 + bass * 0.38) * wa).toFixed(3);
            a.style.transform = `scaleY(${(0.46 + lift * 0.1 + bass * 0.22).toFixed(3)})`;
            b.style.opacity = ((0.38 + lift * 0.14 + mid * 0.3 + high * 0.15) * wb).toFixed(3);
            b.style.transform = `translateX(${sway.toFixed(2)}%) scale(${(1 + mid * 0.06).toFixed(3)}, ${(0.44 + lift * 0.1 + mid * 0.18).toFixed(3)})`;

            settled = !playing && lift < 0.002 && bands.every((x) => x.level < 0.002);
        };
        raf = requestAnimationFrame(frame);
        return () => cancelAnimationFrame(raf);
    }, [enabled]);

    if (!enabled) return null;
    return (
        <div class="glow" ref={root} aria-hidden="true">
            <div class="glow-a" />
            <div class="glow-b" />
        </div>
    );
}

/**
 * One frequency band with automatic gain: it tracks the band's recent floor and peak,
 * so kicks register the same on a quiet lo-fi track as on a brickwalled one.
 */
class Band {
    level = 0;
    private floor = 1;
    private peak = 0;

    constructor(
        private readonly from: number,
        private readonly to: number,
    ) {}

    update(data: Uint8Array | null, dt: number): void {
        let target = 0;
        if (data) {
            let sum = 0;
            for (let i = this.from; i < this.to; i++) sum += data[i];
            const v = sum / (this.to - this.from) / 255;
            // floor and peak close in on each other proportionally, so the range re-fits
            // within a couple of seconds no matter where it started (silence, a drop, a new track)
            const range = this.peak - this.floor;
            this.peak = Math.max(v, this.peak - range * 0.35 * dt);
            this.floor = Math.min(v, this.floor + range * 0.5 * dt);
            const span = Math.max(0.08, this.peak - this.floor);
            target = Math.min(1, Math.max(0, (v - this.floor) / span));
            // keep some body when the band is loud but steady
            target = target * 0.85 + Math.min(1, v * 1.2) * 0.15;
        }
        // fast attack, slow release reads as breathing rather than flicker
        this.level += (target - this.level) * ease(target > this.level ? 0.45 : 0.11, dt);
    }
}

/** A per-frame smoothing factor tuned at 60 fps, corrected for the actual frame time. */
function ease(k: number, dt: number): number {
    return 1 - Math.pow(1 - k, dt * 60);
}

/** Artwork colors pushed into a range that glows on black: saturated, mid-bright, never muddy. */
function glowColors([c1, c2]: [string, string]): [string, string, string] | null {
    const h1 = toHsl(c1);
    const h2 = toHsl(c2) ?? h1;
    // near-grey artwork has no real hue to borrow; forcing one gives mud
    if (!h1 || !h2 || Math.max(h1[1], h2[1]) < 0.22) return null;
    const first = h1[1] >= h2[1] ? h1 : h2;
    let second = first === h1 ? h2 : h1;
    // same hue twice reads as one flat color; rotate the second for some movement
    if (second[1] < 0.22 || Math.abs(hueDistance(first[0], second[0])) < 28)
        second = [(first[0] + 40) % 360, first[1], first[2]];
    const third: [number, number, number] = [(first[0] + 320) % 360, first[1], first[2]];
    return [vivid(first), vivid(second), vivid(third)];
}

function vivid([h, s, l]: [number, number, number]): string {
    // yellows and yellow-greens go olive at mid lightness; push them brighter and purer
    const yellow = h >= 38 && h <= 85;
    const sat = Math.min(1, Math.max(yellow ? 0.92 : 0.72, s * 1.5 + 0.2));
    const light = yellow ? 0.6 : Math.min(0.62, Math.max(0.54, l));
    return `hsl(${Math.round(h)} ${Math.round(sat * 100)}% ${Math.round(light * 100)}%)`;
}

function hueDistance(a: number, b: number): number {
    return ((b - a + 540) % 360) - 180;
}

function toHsl(css: string): [number, number, number] | null {
    const m = css.match(/[\d.]+/g);
    if (!m || m.length < 3) return null;
    const [r, g, b] = m.slice(0, 3).map((v) => Number(v) / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    return [h, s, l];
}
