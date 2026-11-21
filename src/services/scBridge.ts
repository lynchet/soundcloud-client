import { BrowserWindow, type Session } from 'electron';
import { EventEmitter } from 'events';

export const API_BASE = 'https://api-v2.soundcloud.com/';
const BRIDGE_URL = 'https://soundcloud.com/robots.txt';
const HOME_URL = 'https://soundcloud.com/';
/** SoundCloud's numeric app id, sent inside event-gateway payloads by the web app. */
export const WEB_APP_ID = 46941;
const CONFIG_TTL = 6 * 60 * 60 * 1000;
const API_URLS = { urls: ['https://api-v2.soundcloud.com/*'] };
/** console prefix the bridge page uses to report the protection tag's events */
const TAG_MARK = '__sc_dd__:';
/** requests in flight at once, like a browser's per-host connection limit */
const MAX_IN_FLIGHT = 6;

export interface ScConfig {
    clientId: string;
    appVersion: string;
    fetchedAt: number;
    /** the website's own DataDome tag: its inline config script and the tag's URL */
    tag: { inline: string; src: string } | null;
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
    /** DataDome's status header: low byte 1 = challenge, 2 = hard block, 3 = device check */
    ddb?: string | null;
}

interface NetOutcome {
    status: number;
    error?: string;
}

/** What the UI gets back for a request SoundCloud's bot check stopped. */
export const BLOCKED = { blocked: true } as const;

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
 *
 * The page also runs the website's own bot-protection tag with the website's own config,
 * so SoundCloud sees one consistent browser that keeps its protection session fresh, the
 * same as soundcloud.com in a tab. When the tag puts up a challenge, this window is shown
 * so it can be solved right where the blocked request came from.
 */
export class ScBridge extends EventEmitter {
    private win: BrowserWindow | null = null;
    private ready: Promise<void> | null = null;
    private config: ScConfig | null = null;
    private configPromise: Promise<ScConfig> | null = null;
    private refreshing: Promise<void> | null = null;
    private lastBlockedEmit = 0;
    /** whether the protection tag is running in the current page */
    private tagReady = false;
    private tagBooting: Promise<void> | null = null;
    /** while the tag's challenge is on screen, new requests wait instead of piling on */
    private challenge: { shown: number; release: () => void; done: Promise<void> } | null = null;
    private tagWaiters: { mark: string; resolve: (detail: string) => void }[] = [];
    private inFlight = 0;
    private queue: (() => void)[] = [];
    private destroying = false;
    /**
     * What the network layer actually got for each API url. When SoundCloud's bot
     * protection answers, its 403 carries no CORS headers, so inside the page fetch()
     * only sees "Failed to fetch" — indistinguishable from being offline. The main
     * process still sees the real status.
     */
    private observed = new Map<string, NetOutcome>();

    /** The bot check's own page for the last block, when SoundCloud handed one out. */
    public lastChallenge: string | null = null;

