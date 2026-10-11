import {
    app,
    BrowserWindow,
    Menu,
    ipcMain,
    WebContentsView,
    Tray,
    nativeImage,
    shell,
    components,
    session as electronSession,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
    type WebContents,
} from 'electron';
import { ElectronBlocker, fullLists } from '@ghostery/adblocker-electron';
import { readFileSync, writeFileSync } from 'fs';
import fetch from 'cross-fetch';
import path = require('path');
import { ProxyService } from './services/proxyService';
import { PresenceService } from './services/presenceService';
import { LastFmService } from './services/lastFmService';
import { TranslationService } from './services/translationService';
import { ThumbarService } from './services/thumbarService';
import { WebhookService } from './services/webhookService';
import { ThemeService } from './services/themeService';
import { ShortcutService } from './services/shortcutService';
import { PluginService } from './services/pluginService';
import { FxService } from './services/fxService';
import { applyContentStyle } from './services/contentStyleService';
import { audioMonitorScript } from './services/audioMonitorService';
import type { TrackInfo } from './types';
import type { FxState } from './content/fxTypes';
import { validateTrackUpdatePayload } from './validation';

const Store = require('electron-store');
const { autoUpdater } = require('electron-updater');
const windowStateManager = require('electron-window-state');

export const RESOURCES_PATH = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '../assets');

const store = new Store({
    defaults: {
        adBlocker: true,
        proxyEnabled: false,
        proxyHost: '',
        proxyPort: '',
        proxyData: { user: '', password: '' },
        lastFmEnabled: false,
        lastFmApiKey: '',
        lastFmSecret: '',
        lastFmSessionKey: '',
        webhookEnabled: false,
        webhookUrl: '',
        webhookTriggerPercentage: 50,
        displayWhenIdling: false,
        displaySCSmallIcon: false,
        discordRichPresence: true,
        discordClientId: '',
        discordShowEffects: true,
        displayButtons: false,
        statusDisplayType: 1,
        theme: 'dark',
        minimizeToTray: false,
        closeAction: 'ask',
        trackParserEnabled: true,
        autoUpdaterEnabled: true,
        hidePromotions: true,
        hideEventsNearYou: true,
        hideArtistUpsells: true,
        uiScale: 1,
        sidebarCollapsed: false,
        fxPanelOpen: false,
        fxRemember: true,
        fxSpectrum: true,
        startPage: '/discover',
        accounts: [{ id: 'default', name: 'Main Account' }],
        currentAccountId: 'default',
    },
    clearInvalidConfig: true,
    encryptionKey: 'soundcloud-client-config',
});

const devMode = process.argv.includes('--dev');
const SOUNDCLOUD_ORIGIN = 'https://soundcloud.com';
const TITLEBAR_HEIGHT = 44;

// Claim the Chromium version Electron actually ships instead of a stale hardcoded one;
// mismatched UA / client hints is what trips SoundCloud's "you have been blocked" wall.
const chromeMajor = (process.versions.chrome || '146').split('.')[0];
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
const SEC_CH_UA = `"Chromium";v="${chromeMajor}", "Google Chrome";v="${chromeMajor}", "Not-A.Brand";v="99"`;
app.userAgentFallback = USER_AGENT;
app.setAppUserModelId('com.soundcloud-client.desktop');

if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let contentView: WebContentsView | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let isDarkTheme = store.get('theme') !== 'light';
let spectrumWanted = false;

let translationService: TranslationService;
let proxyService: ProxyService;
let presenceService: PresenceService;
let lastFmService: LastFmService;
let webhookService: WebhookService;
let thumbarService: ThumbarService;
let themeService: ThemeService;
let shortcutService: ShortcutService;
let pluginService: PluginService;
let fxService: FxService;

let lastTrackInfo: TrackInfo = {
    title: '',
    author: '',
    artwork: '',
    elapsed: '',
    duration: '',
    isPlaying: false,
    isLiked: false,
    url: '',
    authorUrl: '',
};

// ---------------------------------------------------------------- helpers

function shellContents(): WebContents | null {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
}

function sendToShell(channel: string, ...args: unknown[]): void {
    shellContents()?.send(channel, ...args);
}

function sendToContent(channel: string, ...args: unknown[]): void {
    if (contentView && !contentView.webContents.isDestroyed()) contentView.webContents.send(channel, ...args);
}

export function queueToastNotification(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    sendToShell('toast', { message, kind });
}

function isFromShell(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return !!mainWindow && event.sender.id === mainWindow.webContents.id;
}

