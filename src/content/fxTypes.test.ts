import { describe, it, expect } from 'vitest';
import { FX_DEFAULTS, FX_PRESETS, sanitizeFxState } from './fxTypes';

describe('sanitizeFxState', () => {
    it('clamps out-of-range values', () => {
        const s = sanitizeFxState({ speed: 9, bass: -99, reverbMix: 2, midFreq: 1, pitch: 40, lowQ: 0 });
        expect(s.speed).toBe(1.5);
        expect(s.bass).toBe(-24);
        expect(s.reverbMix).toBe(1);
        expect(s.midFreq).toBe(300);
        expect(s.pitch).toBe(12);
        expect(s.lowQ).toBe(0.3);
    });

    it('ignores garbage and keeps the base', () => {
        const s = sanitizeFxState({ speed: 'fast', treble: NaN, enabled: 'yes' }, { ...FX_DEFAULTS, speed: 0.8 });
        expect(s.speed).toBe(0.8);
        expect(s.treble).toBe(0);
        expect(s.enabled).toBe(true);
    });

    it('ships presets that survive sanitizing unchanged', () => {
        for (const preset of FX_PRESETS) {
            const merged = { ...FX_DEFAULTS, ...preset.values };
            expect(sanitizeFxState(merged)).toEqual(merged);
        }
    });
});
