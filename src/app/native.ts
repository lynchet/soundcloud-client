/* The app's Rust core, reached over Tauri's IPC: named channels in, events back. */
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface NativeBridge {
    send(channel: string, ...args: unknown[]): void;
    invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(channel: string, listener: (...args: any[]) => void): () => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => void;
const local = new Map<string, Set<Listener>>();

/** Delivers an event that starts in the page itself (keyboard shortcuts) to the same listeners. */
function emitLocal(channel: string, ...args: unknown[]): void {
    for (const listener of local.get(channel) ?? []) listener(...args);
}

interface SeparationRequest {
    jobId: string;
    model: string;
    left: Float32Array;
    right: Float32Array;
    meta: unknown;
}

/** A whole song goes over as one binary buffer (left channel, then right), not as JSON numbers. */
function startSeparation(req: SeparationRequest): Promise<boolean> {
    const bytes = new Uint8Array(req.left.byteLength + req.right.byteLength);
    bytes.set(new Uint8Array(req.left.buffer, req.left.byteOffset, req.left.byteLength), 0);
    bytes.set(new Uint8Array(req.right.buffer, req.right.byteOffset, req.right.byteLength), req.left.byteLength);
    return invoke<boolean>('sep_start', bytes, {
        headers: { 'x-job': req.jobId, 'x-model': req.model, 'x-meta': encodeURIComponent(JSON.stringify(req.meta)) },
    });
}

export const native: NativeBridge = {
    send(channel, ...args) {
        invoke('native_send', { channel, args }).catch(() => {});
    },
    async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
        try {
            if (channel === 'sep:start') return (await startSeparation(args[0] as SeparationRequest)) as T;
            return await invoke<T>('native_invoke', { channel, args });
        } catch (error) {
            throw error instanceof Error ? error : new Error(String(error));
        }
    },
    on(channel, listener) {
        let set = local.get(channel);
        if (!set) local.set(channel, (set = new Set()));
        set.add(listener);
        let stop: (() => void) | null = null;
        let cancelled = false;
        listen<unknown[]>(`native:${channel}`, (event) => listener(...(event.payload ?? []))).then((unlisten) => {
            if (cancelled) unlisten();
            else stop = unlisten;
        });
        return () => {
            cancelled = true;
            set.delete(listener);
            stop?.();
        };
    },
};

/** Window-level shortcuts, shown under Settings → Shortcuts. */
export const SHORTCUTS: {
    description: string;
    keys: string[];
    run: () => void;
    match: (e: KeyboardEvent) => boolean;
}[] = [
    { description: 'Settings', keys: ['F1'], match: (e) => e.key === 'F1', run: () => emitLocal('ui', 'settings') },
    {
        description: 'Effects panel',
        keys: ['Ctrl', 'E'],
        match: (e) => e.ctrlKey && e.code === 'KeyE',
        run: () => emitLocal('ui', 'effects'),
    },
    {
        description: 'Queue',
        keys: ['Ctrl', 'J'],
        match: (e) => e.ctrlKey && e.code === 'KeyJ',
        run: () => emitLocal('ui', 'queue'),
    },
    {
        description: 'Search',
        keys: ['Ctrl', 'K'],
        match: (e) => e.ctrlKey && (e.code === 'KeyK' || e.code === 'KeyL'),
        run: () => emitLocal('ui', 'search'),
    },
    {
        description: 'Go back',
        keys: ['Alt', '←'],
        match: (e) => e.altKey && e.key === 'ArrowLeft',
        run: () => emitLocal('ui', 'back'),
    },
    {
        description: 'Go forward',
        keys: ['Alt', '→'],
        match: (e) => e.altKey && e.key === 'ArrowRight',
        run: () => emitLocal('ui', 'forward'),
    },
    {
        description: 'Zoom in',
        keys: ['Ctrl', '='],
        match: (e) => e.ctrlKey && (e.key === '=' || e.key === '+'),
        run: () => native.send('app:zoom', 0.1),
    },
    {
        description: 'Zoom out',
        keys: ['Ctrl', '-'],
        match: (e) => e.ctrlKey && e.key === '-',
        run: () => native.send('app:zoom', -0.1),
    },
    {
        description: 'Reset zoom',
        keys: ['Ctrl', '0'],
        match: (e) => e.ctrlKey && e.key === '0',
        run: () => native.send('app:zoom', 0),
    },
];

// the page is an app, not a document: no reload, print, find-in-page or caret browsing
const BROWSER_KEYS = new Set(['F3', 'F5', 'F7']);
const BROWSER_CTRL = new Set(['KeyR', 'KeyP', 'KeyF', 'KeyG', 'KeyU', 'KeyS', 'KeyO']);

window.addEventListener(
    'keydown',
    (e) => {
        if (e.key === 'F12') return native.send('app:devtools');
        const hit = SHORTCUTS.find((s) => s.match(e));
        if (hit) {
            e.preventDefault();
            hit.run();
        } else if (BROWSER_KEYS.has(e.key) || (e.ctrlKey && BROWSER_CTRL.has(e.code))) {
            e.preventDefault();
        }
    },
    true,
);
window.addEventListener('contextmenu', (e) => {
    const el = e.target as HTMLElement | null;
    if (!el?.closest('input, textarea, [contenteditable]')) e.preventDefault();
});
// Ctrl+wheel would zoom the raw page under the app's own size setting
window.addEventListener('wheel', (e) => e.ctrlKey && e.preventDefault(), { passive: false });

export const appWindow = {
    minimize: () => native.send('window:minimize'),
    toggleMaximize: () => native.send('window:maximize'),
    close: () => native.send('window:close'),
    startDragging: () =>
        getCurrentWindow()
            .startDragging()
            .catch(() => {}),
};

/** For bars that act as the window's handle: drag to move, double-click to maximize. */
export function dragWindow(e: MouseEvent): void {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input, a, .search, .suggest')) return;
    if (e.detail === 2) appWindow.toggleMaximize();
    else appWindow.startDragging();
}
