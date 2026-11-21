import type ElectronStore = require('electron-store');
import { EventEmitter } from 'events';
import { ActivityType } from 'discord-api-types/v10';
import { Client as DiscordClient, type SetActivity } from '@xhayper/discord-rpc';
import { TranslationService } from './translationService';
import { normalizeTrackInfo } from '../utils/trackParser';
import type { TrackInfo } from '../types';

export const DEFAULT_DISCORD_CLIENT_ID = '1090770350251458592';

export type PresenceConnectionState = 'disabled' | 'connecting' | 'connected' | 'disconnected';

export interface PresenceStatus {
    state: PresenceConnectionState;
    user: { username: string; avatarUrl: string | null } | null;
    lastError: string | null;
    activity: PresenceActivitySnapshot | null;
}

/** What the shell renders in the live preview card. */
export interface PresenceActivitySnapshot {
    details: string;
    state: string;
    largeImage: string | null;
    smallImage: boolean;
    startTimestamp: number | null;
    endTimestamp: number | null;
    paused: boolean;
    buttons: string[];
    /** Third line on the card; null keeps it off. */
    effects: string | null;
}

type Activity = SetActivity & { statusDisplayType?: number };

// Discord accepts 5 SET_ACTIVITY calls per 20s; keep well under that.
const MIN_SEND_INTERVAL_MS = 2000;
// A resend only happens when the projected start time drifts more than this.
const TIMESTAMP_DRIFT_MS = 2500;
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_MS = 30000;
const LOGIN_TIMEOUT_MS = 12000;

export function parseTimeToMs(time: string): number {
    if (!time) return 0;
    const trimmed = time.trim();
    const isNegative = trimmed.startsWith('-');
    const parts = (isNegative ? trimmed.slice(1) : trimmed).split(':').map((p) => Number(p));
    let seconds = 0;
    for (const part of parts) seconds = seconds * 60 + (isNaN(part) ? 0 : part);
    return (isNegative ? -seconds : seconds) * 1000;
}

function fitField(value: string, fallback: string): string {
    let text = (value || '').trim() || fallback;
    if (text.length > 128) text = text.slice(0, 125) + '...';
    // Discord rejects details/state shorter than 2 chars
    if (text.length < 2) text += '⠀⠀';
    return text;
}

