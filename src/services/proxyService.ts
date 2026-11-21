import type { Session } from 'electron';
import type ElectronStore = require('electron-store');

export class ProxyService {
    private sessions: Session[];
    private store: ElectronStore;
    private onNotification: (message: string, kind?: 'info' | 'success' | 'error') => void;

    constructor(
        sessions: Session[],
        store: ElectronStore,
        notify: (message: string, kind?: 'info' | 'success' | 'error') => void,
    ) {
        this.sessions = sessions;
        this.store = store;
        this.onNotification = notify;
    }

    async apply(): Promise<void> {
        const enabled = this.store.get('proxyEnabled');
        const host = String(this.store.get('proxyHost') || '').trim();
        const port = String(this.store.get('proxyPort') || '').trim();

        try {
            if (enabled && host && /^\d{1,5}$/.test(port)) {
                await Promise.all(this.sessions.map((s) => s.setProxy({ proxyRules: `http://${host}:${port}` })));
                this.onNotification(`Proxy enabled: ${host}:${port}`, 'success');
            } else {
                await Promise.all(this.sessions.map((s) => s.setProxy({ mode: 'direct' })));
            }
        } catch (err) {
            console.error('Failed to set proxy:', err);
            this.onNotification('Failed to set proxy. Check your settings.', 'error');
        }
    }
}
