import {
    app,
    BrowserWindow,
    Menu,
    ipcMain,
    Tray,
    nativeImage,
    net,
    protocol,
    shell,
    components,
    session as electronSession,
    type IpcMainEvent,
    type IpcMainInvokeEvent,
} from 'electron';
import path = require('path');
import * as fs from 'fs';
import { Readable } from 'stream';
import { pathToFileURL } from 'url';
import { ProxyService } from './services/proxyService';
import { PresenceService } from './services/presenceService';
import { LastFmService } from './services/lastFmService';
import { TranslationService } from './services/translationService';
import { ThumbarService } from './services/thumbarService';
import { WebhookService } from './services/webhookService';
import { ShortcutService } from './services/shortcutService';
import { FxService } from './services/fxService';
import { ScBridge, BridgeError, BLOCKED, type ScRequest } from './services/scBridge';
import { ChallengeWindow } from './services/challengeWindow';
import { SeparatorService, isModelId, sanitizeMeta, type ModelId } from './services/separatorService';
import { LocalLibrary } from './services/localLibrary';
import { AuthService } from './services/authService';
import { TelemetryService, type AudioEventInput } from './services/telemetryService';
import type { FxState } from './shared/fxTypes';
import { validateTrackInfo } from './shared/validation';

const Store = require('electron-store');
const { autoUpdater } = require('electron-updater');
const windowStateManager = require('electron-window-state');

export const RESOURCES_PATH = app.isPackaged
    ? path.join(process.resourcesPath, 'assets')
    : path.join(__dirname, '../assets');
const APP_DIR = path.join(__dirname, 'app');

const store = new Store({
    defaults: {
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
        uiScale: 1,
        rightPanel: 'none',
        fxRemember: true,
        fxSpectrum: true,
        instrumentalAutoAdd: false,
        instrumentalModel: 'best',
        glow: true,
        autoplay: true,
        volume: 0.8,
        audioQuality: 'high',
        normalize: 'loud',
        startPage: 'home',
        accounts: [{ id: 'default', name: 'Main Account' }],
        currentAccountId: 'default',
    },
    clearInvalidConfig: true,
    encryptionKey: 'soundcloud-client-config',
});

const devMode = process.argv.includes('--dev');
const TITLEBAR_HEIGHT = 44;

// Same UA and client hints as the Chromium we ship, so every request (API, media,
// sign-in) presents as one consistent browser.
const chromeMajor = (process.versions.chrome || '146').split('.')[0];
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
app.userAgentFallback = USER_AGENT;
app.setAppUserModelId('com.soundcloud-client.desktop');

