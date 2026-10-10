import { contextBridge, ipcRenderer, webFrame } from 'electron';
import type { TrackInfo, TrackUpdateReason } from '../types';
import type { FxEngineStatus, FxState } from './fxTypes';
import { fxEngine } from './fxEngine';

contextBridge.exposeInMainWorld('soundcloudAPI', {
    sendTrackUpdate: (data: TrackInfo, reason: TrackUpdateReason) => {
        ipcRenderer.send('soundcloud:track-update', { data, reason });
    },
});

let stateListener: ((state: FxState) => void) | null = null;
let spectrumListener: ((enabled: boolean) => void) | null = null;
let spectrumEnabled = false;

ipcRenderer.on('fx:state', (_event, state: FxState) => stateListener?.(state));
ipcRenderer.on('fx:spectrum-enabled', (_event, enabled: boolean) => {
    spectrumEnabled = !!enabled;
    spectrumListener?.(spectrumEnabled);
});

contextBridge.exposeInMainWorld('__scrpcFxBridge', {
    onState: (listener: (state: FxState) => void) => {
        stateListener = listener;
    },
    onSpectrum: (listener: (enabled: boolean) => void) => {
        spectrumListener = listener;
        listener(spectrumEnabled);
    },
    status: (status: FxEngineStatus) => ipcRenderer.send('fx:engine-status', status),
    spectrum: (bands: number[] | null) => ipcRenderer.send('fx:spectrum', bands),
});

// Needs to land before SoundCloud's own scripts create their AudioContext
const initial = ipcRenderer.sendSync('fx:initial-state') as FxState;
try {
    contextBridge.executeInMainWorld({ func: fxEngine, args: [initial] });
} catch (error) {
    console.warn('[scrpc-fx] executeInMainWorld failed, falling back', error);
    webFrame.executeJavaScript(`(${fxEngine.toString()})(${JSON.stringify(initial)})`).catch(console.error);
}
