import type { SCPlaylist, SCTrack, SCUser } from './sc/types';

export type ArtSize = 't67x67' | 't120x120' | 't200x200' | 't300x300' | 't500x500' | 'original';

/** SoundCloud artwork URLs encode the size in the filename (…-large.jpg, …-t500x500.jpg). */
export function art(url: string | null | undefined, size: ArtSize = 't300x300'): string {
    if (!url) return '';
    return url.replace(/-(large|t\d+x\d+|crop|small|badge|tiny|mini|original)\.(jpg|png|webp)/, `-${size}.$2`);
}

export const trackArt = (t: SCTrack | null | undefined, size: ArtSize = 't300x300') =>
    t ? art(t.artwork_url || t.user?.avatar_url, size) : '';

export const playlistArt = (p: SCPlaylist, size: ArtSize = 't300x300') => {
    const first = p.tracks?.find((t) => 'artwork_url' in t && t.artwork_url) as SCTrack | undefined;
    return art(p.artwork_url || p.calculated_artwork_url || first?.artwork_url || p.user?.avatar_url, size);
};

export const avatar = (u: SCUser | null | undefined, size: ArtSize = 't200x200') => (u ? art(u.avatar_url, size) : '');

export function duration(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function longDuration(ms: number): string {
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    return `${h} hr ${mins % 60} min`;
}

export function compact(n: number | null | undefined): string {
    if (!n) return '0';
    if (n < 1000) return String(n);
    if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}K`;
    return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, '')}M`;
}

export function timeAgo(iso: string | number | undefined): string {
    if (!iso) return '';
    const t = typeof iso === 'number' ? iso : Date.parse(iso);
    const s = Math.max(1, Math.floor((Date.now() - t) / 1000));
    const units: [number, string][] = [
        [31536000, 'y'],
        [2592000, 'mo'],
        [604800, 'w'],
        [86400, 'd'],
        [3600, 'h'],
        [60, 'm'],
    ];
    for (const [size, label] of units) if (s >= size) return `${Math.floor(s / size)}${label} ago`;
    return 'just now';
}

export const artistName = (t: SCTrack) => t.publisher_metadata?.artist?.trim() || t.user?.username || '';

export function uuid(): string {
    return crypto.randomUUID();
}

export function clamp(v: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, v));
}

// ---------------------------------------------------------------- artwork palette

const paletteCache = new Map<string, [string, string]>();

/** Two vivid colors from the artwork, used to tint the glow and page headers. */
export async function artPalette(url: string): Promise<[string, string] | null> {
    if (!url) return null;
    const hit = paletteCache.get(url);
    if (hit) return hit;
    try {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.src = url;
        await img.decode();
        const size = 24;
        const canvas = new OffscreenCanvas(size, size);
        const g = canvas.getContext('2d', { willReadFrequently: true })!;
        g.drawImage(img, 0, 0, size, size);
        const data = g.getImageData(0, 0, size, size).data;
        // bucket by hue, weight by saturation and brightness so vivid colors win
        const buckets = new Map<number, { r: number; g: number; b: number; w: number }>();
        for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const gg = data[i + 1];
            const b = data[i + 2];
            const max = Math.max(r, gg, b);
            const min = Math.min(r, gg, b);
            const l = (max + min) / 510;
            const sat = max === 0 ? 0 : (max - min) / max;
            if (l < 0.12 || l > 0.92) continue;
            let h = 0;
            if (max !== min) {
                if (max === r) h = ((gg - b) / (max - min)) % 6;
                else if (max === gg) h = (b - r) / (max - min) + 2;
                else h = (r - gg) / (max - min) + 4;
            }
            const bucket = Math.round(((h * 60 + 360) % 360) / 30);
            const w = sat * sat * (0.4 + l);
            const e = buckets.get(bucket) ?? { r: 0, g: 0, b: 0, w: 0 };
            e.r += r * w;
            e.g += gg * w;
            e.b += b * w;
            e.w += w;
            buckets.set(bucket, e);
        }
        const ranked = [...buckets.values()].filter((e) => e.w > 0.2).sort((a, b) => b.w - a.w);
        if (!ranked.length) return null;
        const toCss = (e: { r: number; g: number; b: number; w: number }) => {
            // lift into a glow-friendly range: vivid, never muddy
            const c = [e.r / e.w, e.g / e.w, e.b / e.w];
            const max = Math.max(...c, 1);
            const boost = Math.min(1.6, 235 / max);
            return `rgb(${c.map((v) => Math.round(Math.min(255, v * boost))).join(' ')})`;
        };
        const result: [string, string] = [toCss(ranked[0]), toCss(ranked[1] ?? ranked[0])];
        paletteCache.set(url, result);
        return result;
    } catch {
        return null;
    }
}
