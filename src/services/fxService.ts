import { EventEmitter } from 'events';
import type ElectronStore = require('electron-store');
import { FX_DEFAULTS, FX_PRESETS, sanitizeFxState, type FxEngineStatus, type FxState } from '../shared/fxTypes';

/**
 * Owns the audio-effects state. The in-page engine and the shell panel are both
 * views of this; every change funnels through here and gets persisted.
 */
export class FxService extends EventEmitter {
    private store: ElectronStore;
    private state: FxState;
    private engineStatus: FxEngineStatus = { route: 'none', playing: false };
    private saveTimer: NodeJS.Timeout | null = null;

    constructor(store: ElectronStore) {
        super();
        this.store = store;
        const remember = store.get('fxRemember', true) as boolean;
        this.state = remember ? sanitizeFxState(store.get('fx', FX_DEFAULTS)) : { ...FX_DEFAULTS };
    }

    public getState(): FxState {
        return { ...this.state };
    }

    public getEngineStatus(): FxEngineStatus {
        return { ...this.engineStatus };
    }

    public getPresets() {
        return FX_PRESETS.map(({ id, name }) => ({ id, name }));
    }

    public update(patch: Partial<FxState>): FxState {
        this.state = sanitizeFxState({ ...this.state, ...patch }, this.state);
        this.commit();
        return this.getState();
    }

    public applyPreset(id: string): FxState {
        const preset = FX_PRESETS.find((p) => p.id === id);
        if (!preset) return this.getState();
        this.state = sanitizeFxState({ ...this.state, ...preset.values, enabled: true }, this.state);
        this.commit();
        return this.getState();
    }

    public reset(): FxState {
        this.state = { ...FX_DEFAULTS };
        this.commit();
        return this.getState();
    }

    /** Identifies which preset (if any) the current values match. */
    public matchPreset(): string | null {
        for (const preset of FX_PRESETS) {
            const merged = sanitizeFxState({ ...this.state, ...preset.values }, this.state);
            const same = (Object.keys(preset.values) as (keyof FxState)[]).every(
                (k) => Math.abs(Number(merged[k]) - Number(this.state[k])) < 1e-6,
            );
            if (same) return preset.id;
        }
        return null;
    }

    /** Effective playback rate, used to stretch Discord timestamps. */
    public effectiveRate(): number {
        return this.state.enabled ? this.state.speed : 1;
    }

    public setEngineStatus(status: FxEngineStatus): void {
        if (!status || typeof status !== 'object') return;
        const route = ['soundcloud', 'direct', 'none'].includes(status.route) ? status.route : 'none';
        this.engineStatus = {
            route,
            playing: !!status.playing,
            reason: typeof status.reason === 'string' ? status.reason.slice(0, 120) : undefined,
        };
        this.emit('engine-status', this.getEngineStatus());
    }

    /** Writes a pending save immediately (on quit). */
    public flush(): void {
        if (!this.saveTimer) return;
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
        this.store.set('fx', this.state);
    }

    private commit(): void {
        this.emit('state', this.getState());
        if (this.saveTimer) clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.store.set('fx', this.state);
        }, 400);
    }
}