    constructor(
        private readonly session: Session,
        private readonly userAgent: string,
        private readonly parent: () => BrowserWindow | null = () => null,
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

    /** Fallback when the tag couldn't show a challenge itself: the app opens its own window. */
    private emitBlocked(challengeUrl: string | null = null): void {
        if (challengeUrl) this.lastChallenge = challengeUrl;
        // a page fires many requests at once; one prompt is enough
        if (Date.now() - this.lastBlockedEmit < 20000) return;
        this.lastBlockedEmit = Date.now();
        this.emit('blocked', { challengeUrl: this.lastChallenge });
    }

    public getSession(): Session {
        return this.session;
    }

    private ensureWindow(): Promise<void> {
        if (this.ready && this.win && !this.win.isDestroyed()) return this.ready;
        this.win = new BrowserWindow({
            show: false,
            width: 460,
            height: 640,
            minWidth: 360,
            minHeight: 480,
            title: 'Quick check',
            autoHideMenuBar: true,
            backgroundColor: '#0e0e10',
            webPreferences: {
                session: this.session,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                backgroundThrottling: false,
                spellcheck: false,
            },
        });
        const win = this.win;
        win.setMenu(null);
        win.webContents.setUserAgent(this.userAgent);
        win.webContents.setAudioMuted(true);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('console-message', (e) => {
            const message = e.message ?? '';
            if (message.startsWith(TAG_MARK)) this.onTagEvent(message.slice(TAG_MARK.length));
        });
        win.webContents.on('did-start-navigation', (e) => {
            if (!e.isMainFrame || e.isSameDocument) return;
            this.tagReady = false;
            this.endChallenge(false);
        });
        // closing the challenge only hides it; the page keeps serving requests
        win.on('close', (e) => {
            if (this.destroying) return;
            e.preventDefault();
            this.endChallenge(false);
        });
        win.on('closed', () => {
            this.win = null;
            this.ready = null;
            this.tagReady = false;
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
                    // the tag starts in the background; requests don't wait for it
                    if (this.config?.tag) this.bootTag(this.config.tag).catch(() => {});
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

    /**
     * Starts the website's DataDome tag in the bridge page, configured exactly as
     * soundcloud.com configures it, and forwards the tag's events to the main process.
     */
    private bootTag(tag: { inline: string; src: string }): Promise<void> {
        if (this.tagReady) return Promise.resolve();
        if (this.tagBooting) return this.tagBooting;
        const wc = this.win!.webContents;
        const events = [
            ['dd_ready', 'ready'],
            ['dd_response_displayed', 'displayed'],
            ['dd_captcha_displayed', 'displayed'],
            ['dd_blocked', 'blocked'],
            ['dd_response_passed', 'passed'],
            ['dd_captcha_passed', 'passed'],
            ['dd_response_error', 'error'],
            ['dd_response_unload', 'unload'],
        ];
        const ready = this.waitForTag('ready', 5000);
        this.tagBooting = wc
            .executeJavaScript(
                `(() => {
                    if (window.__scTag) return;
                    window.__scTag = true;
                    const mark = ${JSON.stringify(TAG_MARK)};
                    for (const [name, kind] of ${JSON.stringify(events)}) {
                        window.addEventListener(name, (e) => {
                            let detail = '';
                            try { detail = JSON.stringify((e && e.detail) || {}).slice(0, 300); } catch {}
                            console.log(mark + kind + ':' + detail);
                        });
                    }
                    const config = document.createElement('script');
                    config.textContent = ${JSON.stringify(tag.inline)};
                    document.head.appendChild(config);
                    const script = document.createElement('script');
                    script.src = ${JSON.stringify(tag.src)};
                    script.async = true;
                    document.head.appendChild(script);
                })()`,
                true,
            )
            .then(() => ready)
            .then(
                () => {
                    this.tagReady = true;
                },
                () => {
                    // the tag didn't report in; requests still work, challenges fall back to the app's window
                    this.tagReady = false;
                },
            )
            .finally(() => {
                this.tagBooting = null;
            });
        return this.tagBooting;
    }

    private waitForTag(mark: string, ms: number): Promise<string> {
        return new Promise((resolve, reject) => {
            const waiter = { mark, resolve: (detail: string) => (clearTimeout(timer), resolve(detail)) };
            const timer = setTimeout(() => {
                this.tagWaiters = this.tagWaiters.filter((w) => w !== waiter);
                reject(new Error(`no ${mark} from the protection tag`));
            }, ms);
            this.tagWaiters.push(waiter);
        });
    }

    private onTagEvent(raw: string): void {
        const i = raw.indexOf(':');
        const kind = i < 0 ? raw : raw.slice(0, i);
        const detail = i < 0 ? '' : raw.slice(i + 1);
        const waiting = this.tagWaiters.filter((w) => w.mark === kind);
        this.tagWaiters = this.tagWaiters.filter((w) => w.mark !== kind);
        for (const w of waiting) w.resolve(detail);
        if (kind === 'displayed') {
            let type = '';
            try {
                type = String((JSON.parse(detail) as { challengeType?: unknown }).challengeType ?? '');
            } catch {
                /* no detail */
            }
            // the invisible device check runs by itself; requests just wait for it
            this.startChallenge(type !== 'device_check_invisible_mode');
        }
        if (kind === 'passed') this.endChallenge(true);
        // the challenge went away without a pass (closed by the tag, device check finished)
        if (kind === 'unload') this.endChallenge(false);
    }

    /** Shows the bridge window over the app while the tag's challenge is up. */
    private startChallenge(visible = true): void {
        const win = this.win;
        if (!win || win.isDestroyed()) return;
        if (!this.challenge) {
            let release!: () => void;
            const done = new Promise<void>((r) => (release = r));
            this.challenge = { shown: Date.now(), release, done };
            if (visible) this.emit('challenge');
            else {
                // an invisible check should take seconds; never hold requests longer than that
                const mine = this.challenge;
                setTimeout(() => this.challenge === mine && this.endChallenge(false), 15_000);
            }
        }
        if (!visible) return;
        win.webContents
            .executeJavaScript(
                `document.title = 'Quick check';
                 const s = document.createElement('style');
                 s.textContent = 'html,body{background:#0e0e10;margin:0} body > pre{display:none}';
                 document.head.appendChild(s);`,
                true,
            )
            .catch(() => {});
        const parent = this.parent();
        if (parent && !parent.isDestroyed()) {
            win.setParentWindow(parent);
            const p = parent.getBounds();
            const [w, h] = win.getSize();
            win.setPosition(Math.round(p.x + (p.width - w) / 2), Math.round(p.y + (p.height - h) / 2));
        }
        win.show();
        win.focus();
    }

    /** Puts a challenge the tag already showed back on screen (after it was closed unsolved). */
    public async reopenChallenge(): Promise<boolean> {
        const win = this.win;
        if (!win || win.isDestroyed() || !this.tagReady) return false;
        const pending = await win.webContents
            .executeJavaScript(`!!document.querySelector('[id^="ddChallengeContainer"] iframe')`, true)
            .catch(() => false);
        if (pending) this.startChallenge();
        return !!pending;
    }

    /** Hides the challenge; requests that were waiting go ahead either way. */
    private endChallenge(passed: boolean): void {
        const c = this.challenge;
        if (!c) return;
        this.challenge = null;
        const win = this.win;
        if (win && !win.isDestroyed()) {
            const hide = () => {
                if (win.isDestroyed()) return;
                win.hide();
                win.setParentWindow(null);
            };
            // leave the tick on screen for a moment after a pass
            if (passed) setTimeout(hide, 700);
            else hide();
        }
        c.release();
        this.emit(passed ? 'verified' : 'dismissed');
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
                tag: parseTag(html),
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
            this.config = {
                clientId: found.clientId,
                appVersion: found.appVersion,
                fetchedAt: Date.now(),
                tag: found.tag ?? this.config?.tag ?? null,
            };
            if (this.config.tag && this.win && !this.win.isDestroyed()) {
                this.bootTag(this.config.tag).catch(() => {});
            }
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

    /** A slot in the in-flight limit; resolves when the request may go out. */
    private async slot(): Promise<() => void> {
        if (this.inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => this.queue.push(r));
        this.inFlight++;
        let freed = false;
        return () => {
            if (freed) return;
            freed = true;
            this.inFlight--;
            this.queue.shift()?.();
        };
    }

    public async request(req: ScRequest, attempt = 0): Promise<ScResponse> {
        // while a challenge is on screen nothing else goes out, like a tab waiting on the check
        if (this.challenge) {
            await Promise.race([this.challenge.done, new Promise((r) => setTimeout(r, 180_000))]);
        }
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

        const free = await this.slot();
        let res: PageResponse;
        try {
            res = await this.exec<PageResponse>(`(async (req) => {
            const cookie = (name) => {
                const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
                return m ? decodeURIComponent(m[1]) : null;
            };
            const headers = { Accept: 'application/json, text/javascript, */*; q=0.01' };
            const token = cookie('oauth_token');
            if (token && !req.noAuth) headers.Authorization = 'OAuth ' + token;
            // with the protection tag running, it owns the client id header, as on the website
            const dd = cookie('datadome');
            if (dd && !window.dataDomeOptions) headers['x-datadome-clientid'] = dd;
            if (req.contentType) headers['Content-Type'] = req.contentType;
            try {
                const r = await fetch(req.url, { method: req.method, headers, body: req.body, credentials: 'omit' });
                const text = await r.text();
                let data = null;
                try { data = text ? JSON.parse(text) : null; } catch { data = text; }
                const ddb = r.headers.get('x-dd-b');
                const blocked = r.status === 403 && (!!ddb || (typeof data === 'object' && data && 'url' in data && /captcha|datadome/i.test(String(data.url))));
                return { status: r.status, data, blocked, ddb };
            } catch (e) {
                return { status: 0, data: String(e && e.message || e) };
            }
        })(${JSON.stringify(payload)})`);
        } finally {
            free();
        }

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

        if (res.blocked) {
            const fromPage = (res.data as { url?: unknown } | null)?.url;
            const challengeUrl = typeof fromPage === 'string' ? fromPage : null;
            const kind = Number(res.ddb) & 255;
            if (kind === 2 || challengeType(challengeUrl) === 'bv') {
                // a hard block: there's nothing to solve, so no window, just tell the user
                if (Date.now() - this.lastBlockedEmit > 60_000) {
                    this.lastBlockedEmit = Date.now();
                    this.emit('hardblock');
                }
                return { status: 403, data: { ...BLOCKED, hard: true } };
            }
            if (this.tagReady) {
                // the website's tag puts up its own challenge for this response; give it a moment
                if (this.challenge) return { status: 403, data: BLOCKED };
                const shown = await this.waitForTag('displayed', 2500).then(
                    () => true,
                    () => false,
                );
                if (shown) return { status: 403, data: BLOCKED };
            } else if (attempt === 0) {
                // no tag in this page: run the real homepage once so its tag refreshes the cookie
                await this.refreshProtection();
                return this.request(req, attempt + 1);
            }
            this.emitBlocked(challengeUrl);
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
        if (this.challenge) return;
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
        this.config = this.config && { ...this.config, fetchedAt: 0 };
        this.lastChallenge = null;
        this.endChallenge(false);
        if (this.win && !this.win.isDestroyed()) await this.loadBridge().catch(() => {});
    }

    public destroy(): void {
        this.destroying = true;
        if (this.win && !this.win.isDestroyed()) this.win.destroy();
        this.win = null;
    }
}

/** DataDome's response type from its challenge URL: "fe"/"i" can be solved, "bv" is a hard block. */
function challengeType(url: string | null): string | null {
    if (!url) return null;
    try {
        return new URL(url).searchParams.get('t');
    } catch {
        return null;
    }
}

/** Pulls the website's DataDome tag (inline config + script URL) out of its homepage. */
function parseTag(html: string): { inline: string; src: string } | null {
    const at = html.indexOf('window.ddjskey');
    if (at < 0) return null;
    const open = html.lastIndexOf('<script', at);
    const start = html.indexOf('>', open) + 1;
    const end = html.indexOf('</script>', at);
    const src = /<script[^>]+src="(https:\/\/[a-z0-9.-]+\.soundcloud\.com\/tags\.js)"/i.exec(html)?.[1];
    if (open < 0 || start <= 0 || end < 0 || !src) return null;
    return { inline: html.slice(start, end), src };
}
