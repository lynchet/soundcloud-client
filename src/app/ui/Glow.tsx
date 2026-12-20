/*
 * The sound-reactive glow, drawn as a dot grid: light rising from the bottom of the window
 * in the colours of what's playing, shown through a fine panel of round dots like an LED
 * matrix. Two GPU passes:
 *
 * 1. The light, one value per dot, on a tiny offscreen texture: three walls of light whose
 *    tops drift on slow noise, gathered into patches along the floor, with faint aurora
 *    curtains. Bass lifts and brightens the first, mids the second, highs the third.
 * 2. The dots, at full resolution: each dot takes its cell's light and grows a little with it,
 *    always leaving dark between dots, and is anti-aliased at the edge.
 *    The unlit grid stays faintly visible near the floor, and on the highs a few lit dots
 *    flare for a moment.
 *
 * Colours glide to each new track's artwork. Once paused and settled it stops drawing.
 */
import { effect, signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import { player } from '../player/player';
import { setting } from '../state';
import { artPalette, trackArt } from '../util';

type RGB = [number, number, number];
type Palette = [RGB, RGB, RGB];

/** An analyser to follow instead of the player's, to try the glow from devtools without playing anything. */
export const glowSource = signal<AnalyserNode | null>(null);

const DEFAULT: Palette = [hex(0x4d82ff), hex(0x7c6cff), hex(0x2bb3d6)];
/** distance between dot centres, in CSS pixels */
const PITCH = 7;
/**
 * At most this often, however fast the display refreshes. The light moves slowly and lands on a
 * grid of dots, so 30 frames a second look the same as 60 at about half the cost.
 */
const FRAME_MS = 1000 / 30;

const VERT = `attribute vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const NOISE = `
float hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * 0.1031);
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
    float s = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
        s += a * noise(p);
        p = p * 2.02 + vec2(17.1, 9.2);
        a *= 0.5;
    }
    return s;
}
`;

/** Pass 1: how much light, and of what colour, reaches each dot (premultiplied, alpha = level). */
const FIELD = `precision highp float;
uniform float uUnit;
uniform float uTime;
uniform vec3 uA;
uniform vec3 uB;
uniform vec3 uC;
uniform vec4 uLevel;
uniform float uStrength;
${NOISE}
void main() {
    // the centre of this dot, in units of the canvas height (y from the bottom)
    float x = gl_FragCoord.x * uUnit;
    float y = gl_FragCoord.y * uUnit;
    float t = uTime;
    float bass = uLevel.x;
    float mid = uLevel.y;
    float high = uLevel.z;
    float lift = uLevel.w;

    // where along the floor each colour gathers: broad patches that drift past each other
    float g1 = smoothstep(0.28, 0.78, fbm(vec2(x * 0.55 - t * 0.030, 1.7)));
    float g2 = smoothstep(0.28, 0.78, fbm(vec2(x * 0.70 + t * 0.040, 5.3)));
    float g3 = smoothstep(0.32, 0.82, fbm(vec2(x * 1.10 - t * 0.055, 9.1)));
    // how far up each colour reaches: a soft top that wanders, pushed up by its part of the music
    float h1 = 0.08 + 0.18 * fbm(vec2(x * 1.1 + t * 0.060, t * 0.030)) + (0.03 + 0.18 * bass) * lift;
    float h2 = 0.07 + 0.14 * fbm(vec2(x * 1.5 - t * 0.080, 4.0 + t * 0.020)) + (0.02 + 0.12 * mid) * lift;
    float h3 = 0.05 + 0.10 * fbm(vec2(x * 2.4 + t * 0.120, 8.0 - t * 0.050)) + 0.09 * high * lift;
    // faint vertical curtains, like an aurora
    float curtain = 0.84 + 0.16 * noise(vec2(x * 9.0 + t * 0.2, t * 0.15));

    // light from just below the edge: brightest at the bottom, falling away upward
    vec3 light = uA * exp(-y / h1) * (0.25 + 0.75 * g1) * (0.55 + 0.75 * bass)
               + uB * exp(-y / h2) * (0.20 + 0.80 * g2) * (0.50 + 0.65 * mid)
               + uC * exp(-y / h3) * (0.15 + 0.85 * g3) * (0.30 + 0.90 * high);
    light *= curtain * (0.30 + 0.70 * lift) * uStrength;
    // bright overlaps settle into their own colour instead of bleaching toward white
    float peak = max(light.r, max(light.g, light.b));
    light *= (1.0 - exp(-peak)) / max(peak, 1e-4);
    gl_FragColor = vec4(light, max(light.r, max(light.g, light.b)));
}`;

/** Pass 2: the dots themselves, at full resolution. */
const DOTS = `precision highp float;
uniform sampler2D uField;
uniform vec2 uGrid;
uniform float uPitch;
uniform float uBase;
uniform vec3 uBaseColor;
uniform float uTime;
uniform float uHigh;
${NOISE}
void main() {
    vec2 cell = floor(gl_FragCoord.xy / uPitch);
    float d = length(gl_FragCoord.xy - (cell + 0.5) * uPitch);
    vec4 f = texture2D(uField, (cell + 0.5) / uGrid);
    vec3 hue = f.rgb / max(f.a, 1e-3);
    // on the highs a few lit dots flare for a moment
    float spark = step(0.992 - 0.05 * uHigh, hash(cell + floor(uTime * 9.0))) * uHigh * 0.45;
    float lit = clamp(f.a * (1.0 + spark), 0.0, 1.0);
    // brighter dots grow a little, but never so far that they close up into a mesh: there is
    // always dark between them, which keeps text over the light readable
    float r = uPitch * (0.13 + 0.15 * sqrt(lit));
    float cover = 1.0 - smoothstep(r - 0.75, r + 0.75, d);
    // the unlit grid stays faintly visible near the floor, a panel the light shines through
    float up = (cell.y + 0.5) / uGrid.y;
    float base = uBase * (1.0 - up) * (1.0 - up);
    float a = cover * clamp(lit + base * (1.0 - lit), 0.0, 1.0);
    vec3 col = cover * (hue * lit + uBaseColor * base * (1.0 - lit));
    gl_FragColor = vec4(col, a);
}`;

export function Glow() {
    const canvas = useRef<HTMLCanvasElement>(null);
    const track = player.current.value;
    const enabled = setting('glow', true);
    const light = setting<string>('theme', 'dark') === 'light';
    const target = useRef<Palette>(DEFAULT);
    const wake = useRef<() => void>(() => {});
    // bumped when the GPU context comes back after being lost, to set everything up again
    const [generation, setGeneration] = useState(0);

    useEffect(() => {
        const url = trackArt(track, 't120x120');
        let alive = true;
        const use = (p: Palette) => {
            target.current = p;
            wake.current();
        };
        if (!url) use(DEFAULT);
        else
            artPalette(url).then((p) => {
                if (alive) use((p && glowColors(p)) || DEFAULT);
            });
        return () => {
            alive = false;
        };
    }, [track?.id]);

    useEffect(() => {
        const el = canvas.current;
        if (!el || !enabled) return;
        const gl = el.getContext('webgl', {
            alpha: true,
            premultipliedAlpha: true,
            antialias: false,
            depth: false,
            stencil: false,
            powerPreference: 'low-power',
        });
        if (!gl) return;
        const fieldProg = build(gl, FIELD);
        const dotsProg = build(gl, DOTS);
        if (!fieldProg || !dotsProg) return;
        const where = (prog: WebGLProgram) => (name: string) => gl.getUniformLocation(prog, name);
        const fu = where(fieldProg);
        const du = where(dotsProg);
        const f = {
            unit: fu('uUnit'),
            time: fu('uTime'),
            a: fu('uA'),
            b: fu('uB'),
            c: fu('uC'),
            level: fu('uLevel'),
            strength: fu('uStrength'),
        };
        const d = {
            field: du('uField'),
            grid: du('uGrid'),
            pitch: du('uPitch'),
            base: du('uBase'),
            baseColor: du('uBaseColor'),
            time: du('uTime'),
            high: du('uHigh'),
        };

        // one triangle that covers the whole target, shared by both passes
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

        // the light, one texel per dot
        const texture = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const framebuffer = gl.createFramebuffer();

        gl.useProgram(fieldProg);
        gl.uniform1f(f.strength, light ? 0.5 : 0.62);
        gl.useProgram(dotsProg);
        gl.uniform1i(d.field, 0);
        gl.uniform1f(d.base, light ? 0.1 : 0.09);
        gl.uniform3fv(d.baseColor, light ? [0, 0, 0] : [1, 1, 1]);

        const grid = { w: 1, h: 1, pitch: PITCH, dpr: 0 };
        const resize = () => {
            const dpr = window.devicePixelRatio || 1;
            const w = Math.max(1, Math.round(el.clientWidth * dpr));
            const h = Math.max(1, Math.round(el.clientHeight * dpr));
            if (el.width !== w || el.height !== h) {
                el.width = w;
                el.height = h;
            }
            // whole device pixels between dots keep every dot the same crisp shape
            const pitch = Math.max(3, Math.round(PITCH * dpr));
            grid.w = Math.ceil(w / pitch);
            grid.h = Math.ceil(h / pitch);
            grid.pitch = pitch;
            grid.dpr = dpr;
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, grid.w, grid.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.useProgram(fieldProg);
            gl.uniform1f(f.unit, pitch / h);
            gl.useProgram(dotsProg);
            gl.uniform2f(d.grid, grid.w, grid.h);
            gl.uniform1f(d.pitch, pitch);
        };

        const reduced = matchMedia('(prefers-reduced-motion: reduce)');
        const bands = [new Band(0, 2), new Band(2, 12), new Band(12, 48)]; // fft 256 at 48 kHz: ~187 Hz per bin
        const colors = target.current.map((c) => [...c]) as Palette;
        let data: Uint8Array<ArrayBuffer> | null = null;
        let lift = 0;
        let time = Math.random() * 100;
        let last = performance.now();
        let raf = 0;

        const frame = (now: number) => {
            raf = 0;
            if (now - last < FRAME_MS - 2) {
                raf = requestAnimationFrame(frame);
                return;
            }
            const dt = Math.min(0.1, (now - last) / 1000);
            last = now;
            // the window moved to a screen with another pixel density
            if ((window.devicePixelRatio || 1) !== grid.dpr) resize();
            const preview = glowSource.value;
            const analyser = preview ?? player.graph?.glow ?? null;
            const playing = (preview !== null || player.playing.value) && !document.hidden;
            if (analyser && playing) {
                if (!data || data.length !== analyser.frequencyBinCount)
                    data = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(data);
            }
            for (const band of bands) band.update(playing ? data : null, dt);
            const [bass, mid, high] = bands.map((b) => b.level);
            // rises over about a second when music starts, sinks a little slower when it stops
            lift += ((playing ? 1 : 0) - lift) * ease(playing ? 0.045 : 0.03, dt);
            // drifts slowly at rest and flows faster with the music
            time += dt * (reduced.matches ? 0.3 : 1) * (0.45 + 0.55 * lift + 0.5 * (bass + mid) * lift);
            let gliding = false;
            const goal = target.current;
            for (let i = 0; i < 3; i++)
                for (let k = 0; k < 3; k++) {
                    const delta = goal[i][k] - colors[i][k];
                    if (Math.abs(delta) > 0.002) gliding = true;
                    colors[i][k] += delta * ease(0.05, dt);
                }

            // 1. the light, into the per-dot texture
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.viewport(0, 0, grid.w, grid.h);
            gl.useProgram(fieldProg);
            gl.uniform1f(f.time, time);
            gl.uniform3fv(f.a, colors[0]);
            gl.uniform3fv(f.b, colors[1]);
            gl.uniform3fv(f.c, colors[2]);
            gl.uniform4f(f.level, bass, mid, high, lift);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            // 2. the dots, onto the canvas
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, el.width, el.height);
            gl.useProgram(dotsProg);
            gl.uniform1f(d.time, time);
            gl.uniform1f(d.high, reduced.matches ? 0 : high * lift);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            const settled = !playing && !gliding && lift < 0.002 && bands.every((b) => b.level < 0.002);
            if (!settled) raf = requestAnimationFrame(frame);
        };
        const wakeUp = () => {
            if (raf) return;
            last = performance.now() - FRAME_MS;
            raf = requestAnimationFrame(frame);
        };
        wake.current = wakeUp;

        const ro = new ResizeObserver(() => {
            resize();
            wakeUp();
        });
        ro.observe(el);
        resize();
        // playback starting (or a preview source) wakes the loop; an idle glow draws nothing
        const unwatch = effect(() => {
            void player.playing.value;
            void glowSource.value;
            wakeUp();
        });
        const onLost = (e: Event) => {
            e.preventDefault();
            cancelAnimationFrame(raf);
            raf = 0;
            wake.current = () => {};
        };
        const onRestored = () => setGeneration((g) => g + 1);
        document.addEventListener('visibilitychange', wakeUp);
        el.addEventListener('webglcontextlost', onLost);
        el.addEventListener('webglcontextrestored', onRestored);
        return () => {
            cancelAnimationFrame(raf);
            unwatch();
            ro.disconnect();
            document.removeEventListener('visibilitychange', wakeUp);
            el.removeEventListener('webglcontextlost', onLost);
            el.removeEventListener('webglcontextrestored', onRestored);
            wake.current = () => {};
            gl.deleteFramebuffer(framebuffer);
            gl.deleteTexture(texture);
            gl.deleteBuffer(buffer);
            gl.deleteProgram(fieldProg);
            gl.deleteProgram(dotsProg);
        };
    }, [enabled, light, generation]);

    if (!enabled) return null;
    return (
        <canvas
            ref={canvas}
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 z-0 h-[48vh] w-full"
        />
    );
}

/** Compiles a full-screen fragment shader with the shared vertex shader; the vertex attribute is at 0. */
function build(gl: WebGLRenderingContext, fragment: string): WebGLProgram | null {
    const shader = (type: number, source: string) => {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, source);
        gl.compileShader(s);
        if (gl.getShaderParameter(s, gl.COMPILE_STATUS)) return s;
        console.warn('glow shader', gl.getShaderInfoLog(s));
        gl.deleteShader(s);
        return null;
    };
    const vert = shader(gl.VERTEX_SHADER, VERT);
    const frag = shader(gl.FRAGMENT_SHADER, fragment);
    if (!vert || !frag) return null;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vert);
    gl.attachShader(prog, frag);
    gl.bindAttribLocation(prog, 0, 'p');
    gl.linkProgram(prog);
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    if (gl.getProgramParameter(prog, gl.LINK_STATUS)) return prog;
    console.warn('glow program', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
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
function glowColors([c1, c2]: [string, string]): Palette | null {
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

function vivid([h, s, l]: [number, number, number]): RGB {
    // yellows and yellow-greens go olive at mid lightness; push them brighter and purer
    const yellow = h >= 38 && h <= 85;
    const sat = Math.min(1, Math.max(yellow ? 0.92 : 0.72, s * 1.5 + 0.2));
    const light = yellow ? 0.6 : Math.min(0.62, Math.max(0.54, l));
    return hslToRgb(h, sat, light);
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

function hslToRgb(h: number, s: number, l: number): RGB {
    const a = s * Math.min(l, 1 - l);
    const f = (n: number) => {
        const k = (n + h / 30) % 12;
        return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    };
    return [f(0), f(8), f(4)];
}

function hex(n: number): RGB {
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
