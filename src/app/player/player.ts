import { batch, computed, effect, signal } from '@preact/signals';
import Hls from 'hls.js';
import { native } from '../native';
import * as api from '../sc/api';
import type { SCTrack } from '../sc/types';
import { AudioGraph, type Reduction } from '../audio/graph';
import { FX_DEFAULTS, type FxState } from '../../shared/fxTypes';
import { likedTracks, session, setting, toast, toggleTrackLike } from '../state';
import { NORMALIZE_MODES } from '../audio/loudness';
import type { NormalizeMode } from '../audio/loudness';
import { artistName, trackArt, uuid } from '../util';

const DRM_LICENSE_URL = 'https://license.media-streaming.soundcloud.cloud/playback/widevine';

export interface QueueContext {
    /** shown in the queue header, e.g. "Liked tracks" */
    label: string;
    /** SoundCloud's own source / page names, reported with play events */
    source: string;
    pageName: string;
    pageUrl: string;
}

export type Repeat = 'off' | 'all' | 'one';

const STORAGE_KEY = 'player.session.v1';
const CHECKPOINT_MS = 30_000;

class Player {
    readonly audio: HTMLAudioElement;
    graph: AudioGraph | null = null;
    private hls: Hls | null = null;

    readonly current = signal<SCTrack | null>(null);
    readonly playing = signal(false);
    readonly buffering = signal(false);
    readonly position = signal(0);
    readonly durationMs = signal(0);
    readonly queue = signal<SCTrack[]>([]);
    readonly index = signal(-1);
    readonly context = signal<QueueContext | null>(null);
    readonly shuffle = signal(false);
    readonly repeat = signal<Repeat>('off');
    readonly volume = signal(0.8);
    readonly muted = signal(false);
    readonly preview = signal(false);
    readonly fx = signal<FxState>({ ...FX_DEFAULTS });
    /** what the output stage is holding back (the deepest of the last second, so a readout stays readable) */
    readonly reduction = signal<Reduction>({ relief: 0, limit: 0 });
    readonly upNext = computed(() => this.queue.value.slice(this.index.value + 1));

    private unshuffled: SCTrack[] | null = null;
    private loadToken = 0;
    private stream: api.StreamInfo | null = null;
    private queueId = uuid();
    private queueSourceId = uuid();
    /** set when a play event is due (new track or resume); rebuffering doesn't re-report */
    private needPlayReport = false;
    private playActive = false;
    private manualTrigger = true;
    private checkpointTimer: ReturnType<typeof setInterval> | null = null;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private failures = 0;
    /** whether the current track already had its stream URL re-fetched after an error */
    private reresolved = false;
    /** track that couldn't start because of the bot check */
    private blockedTrack: number | null = null;
    private rateTimer: ReturnType<typeof setTimeout> | null = null;
    private prefetched = -1;
    private pendingSeek = 0;

    constructor() {
        this.audio = new Audio();
        this.audio.crossOrigin = 'anonymous';
        this.audio.preload = 'auto';
        this.bindElement();
        this.bindMediaSession();
        this.restore();
        setInterval(() => this.persist(), 5000);
        window.addEventListener('beforeunload', () => this.persist());
        effect(() => {
            const mode = normalizeMode();
            this.graph?.setNormalize(mode);
        });
    }

    // ---------------------------------------------------------------- element + graph

    private ensureGraph(): void {
        if (this.graph) return;
        try {
            this.graph = new AudioGraph(this.audio);
            this.graph.onReduction = (r) => this.showReduction(r);
            this.graph.apply(this.fx.value);
            this.graph.setNormalize(normalizeMode());
            this.graph.setTrack(trackKey(this.current.value));
            this.graph.setVolume(this.muted.value ? 0 : this.volume.value);
            // made before anything plays (restoring the last track, say): let it rest until then
            if (!this.playing.value) this.graph.sleepSoon();
            // the element's own volume still scales what it feeds the graph; volume lives on the graph now
            this.audio.volume = 1;
            this.audio.muted = false;
        } catch (error) {
            console.warn('audio graph unavailable, playing direct', error);
            this.audio.volume = this.volume.value;
        }
    }

