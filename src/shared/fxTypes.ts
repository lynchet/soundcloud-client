/** Shared between main, the shell renderer and the in-page audio engine. */
export interface FxState {
    enabled: boolean;
    /** Playback rate, 0.5 – 1.5 */
    speed: number;
    /** true = tape style (pitch drops with speed, the "slowed" sound) */
    pitchFollowsSpeed: boolean;
    /** Extra key shift in semitones, ±12, independent of speed */
    pitch: number;
    /** Reverb wet amount, 0 – 1 */
    reverbMix: number;
    /** Reverb tail length in seconds, 0.4 – 8 */
    reverbDecay: number;
    /** Reverb pre-delay in ms, 0 – 120 */
    reverbPreDelay: number;
    /** Reverb tone, 0 (dark) – 1 (bright) */
    reverbTone: number;
    /** Band gains are in dB, ±12 */
    bass: number;
    bassFreq: number;
    low: number;
    lowFreq: number;
    lowQ: number;
    mid: number;
    midFreq: number;
    midQ: number;
    high: number;
    highFreq: number;
    highQ: number;
    treble: number;
    trebleFreq: number;
    /** Output trim in dB, ±12 */
    outputGain: number;
}

export interface FxEngineStatus {
    /** 'soundcloud' = spliced into SoundCloud's own WebAudio graph, 'direct' = engine-owned graph */
    route: 'soundcloud' | 'direct' | 'none';
    playing: boolean;
    reason?: string;
}

export const FX_DEFAULTS: FxState = {
    enabled: true,
    speed: 1,
    pitchFollowsSpeed: true,
    pitch: 0,
    reverbMix: 0,
    reverbDecay: 2.8,
    reverbPreDelay: 20,
    reverbTone: 0.45,
    bass: 0,
    bassFreq: 90,
    low: 0,
    lowFreq: 250,
    lowQ: 0.9,
    mid: 0,
    midFreq: 1000,
    midQ: 0.8,
    high: 0,
    highFreq: 4000,
    highQ: 0.9,
    treble: 0,
    trebleFreq: 9000,
    outputGain: 0,
};

/** The usual range for a music equalizer; past it a boost only feeds the limiter. */
const GAIN: [number, number] = [-12, 12];
const Q: [number, number] = [0.3, 8];

export const FX_RANGES: Record<keyof Omit<FxState, 'enabled' | 'pitchFollowsSpeed'>, [number, number]> = {
    speed: [0.5, 1.5],
    pitch: [-12, 12],
    reverbMix: [0, 1],
    reverbDecay: [0.4, 8],
    reverbPreDelay: [0, 120],
    reverbTone: [0, 1],
    bass: GAIN,
    bassFreq: [30, 250],
    low: GAIN,
    lowFreq: [30, 800],
    lowQ: Q,
    mid: GAIN,
    midFreq: [300, 5000],
    midQ: Q,
    high: GAIN,
    highFreq: [1500, 14000],
    highQ: Q,
    treble: GAIN,
    trebleFreq: [3000, 16000],
    outputGain: [-12, 12],
};

export function sanitizeFxState(input: unknown, base: FxState = FX_DEFAULTS): FxState {
    const out: FxState = { ...base };
    if (!input || typeof input !== 'object') return out;
    const src = input as Record<string, unknown>;
    if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
    if (typeof src.pitchFollowsSpeed === 'boolean') out.pitchFollowsSpeed = src.pitchFollowsSpeed;
    for (const key of Object.keys(FX_RANGES) as (keyof typeof FX_RANGES)[]) {
        const value = src[key];
        if (typeof value !== 'number' || !isFinite(value)) continue;
        const [min, max] = FX_RANGES[key];
        out[key] = Math.min(max, Math.max(min, value));
    }
    return out;
}

export interface FxPreset {
    id: string;
    name: string;
    values: Partial<FxState>;
}

// every preset starts from here, so band positions reset along with the gains
const FLAT: Partial<FxState> = {
    speed: 1,
    pitchFollowsSpeed: true,
    pitch: 0,
    bassFreq: 90,
    lowFreq: 250,
    lowQ: 0.9,
    midFreq: 1000,
    midQ: 0.8,
    highFreq: 4000,
    highQ: 0.9,
    trebleFreq: 9000,
    reverbMix: 0,
    reverbDecay: 2.8,
    reverbPreDelay: 20,
    reverbTone: 0.45,
    bass: 0,
    treble: 0,
    low: 0,
    mid: 0,
    high: 0,
    outputGain: 0,
};

export const FX_PRESETS: FxPreset[] = [
    { id: 'flat', name: 'Flat', values: { ...FLAT } },
    {
        id: 'slowed-reverb',
        name: 'Slowed + Reverb',
        values: {
            ...FLAT,
            speed: 0.82,
            reverbMix: 0.38,
            reverbDecay: 3.6,
            reverbPreDelay: 28,
            reverbTone: 0.35,
            bass: 3,
            treble: -2,
            outputGain: -1,
        },
    },
    {
        id: 'nightcore',
        name: 'Nightcore',
        values: { ...FLAT, speed: 1.25, treble: 2, bass: 1 },
    },
    {
        id: 'bass-boost',
        name: 'Bass Boost',
        values: { ...FLAT, bass: 12, bassFreq: 85, low: 4, lowFreq: 55, lowQ: 1.2, mid: -2, midFreq: 900 },
    },
    {
        id: 'vocal',
        name: 'Vocal',
        values: { ...FLAT, bass: -3, low: -1.5, mid: 3.5, midFreq: 1800, high: 2, highFreq: 4500 },
    },
    {
        id: 'lofi',
        name: 'Lo-fi',
        values: {
            ...FLAT,
            speed: 0.94,
            reverbMix: 0.18,
            reverbDecay: 1.6,
            reverbTone: 0.2,
            bass: 2,
            treble: -9,
            high: -4,
            highFreq: 3500,
        },
    },
    {
        id: 'pitched-down',
        name: 'Pitched Down',
        values: { ...FLAT, pitch: -4, bass: 3, reverbMix: 0.15, reverbDecay: 2.2 },
    },
    {
        id: 'hall',
        name: 'Concert Hall',
        values: { ...FLAT, reverbMix: 0.32, reverbDecay: 5.5, reverbPreDelay: 45, reverbTone: 0.55 },
    },
];
