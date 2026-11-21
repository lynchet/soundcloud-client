import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const SEND = new Set([
    'telemetry:audio',
    'player:state',
    'presence:reconnect',
    'accounts:switch',
    'accounts:add',
    'accounts:rename-current',
    'app:restart',
]);

const INVOKE = new Set([
    'sc:request',
    'sc:session',
    'auth:login',
    'auth:logout',
    'auth:verify',
    'settings:get-all',
    'settings:set',
    'presence:status',
    'fx:get',
    'fx:update',
    'fx:preset',
    'fx:reset',
    'lastfm:connect',
    'lastfm:disconnect',
    'accounts:get',
    'app:info',
    'app:open-external',
    'app:close-choice',
    'sep:model-status',
    'sep:download-model',
    'sep:start',
    'sep:cancel',
    'sep:discard',
    'sep:keep',
    'local:list',
    'local:remove',
    'local:reveal',
    'local:export',
]);

const ON = new Set([
    'player:command',
    'presence:status',
    'fx:state',
    'settings:changed',
    'session:changed',
    'sc:blocked',
    'toast',
    'ui',
    'sc:verified',
    'sc:hardblock',
    'sep:model-progress',
    'sep:progress',
    'sep:done',
    'sep:error',
    'local:changed',
]);

contextBridge.exposeInMainWorld('native', {
    send(channel: string, ...args: unknown[]) {
        if (SEND.has(channel)) ipcRenderer.send(channel, ...args);
    },
    invoke(channel: string, ...args: unknown[]) {
        if (!INVOKE.has(channel)) return Promise.reject(new Error(`Blocked channel ${channel}`));
        return ipcRenderer.invoke(channel, ...args);
    },
    on(channel: string, listener: (...args: unknown[]) => void) {
        if (!ON.has(channel) || typeof listener !== 'function') return () => {};
        const wrapped = (_e: IpcRendererEvent, ...args: unknown[]) => listener(...args);
        ipcRenderer.on(channel, wrapped);
        return () => ipcRenderer.off(channel, wrapped);
    },
});
