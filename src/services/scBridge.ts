import { BrowserWindow, type Session } from 'electron';
import { EventEmitter } from 'events';

export const API_BASE = 'https://api-v2.soundcloud.com/';
const BRIDGE_URL = 'https://soundcloud.com/robots.txt';
const HOME_URL = 'https://soundcloud.com/';
/** SoundCloud's numeric app id, sent inside event-gateway payloads by the web app. */
export const WEB_APP_ID = 46941;
const CONFIG_TTL = 6 * 60 * 60 * 1000;
const API_URLS = { urls: ['https://api-v2.soundcloud.com/*'] };

export interface ScConfig {
    clientId: string;
    appVersion: string;
    fetchedAt: number;
}

export interface ScRequest {
    method?: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    contentType?: string;
    raw?: boolean;
    noAuth?: boolean;
}

export interface ScResponse {
    status: number;
    data: unknown;
}

interface PageResponse extends ScResponse {
    blocked?: boolean;
}

/** What the UI gets back for a request SoundCloud's bot check stopped. */
export const BLOCKED = { blocked: true } as const;

interface NetOutcome {
    status: number;
    error?: string;
}

/** A failure with the HTTP status the UI should react to (403 = bot check, 0 = network). */
export class BridgeError extends Error {
    constructor(
        message: string,
        public readonly status: number,
    ) {
        super(message);
    }
}

/**
 * Every API call goes out from a real soundcloud.com document in the user's session, so
 * the request is indistinguishable from the web app's own: same origin and referrer,
 * same cookies, same UA and client hints, the DataDome client id header, and the same
 * client_id / app_version / app_locale query params. A tiny same-origin page
 * (robots.txt) is used instead of the full site so nothing else runs in the background.
 */
export class ScBridge extends EventEmitter {
    private win: BrowserWindow | null = null;
    private ready: Promise<void> | null = null;
    private config: ScConfig | null = null;
    private configPromise: Promise<ScConfig> | null = null;
    private refreshing: Promise<void> | null = null;
    private lastBlockedEmit = 0;
    /**
     * What the network layer actually got for each API url. When SoundCloud's bot
     * protection answers, its 403 carries no CORS headers, so inside the page fetch()
     * only sees "Failed to fetch" — indistinguishable from being offline. The main
     * process still sees the real status.
     */
    private observed = new Map<string, NetOutcome>();

    constructor(
        private readonly session: Session,
        private readonly userAgent: string,
    ) {
        super();
        // headers are the last point the real status is visible: when CORS then rejects the
        // response, only onErrorOccurred (net::ERR_FAILED) follows, never onCompleted
        session.webRequest.onHeadersReceived(API_URLS, (d, cb) => {
            this.observe(d.url, { status: d.statusCode });
            cb({});
        });
        session.webRequest.onErrorOccurred(API_URLS, (d) => {
            if (!this.observed.has(d.url)) this.observe(d.url, { status: 0, error: d.error });
        });
    }

    private observe(url: string, info: NetOutcome): void {
        this.observed.set(url, info);
        if (this.observed.size > 200) this.observed.delete(this.observed.keys().next().value!);
    }

    /** The network-level outcome for a url; events can land a moment after fetch() rejects. */
    private async outcome(url: string): Promise<NetOutcome | null> {
        for (let i = 0; i < 6; i++) {
            const hit = this.observed.get(url);
            if (hit) return hit;
            await new Promise((r) => setTimeout(r, 25));
        }
        return null;
    }

    /** The bot check's own page for the last block, when SoundCloud handed one out. */
    public lastChallenge: string | null = null;

    private emitBlocked(challengeUrl: string | null = null): void {
        if (challengeUrl) this.lastChallenge = challengeUrl;
        // a page fires many requests at once; one prompt is enough
        if (Date.now() - this.lastBlockedEmit < 20000) return;
        this.lastBlockedEmit = Date.now();
        this.emit('blocked', { challengeUrl: this.lastChallenge });
    }

    /**
     * Reads the challenge page out of a blocked API response. Inside the bridge page the
     * 403 is unreadable (no CORS headers), so the same request is repeated once from the
     * main process, where the body is visible: DataDome answers {"url": "<challenge>"}.
     */
    private async challengeFor(
        url: string,
        method: string,
        body?: string,
        contentType?: string,
    ): Promise<string | null> {
        try {
            const headers: Record<string, string> = {
                Accept: 'application/json, text/javascript, */*; q=0.01',
                Origin: 'https://soundcloud.com',
                Referer: HOME_URL,
            };
            const [token, dd] = await Promise.all([this.getCookie('oauth_token'), this.getCookie('datadome')]);
            if (token) headers.Authorization = `OAuth ${token}`;
            if (dd) headers['x-datadome-clientid'] = dd;
            if (contentType) headers['Content-Type'] = contentType;
            const res = await this.session.fetch(url, { method, headers, body, credentials: 'omit' });
            this.observed.delete(url);
            if (res.status !== 403) return null;
            const data = (await res.json().catch(() => null)) as { url?: unknown } | null;
            const challenge = typeof data?.url === 'string' ? data.url : '';
            return /^https:\/\/[a-z0-9.-]*captcha-delivery\.com\//i.test(challenge) ? challenge : null;
        } catch {
            return null;
        }
    }