function isTrustedSoundCloudSender(event: IpcMainEvent): boolean {
    if (!contentView || event.sender.id !== contentView.webContents.id) return false;
    try {
        const url = new URL(event.senderFrame?.url || event.sender.getURL());
        return (
            url.protocol === 'https:' && (url.hostname === 'soundcloud.com' || url.hostname.endsWith('.soundcloud.com'))
        );
    } catch {
        return false;
    }
}

function navState() {
    const contents = contentView?.webContents;
    if (!contents) return { canGoBack: false, canGoForward: false, loading: true, url: '' };
    return {
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
        loading: contents.isLoading(),
        url: contents.getURL(),
    };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- IPC payloads are validated per handler
function onShell(channel: string, handler: (...args: any[]) => void): void {
    ipcMain.on(channel, (event, ...args) => {
        if (isFromShell(event)) handler(...args);
    });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- IPC payloads are validated per handler
function handleShell(channel: string, handler: (...args: any[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args) => {
        if (!isFromShell(event)) throw new Error('Blocked IPC sender');
        return handler(...args);
    });
}

function soundcloudUrl(pathOrUrl: string): string | null {
    try {
        const url = new URL(pathOrUrl, SOUNDCLOUD_ORIGIN);
        if (
            url.protocol !== 'https:' ||
            !(url.hostname === 'soundcloud.com' || url.hostname.endsWith('.soundcloud.com'))
        )
            return null;
        return url.toString();
    } catch {
        return null;
    }
}

function showWindow(): void {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
}

function shellPalette() {
    return isDarkTheme ? { background: '#050506', symbol: '#f7f7f8' } : { background: '#e9e9ec', symbol: '#0a0a0c' };
}

function applyWindowTheme(): void {
    if (!mainWindow) return;
    const palette = shellPalette();
    mainWindow.setBackgroundColor(palette.background);
    try {
        mainWindow.setTitleBarOverlay({
            color: palette.background,
            symbolColor: palette.symbol,
            height: TITLEBAR_HEIGHT,
        });
    } catch {
        /* overlay unsupported */
    }
    contentView?.setBackgroundColor(isDarkTheme ? '#0c0c0d' : '#ffffff');
}

function refreshContentStyle(): void {
    if (!contentView) return;
    applyContentStyle(contentView.webContents, {
        isDark: isDarkTheme,
        hidePromotions: store.get('hidePromotions', true),
        hideEventsNearYou: store.get('hideEventsNearYou', true),
        hideArtistUpsells: store.get('hideArtistUpsells', true),
        customThemeCSS: themeService.getCurrentCustomThemeCSS(),
    });
    sendToShell('theme:colors', themeService.getCurrentThemeColors());
}

/**
 * Navigates inside SoundCloud's single-page app. loadURL() would tear the page down and
 * stop playback, so internal routes go through SoundCloud's own link router by clicking a
 * synthetic anchor. Falls back to a real load if the router didn't pick it up.
 */
async function navigateInApp(url: string): Promise<void> {
    const contents = contentView?.webContents;
    if (!contents) return;
    const target = new URL(url);
    let current: URL | null = null;
    try {
        current = new URL(contents.getURL());
    } catch {
        /* nothing loaded yet */
    }
    if (!current || current.hostname !== 'soundcloud.com' || contents.isLoading()) {
        contents.loadURL(url);
        return;
    }
    const route = target.pathname + target.search;
    const handled = await contents
        .executeJavaScript(
            `(() => {
                const a = document.createElement('a');
                a.href = ${JSON.stringify(route)};
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
                a.remove();
                return location.pathname + location.search;
            })()`,
        )
        .catch(() => null);
    if (handled !== route && new URL(contents.getURL()).pathname !== target.pathname) contents.loadURL(url);
}

function clickInPage(selector: string): void {
    contentView?.webContents
        .executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.click();`)
        .catch(() => {});
}

/** Third line of the Discord card: what the effects are doing, or nothing. */
function effectsLabel(): string | null {
    if (!store.get('discordShowEffects', true) || !fxService) return null;
    const s = fxService.getState();
    if (!s.enabled) return null;
    const preset = fxService.matchPreset();
    const presetName = preset && preset !== 'flat' ? fxService.getPresets().find((p) => p.id === preset)?.name : null;
    const speed = Math.abs(s.speed - 1) > 0.001 ? `${s.speed.toFixed(2)}×` : null;
    const pitch =
        Math.abs(s.pitch) >= 0.01
            ? `${s.pitch > 0 ? '+' : '−'}${Math.abs(s.pitch).toFixed(Math.abs(s.pitch) % 1 ? 1 : 0)} st`
            : null;
    if (presetName) return [presetName, speed].filter(Boolean).join(' · ');
    const parts = [speed, pitch];
    if (s.reverbMix >= 0.005) parts.push('reverb');
    else if ([s.bass, s.treble, s.low, s.mid, s.high].some((g) => Math.abs(g) >= 0.05)) parts.push('custom EQ');
    const label = parts.filter(Boolean).join(' · ');
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : null;
}

// ---------------------------------------------------------------- updater / tray

function setupUpdater(): void {
    if (!store.get('autoUpdaterEnabled', true) || !app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.removeAllListeners();
    autoUpdater.on('update-available', () => queueToastNotification('Update available, downloading…'));
    autoUpdater.on('update-downloaded', () =>
        queueToastNotification('Update ready, installs when you quit', 'success'),
    );
    autoUpdater.on('error', (err: Error) => console.warn('Updater error:', err?.message));
    autoUpdater.checkForUpdates().catch(() => {});
}

function setupTray(): void {
    if (tray) return;
    const icon = nativeImage.createFromPath(path.join(RESOURCES_PATH, 'icons', 'soundcloud-win.ico'));
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('SoundCloud Client');
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: 'Show SoundCloud', click: showWindow },
            { type: 'separator' },
            { label: 'Play / Pause', click: () => clickInPage('.playControl') },
            { label: 'Next', click: () => clickInPage('.skipControl__next') },
            { label: 'Previous', click: () => clickInPage('.skipControl__previous') },
            { type: 'separator' },
            {
                label: 'Audio Effects',
                click: () => {
                    showWindow();
                    sendToShell('ui:open-fx');
                },
            },
            {
                label: 'Settings',
                click: () => {
                    showWindow();
                    sendToShell('ui:open-settings');
                },
            },
            { type: 'separator' },
            {
                label: 'Quit',
                click: () => {
                    isQuitting = true;
                    app.quit();
                },
            },
        ]),
    );
    tray.on('click', showWindow);
}

/** The tray exists whenever closing or minimizing can hide the window into it. */
function syncTray(): void {
    if (store.get('minimizeToTray') || store.get('closeAction') === 'tray') setupTray();
    else destroyTray();
}

function destroyTray(): void {
    tray?.destroy();
    tray = null;
}

// ---------------------------------------------------------------- session

function configureSession(target: Electron.Session): void {
    target.setUserAgent(USER_AGENT);
    // Only align client-hint brands with the UA. The old build rewrote Sec-Fetch-*/Accept
    // on every request (API calls included) to look like top-level navigations.
    target.webRequest.onBeforeSendHeaders(
        { urls: ['https://*.soundcloud.com/*', 'https://soundcloud.com/*'] },
        (details, cb) => {
            const headers = details.requestHeaders;
            if (headers['sec-ch-ua'] !== undefined) headers['sec-ch-ua'] = SEC_CH_UA;
            if (headers['sec-ch-ua-platform'] !== undefined) headers['sec-ch-ua-platform'] = '"Windows"';
            cb({ requestHeaders: headers });
        },
    );
    target.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(
            ['media', 'mediaKeySystem', 'notifications', 'fullscreen', 'clipboard-sanitized-write'].includes(
                permission,
            ),
        );
    });
}

let adBlocker: ElectronBlocker | null = null;
let adBlockerSession: Electron.Session | null = null;
let adBlockerActive = false;

async function setAdBlocker(enabled: boolean): Promise<void> {
    if (!adBlockerSession) return;
    try {
        if (enabled && !adBlockerActive) {
            if (!adBlocker) {
                const cachePath = path.join(app.getPath('userData'), 'adblock-engine.bin');
                adBlocker = await ElectronBlocker.fromLists(
                    fetch,
                    fullLists,
                    { enableCompression: true },
                    {
                        path: cachePath,
                        read: async (...args) => readFileSync(...args),
                        write: async (...args) => writeFileSync(...args),
                    },
                );
            }
            adBlocker.enableBlockingInSession(adBlockerSession);
            adBlockerActive = true;
        } else if (!enabled && adBlockerActive && adBlocker) {
            adBlocker.disableBlockingInSession(adBlockerSession);
            adBlockerActive = false;
        }
    } catch (error) {
        console.error('Ad blocker toggle failed:', error);
        queueToastNotification('Could not load the ad block lists', 'error');
    }
}

// ---------------------------------------------------------------- settings

type SettingType = 'boolean' | 'string' | 'number';
const SETTINGS_SCHEMA: Record<string, SettingType> = {
    theme: 'string',
    minimizeToTray: 'boolean',
    closeAction: 'string',
    autoUpdaterEnabled: 'boolean',
    uiScale: 'number',
    startPage: 'string',
    sidebarCollapsed: 'boolean',
    fxPanelOpen: 'boolean',
    fxRemember: 'boolean',
    fxSpectrum: 'boolean',
    adBlocker: 'boolean',
    hidePromotions: 'boolean',
    hideEventsNearYou: 'boolean',
    hideArtistUpsells: 'boolean',
    trackParserEnabled: 'boolean',
    discordRichPresence: 'boolean',
    displayWhenIdling: 'boolean',
    displaySCSmallIcon: 'boolean',
    displayButtons: 'boolean',
    statusDisplayType: 'number',
    discordClientId: 'string',
    discordShowEffects: 'boolean',
    lastFmEnabled: 'boolean',
    lastFmApiKey: 'string',
    lastFmSecret: 'string',
    webhookEnabled: 'boolean',
    webhookUrl: 'string',
    webhookTriggerPercentage: 'number',
    proxyEnabled: 'boolean',
    proxyHost: 'string',
    proxyPort: 'string',
    proxyUser: 'string',
    proxyPassword: 'string',
    customTheme: 'string',
};
const RESTART_KEYS = new Set<string>();

function getAllSettings(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(SETTINGS_SCHEMA)) out[key] = store.get(key);
    const proxyData = store.get('proxyData', { user: '', password: '' });
    out.proxyUser = proxyData?.user ?? '';
    out.proxyPassword = proxyData?.password ?? '';
    out.customTheme = store.get('customTheme', 'none') || 'none';
    out.lastFmConnected = !!store.get('lastFmSessionKey');
    return out;
}

const proxyApplyDebounce: { timer: NodeJS.Timeout | null } = { timer: null };

async function setSetting(key: string, value: unknown): Promise<{ ok: boolean; restartRequired?: boolean }> {
    const type = SETTINGS_SCHEMA[key];
    if (!type || typeof value !== type) return { ok: false };
    if (typeof value === 'string' && value.length > 2048) return { ok: false };
    if (typeof value === 'number' && !isFinite(value)) return { ok: false };
    if (key === 'closeAction' && !['ask', 'tray', 'quit'].includes(value as string)) return { ok: false };

    if (key === 'proxyUser' || key === 'proxyPassword') {
        const proxyData = { ...store.get('proxyData', { user: '', password: '' }) };
        proxyData[key === 'proxyUser' ? 'user' : 'password'] = value;
        store.set('proxyData', proxyData);
    } else if (key === 'customTheme') {
        if (value === 'none') themeService.removeCustomTheme();
        else if (!themeService.applyCustomTheme(value as string)) return { ok: false };
    } else {
        store.set(key, value);
    }

    switch (key) {
        case 'adBlocker':
            await setAdBlocker(value as boolean);
            break;
        case 'discordShowEffects':
            presenceService.setEffectsLabel(effectsLabel());
            break;
        case 'theme':
            isDarkTheme = value !== 'light';
            applyWindowTheme();
            refreshContentStyle();
            pluginService?.notifyThemeChange(isDarkTheme);
            break;
        case 'minimizeToTray':
        case 'closeAction':
            syncTray();
            break;
        case 'autoUpdaterEnabled':
            if (value) setupUpdater();
            break;
        case 'uiScale':
            contentView?.webContents.setZoomFactor(Math.min(2, Math.max(0.5, value as number)));
            break;
        case 'hidePromotions':
        case 'hideEventsNearYou':
        case 'hideArtistUpsells':
        case 'customTheme':
            refreshContentStyle();
            break;
        case 'discordRichPresence':
        case 'discordClientId':
            await presenceService.refreshConnection();
            break;
        case 'displayWhenIdling':
        case 'displaySCSmallIcon':
        case 'displayButtons':
        case 'statusDisplayType':
        case 'trackParserEnabled':
            presenceService.refresh();
            break;
        case 'webhookEnabled':
            webhookService.setEnabled(value as boolean);
            break;
        case 'webhookUrl':
            webhookService.setWebhookUrl(value as string);
            break;
        case 'webhookTriggerPercentage':
            webhookService.setTriggerPercentage(value as number);
            break;
        case 'proxyEnabled':
        case 'proxyHost':
        case 'proxyPort':
            if (proxyApplyDebounce.timer) clearTimeout(proxyApplyDebounce.timer);
            proxyApplyDebounce.timer = setTimeout(() => proxyService.apply(), 600);
            break;
    }

    sendToShell('settings:changed', { key, value });
    return { ok: true, restartRequired: RESTART_KEYS.has(key) };
}

// ---------------------------------------------------------------- IPC

function registerShellIpc(): void {
    // layout
    onShell('view:bounds', (rect: { x: number; y: number; width: number; height: number }) => {
        if (!contentView || !rect) return;
        const bounds = {
            x: Math.max(0, Math.round(rect.x)),
            y: Math.max(0, Math.round(rect.y)),
            width: Math.max(0, Math.round(rect.width)),
            height: Math.max(0, Math.round(rect.height)),
        };
        contentView.setBounds(bounds);
    });
    onShell('view:visible', (visible: boolean) => {
        contentView?.setVisible(!!visible);
        if (visible) contentView?.webContents.focus();
    });

    // navigation
    handleShell('nav:get', () => navState());
    onShell('nav:back', () => contentView?.webContents.navigationHistory.goBack());
    onShell('nav:forward', () => contentView?.webContents.navigationHistory.goForward());
    onShell('nav:reload', () => contentView?.webContents.reload());
    onShell('nav:stop', () => contentView?.webContents.stop());
    onShell('nav:go', (target: string) => {
        const url = typeof target === 'string' ? soundcloudUrl(target) : null;
        if (url) navigateInApp(url);
    });
    onShell('nav:search', (query: string) => {
        if (typeof query !== 'string' || !query.trim()) return;
        navigateInApp(`${SOUNDCLOUD_ORIGIN}/search?q=${encodeURIComponent(query.trim().slice(0, 200))}`);
    });

    // playback controls from the shell's now-playing card
    onShell('player:toggle', () => clickInPage('.playControl'));
    onShell('player:next', () => clickInPage('.skipControl__next'));
    onShell('player:prev', () => clickInPage('.skipControl__previous'));
    onShell('player:like', () => clickInPage('.playbackSoundBadge__like'));
    onShell('player:open-current', () => {
        const url = lastTrackInfo.url && soundcloudUrl(lastTrackInfo.url);
        if (url) navigateInApp(url);
    });

    // settings
    handleShell('settings:get-all', () => getAllSettings());
    handleShell('settings:set', (key: string, value: unknown) => setSetting(key, value));

    // presence
    handleShell('presence:status', () => presenceService.getStatus());
    onShell('presence:reconnect', () => presenceService.reconnect());

    // track
    handleShell('track:current', () => lastTrackInfo);

    // fx
    handleShell('fx:get', () => ({
        state: fxService.getState(),
        presets: fxService.getPresets(),
        activePreset: fxService.matchPreset(),
        status: fxService.getEngineStatus(),
    }));
    handleShell('fx:update', (patch: Partial<FxState>) => fxService.update(patch ?? {}));
    handleShell('fx:preset', (id: string) => fxService.applyPreset(String(id)));
    handleShell('fx:reset', () => fxService.reset());
    onShell('fx:spectrum-enabled', (enabled: boolean) => {
        spectrumWanted = !!enabled;
        sendToContent('fx:spectrum-enabled', spectrumWanted);
    });

    // last.fm
    handleShell('lastfm:connect', async () => {
        if (!store.get('lastFmApiKey') || !store.get('lastFmSecret'))
            return { ok: false, error: 'Enter your API key and secret first' };
        store.set('lastFmEnabled', true);
        await lastFmService.authenticate();
        return { ok: true };
    });
    handleShell('lastfm:disconnect', () => {
        store.set('lastFmSessionKey', '');
        sendToShell('settings:changed', { key: 'lastFmConnected', value: false });
        return { ok: true };
    });

    // accounts
    handleShell('accounts:get', () => ({
        accounts: store.get('accounts', [{ id: 'default', name: 'Main Account' }]),
        currentAccountId: store.get('currentAccountId', 'default'),
    }));
    onShell('accounts:switch', (accountId: string) => {
        const accounts = store.get('accounts') as { id: string }[];
        if (!accounts.some((a) => a.id === accountId)) return;
        store.set('currentAccountId', accountId);
        relaunch();
    });
    onShell('accounts:add', () => {
        const id = `acc_${Date.now()}`;
        store.set('accounts', [...store.get('accounts'), { id, name: 'New Account' }]);
        store.set('currentAccountId', id);
        relaunch();
    });
    onShell('accounts:logout', async () => {
        const currentId = store.get('currentAccountId', 'default');
        await contentView?.webContents.session.clearStorageData();
        if (currentId !== 'default') {
            store.set(
                'accounts',
                (store.get('accounts') as { id: string }[]).filter((a) => a.id !== currentId),
            );
            store.set('currentAccountId', 'default');
            relaunch();
        } else {
            contentView?.webContents.reload();
        }
    });

    // app
    handleShell('app:info', () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        devMode,
        shortcuts: shortcutService.getShortcuts(),
    }));
    onShell('app:restart', relaunch);
    handleShell('app:close-choice', (choice: { action?: string; remember?: boolean }) => {
        const action = choice?.action === 'tray' ? 'tray' : choice?.action === 'quit' ? 'quit' : null;
        if (!action) return false;
        if (choice.remember) {
            store.set('closeAction', action);
            sendToShell('settings:changed', { key: 'closeAction', value: action });
        }
        if (action === 'tray') {
            setupTray();
            mainWindow?.hide();
        } else {
            isQuitting = true;
            app.quit();
        }
        return true;
    });
    handleShell('app:open-external', async (url: string) => {
        try {
            const parsed = new URL(String(url));
            if (parsed.protocol !== 'https:') return false;
            await shell.openExternal(parsed.toString());
            return true;
        } catch {
            return false;
        }
    });
    handleShell('app:open-folder', async (which: string) => {
        const target =
            which === 'themes'
                ? themeService.getThemesPath()
                : which === 'plugins'
                  ? pluginService.getPluginsPath()
                  : null;
        return target ? shell.openPath(target) : 'Invalid folder';
    });
    handleShell('themes:list', () => ({
        themes: themeService.getAvailableThemes().map((t) => ({ name: t.name, metadata: t.metadata })),
        current: store.get('customTheme', 'none') || 'none',
    }));
    handleShell('themes:refresh', () => {
        themeService.refreshThemes();
        return themeService.getAvailableThemes().map((t) => ({ name: t.name, metadata: t.metadata }));
    });
    handleShell('plugins:list', () =>
        pluginService.getPlugins().map((p) => ({ id: p.id, metadata: p.metadata, enabled: p.enabled })),
    );
    handleShell('plugins:set-enabled', (id: string, enabled: boolean) => pluginService.setPluginEnabled(id, !!enabled));
    handleShell('plugins:refresh', () => {
        pluginService.refreshPlugins();
        return pluginService.getPlugins().map((p) => ({ id: p.id, metadata: p.metadata, enabled: p.enabled }));
    });
}

function registerContentIpc(): void {
    ipcMain.on('fx:initial-state', (event) => {
        event.returnValue = fxService.getState();
    });
    ipcMain.on('fx:engine-status', (event, status) => {
        if (contentView && event.sender.id === contentView.webContents.id) fxService.setEngineStatus(status);
    });
    ipcMain.on('fx:spectrum', (event, bands: unknown) => {
        if (!spectrumWanted || !contentView || event.sender.id !== contentView.webContents.id) return;
        if (bands !== null && !(Array.isArray(bands) && bands.length <= 128)) return;
        sendToShell('fx:spectrum', bands);
    });

    ipcMain.on('soundcloud:track-update', async (event, payload: unknown) => {
        if (!isTrustedSoundCloudSender(event)) return;
        const update = validateTrackUpdatePayload(payload);
        if (!update) return;

        const { data: track, reason } = update;
        lastTrackInfo = track;

        presenceService.updatePresence(track);
        sendToShell('track:update', track);
        if (reason === 'heartbeat') return;

        pluginService.notifyTrackChange(track as unknown as Record<string, unknown>);
        thumbarService.updateThumbarButtons(mainWindow, track.isPlaying, track.isLiked, contentView);

        if (track.title && track.author && track.duration) {
            await Promise.allSettled([
                lastFmService.updateTrackInfo(
                    { title: track.title, author: track.author, duration: track.duration, elapsed: track.elapsed },
                    track.isPlaying,
                ),
                webhookService.updateTrackInfo(
                    {
                        title: track.title,
                        author: track.author,
                        duration: track.duration,
                        url: track.url,
                        artwork: track.artwork,
                        elapsed: track.elapsed,
                    },
                    track.isPlaying,
                ),
            ]);
        }
    });
}

// ---------------------------------------------------------------- shortcuts

function registerShortcuts(): void {
    const nav = () => contentView?.webContents.navigationHistory;
    shortcutService.register('openSettings', 'F1', 'Open settings', () => sendToShell('ui:toggle-settings'));
    shortcutService.register('toggleFx', 'CommandOrControl+E', 'Toggle audio effects panel', () =>
        sendToShell('ui:toggle-fx'),
    );
    shortcutService.register('focusSearch', 'CommandOrControl+L', 'Focus search', () => {
        mainWindow?.webContents.focus();
        sendToShell('ui:focus-search');
    });
    shortcutService.register('goBack', 'Alt+ArrowLeft', 'Go back', () => nav()?.canGoBack() && nav()?.goBack());
    shortcutService.register(
        'goForward',
        'Alt+ArrowRight',
        'Go forward',
        () => nav()?.canGoForward() && nav()?.goForward(),
    );
    shortcutService.register('refresh', 'CommandOrControl+R', 'Reload SoundCloud', () =>
        contentView?.webContents.reload(),
    );
    shortcutService.register('refreshF5', 'F5', 'Reload SoundCloud', () => contentView?.webContents.reload());
    shortcutService.register('zoomIn', 'CommandOrControl+=', 'Zoom in', () => stepZoom(0.1));
    shortcutService.register('zoomOut', 'CommandOrControl+-', 'Zoom out', () => stepZoom(-0.1));
    shortcutService.register('zoomReset', 'CommandOrControl+0', 'Reset zoom', () => setSetting('uiScale', 1));
    if (devMode) {
        shortcutService.register('devTools', 'F12', 'Developer tools (SoundCloud)', () =>
            contentView?.webContents.openDevTools({ mode: 'detach' }),
        );
        shortcutService.register('devToolsShell', 'Shift+F12', 'Developer tools (shell)', () =>
            mainWindow?.webContents.openDevTools({ mode: 'detach' }),
        );
    }
}

function stepZoom(delta: number): void {
    const current = Number(store.get('uiScale', 1)) || 1;
    setSetting('uiScale', Math.round(Math.min(2, Math.max(0.5, current + delta)) * 100) / 100);
}

function relaunch(): void {
    isQuitting = true;
    app.relaunch();
    app.quit();
}

// ---------------------------------------------------------------- window

async function createWindow(): Promise<void> {
    const windowState = windowStateManager({ defaultWidth: 1360, defaultHeight: 860 });
    const palette = shellPalette();

    mainWindow = new BrowserWindow({
        x: windowState.x,
        y: windowState.y,
        width: windowState.width,
        height: windowState.height,
        minWidth: 960,
        minHeight: 620,
        show: false,
        title: 'SoundCloud Client',
        icon: path.join(RESOURCES_PATH, 'icons', 'soundcloud-win.ico'),
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: palette.background, symbolColor: palette.symbol, height: TITLEBAR_HEIGHT },
        backgroundColor: palette.background,
        webPreferences: {
            preload: path.join(__dirname, 'shell', 'preload.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            devTools: devMode,
            spellcheck: false,
        },
    });
    windowState.manage(mainWindow);
    mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    mainWindow.on('close', (event) => {
        if (isQuitting) return;
        const action = store.get('closeAction', 'ask');
        if (action === 'quit') return;
        event.preventDefault();
        if (action === 'tray') {
            setupTray();
            mainWindow?.hide();
        } else {
            // first close: ask, and the shell can remember the answer
            showWindow();
            sendToShell('ui:close-prompt');
        }
    });
    // never block a Windows logoff/shutdown with the close prompt
    mainWindow.on('session-end', () => {
        isQuitting = true;
    });
    mainWindow.on('minimize', () => {
        if (store.get('minimizeToTray')) mainWindow?.hide();
    });
    mainWindow.on('closed', () => {
        mainWindow = null;
    });
    mainWindow.once('ready-to-show', () => mainWindow?.show());

    // --- SoundCloud view
    const accountId = store.get('currentAccountId', 'default');
    const partition = accountId === 'default' ? undefined : `persist:sc_${accountId}`;
    const contentSession = partition ? electronSession.fromPartition(partition) : electronSession.defaultSession;
    configureSession(contentSession);

    contentView = new WebContentsView({
        webPreferences: {
            ...(partition ? { partition } : {}),
            preload: path.join(__dirname, 'content', 'preload.js'),
            contextIsolation: true,
            sandbox: false,
            nodeIntegration: false,
            devTools: devMode,
            spellcheck: false,
            backgroundThrottling: false,
        },
    });
    contentView.setBorderRadius(18);
    contentView.setVisible(false);
    contentView.setBackgroundColor(isDarkTheme ? '#0c0c0d' : '#ffffff');
    mainWindow.contentView.addChildView(contentView);
    const contents = contentView.webContents;
    contents.setUserAgent(USER_AGENT);

    // --- services that need the view
    lastFmService = new LastFmService(contentView, store);
    pluginService.setContentView(contentView);
    shortcutService.attachToWebContents(contents);
    shortcutService.attachToWebContents(mainWindow.webContents);
    proxyService = new ProxyService(contents.session, store, queueToastNotification);

    // external links open in the browser, SoundCloud popups stay in-app
    contents.setWindowOpenHandler(({ url }) => {
        const internal = soundcloudUrl(url);
        if (internal) {
            navigateInApp(internal);
        } else if (/^https:\/\//.test(url)) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    const sendNavState = () => sendToShell('nav:state', navState());
    contents.on('did-navigate', sendNavState);
    contents.on('did-navigate-in-page', sendNavState);
    contents.on('did-start-loading', sendNavState);
    contents.on('did-stop-loading', sendNavState);
    contents.on('did-fail-load', sendNavState);
    contents.on('dom-ready', () => {
        refreshContentStyle();
        contents.setZoomFactor(Number(store.get('uiScale', 1)) || 1);
        sendToContent('fx:state', fxService.getState());
        sendToContent('fx:spectrum-enabled', spectrumWanted);
    });
    contents.on('did-finish-load', async () => {
        try {
            const lang = await contents.executeJavaScript(`document.documentElement.getAttribute('lang') || 'en'`);
            translationService.setLanguage(lang);
            await contents.executeJavaScript(audioMonitorScript);
            pluginService.injectAllContentScripts();
            await lastFmService.authenticate();
        } catch (error) {
            console.error('Post-load setup failed:', error);
        }
    });
    contents.on('render-process-gone', (_e, details) => {
        console.error('SoundCloud renderer gone:', details.reason);
        queueToastNotification('SoundCloud crashed, reloading…', 'error');
        setTimeout(() => contents.reload(), 800);
    });

    await mainWindow.loadFile(path.join(__dirname, 'shell', 'index.html'));

    adBlockerSession = contentSession;
    if (store.get('adBlocker')) await setAdBlocker(true);
    await proxyService.apply();

    const startPage = soundcloudUrl(String(store.get('startPage', '/discover'))) ?? `${SOUNDCLOUD_ORIGIN}/discover`;
    contents.loadURL(startPage).catch((err) => console.error('Initial load failed:', err?.message));
}

function startAccountPoller(): void {
    setInterval(async () => {
        if (!contentView) return;
        try {
            const username = await contentView.webContents.executeJavaScript(`
                (() => {
                    const el = document.querySelector('.header__userNav [data-menu-name="profile"]') ||
                               document.querySelector('.header__userNavUsernameButton');
                    return el && el.href ? el.href.split('/').filter(Boolean).pop() : null;
                })()
            `);
            if (typeof username !== 'string' || !username.trim()) return;
            const accounts = store.get('accounts') as { id: string; name: string }[];
            const current = store.get('currentAccountId', 'default');
            const account = accounts.find((a) => a.id === current);
            if (account && account.name !== username) {
                account.name = username;
                store.set('accounts', [...accounts]);
                sendToShell('accounts:updated');
            }
        } catch {
            /* page mid-navigation */
        }
    }, 8000);
}

// ---------------------------------------------------------------- boot

async function init(): Promise<void> {
    try {
        await components.whenReady();
    } catch (error) {
        console.error('Widevine CDM failed to initialise:', error);
    }

    Menu.setApplicationMenu(null);

    translationService = new TranslationService();
    themeService = new ThemeService(store);
    pluginService = new PluginService(store);
    webhookService = new WebhookService(store);
    thumbarService = new ThumbarService(translationService);
    shortcutService = new ShortcutService();
    fxService = new FxService(store);
    presenceService = new PresenceService(store, translationService);

    registerShellIpc();
    registerContentIpc();
    registerShortcuts();

    presenceService.on('status', (status) => sendToShell('presence:status', status));
    fxService.on('state', (state: FxState) => {
        sendToContent('fx:state', state);
        sendToShell('fx:state', { state, activePreset: fxService.matchPreset() });
        presenceService.setPlaybackRate(fxService.effectiveRate());
        presenceService.setEffectsLabel(effectsLabel());
    });
    fxService.on('engine-status', (status) => sendToShell('fx:engine-status', status));
    themeService.onCustomThemeUpdated(() => refreshContentStyle());

    presenceService.setPlaybackRate(fxService.effectiveRate());
    presenceService.setEffectsLabel(effectsLabel());
    presenceService.start();

    await createWindow();

    syncTray();
    setupUpdater();
    startAccountPoller();
}

app.on('ready', init);

app.on('login', (event, _webContents, _details, authInfo, callback) => {
    if (!store.get('proxyEnabled') || !authInfo?.isProxy) return;
    event.preventDefault();
    const proxyData = store.get('proxyData', { user: '', password: '' });
    callback(proxyData.user || '', proxyData.password || '');
});

app.on('window-all-closed', () => app.quit());

app.on('before-quit', () => {
    isQuitting = true;
    shortcutService?.destroy();
    destroyTray();
    presenceService?.destroy().catch(() => {});
});

app.on('second-instance', showWindow);
