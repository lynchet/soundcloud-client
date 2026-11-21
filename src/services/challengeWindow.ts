import { BrowserWindow, type Cookie, type Session } from 'electron';

const HOST_URL = 'https://soundcloud.com/robots.txt';
const HOME_URL = 'https://soundcloud.com/';
const CAPTCHA_HOST = /(^|\.)captcha-delivery\.com$/;
/** console marker the host page uses to hand the solved cookie to the main process */
const COOKIE_MARK = '__sc_dd_cookie__';

/**
 * Shows SoundCloud's bot check (DataDome) so it can be solved, and resolves once the
 * protection cookie has been renewed.
 *
 * With a challenge URL (from a blocked API response), the challenge is framed inside a
 * soundcloud.com page, the same way the website's own tag shows it, and the cookie the
 * challenge hands back is stored in the session. Without one, the real homepage is shown,
 * which serves DataDome's full-page challenge whenever the site itself is blocked.
 */
export class ChallengeWindow {
    private win: BrowserWindow | null = null;
    private pending: Promise<boolean> | null = null;

    constructor(
        private readonly session: Session,
        private readonly userAgent: string,
        private readonly parent: () => BrowserWindow | null,
    ) {}

    isOpen(): boolean {
        return !!this.win && !this.win.isDestroyed();
    }

    open(challengeUrl: string | null): Promise<boolean> {
        if (this.pending && this.isOpen()) {
            this.win!.show();
            this.win!.focus();
            return this.pending;
        }
        this.pending = this.run(challengeUrl).finally(() => {
            this.pending = null;
            this.win = null;
        });
        return this.pending;
    }

    private async run(challengeUrl: string | null): Promise<boolean> {
        const parent = this.parent();
        const before = await this.datadome();
        const win = new BrowserWindow({
            width: 460,
            height: 640,
            minWidth: 360,
            minHeight: 480,
            parent: parent ?? undefined,
            show: false,
            title: 'Quick check',
            autoHideMenuBar: true,
            backgroundColor: '#0e0e10',
            webPreferences: {
                session: this.session,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                spellcheck: false,
            },
        });
        this.win = win;
        win.webContents.setUserAgent(this.userAgent);
        win.setMenu(null);
        // the challenge has nothing to open elsewhere; keep it in this window
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        return new Promise<boolean>((resolve) => {
            let solved = false;
            const finish = (ok: boolean) => {
                this.session.cookies.off('changed', onCookie);
                if (!win.isDestroyed()) win.destroy();
                resolve(ok);
            };
            const onCookie = (_e: Electron.Event, cookie: Cookie, _cause: string, removed: boolean) => {
                if (removed || cookie.name !== 'datadome' || !/soundcloud\.com$/.test(cookie.domain ?? '')) return;
                if (cookie.value === before || solved) return;
                solved = true;
                // leave the "verified" tick on screen for a moment
                setTimeout(() => finish(true), 900);
            };
            this.session.cookies.on('changed', onCookie);
            win.on('closed', () => {
                if (!solved) finish(false);
            });
            win.webContents.on('console-message', (e) => {
                const message = e.message ?? '';
                if (message.startsWith(COOKIE_MARK)) this.storeCookie(message.slice(COOKIE_MARK.length));
            });
            win.once('ready-to-show', () => win.show());

            if (challengeUrl) {
                win.loadURL(HOST_URL)
                    .then(() => win.webContents.executeJavaScript(hostScript(challengeUrl), true))
                    .catch(() => win.loadURL(HOME_URL).catch(() => {}));
            } else {
                win.loadURL(HOME_URL).catch(() => {});
            }
        });
    }

    private async datadome(): Promise<string | null> {
        const cookies = await this.session.cookies.get({ url: HOME_URL, name: 'datadome' });
        return cookies[0]?.value ?? null;
    }

    /**
     * Stores the cookie string the challenge posted back ("datadome=...; Max-Age=...;
     * Domain=.soundcloud.com; ..."). The host page sets it too; this covers the case where
     * the page can't (a cookie flag the document isn't allowed to write).
     */
    private storeCookie(raw: string): void {
        const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
        const eq = pair.indexOf('=');
        if (eq < 1 || pair.slice(0, eq) !== 'datadome') return;
        const value = pair.slice(eq + 1);
        if (!/^[\w~.-]{10,512}$/.test(value)) return;
        let expirationDate = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
        for (const a of attrs) {
            const [k, v] = a.split('=');
            if (/^max-age$/i.test(k) && Number(v) > 0) expirationDate = Math.floor(Date.now() / 1000) + Number(v);
        }
        this.session.cookies
            .set({
                url: HOME_URL,
                name: 'datadome',
                value,
                domain: '.soundcloud.com',
                path: '/',
                secure: true,
                sameSite: 'lax',
                expirationDate,
            })
            .catch(() => {});
    }
}

/**
 * Replaces the plain-text host page with a full-window frame around the challenge, framed
 * and answered the way SoundCloud's own DataDome tag does it: the frame posts a JSON string,
 * and on {"eventType": "passed", "cookie": "datadome=..."} the cookie is stored.
 */
function hostScript(challengeUrl: string): string {
    return `(() => {
        const url = ${JSON.stringify(challengeUrl)};
        document.title = 'Quick check';
        document.documentElement.innerHTML = '<head><meta name="viewport" content="width=device-width"><style>' +
            'html,body{margin:0;height:100%;background:#0e0e10;color:#c9c9d1;font:13px system-ui,sans-serif}' +
            'iframe{display:block;border:0;width:100%;height:100%}' +
            '.done{position:fixed;inset:0;display:none;place-items:center;background:#0e0e10;font-size:15px;color:#fff}' +
            '</style></head><body><div class="done">Verified. You can go back to the app.</div></body>';
        const frame = document.createElement('iframe');
        frame.title = 'Verification system';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
        frame.setAttribute('allow', 'accelerometer; gyroscope; magnetometer');
        frame.src = url + (url.includes('&dm=') ? '' : '&dm=ju');
        document.body.prepend(frame);
        const host = ${CAPTCHA_HOST.toString()};
        window.addEventListener('message', (e) => {
            let origin;
            try { origin = new URL(e.origin).hostname; } catch { return; }
            if (!host.test(origin)) return;
            let data = e.data;
            if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
            if (!data || data.eventType !== 'passed') return;
            if (typeof data.cookie === 'string' && data.cookie.startsWith('datadome=')) {
                document.cookie = data.cookie;
                console.log(${JSON.stringify(COOKIE_MARK)} + data.cookie);
            }
            frame.remove();
            document.querySelector('.done').style.display = 'grid';
        });
    })()`;
}