protocol.registerSchemesAsPrivileged([
    {
        scheme: 'app',
        privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
]);

if (!app.requestSingleInstanceLock()) {
    app.quit();
    process.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let isDarkTheme = store.get('theme') !== 'light';

let translationService: TranslationService;
let proxyService: ProxyService;
let presenceService: PresenceService;
let lastFmService: LastFmService;
let webhookService: WebhookService;
let thumbarService: ThumbarService;
let shortcutService: ShortcutService;
let fxService: FxService;
let bridge: ScBridge;
let auth: AuthService;
let telemetry: TelemetryService;
let challenge: ChallengeWindow;
let separator: SeparatorService;
let library: LocalLibrary;

// ---------------------------------------------------------------- helpers

function sendToApp(channel: string, ...args: unknown[]): void {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
}

export function queueToastNotification(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    sendToApp('toast', { message, kind });
}

function sendCommand(command: string): void {
    sendToApp('player:command', command);
}

function isFromApp(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    return !!mainWindow && event.sender.id === mainWindow.webContents.id;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payloads are validated per handler
function onApp(channel: string, handler: (...args: any[]) => void): void {
    ipcMain.on(channel, (event, ...args) => {
        if (isFromApp(event)) handler(...args);
    });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payloads are validated per handler
function handleApp(channel: string, handler: (...args: any[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args) => {
        if (!isFromApp(event)) throw new Error('Blocked IPC sender');
        return handler(...args);
    });
}

function showWindow(): void {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
}

function palette() {
    return isDarkTheme ? { background: '#020203', symbol: '#f7f7f8' } : { background: '#ebebee', symbol: '#0a0a0c' };
}

function applyWindowTheme(): void {
    if (!mainWindow) return;
    const p = palette();
    mainWindow.setBackgroundColor(p.background);
    try {
        mainWindow.setTitleBarOverlay({ color: p.background, symbolColor: p.symbol, height: TITLEBAR_HEIGHT });
    } catch {
        /* overlay unsupported */
    }
}

function fmt(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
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

// ---------------------------------------------------------------- sessions

function configureSession(target: Electron.Session, isAppSession: boolean): void {
    // the Accept-Language header and navigator.languages come from the same list, like a browser's
    target.setUserAgent(USER_AGENT, app.getPreferredSystemLanguages().join(',') || 'en-US');
    target.webRequest.onBeforeSendHeaders(
        {
            urls: [
                'https://*.soundcloud.com/*',
                'https://soundcloud.com/*',
                'https://*.soundcloud.cloud/*',
                'https://*.sndcdn.com/*',
            ],
        },
        (details, cb) => {
            const headers = details.requestHeaders;
            // client hints are left as Chromium sends them, so they match what pages read from
            // navigator.userAgentData; rewriting them is the kind of mismatch bot checks look for
            // streams and artwork fetched by our player present like the web app's
            if (isAppSession && mainWindow && details.webContentsId === mainWindow.webContents.id) {
                if (headers['Origin']) headers['Origin'] = 'https://soundcloud.com';
                headers['Referer'] = 'https://soundcloud.com/';
            }
            cb({ requestHeaders: headers });
        },
    );
    target.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(['media', 'mediaKeySystem', 'fullscreen', 'clipboard-sanitized-write'].includes(permission));
    });
}

/** Serves an audio file with byte ranges, so the player can seek in it. */
async function serveAudio(file: string | null, request: Request): Promise<Response> {
    const stat = file ? await fs.promises.stat(file).catch(() => null) : null;
    if (!file || !stat?.isFile()) return new Response('Not found', { status: 404 });
    const size = stat.size;
    const headers: Record<string, string> = {
        'Content-Type': 'audio/wav',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
    };
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
    let start = 0;
    let end = size - 1;
    if (range && (range[1] || range[2])) {
        if (range[1]) {
            start = Number(range[1]);
            if (range[2]) end = Math.min(size - 1, Number(range[2]));
        } else {
            start = Math.max(0, size - Number(range[2]));
        }
        if (start > end || start >= size) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = String(end - start + 1);
    const body = Readable.toWeb(fs.createReadStream(file, { start, end })) as ReadableStream;
    return new Response(body, { status: range && (range[1] || range[2]) ? 206 : 200, headers });
}

function registerAppProtocol(target: Electron.Session): void {
    target.protocol.handle('app', async (request) => {
        const url = new URL(request.url);
        if (url.host !== 'client') return new Response('Not found', { status: 404 });
        const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
        // instrumentals: kept ones live in the library, fresh ones in a temp folder until kept
        const local = /^(local|local-temp)\/([^/]+)$/.exec(rel);
        if (local) {
            const name = local[2];
            return serveAudio(local[1] === 'local' ? library.filePath(name) : separator.tempFile(name), request);
        }
        const file = path.normalize(path.join(APP_DIR, rel));
        if (!file.startsWith(APP_DIR + path.sep)) return new Response('Forbidden', { status: 403 });
        const res = await net.fetch(pathToFileURL(file).toString());
        // local files are cheap to read; never let the HTTP cache serve a bundle from a previous version
        const headers = new Headers(res.headers);
        headers.set('Cache-Control', 'no-store');
        return new Response(res.body, { status: res.status, headers });
    });
}

// ---------------------------------------------------------------- updater / tray

function setupUpdater(): void {
    if (!store.get('autoUpdaterEnabled', true) || !app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.removeAllListeners();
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
            { label: 'Show SoundCloud Client', click: showWindow },
            { type: 'separator' },
            { label: 'Play / Pause', click: () => sendCommand('toggle') },
            { label: 'Next', click: () => sendCommand('next') },
            { label: 'Previous', click: () => sendCommand('prev') },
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

function destroyTray(): void {
    tray?.destroy();
    tray = null;
}

function syncTray(): void {
    if (store.get('minimizeToTray') || store.get('closeAction') === 'tray') setupTray();
    else destroyTray();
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
    rightPanel: 'string',
    fxRemember: 'boolean',
    fxSpectrum: 'boolean',
    instrumentalAutoAdd: 'boolean',
    instrumentalModel: 'string',
    glow: 'boolean',
    autoplay: 'boolean',
    volume: 'number',
    audioQuality: 'string',
    normalize: 'string',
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
};
const ENUMS: Record<string, string[]> = {
    theme: ['dark', 'light'],
    closeAction: ['ask', 'tray', 'quit'],
    rightPanel: ['none', 'queue', 'effects'],
    audioQuality: ['high', 'low'],
    normalize: ['off', 'quiet', 'normal', 'loud'],
    startPage: ['home', 'feed', 'library', 'likes', 'history'],
};

function getAllSettings(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(SETTINGS_SCHEMA)) out[key] = store.get(key);
    const proxyData = store.get('proxyData', { user: '', password: '' });
    out.proxyUser = proxyData?.user ?? '';
    out.proxyPassword = proxyData?.password ?? '';
    out.lastFmConnected = !!store.get('lastFmSessionKey');
    return out;
}

let proxyTimer: NodeJS.Timeout | null = null;

async function setSetting(key: string, value: unknown): Promise<{ ok: boolean }> {
    const type = SETTINGS_SCHEMA[key];
    if (!type || typeof value !== type) return { ok: false };
    if (typeof value === 'string' && value.length > 2048) return { ok: false };
    if (typeof value === 'number' && !isFinite(value)) return { ok: false };
    if (ENUMS[key] && !ENUMS[key].includes(value as string)) return { ok: false };

    if (key === 'proxyUser' || key === 'proxyPassword') {
        const proxyData = { ...store.get('proxyData', { user: '', password: '' }) };
        proxyData[key === 'proxyUser' ? 'user' : 'password'] = value;
        store.set('proxyData', proxyData);
    } else {
        store.set(key, value);
    }

    switch (key) {
        case 'theme':
            isDarkTheme = value !== 'light';
            applyWindowTheme();
            break;
        case 'minimizeToTray':
        case 'closeAction':
            syncTray();
            break;
        case 'autoUpdaterEnabled':
            if (value) setupUpdater();
            break;
        case 'uiScale':
            mainWindow?.webContents.setZoomFactor(Math.min(1.6, Math.max(0.7, value as number)));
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
        case 'discordShowEffects':
            presenceService.setEffectsLabel(effectsLabel());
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
            if (proxyTimer) clearTimeout(proxyTimer);
            proxyTimer = setTimeout(() => proxyService.apply(), 600);
            break;
    }

    sendToApp('settings:changed', { key, value });
    return { ok: true };
}

interface PlayerState {
    track: {
        title: string;
        artist: string;
        artwork: string;
        url: string;
        authorUrl: string;
        durationMs: number;
    } | null;
    isPlaying: boolean;
    positionMs: number;
    liked: boolean;
    heartbeat?: boolean;
}

async function onPlayerState(state: PlayerState): Promise<void> {
    if (!state || typeof state !== 'object') return;
    if (!state.track) {
        presenceService.clearActivity();
        thumbarService.update(mainWindow, false, false, false);
        tray?.setToolTip('SoundCloud Client');
        return;
    }

    const info = validateTrackInfo({
        title: state.track.title,
        author: state.track.artist,
        artwork: state.track.artwork,
        elapsed: fmt(Number(state.positionMs) || 0),
        duration: fmt(Number(state.track.durationMs) || 0),
        isPlaying: !!state.isPlaying,
        isLiked: !!state.liked,
        url: state.track.url,
        authorUrl: state.track.authorUrl,
    });
    if (!info) return;

    presenceService.updatePresence(info);
    tray?.setToolTip(`${info.title} — ${info.author}`.slice(0, 120));
    if (state.heartbeat) return;

    thumbarService.update(mainWindow, info.isPlaying, info.isLiked, true);
    await Promise.allSettled([
        store.get('lastFmEnabled')
            ? lastFmService.updateTrackInfo(
                  { title: info.title, author: info.author, duration: info.duration, elapsed: info.elapsed },
                  info.isPlaying,
              )
            : Promise.resolve(),
        webhookService.updateTrackInfo(
            {
                title: info.title,
                author: info.author,
                duration: info.duration,
                url: info.url,
                artwork: info.artwork,
                elapsed: info.elapsed,
            },
            info.isPlaying,
        ),
    ]);
}

// ---------------------------------------------------------------- IPC

const SC_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

function registerIpc(): void {
    // SoundCloud API, always through the bridge page
    handleApp('sc:request', async (req: ScRequest) => {
        if (!req || typeof req.path !== 'string' || req.path.length > 4096) return { status: 400, data: null };
        const method = (req.method ?? 'GET').toUpperCase();
        if (!SC_METHODS.has(method)) return { status: 400, data: null };
        try {
            return await bridge.request({ method, path: req.path, query: req.query, body: req.body, raw: !!req.raw });
        } catch (error) {
            const status = error instanceof BridgeError ? error.status : 0;
            if (status === 403) return { status, data: BLOCKED };
            return { status, data: error instanceof Error ? error.message : String(error) };
        }
    });
    handleApp('sc:session', async () => ({ loggedIn: await bridge.isLoggedIn().catch(() => false) }));
    handleApp('auth:login', () => auth.login());
    handleApp('auth:logout', () => auth.logout());
    handleApp('auth:verify', async () => (await bridge.reopenChallenge()) || showChallenge(true));
    onApp('telemetry:audio', (input: AudioEventInput) => {
        if (!input || typeof input !== 'object') return;
        const foreground = !!mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized();
        telemetry.audio({ ...input, foreground }).catch(() => {});
    });
    onApp('player:state', (state: PlayerState) => {
        onPlayerState(state).catch((e) => console.warn('player state', e));
    });

    // settings
    handleApp('settings:get-all', () => getAllSettings());
    handleApp('settings:set', (key: string, value: unknown) => setSetting(key, value));

    // presence
    handleApp('presence:status', () => presenceService.getStatus());
    onApp('presence:reconnect', () => presenceService.reconnect());

    // effects state (the audio itself runs in the renderer)
    handleApp('fx:get', () => ({
        state: fxService.getState(),
        presets: fxService.getPresets(),
        activePreset: fxService.matchPreset(),
    }));
    handleApp('fx:update', (patch: Partial<FxState>) => fxService.update(patch ?? {}));
    handleApp('fx:preset', (id: string) => fxService.applyPreset(String(id)));
    handleApp('fx:reset', () => fxService.reset());

    // last.fm
    handleApp('lastfm:connect', async () => {
        if (!store.get('lastFmApiKey') || !store.get('lastFmSecret')) {
            return { ok: false, error: 'Enter your API key and secret first' };
        }
        store.set('lastFmEnabled', true);
        const ok = await lastFmService.authenticate();
        sendToApp('settings:changed', { key: 'lastFmConnected', value: ok });
        return { ok };
    });
    handleApp('lastfm:disconnect', () => {
        store.set('lastFmSessionKey', '');
        sendToApp('settings:changed', { key: 'lastFmConnected', value: false });
        return { ok: true };
    });

    // accounts
    handleApp('accounts:get', () => ({
        accounts: store.get('accounts', [{ id: 'default', name: 'Main Account' }]),
        currentAccountId: store.get('currentAccountId', 'default'),
    }));
    onApp('accounts:rename-current', (name: string) => {
        if (typeof name !== 'string' || !name.trim()) return;
        const accounts = store.get('accounts') as { id: string; name: string }[];
        const current = accounts.find((a) => a.id === store.get('currentAccountId', 'default'));
        if (current && current.name !== name) {
            current.name = name.slice(0, 80);
            store.set('accounts', [...accounts]);
        }
    });
    onApp('accounts:switch', (accountId: string) => {
        const accounts = store.get('accounts') as { id: string }[];
        if (!accounts.some((a) => a.id === accountId)) return;
        store.set('currentAccountId', accountId);
        relaunch();
    });
    onApp('accounts:add', () => {
        const id = `acc_${Date.now()}`;
        store.set('accounts', [...store.get('accounts'), { id, name: 'New Account' }]);
        store.set('currentAccountId', id);
        relaunch();
    });

    // app
    // instrumentals + local files
    const id = (v: unknown) => {
        if (typeof v !== 'string' || !/^[a-z0-9-]{8,64}$/i.test(v)) throw new Error('Bad id');
        return v;
    };
    const modelId = (v: unknown): ModelId => {
        if (!isModelId(v)) throw new Error('Bad model');
        return v;
    };
    handleApp('sep:model-status', (model: unknown) => separator.modelStatus(modelId(model)));
    handleApp('sep:download-model', async (model: unknown) => {
        await separator.downloadModel(modelId(model));
        return true;
    });
    handleApp(
        'sep:start',
        (req: { jobId: string; left: Float32Array; right: Float32Array; meta: unknown; model: unknown }) => {
            separator.start(id(req?.jobId), req?.left, req?.right, sanitizeMeta(req?.meta), modelId(req?.model));
            return true;
        },
    );
    handleApp('sep:cancel', (jobId: string) => separator.cancel(id(jobId)));
    handleApp('sep:discard', (jobId: string) => separator.discard(id(jobId)));
    handleApp('sep:keep', (jobId: string) => {
        const job = separator.take(id(jobId));
        if (!job) throw new Error('That instrumental is no longer available');
        return library.add(job);
    });
    handleApp('local:list', () => library.list());
    handleApp('local:remove', (itemId: string) => library.remove(id(itemId)));
    handleApp('local:reveal', (itemId: string) => library.reveal(id(itemId)));
    handleApp('local:export', (itemId: string) => library.exportCopy(id(itemId), mainWindow));

    handleApp('app:info', () => ({
        version: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        devMode,
        shortcuts: shortcutService.getShortcuts(),
    }));
    onApp('app:restart', relaunch);
    handleApp('app:open-external', async (url: string) => {
        try {
            const parsed = new URL(String(url));
            if (parsed.protocol !== 'https:') return false;
            await shell.openExternal(parsed.toString());
            return true;
        } catch {
            return false;
        }
    });
    handleApp('app:close-choice', (choice: { action?: string; remember?: boolean }) => {
        const action = choice?.action === 'tray' ? 'tray' : choice?.action === 'quit' ? 'quit' : null;
        if (!action) return false;
        if (choice.remember) {
            store.set('closeAction', action);
            sendToApp('settings:changed', { key: 'closeAction', value: action });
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
}

let challengeDismissedAt = 0;

/**
 * Opens SoundCloud's bot check in its own window. It opens by itself when a request gets
 * blocked, unless it was just closed unsolved; the UI's "Show the check" always opens it.
 * Once passed, the bridge reloads and the UI retries whatever failed.
 */
async function showChallenge(userAsked = false): Promise<boolean> {
    if (!userAsked && !challenge.isOpen() && Date.now() - challengeDismissedAt < 60_000) return false;
    const solved = await challenge.open(bridge.lastChallenge);
    await bridge.reset();
    if (solved) sendToApp('sc:verified');
    else challengeDismissedAt = Date.now();
    return solved;
}

// ---------------------------------------------------------------- shortcuts

function registerShortcuts(): void {
    shortcutService.register('openSettings', 'F1', 'Settings', () => sendToApp('ui', 'settings'));
    shortcutService.register('toggleFx', 'CommandOrControl+E', 'Effects panel', () => sendToApp('ui', 'effects'));
    shortcutService.register('toggleQueue', 'CommandOrControl+J', 'Queue', () => sendToApp('ui', 'queue'));
    shortcutService.register('focusSearch', 'CommandOrControl+L', 'Search', () => sendToApp('ui', 'search'));
    shortcutService.register('focusSearchK', 'CommandOrControl+K', 'Search', () => sendToApp('ui', 'search'));
    shortcutService.register('goBack', 'Alt+ArrowLeft', 'Go back', () => sendToApp('ui', 'back'));
    shortcutService.register('goForward', 'Alt+ArrowRight', 'Go forward', () => sendToApp('ui', 'forward'));
    shortcutService.register('zoomIn', 'CommandOrControl+=', 'Zoom in', () => stepZoom(0.1));
    shortcutService.register('zoomOut', 'CommandOrControl+-', 'Zoom out', () => stepZoom(-0.1));
    shortcutService.register('zoomReset', 'CommandOrControl+0', 'Reset zoom', () => setSetting('uiScale', 1));
    if (devMode) {
        shortcutService.register('devTools', 'F12', 'Developer tools', () =>
            mainWindow?.webContents.openDevTools({ mode: 'detach' }),
        );
    }
}

function stepZoom(delta: number): void {
    const current = Number(store.get('uiScale', 1)) || 1;
    setSetting('uiScale', Math.round(Math.min(1.6, Math.max(0.7, current + delta)) * 100) / 100);
}

function relaunch(): void {
    isQuitting = true;
    app.relaunch();
    app.quit();
}

// ---------------------------------------------------------------- window

async function createWindow(): Promise<void> {
    const windowState = windowStateManager({ defaultWidth: 1400, defaultHeight: 900 });
    const p = palette();

    mainWindow = new BrowserWindow({
        x: windowState.x,
        y: windowState.y,
        width: windowState.width,
        height: windowState.height,
        minWidth: 980,
        minHeight: 640,
        show: false,
        title: 'SoundCloud Client',
        icon: path.join(RESOURCES_PATH, 'icons', 'soundcloud-win.ico'),
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: p.background, symbolColor: p.symbol, height: TITLEBAR_HEIGHT },
        backgroundColor: p.background,
        webPreferences: {
            preload: path.join(__dirname, 'preload', 'app.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            devTools: devMode,
            spellcheck: false,
            backgroundThrottling: false,
            autoplayPolicy: 'no-user-gesture-required',
        },
    });
    windowState.manage(mainWindow);
    mainWindow.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith('app://client/')) e.preventDefault();
    });
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//.test(url)) shell.openExternal(url).catch(() => {});
        return { action: 'deny' };
    });

    mainWindow.on('close', (event) => {
        if (isQuitting) return;
        const action = store.get('closeAction', 'ask');
        if (action === 'quit') return;
        event.preventDefault();
        if (action === 'tray') {
            setupTray();
            mainWindow?.hide();
        } else {
            showWindow();
            sendToApp('ui', 'close-prompt');
        }
    });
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
    mainWindow.webContents.on('did-finish-load', () => {
        mainWindow?.webContents.setZoomFactor(Number(store.get('uiScale', 1)) || 1);
    });
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
        console.error('Renderer gone:', details.reason);
        setTimeout(() => mainWindow?.webContents.reload(), 500);
    });
    shortcutService.attachToWebContents(mainWindow.webContents);

    await mainWindow.loadURL('app://client/index.html');
}

// ---------------------------------------------------------------- boot

async function init(): Promise<void> {
    try {
        await components.whenReady();
    } catch (error) {
        console.error('Widevine CDM failed to initialise:', error);
    }

    Menu.setApplicationMenu(null);

    const accountId = store.get('currentAccountId', 'default');
    const appSession = electronSession.defaultSession;
    const scSession = accountId === 'default' ? appSession : electronSession.fromPartition(`persist:sc_${accountId}`);
    configureSession(appSession, true);
    if (scSession !== appSession) configureSession(scSession, false);
    registerAppProtocol(appSession);

    translationService = new TranslationService();
    webhookService = new WebhookService(store);
    shortcutService = new ShortcutService();
    fxService = new FxService(store);
    presenceService = new PresenceService(store, translationService);
    lastFmService = new LastFmService(() => mainWindow, store);
    thumbarService = new ThumbarService(translationService, RESOURCES_PATH, sendCommand);
    proxyService = new ProxyService(
        scSession === appSession ? [appSession] : [appSession, scSession],
        store,
        queueToastNotification,
    );
    bridge = new ScBridge(scSession, USER_AGENT, () => mainWindow);
    auth = new AuthService(bridge, () => mainWindow, USER_AGENT);
    telemetry = new TelemetryService(bridge);
    challenge = new ChallengeWindow(scSession, USER_AGENT, () => mainWindow);
    separator = new SeparatorService();
    library = new LocalLibrary();

    registerIpc();
    registerShortcuts();

    presenceService.on('status', (status) => sendToApp('presence:status', status));
    fxService.on('state', (state: FxState) => {
        sendToApp('fx:state', { state, activePreset: fxService.matchPreset() });
        presenceService.setPlaybackRate(fxService.effectiveRate());
        presenceService.setEffectsLabel(effectsLabel());
    });
    auth.on('changed', (loggedIn: boolean) => sendToApp('session:changed', { loggedIn }));
    // the website's own protection tag shows its challenge in the bridge window
    bridge.on('challenge', () => sendToApp('sc:blocked'));
    bridge.on('verified', () => sendToApp('sc:verified'));
    bridge.on('hardblock', () => sendToApp('sc:hardblock'));
    // fallback when the tag couldn't: the app's own challenge window
    bridge.on('blocked', () => {
        sendToApp('sc:blocked');
        showChallenge().catch(() => {});
    });
    separator.on('model-progress', (p) => sendToApp('sep:model-progress', p));
    separator.on('progress', (p) => sendToApp('sep:progress', p));
    separator.on('done', (p) => sendToApp('sep:done', p));
    separator.on('error', (p) => sendToApp('sep:error', p));
    library.on('changed', () => sendToApp('local:changed'));
    bridge.on('unauthorized', () => sendToApp('session:changed', { loggedIn: false, expired: true }));

    presenceService.setPlaybackRate(fxService.effectiveRate());
    presenceService.setEffectsLabel(effectsLabel());
    presenceService.start();
    await proxyService.apply();

    // warm the bridge and client config while the UI boots
    bridge.getConfig().catch((e) => console.warn('SoundCloud config:', e?.message));

    await createWindow();

    syncTray();
    setupUpdater();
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
    fxService?.flush();
    shortcutService?.destroy();
    destroyTray();
    bridge?.destroy();
    separator?.destroy();
    presenceService?.destroy().catch(() => {});
});

app.on('second-instance', showWindow);