    public getSession(): Session {
        return this.session;
    }

    private ensureWindow(): Promise<void> {
        if (this.ready && this.win && !this.win.isDestroyed()) return this.ready;
        this.win = new BrowserWindow({
            show: false,
            width: 400,
            height: 300,
            webPreferences: {
                session: this.session,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                backgroundThrottling: false,
                images: false,
                spellcheck: false,
            },
        });
        this.win.webContents.setUserAgent(this.userAgent);
        this.win.webContents.setAudioMuted(true);
        this.win.on('closed', () => {
            this.win = null;
            this.ready = null;
        });
        return this.loadBridge();
    }

    /**
     * Points the hidden window back at the bridge page. A load can be aborted when
     * SoundCloud's own page navigates at the same moment (its homepage hops to /discover
     * when signed in), so it retries, and a failed load never sticks as "ready": the next
     * request starts over instead of failing forever.
     */
    private loadBridge(): Promise<void> {
        const wc = this.win!.webContents;
        const attempt = async () => {
            let last: unknown;
            for (let i = 0; i < 3; i++) {
                try {
                    wc.stop();
                    await wc.loadURL(BRIDGE_URL);
                    return;
                } catch (error) {
                    last = error;
                    await new Promise((r) => setTimeout(r, 250 * (i + 1)));
                }
            }
            throw last;
        };
        const ready: Promise<void> = attempt().catch((error) => {
            if (this.ready === ready) this.ready = null;
            throw error;
        });
        this.ready = ready;
        return ready;
    }

    private async exec<T>(script: string): Promise<T> {
        // requests wait out a protection refresh instead of running on a page mid-navigation
        if (this.refreshing) await this.refreshing.catch(() => {});
        const run = async () => {
            await this.ensureWindow();
            const wc = this.win!.webContents;
            if (!wc.getURL().startsWith(HOME_URL)) await this.loadBridge();
            return wc.executeJavaScript(script, true) as Promise<T>;
        };
        try {
            return await run();
        } catch {
            // the page went away under the script (navigation, crash): reload once and retry
            if (this.win && !this.win.isDestroyed()) await this.loadBridge().catch(() => {});
            else this.ready = null;
            return run();
        }
    }