function upscaleArtwork(url: string): string | null {
    if (!url || !/^https:\/\//.test(url)) return null;
    return url.replace(/-(t\d+x\d+|large|small|badge|tiny|mini|crop)\.(jpg|png|webp)/, '-t500x500.$2');
}

/**
 * Discord Rich Presence with a self-healing connection.
 *
 * The desired activity is kept as state and re-flushed whenever the IPC connection
 * (re)opens, so a track that started before Discord was reachable still shows up.
 */
export class PresenceService extends EventEmitter {
    private store: ElectronStore;
    private translationService: TranslationService;
    private client: DiscordClient | null = null;
    private state: PresenceConnectionState = 'disconnected';
    private user: PresenceStatus['user'] = null;
    private lastError: string | null = null;

    private desired: Activity | null = null;
    private snapshot: PresenceActivitySnapshot | null = null;
    private sentKey: string | null = null;
    private sentStart = 0;
    private lastSendAt = 0;
    private flushTimer: NodeJS.Timeout | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private connectGeneration = 0;
    private sending = false;

    private lastTrack: TrackInfo | null = null;
    /** when lastTrack arrived and the rate it was playing at, to extrapolate its position */
    private lastTrackAt = 0;
    private lastTrackRate = 1;
    private playbackRate = 1;
    private effectsLabel: string | null = null;

    constructor(store: ElectronStore, translationService: TranslationService) {
        super();
        this.store = store;
        this.translationService = translationService;
    }

    public start(): void {
        if (this.isEnabled()) this.connect();
        else this.setState('disabled');
    }

    public getStatus(): PresenceStatus {
        return { state: this.state, user: this.user, lastError: this.lastError, activity: this.snapshot };
    }

    public isConnected(): boolean {
        return this.state === 'connected';
    }

    /** Called when the enable toggle or client id changes. */
    public async refreshConnection(): Promise<void> {
        await this.teardown();
        this.sentKey = null;
        if (this.isEnabled()) {
            this.reconnectAttempts = 0;
            this.connect();
            if (this.lastTrack) this.updatePresence(this.lastTrack);
        } else {
            this.setState('disabled');
        }
    }

    public async reconnect(): Promise<void> {
        this.reconnectAttempts = 0;
        await this.refreshConnection();
    }

    public setPlaybackRate(rate: number): void {
        if (!isFinite(rate) || rate <= 0) rate = 1;
        if (Math.abs(rate - this.playbackRate) < 0.001) return;
        this.playbackRate = rate;
        this.rebuild();
    }

    public setEffectsLabel(label: string | null): void {
        if (label === this.effectsLabel) return;
        this.effectsLabel = label;
        this.rebuild();
    }

    /** Re-derives the activity from the last track, moving its position forward to now. */
    private rebuild(): void {
        const track = this.lastTrack;
        if (!track) return;
        if (!track.isPlaying) return this.updatePresence(track);
        const elapsed =
            Math.max(0, parseTimeToMs(track.elapsed)) + (Date.now() - this.lastTrackAt) * this.lastTrackRate;
        this.updatePresence({ ...track, elapsed: (elapsed / 1000).toFixed(3) });
    }

    /** Re-derive the activity from the last track (e.g. after a display setting changed). */
    public refresh(): void {
        this.sentKey = null;
        if (this.lastTrack) this.updatePresence(this.lastTrack);
        else this.scheduleFlush();
    }

    public updatePresence(track: TrackInfo): void {
        this.lastTrack = track;
        this.lastTrackAt = Date.now();
        this.lastTrackRate = this.playbackRate;

        if (!this.isEnabled()) {
            this.desired = null;
            this.snapshot = null;
            this.emitStatus();
            return;
        }

        const built = this.buildActivity(track);
        this.desired = built?.activity ?? null;
        this.snapshot = built?.snapshot ?? null;
        this.emitStatus();
        this.scheduleFlush();
    }

    public clearActivity(): void {
        this.desired = null;
        this.snapshot = null;
        this.emitStatus();
        this.scheduleFlush();
    }

    public async destroy(): Promise<void> {
        if (this.flushTimer) clearTimeout(this.flushTimer);
        if (this.client && this.state === 'connected') {
            await this.client.user?.clearActivity().catch(() => {});
        }
        await this.teardown();
    }

    private isEnabled(): boolean {
        return this.store.get('discordRichPresence', true) as boolean;
    }

    private clientId(): string {
        const custom = String(this.store.get('discordClientId', '') || '').trim();
        return /^\d{17,21}$/.test(custom) ? custom : DEFAULT_DISCORD_CLIENT_ID;
    }

    private buildActivity(track: TrackInfo): { activity: Activity; snapshot: PresenceActivitySnapshot } | null {
        if (!track.title || !track.author) return null;

        const showPaused = this.store.get('displayWhenIdling', false) as boolean;
        if (!track.isPlaying && !showPaused) return null;

        const normalized = normalizeTrackInfo(
            track.title,
            track.author,
            this.store.get('trackParserEnabled', true) as boolean,
        );
        const showSmallIcon = this.store.get('displaySCSmallIcon', false) as boolean;
        const showButtons = this.store.get('displayButtons', false) as boolean;
        const statusDisplayType = Number(this.store.get('statusDisplayType', 1));
        const artwork = upscaleArtwork(track.artwork);

        const details = fitField(normalized.track, 'Unknown track');
        const state = fitField(track.isPlaying ? normalized.artist : `Paused · ${normalized.artist}`, 'SoundCloud');

        const activity: Activity = {
            type: ActivityType.Listening,
            name: 'SoundCloud',
            details,
            state,
            largeImageKey: artwork ?? 'soundcloud-logo',
            instance: false,
            statusDisplayType: [0, 1, 2].includes(statusDisplayType) ? statusDisplayType : 1,
        };

        // Discord renders large_text as a third line under the artist. Repeating the title
        // there looked broken, so it only carries the active effect (e.g. "Slowed + Reverb").
        if (this.effectsLabel) activity.largeImageText = fitField(this.effectsLabel, 'SoundCloud');

        if (track.url) activity.detailsUrl = track.url;
        if (track.authorUrl) activity.stateUrl = track.authorUrl;

        if (!track.isPlaying) {
            activity.smallImageKey = 'idling';
            activity.smallImageText = 'Paused';
        } else if (showSmallIcon) {
            activity.smallImageKey = 'soundcloud-logo';
            activity.smallImageText = 'SoundCloud';
        }

        let startTimestamp: number | null = null;
        let endTimestamp: number | null = null;
        if (track.isPlaying) {
            const elapsed = Math.max(0, parseTimeToMs(track.elapsed));
            const parsedTotal = parseTimeToMs(track.duration);
            // SoundCloud can show remaining time ("-2:31") instead of the total
            const total = parsedTotal < 0 ? elapsed + Math.abs(parsedTotal) : parsedTotal;
            if (total > 0) {
                // Slowed/sped-up playback stretches wall-clock time
                const rate = this.playbackRate;
                const now = Date.now();
                startTimestamp = Math.round(now - elapsed / rate);
                endTimestamp = Math.round(now + Math.max(0, total - elapsed) / rate);
                activity.startTimestamp = startTimestamp;
                activity.endTimestamp = endTimestamp;
            }
        }

        const buttons: string[] = [];
        if (showButtons && track.url) {
            const label = this.translationService.translate('listenOnSoundcloud').slice(0, 32);
            activity.buttons = [{ label, url: track.url }];
            buttons.push(label);
        }

        return {
            activity,
            snapshot: {
                details,
                state,
                largeImage: artwork,
                smallImage: !!activity.smallImageKey,
                startTimestamp,
                endTimestamp,
                paused: !track.isPlaying,
                buttons,
                effects: this.effectsLabel,
            },
        };
    }

    private activityKey(activity: Activity | null): string {
        if (!activity) return 'clear';
        const { startTimestamp: _s, endTimestamp, ...rest } = activity;
        // end - start encodes the rate, so a speed change forces a resend
        const span = typeof endTimestamp === 'number' && typeof _s === 'number' ? endTimestamp - _s : 0;
        return JSON.stringify({ ...rest, span: Math.round(span / 1000) });
    }

    private needsSend(): boolean {
        if (this.activityKey(this.desired) !== this.sentKey) return true;
        const start = this.desired?.startTimestamp;
        return typeof start === 'number' && Math.abs(start - this.sentStart) > TIMESTAMP_DRIFT_MS;
    }

    private scheduleFlush(): void {
        if (this.flushTimer) return;
        const wait = Math.max(0, this.lastSendAt + MIN_SEND_INTERVAL_MS - Date.now());
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            void this.flush();
        }, wait);
    }

    private async flush(): Promise<void> {
        if (this.state !== 'connected' || !this.client?.user || this.sending) return;
        if (!this.needsSend()) return;

        const activity = this.desired;
        const key = this.activityKey(activity);
        this.sending = true;
        this.lastSendAt = Date.now();
        try {
            if (activity) {
                await this.client.user.setActivity(activity);
                this.sentStart = typeof activity.startTimestamp === 'number' ? activity.startTimestamp : 0;
            } else {
                await this.client.user.clearActivity();
                this.sentStart = 0;
            }
            this.sentKey = key;
            this.lastError = null;
        } catch (error) {
            this.lastError = error instanceof Error ? error.message : String(error);
            console.error('[Discord] SET_ACTIVITY failed:', this.lastError);
            this.emitStatus();
        } finally {
            this.sending = false;
        }

        // A newer activity may have arrived while the request was in flight
        if (this.needsSend()) this.scheduleFlush();
    }

    private connect(): void {
        if (this.state === 'connecting' || this.state === 'connected') return;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        const generation = ++this.connectGeneration;
        // a fresh client per attempt: a failed transport can't be reused reliably
        const client = new DiscordClient({ clientId: this.clientId(), transport: { type: 'ipc' } });
        this.client = client;
        this.setState('connecting');

        client.on('ready', () => {
            if (generation !== this.connectGeneration) return;
            this.reconnectAttempts = 0;
            this.lastError = null;
            const u = client.user;
            this.user = u
                ? {
                      username: ((u as unknown as { global_name?: string }).global_name || u.username) ?? 'Discord',
                      avatarUrl: u.avatar ? u.avatarUrl : u.defaultAvatarUrl,
                  }
                : null;
            this.sentKey = null;
            this.setState('connected');
            this.scheduleFlush();
        });

        client.on('disconnected', () => {
            if (generation !== this.connectGeneration) return;
            console.warn('[Discord] IPC connection closed');
            this.client = null;
            this.user = null;
            this.setState('disconnected');
            this.scheduleReconnect();
        });

        const timeout = new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Timed out waiting for Discord')), LOGIN_TIMEOUT_MS),
        );

        Promise.race([client.login(), timeout]).catch((error: unknown) => {
            if (generation !== this.connectGeneration) return;
            const message = error instanceof Error ? error.message : String(error);
            this.lastError = /ENOENT|connect|Could not connect/i.test(message)
                ? 'Discord is not running (or not reachable over IPC)'
                : message;
            console.warn('[Discord] Login failed:', message);
            this.client = null;
            client.destroy().catch(() => {});
            this.setState('disconnected');
            this.scheduleReconnect();
        });
    }

    private scheduleReconnect(): void {
        if (!this.isEnabled() || this.reconnectTimer) return;
        const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.reconnectAttempts);
        this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 6);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private async teardown(): Promise<void> {
        this.connectGeneration++;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        const client = this.client;
        this.client = null;
        this.user = null;
        this.state = 'disconnected';
        if (client) {
            await client.user?.clearActivity().catch(() => {});
            await client.destroy().catch(() => {});
        }
    }

    private setState(state: PresenceConnectionState): void {
        this.state = state;
        this.emitStatus();
    }

    private emitStatus(): void {
        this.emit('status', this.getStatus());
    }
}
