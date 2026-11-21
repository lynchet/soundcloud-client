import { BrowserWindow, shell, type Cookie } from 'electron';
import { EventEmitter } from 'events';
import type { ScBridge } from './scBridge';

const SIGNIN_URL = 'https://soundcloud.com/signin';

/**
 * Login happens on SoundCloud's own sign-in page (with its own bot checks and social
 * logins), in the same session the bridge uses. As soon as the oauth_token cookie
 * appears the window closes and the bridge picks up the new identity.
 */
export class AuthService extends EventEmitter {
    private win: BrowserWindow | null = null;
    private pending: Promise<boolean> | null = null;

    constructor(
        private readonly bridge: ScBridge,
        private readonly getParent: () => BrowserWindow | null,
        private readonly userAgent: string,
    ) {
        super();
    }

    public login(): Promise<boolean> {
        if (this.win && !this.win.isDestroyed()) {
            this.win.focus();
            return this.pending ?? Promise.resolve(false);
        }

        const session = this.bridge.getSession();
        const parent = this.getParent();
        const win = new BrowserWindow({
            width: 500,
            height: 760,
            parent: parent ?? undefined,
            title: 'Sign in to SoundCloud',
            autoHideMenuBar: true,
            backgroundColor: '#121212',
            webPreferences: { session, contextIsolation: true, sandbox: true, nodeIntegration: false },
        });
        this.win = win;
        win.webContents.setUserAgent(this.userAgent);

        // Google / Apple / Facebook sign-in open popups that must share the session
        win.webContents.setWindowOpenHandler(({ url }) => {
            if (/^https:\/\//.test(url)) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { session } },
                };
            }
            shell.openExternal(url).catch(() => {});
            return { action: 'deny' };
        });

        this.pending = new Promise<boolean>((resolve) => {
            let done = false;
            const finish = async (ok: boolean) => {
                if (done) return;
                done = true;
                session.cookies.off('changed', onCookie);
                if (ok) {
                    await this.bridge.reset();
                    this.emit('changed', true);
                }
                if (!win.isDestroyed()) win.close();
                resolve(ok);
            };
            const onCookie = (_e: Electron.Event, cookie: Cookie, _cause: string, removed: boolean) => {
                if (!removed && cookie.name === 'oauth_token' && /soundcloud\.com$/.test(cookie.domain ?? '')) {
                    // give the page a moment to finish its own post-login requests
                    setTimeout(() => finish(true), 1200);
                }
            };
            session.cookies.on('changed', onCookie);
            win.on('closed', () => {
                this.win = null;
                this.pending = null;
                finish(false);
            });
        });

        win.loadURL(SIGNIN_URL).catch(() => win.loadURL('https://soundcloud.com/').catch(() => {}));
        return this.pending;
    }

    public async logout(): Promise<void> {
        const session = this.bridge.getSession();
        const cookies = await session.cookies.get({ domain: 'soundcloud.com' });
        await Promise.all(
            cookies
                .filter((c) => /oauth_token|connect_session|soundcloud_session_hint/.test(c.name))
                .map((c) => {
                    const host = (c.domain ?? 'soundcloud.com').replace(/^\./, '');
                    return session.cookies.remove(`https://${host}${c.path ?? '/'}`, c.name).catch(() => {});
                }),
        );
        await this.bridge.reset();
        this.emit('changed', false);
    }
}