    private bindElement(): void {
        const a = this.audio;
        // wake the audio thread the moment playback is asked for, before any sound arrives
        a.addEventListener('play', () => this.graph?.resume());
        a.addEventListener('playing', () => {
            batch(() => {
                this.playing.value = true;
                this.buffering.value = false;
            });
            this.failures = 0;
            this.graph?.resume();
            if (this.needPlayReport) {
                this.needPlayReport = false;
                this.playActive = true;
                this.report('play');
            }
            this.startTimers();
            this.sendState();
            this.syncMediaSession();
        });
        a.addEventListener('pause', () => {
            this.playing.value = false;
            this.stopTimers();
            this.graph?.sleepSoon();
            if (!a.ended && this.playActive) {
                this.playActive = false;
                this.report('pause');
            }
            this.sendState();
            this.syncMediaSession();
        });
        a.addEventListener('waiting', () => (this.buffering.value = true));
        a.addEventListener('canplay', () => (this.buffering.value = false));
        a.addEventListener('timeupdate', () => {
            const ms = a.currentTime * 1000;
            if (Math.abs(ms - this.position.value) >= 250) this.position.value = ms;
            this.maybePrefetch();
        });
        a.addEventListener('durationchange', () => {
            if (isFinite(a.duration) && a.duration > 0) this.durationMs.value = a.duration * 1000;
        });
        a.addEventListener('loadedmetadata', () => {
            this.applyRate(true);
            if (this.pendingSeek) {
                a.currentTime = this.pendingSeek / 1000;
                this.pendingSeek = 0;
            }
        });
        a.addEventListener('ratechange', () => {
            // keeps the Windows media flyout and Discord's timer in step with speed changes
            this.sendState();
            this.syncPositionState();
        });
        a.addEventListener('seeked', () => {
            this.position.value = a.currentTime * 1000;
            this.sendState();
            this.syncPositionState();
        });
        a.addEventListener('ended', () => {
            if (this.playActive) {
                this.playActive = false;
                this.report('pause', 'auto');
            }
            this.next(true);
        });
        a.addEventListener('error', () => {
            if (!this.hls) this.onStreamError();
        });
    }

    // ---------------------------------------------------------------- loading

