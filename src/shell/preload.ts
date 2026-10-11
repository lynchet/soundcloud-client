import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const SEND = new Set([
    'view:bounds',
    'view:visible',
    'nav:back',
    'nav:forward',
    'nav:reload',
    'nav:stop',
    'nav:go',
    'nav:search',
    'player:toggle',
    'player:next',
    'player:prev',
    'player:like',
    'player:open-current',
    'presence:reconnect',
    'fx:spectrum-enabled',
    'accounts:switch',
    'accounts:add',
    'accounts:logout',
    'app:restart',
]);

const INVOKE = new Set([
    'nav:get',
    'settings:get-all',
    'settings:set',
    'presence:status',
    'track:current',
    'fx:get',
    'fx:update',
    'fx:preset',
    'fx:reset',
    'lastfm:connect',
    'lastfm:disconnect',
    'accounts:get',
    'app:info',
    'app:close-choice',
    'app:open-external',
    'app:open-folder',
    'themes:list',
    'themes:refresh',
    'plugins:list',
    'plugins:set-enabled',
    'plugins:refresh',
]);

const ON = new Set([
    'nav:state',
    'settings:changed',
    'presence:status',
    'track:update',
    'fx:state',
    'fx:engine-status',
    'fx:spectrum',
    'toast',
    'theme:colors',
    'accounts:updated',
    'ui:open-settings',
    'ui:toggle-settings',
    'ui:open-fx',
    'ui:toggle-fx',
    'ui:focus-search',
    'ui:close-prompt',
]);

contextBridge.exposeInMainWorld('shell', {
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
