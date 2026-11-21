import { signal } from '@preact/signals';
import { native } from './native';
import { player } from './player/player';
import { FX_DEFAULTS, type FxState } from '../shared/fxTypes';

export const fxState = signal<FxState>({ ...FX_DEFAULTS });
export const fxPresets = signal<{ id: string; name: string }[]>([]);
export const fxActivePreset = signal<string | null>(null);
/** true while a control is being dragged, so echoes from main don't fight the pointer */
export let fxDragging = false;
export const setFxDragging = (v: boolean) => {
    fxDragging = v;
};

export async function loadFx(): Promise<void> {
    const res = await native.invoke<{
        state: FxState;
        presets: { id: string; name: string }[];
        activePreset: string | null;
    }>('fx:get');
    fxState.value = res.state;
    fxPresets.value = res.presets;
    fxActivePreset.value = res.activePreset;
    player.applyFx(res.state);
}

let pending: Partial<FxState> = {};
let queued = false;
let sent = 0;
let inflight = 0;

/** Takes main's (sanitized) state unless a newer local edit is still on its way. */
function adopt(state: FxState): void {
    if (fxDragging || queued || inflight > 0) return;
    const cur = fxState.value;
    if ((Object.keys(state) as (keyof FxState)[]).every((k) => state[k] === cur[k])) return;
    fxState.value = state;
    player.applyFx(state);
}

native.on('fx:state', ({ state, activePreset }: { state: FxState; activePreset: string | null }) => {
    fxActivePreset.value = activePreset;
    adopt(state);
});

/** Applies locally right away (no IPC round trip in the audio path) and persists in batches. */
export function pushFx(patch: Partial<FxState>): void {
    const next = { ...fxState.value, ...patch };
    fxState.value = next;
    player.applyFx(next);
    Object.assign(pending, patch);
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
        queued = false;
        const p = pending;
        pending = {};
        const id = ++sent;
        inflight++;
        native
            .invoke<FxState>('fx:update', p)
            .then((state) => {
                inflight--;
                if (id === sent) adopt(state);
            })
            .catch(() => inflight--);
    });
}

export const applyPreset = (id: string) =>
    native
        .invoke<FxState>('fx:preset', id)
        .then(adopt)
        .catch(() => {});
export const resetFx = () =>
    native
        .invoke<FxState>('fx:reset')
        .then(adopt)
        .catch(() => {});

export function isFxNeutral(s: FxState): boolean {
    return (
        !s.enabled ||
        (s.speed === 1 &&
            Math.abs(s.pitch) < 0.01 &&
            s.reverbMix < 0.005 &&
            [s.bass, s.treble, s.low, s.mid, s.high, s.outputGain].every((g) => Math.abs(g) < 0.05))
    );
}