    private destroyHls(): void {
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    /**
     * Empties the element and drops its decryption keys. A protected track leaves its Widevine
     * keys on the element, and whatever stream starts next holds on to them; the protected track
     * after that then can't set its own ("the existing ContentDecryptionModule object cannot be
     * removed at this time") and fails. Dropping them also lets the decryption module close while
     * plain tracks play.
     */
    private async clearElement(): Promise<void> {
        const a = this.audio;
        if (a.getAttribute('src') !== null) {
            a.removeAttribute('src');
            a.load();
        }
        if (a.mediaKeys) await a.setMediaKeys(null).catch(() => {});
    }

    /** Puts a stream on the element; false when a newer track took over meanwhile. */
    private async attach(info: api.StreamInfo, token: number): Promise<boolean> {
        this.destroyHls();
        await this.clearElement();
        if (token !== this.loadToken) return false;
        const drm = info.drm;
        if ((info.protocol === 'hls' || drm) && Hls.isSupported()) {
            const hls = new Hls({
                // protected tracks: Widevine, licensed by SoundCloud for this account, the way the web player does it
                ...(drm
                    ? {
                          emeEnabled: true,
                          drmSystems: { 'com.widevine.alpha': { licenseUrl: DRM_LICENSE_URL } },
                          drmSystemOptions: { audioRobustness: 'SW_SECURE_CRYPTO' },
                          licenseXhrSetup: (xhr: XMLHttpRequest, url: string) => {
                              const u = new URL(url);
                              u.searchParams.set('license_token', drm.licenseToken);
                              xhr.open('POST', u.toString(), true);
                          },
                      }
                    : {}),
                enableWorker: true,
                maxBufferLength: 40,
                maxMaxBufferLength: 120,
                backBufferLength: 30,
                startFragPrefetch: true,
                fragLoadPolicy: {
                    default: {
                        maxTimeToFirstByteMs: 8000,
                        maxLoadTimeMs: 20000,
                        timeoutRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4000 },
                        errorRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4000 },
                    },
                },
            });
            // a failing stream often reports several fatal errors in a row; the first one decides,
            // or the rest would cut short the retry it started
            let failed = false;
            let recoveries = 0;
            hls.on(Hls.Events.ERROR, (_e, data) => {
                if (!data.fatal || failed) return;
                // a decoder hiccup usually clears on a reattach; one that keeps coming back is treated like any failure
                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries++ < 2) {
                    hls.recoverMediaError();
                    return;
                }
                failed = true;
                if (data.details === Hls.ErrorDetails.KEY_SYSTEM_NO_ACCESS) {
                    // the web engine has no Widevine; another try won't change that
                    this.destroyHls();
                    this.skipBroken('This PC can’t play protected tracks: Widevine isn’t available');
                } else if (data.type === Hls.ErrorTypes.KEY_SYSTEM_ERROR) {
                    // a fresh stream brings a fresh license token; once per track, like any stream error
                    this.onStreamError(
                        data.details === Hls.ErrorDetails.KEY_SYSTEM_LICENSE_REQUEST_FAILED
                            ? 'SoundCloud wouldn’t license this protected track to the app'
                            : 'Couldn’t decrypt this protected track',
                    );
                } else {
                    this.onStreamError();
                }
            });
            hls.loadSource(info.url);
            hls.attachMedia(this.audio);
            this.hls = hls;
        } else {
            this.audio.src = info.url;
        }
        return true;
    }

    /** Signed stream URLs and license tokens expire; re-resolve once per track and resume where we were. */
    private async onStreamError(giveUp = 'Playback failed'): Promise<void> {
        const track = this.current.value;
        if (!track) return;
        if (track.local) return this.skipBroken('This file is missing');
        if (this.reresolved) return this.skipBroken(giveUp);
        this.reresolved = true;
        const at = this.audio.currentTime * 1000;
        const token = this.loadToken;
        try {
            const info = await api.streamFor(track, this.quality(), true);
            if (token !== this.loadToken) return;
            this.pendingSeek = at;
            if (!(await this.attach(info, token))) return;
            if (this.playing.value || this.buffering.value) await this.audio.play().catch(() => {});
        } catch (error) {
            if (token === this.loadToken) this.fail(error);
        }
    }

    private fail(error: unknown): void {
        if (error instanceof api.ApiError && (error.data as { blocked?: boolean } | null)?.blocked) {
            // SoundCloud's bot check: the challenge window is up; pick this track up again once it's passed
            this.buffering.value = false;
            this.blockedTrack = this.current.value?.id ?? null;
            return;
        }
        if (error instanceof api.ApiError && error.status === 429) {
            // skipping ahead would only ask again; stop and let the limit pass
            this.buffering.value = false;
            toast(
                'SoundCloud is limiting playback for a moment. Try again in a few minutes.',
                'error',
                undefined,
                7000,
            );
            return;
        }
        this.skipBroken(error instanceof api.UnplayableError ? error.message : 'Could not play this track');
    }

    private quality(): 'high' | 'low' {
        return setting<string>('audioQuality', 'high') === 'low' ? 'low' : 'high';
    }

    private async load(index: number, autoplay: boolean, trigger: 'manual' | 'auto', startAt = 0): Promise<void> {
        const track = this.queue.value[index];
        if (!track) return;
        const token = ++this.loadToken;
        this.ensureGraph();
        batch(() => {
            this.index.value = index;
            this.current.value = track;
            this.position.value = startAt;
            this.durationMs.value = track.full_duration ?? track.duration;
            this.buffering.value = autoplay;
            this.preview.value = false;
        });
        this.graph?.setTrack(trackKey(track));
        this.needPlayReport = autoplay;
        this.playActive = false;
        this.manualTrigger = trigger === 'manual';
        this.prefetched = -1;
        this.reresolved = false;
        this.audio.pause();
        this.syncMediaSession();
        this.sendState();

        try {
            const full = await api.playable(track);
            if (token !== this.loadToken) return;
            if (full !== track) {
                const q = [...this.queue.value];
                q[index] = full;
                batch(() => {
                    this.queue.value = q;
                    this.current.value = full;
                });
            }
            const info = await api.streamFor(full, this.quality());
            if (token !== this.loadToken) return;
            this.stream = info;
            this.preview.value = info.snipped;
            if (info.snipped) toast('Preview only: this track is a 30-second clip for your account', 'info');
            this.pendingSeek = startAt;
            if (!(await this.attach(info, token))) return;
            if (autoplay) await this.audio.play();
            else this.buffering.value = false;
        } catch (error) {
            if (token !== this.loadToken) return;
            this.fail(error);
        }
    }

    /** After the bot check: start the track that was stopped by it. */
    retryAfterCheck(): void {
        const id = this.blockedTrack;
        this.blockedTrack = null;
        if (id !== null && this.current.value?.id === id) {
            this.load(this.index.value, true, 'manual', this.position.value);
        }
    }

    private skipBroken(message: string): void {
        this.buffering.value = false;
        this.failures++;
        toast(message, 'error');
        if (this.failures < 4 && this.index.value < this.queue.value.length - 1) {
            setTimeout(() => this.next(true), 600);
        }
    }

    private async maybePrefetch(): Promise<void> {
        const remaining = this.durationMs.value - this.position.value;
        const nextIndex = this.index.value + 1;
        if (remaining > 25_000 || this.prefetched === nextIndex) return;
        const next = this.queue.value[nextIndex];
        if (!next) return;
        this.prefetched = nextIndex;
        api.streamFor(next, this.quality()).catch(() => {});
    }

    // ---------------------------------------------------------------- queue API

    play(tracks: SCTrack[], start: number, context: QueueContext): void {
        if (!tracks.length) return;
        const list = tracks.slice(0, 1000);
        this.queueId = uuid();
        this.queueSourceId = uuid();
        this.context.value = context;
        this.unshuffled = null;
        if (this.shuffle.value) {
            const first = list[start];
            const rest = list.filter((_, i) => i !== start);
            shuffleInPlace(rest);
            this.unshuffled = list;
            this.queue.value = [first, ...rest];
            this.load(0, true, 'manual');
        } else {
            this.queue.value = list;
            this.load(start, true, 'manual');
        }
    }

    /** Plays one track; the rest of `list` (if given) becomes the queue. */
    playTrack(track: SCTrack, context: QueueContext, list?: SCTrack[]): void {
        if (this.current.value?.id === track.id) {
            this.toggle();
            return;
        }
        const tracks = list?.length ? list : [track];
        const start = Math.max(
            0,
            tracks.findIndex((t) => t.id === track.id),
        );
        this.play(tracks, start, context);
    }

    toggle(): void {
        if (!this.current.value) return;
        if (this.audio.paused) {
            if (!this.audio.src && !this.hls) {
                this.load(this.index.value, true, 'manual', this.position.value);
                return;
            }
            this.manualTrigger = true;
            this.needPlayReport = true;
            this.audio.play().catch(() => this.onStreamError());
        } else {
            this.audio.pause();
        }
    }

    async next(auto = false): Promise<void> {
        if (auto && this.repeat.value === 'one') {
            this.audio.currentTime = 0;
            this.needPlayReport = true;
            this.audio.play().catch(() => {});
            return;
        }
        const i = this.index.value + 1;
        if (i < this.queue.value.length) return this.load(i, true, auto ? 'auto' : 'manual');
        if (this.repeat.value === 'all' && this.queue.value.length) return this.load(0, true, auto ? 'auto' : 'manual');
        if (setting('autoplay', true) && this.current.value && !this.current.value.local) {
            try {
                const related = await api.relatedTracks(this.current.value.id);
                const seen = new Set(this.queue.value.map((t) => t.id));
                const fresh = related.collection.filter((t) => !seen.has(t.id)).slice(0, 15);
                if (fresh.length) {
                    this.queue.value = [...this.queue.value, ...fresh];
                    if (this.context.value) this.context.value = { ...this.context.value, label: 'Autoplay' };
                    return this.load(i, true, 'auto');
                }
            } catch {
                /* fall through to stop */
            }
        }
        this.playing.value = false;
    }

    prev(): void {
        if (this.audio.currentTime > 3 || this.index.value <= 0) {
            this.seek(0);
            return;
        }
        this.load(this.index.value - 1, true, 'manual');
    }

    seek(ms: number): void {
        if (!this.current.value) return;
        const clamped = Math.max(0, Math.min(ms, this.durationMs.value - 250));
        this.position.value = clamped;
        if (this.audio.readyState === 0) this.pendingSeek = clamped;
        else this.audio.currentTime = clamped / 1000;
    }

    jumpTo(i: number): void {
        if (i >= 0 && i < this.queue.value.length) this.load(i, true, 'manual');
    }

    addNext(track: SCTrack): void {
        const q = [...this.queue.value];
        q.splice(this.index.value + 1, 0, track);
        this.queue.value = q;
        if (this.index.value < 0) this.load(0, true, 'manual');
        toast(`Playing next: ${track.title}`, 'success');
    }

    addToQueue(track: SCTrack): void {
        this.queue.value = [...this.queue.value, track];
        if (this.index.value < 0) this.load(0, true, 'manual');
        toast(`Added to queue: ${track.title}`, 'success');
    }

    removeAt(i: number): void {
        if (i === this.index.value) return;
        const q = [...this.queue.value];
        q.splice(i, 1);
        batch(() => {
            this.queue.value = q;
            if (i < this.index.value) this.index.value--;
        });
    }

    clearUpcoming(): void {
        this.queue.value = this.queue.value.slice(0, this.index.value + 1);
    }

    toggleShuffle(): void {
        const on = !this.shuffle.value;
        this.shuffle.value = on;
        const current = this.current.value;
        if (!current) return;
        if (on) {
            this.unshuffled = this.queue.value;
            const rest = this.queue.value.filter((_, i) => i !== this.index.value);
            shuffleInPlace(rest);
            batch(() => {
                this.queue.value = [current, ...rest];
                this.index.value = 0;
            });
        } else if (this.unshuffled) {
            const original = this.unshuffled;
            this.unshuffled = null;
            batch(() => {
                this.queue.value = original;
                this.index.value = Math.max(
                    0,
                    original.findIndex((t) => t.id === current.id),
                );
            });
        }
    }

    cycleRepeat(): void {
        this.repeat.value = this.repeat.value === 'off' ? 'all' : this.repeat.value === 'all' ? 'one' : 'off';
    }

    setVolume(v: number): void {
        const vol = Math.max(0, Math.min(1, v));
        batch(() => {
            this.volume.value = vol;
            this.muted.value = vol === 0;
        });
        this.applyVolume();
    }

    toggleMute(): void {
        this.muted.value = !this.muted.value;
        this.applyVolume();
    }

    private applyVolume(): void {
        const v = this.muted.value ? 0 : this.volume.value;
        if (this.graph) this.graph.setVolume(v);
        else this.audio.volume = v;
    }

    likeCurrent(): void {
        const t = this.current.value;
        if (t) toggleTrackLike(t.id);
    }

    private reductionNow: Reduction = { relief: 0, limit: 0 };
    private reductionSince = { relief: 0, limit: 0 };
    private reductionTimer: ReturnType<typeof setTimeout> | null = null;

    /** The stage reports up to ten times a second; shown is the deepest value of the last second. */
    private showReduction(now: Reduction): void {
        this.reductionNow = now;
        const t = performance.now();
        const shown = { ...this.reduction.value };
        for (const key of ['relief', 'limit'] as const) {
            if (now[key] >= shown[key] || t - this.reductionSince[key] > 1000) {
                shown[key] = now[key];
                this.reductionSince[key] = t;
            }
        }
        this.reduction.value = shown;
        // reports stop when nothing changes; settle on the last one
        if (this.reductionTimer) clearTimeout(this.reductionTimer);
        this.reductionTimer = setTimeout(() => {
            this.reductionTimer = null;
            this.reduction.value = this.reductionNow;
        }, 1100);
    }

    // ---------------------------------------------------------------- effects

    applyFx(state: FxState): void {
        this.fx.value = state;
        this.graph?.apply(state);
        this.applyRate();
    }

    // Each playbackRate change re-primes Chrome's time-stretcher, so rapid slider moves
    // are applied at most ~11 times a second.
    private applyRate(immediate = false): void {
        const run = () => {
            this.rateTimer = null;
            const s = this.fx.value;
            const rate = s.enabled ? s.speed : 1;
            const keepPitch = !(s.enabled && s.pitchFollowsSpeed);
            const a = this.audio as HTMLAudioElement & { preservesPitch: boolean };
            if (a.preservesPitch !== keepPitch) a.preservesPitch = keepPitch;
            if (Math.abs(a.defaultPlaybackRate - rate) > 0.001) a.defaultPlaybackRate = rate;
            if (Math.abs(a.playbackRate - rate) > 0.001) a.playbackRate = rate;
        };
        if (immediate) return run();
        if (!this.rateTimer) this.rateTimer = setTimeout(run, 90);
    }

    // ---------------------------------------------------------------- reporting

    private report(action: 'play' | 'checkpoint' | 'pause', trigger?: 'manual' | 'auto'): void {
        const t = this.current.value;
        const ctx = this.context.value;
        // local files are the user's own; they never count as SoundCloud plays
        if (!t || t.local) return;
        native.send('telemetry:audio', {
            action,
            trigger: trigger ?? (this.manualTrigger ? 'manual' : 'auto'),
            positionMs: this.audio.currentTime * 1000,
            track: {
                urn: `soundcloud:tracks:${t.id}`,
                ownerUrn: `soundcloud:users:${t.user_id ?? t.user?.id}`,
                durationMs: t.full_duration ?? t.duration,
                policy: t.policy,
                monetizationModel: t.monetization_model,
                trackAuthorization: t.track_authorization,
            },
            source: ctx?.source ?? 'stream',
            pageName: ctx?.pageName ?? 'stream:main',
            pageUrl: ctx?.pageUrl ?? 'https://soundcloud.com/feed',
            queueId: this.queueId,
            queueSourceId: this.queueSourceId,
            queuePosition: Math.max(0, this.index.value),
            preset: this.stream?.preset ?? 'aac_160k',
            quality: this.stream?.quality ?? 'sq',
            userUrn: session.value.me ? `soundcloud:users:${session.value.me.id}` : undefined,
        });
    }

    private startTimers(): void {
        this.stopTimers();
        this.checkpointTimer = setInterval(() => this.report('checkpoint'), CHECKPOINT_MS);
        this.heartbeatTimer = setInterval(() => this.sendState(true), 15_000);
    }

    private stopTimers(): void {
        if (this.checkpointTimer) clearInterval(this.checkpointTimer);
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.checkpointTimer = this.heartbeatTimer = null;
    }

    /** Feeds Discord, Last.fm, webhooks, the taskbar buttons and the tray. */
    sendState(heartbeat = false): void {
        const t = this.current.value;
        native.send('player:state', {
            track: t
                ? {
                      title: t.title,
                      artist: artistName(t),
                      artwork: trackArt(t, 't500x500'),
                      url: t.permalink_url,
                      authorUrl: t.user?.permalink_url ?? '',
                      durationMs: this.durationMs.value || t.duration,
                  }
                : null,
            isPlaying: this.playing.value,
            positionMs: this.audio.currentTime * 1000 || this.position.value,
            liked: t ? likedTracks.value.has(t.id) : false,
            heartbeat,
        });
    }

    // ---------------------------------------------------------------- Windows media controls

    private bindMediaSession(): void {
        const ms = navigator.mediaSession;
        if (!ms) return;
        ms.setActionHandler('play', () => this.toggle());
        ms.setActionHandler('pause', () => this.toggle());
        ms.setActionHandler('previoustrack', () => this.prev());
        ms.setActionHandler('nexttrack', () => this.next());
        ms.setActionHandler('seekto', (d) => d.seekTime !== undefined && this.seek(d.seekTime * 1000));
        ms.setActionHandler('seekbackward', (d) => this.seek(this.position.value - (d.seekOffset ?? 10) * 1000));
        ms.setActionHandler('seekforward', (d) => this.seek(this.position.value + (d.seekOffset ?? 10) * 1000));
    }

    private syncMediaSession(): void {
        const ms = navigator.mediaSession;
        const t = this.current.value;
        if (!ms) return;
        if (!t) {
            ms.metadata = null;
            return;
        }
        if (ms.metadata?.title !== t.title) {
            ms.metadata = new MediaMetadata({
                title: t.title,
                artist: artistName(t),
                album: t.publisher_metadata?.album_title ?? 'SoundCloud',
                artwork: [
                    { src: trackArt(t, 't300x300'), sizes: '300x300', type: 'image/jpeg' },
                    { src: trackArt(t, 't500x500'), sizes: '500x500', type: 'image/jpeg' },
                ],
            });
        }
        ms.playbackState = this.playing.value ? 'playing' : 'paused';
        this.syncPositionState();
    }

    private syncPositionState(): void {
        const ms = navigator.mediaSession;
        const d = this.durationMs.value / 1000;
        if (!ms?.setPositionState || !d) return;
        try {
            ms.setPositionState({
                duration: d,
                position: Math.min(d, this.audio.currentTime),
                playbackRate: this.audio.playbackRate || 1,
            });
        } catch {
            /* position out of range during a track change */
        }
    }

    // ---------------------------------------------------------------- persistence

    private persist(): void {
        try {
            const q = this.queue.value;
            if (!q.length) return;
            const from = Math.max(0, this.index.value - 50);
            localStorage.setItem(
                STORAGE_KEY,
                JSON.stringify({
                    queue: q.slice(from, from + 250),
                    index: this.index.value - from,
                    position: this.audio.currentTime * 1000 || this.position.value,
                    context: this.context.value,
                    shuffle: this.shuffle.value,
                    repeat: this.repeat.value,
                }),
            );
        } catch {
            /* storage full or unavailable */
        }
    }

    private restore(): void {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            const s = JSON.parse(raw) as {
                queue: SCTrack[];
                index: number;
                position: number;
                context: QueueContext | null;
                shuffle: boolean;
                repeat: Repeat;
            };
            if (!Array.isArray(s.queue) || !s.queue[s.index]) return;
            batch(() => {
                this.queue.value = s.queue;
                this.index.value = s.index;
                this.current.value = s.queue[s.index];
                this.position.value = s.position || 0;
                this.durationMs.value = s.queue[s.index].full_duration ?? s.queue[s.index].duration;
                this.context.value = s.context;
                this.shuffle.value = !!s.shuffle;
                this.repeat.value = s.repeat ?? 'off';
            });
        } catch {
            /* corrupt session; start clean */
        }
    }
}

function shuffleInPlace<T>(a: T[]): T[] {
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

export const player = new Player();

/** The volume normalisation level from Settings. */
function normalizeMode(): NormalizeMode {
    const m = setting<string>('normalize', 'loud') as NormalizeMode;
    return NORMALIZE_MODES.includes(m) ? m : 'loud';
}

function trackKey(track: SCTrack | null): string | null {
    return track ? String(track.id) : null;
}