    /** Reads the API client id and app version the live web app is using. */
    public async getConfig(force = false): Promise<ScConfig> {
        if (!force && this.config && Date.now() - this.config.fetchedAt < CONFIG_TTL) return this.config;
        if (this.configPromise) return this.configPromise;
        this.configPromise = (async () => {
            const read = () =>
                this.exec<{ status: number; html: string }>(
                    `fetch(${JSON.stringify(HOME_URL)}, { credentials: 'include' })
                        .then(async (r) => ({ status: r.status, html: await r.text() }))
                        .catch(() => ({ status: 0, html: '' }))`,
                );
            const parse = (html: string) => ({
                clientId: /"hydratable":"apiClient","data":\{"id":"([A-Za-z0-9]{20,})"/.exec(html)?.[1],
                appVersion: /__sc_version\s*=\s*"(\d+)"/.exec(html)?.[1] ?? '',
            });
            let page = await read();
            let found = parse(page.html);
            if (!found.clientId && page.status === 403) {
                // the homepage itself is behind the bot check: let its tag run, then try again
                await this.refreshProtection();
                page = await read();
                found = parse(page.html);
            }
            if (!found.clientId) {
                if (page.status === 403) {
                    this.emitBlocked();
                    throw new BridgeError('SoundCloud wants to check you’re human', 403);
                }
                throw new BridgeError('Could not reach SoundCloud', page.status === 0 ? 0 : 502);
            }
            this.config = { clientId: found.clientId, appVersion: found.appVersion, fetchedAt: Date.now() };
            return this.config;
        })().finally(() => {
            this.configPromise = null;
        });
        return this.configPromise;
    }

    public async getCookie(name: string): Promise<string | null> {
        const cookies = await this.session.cookies.get({ url: HOME_URL, name });
        return cookies[0]?.value ?? null;
    }

    public async isLoggedIn(): Promise<boolean> {
        return !!(await this.getCookie('oauth_token'));
    }

    private async buildUrl(req: ScRequest, cfg: ScConfig): Promise<string> {
        const url = new URL(req.path, API_BASE);
        if (url.hostname !== 'api-v2.soundcloud.com') throw new Error('Only api-v2 requests are allowed');
        for (const [k, v] of Object.entries(req.query ?? {})) {
            if (v !== undefined) url.searchParams.set(k, String(v));
        }
        // the web app appends these to every call, in this order
        url.searchParams.set('client_id', cfg.clientId);
        if (!req.raw) {
            if (cfg.appVersion) url.searchParams.set('app_version', cfg.appVersion);
            url.searchParams.set('app_locale', 'en');
        }
        return url.toString();
    }

    public async request(req: ScRequest, attempt = 0): Promise<ScResponse> {
        const cfg = await this.getConfig();
        const url = await this.buildUrl(req, cfg);
        const payload = {
            url,
            method: req.method ?? 'GET',
            body:
                req.body === undefined ? undefined : typeof req.body === 'string' ? req.body : JSON.stringify(req.body),
            contentType: req.body === undefined ? undefined : (req.contentType ?? 'application/json'),
            noAuth: !!req.noAuth,
        };

        const res = await this.exec<PageResponse>(`(async (req) => {
            const cookie = (name) => {
                const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
                return m ? decodeURIComponent(m[1]) : null;
            };
            const headers = { Accept: 'application/json, text/javascript, */*; q=0.01' };
            const token = cookie('oauth_token');
            if (token && !req.noAuth) headers.Authorization = 'OAuth ' + token;
            const dd = cookie('datadome');
            if (dd) headers['x-datadome-clientid'] = dd;
            if (req.contentType) headers['Content-Type'] = req.contentType;
            try {
                const r = await fetch(req.url, { method: req.method, headers, body: req.body, credentials: 'omit' });
                const text = await r.text();
                let data = null;
                try { data = text ? JSON.parse(text) : null; } catch { data = text; }
                const blocked = r.status === 403 && typeof data === 'object' && data && 'url' in data && /captcha|datadome/i.test(String(data.url));
                return { status: r.status, data, blocked };
            } catch (e) {
                return { status: 0, data: String(e && e.message || e) };
            }
        })(${JSON.stringify(payload)})`);

        if (res.status === 0) {
            // fetch() rejected: find out whether the request ever got an answer
            const seen = await this.outcome(url);
            if (seen && seen.status > 0) {
                res.status = seen.status;
                res.data = null;
                // the API's own errors are readable; a CORS-less 403 is the bot check
                res.blocked = seen.status === 403;
            }
        }
        this.observed.delete(url);

        if (res.blocked && attempt === 0) {
            // DataDome wants a fresh challenge: run the real page once so its tag refreshes
            // the cookie, then retry. If it still blocks, the challenge window opens.
            await this.refreshProtection();
            return this.request(req, attempt + 1);
        }
        if (res.blocked) {
            const fromPage = (res.data as { url?: unknown } | null)?.url;
            const challenge =
                typeof fromPage === 'string'
                    ? fromPage
                    : await this.challengeFor(url, payload.method, payload.body, payload.contentType);
            this.emitBlocked(challenge);
            return { status: 403, data: BLOCKED };
        }

        if (res.status === 401 && attempt === 0 && !req.raw) {
            // an expired client id also answers 401: refetch it once before giving up
            await this.getConfig(true).catch(() => {});
            const retry = await this.request(req, attempt + 1);
            if (retry.status === 401) this.emit('unauthorized');
            return retry;
        }
        return { status: res.status, data: res.data };
    }

    /** Loads the real homepage in the hidden bridge so SoundCloud's bot-protection tag runs. */
    private async refreshProtection(): Promise<void> {
        if (this.refreshing) return this.refreshing;
        this.refreshing = (async () => {
            await this.ensureWindow();
            const wc = this.win!.webContents;
            const before = await this.getCookie('datadome');
            await wc.loadURL(HOME_URL).catch(() => {});
            // the tag usually renews the cookie within a second or two
            for (let waited = 0; waited < 6000; waited += 250) {
                await new Promise((r) => setTimeout(r, 250));
                const now = await this.getCookie('datadome');
                if (now && now !== before && waited >= 750) break;
            }
            await this.loadBridge().catch(() => {});
        })().finally(() => {
            this.refreshing = null;
        });
        return this.refreshing;
    }

    /** After login/logout the bridge reloads so it sees the new cookies. */
    public async reset(): Promise<void> {
        this.config = null;
        this.lastChallenge = null;
        if (this.win && !this.win.isDestroyed()) await this.loadBridge().catch(() => {});
    }

    public destroy(): void {
        if (this.win && !this.win.isDestroyed()) this.win.destroy();
        this.win = null;
    }
}
