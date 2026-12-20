import { signal } from '@preact/signals';
import { native } from './native';
import * as api from './sc/api';
import type { SCUser } from './sc/types';

export interface Session {
    ready: boolean;
    loggedIn: boolean;
    me: SCUser | null;
}

export const session = signal<Session>({ ready: false, loggedIn: false, me: null });
export const likedTracks = signal<Set<number>>(new Set());
export const likedPlaylists = signal<Set<number | string>>(new Set());
export const following = signal<Set<number>>(new Set());
export const reposted = signal<Set<number>>(new Set());

export const settings = signal<Record<string, unknown>>({});
export const rightPanel = signal<'none' | 'queue' | 'effects'>('none');
export const searchOpen = signal(false);
export const closePromptOpen = signal(false);

export interface Toast {
    id: number;
    message: string;
    kind: 'info' | 'success' | 'error';
    action?: { label: string; run: () => void };
}
export const toasts = signal<Toast[]>([]);
let toastId = 0;

export function toast(message: string, kind: Toast['kind'] = 'info', action?: Toast['action'], ms = 3600): void {
    const id = ++toastId;
    toasts.value = [...toasts.value.slice(-2), { id, message, kind, action }];
    setTimeout(() => (toasts.value = toasts.value.filter((t) => t.id !== id)), ms);
}

export function setting<T>(key: string, fallback: T): T {
    const v = settings.value[key];
    return (v === undefined ? fallback : v) as T;
}

export async function saveSetting(key: string, value: unknown): Promise<void> {
    settings.value = { ...settings.value, [key]: value };
    await native.invoke('settings:set', key, value);
}

export function setPanel(panel: 'none' | 'queue' | 'effects'): void {
    rightPanel.value = panel;
    saveSetting('rightPanel', panel).catch(() => {});
}

export function togglePanel(panel: 'queue' | 'effects'): void {
    setPanel(rightPanel.value === panel ? 'none' : panel);
}

// ---------------------------------------------------------------- session bootstrap

export async function loadSession(): Promise<void> {
    const { loggedIn } = await native.invoke<{ loggedIn: boolean }>('sc:session');
    if (!loggedIn) {
        session.value = { ready: true, loggedIn: false, me: null };
        likedTracks.value = new Set();
        following.value = new Set();
        return;
    }
    try {
        const me = await api.me();
        session.value = { ready: true, loggedIn: true, me };
        native.send('accounts:rename-current', me.username);
        // ids power the heart / follow states everywhere, so fetch them up front
        const [tracks, playlists, follows, reposts] = await Promise.allSettled([
            api.allIds('me/track_likes/ids'),
            api.allIds('me/playlist_likes/ids'),
            api.allIds(`users/${me.id}/followings/ids`),
            api.allIds('me/track_reposts/ids'),
        ]);
        if (tracks.status === 'fulfilled') likedTracks.value = new Set(tracks.value);
        if (playlists.status === 'fulfilled') likedPlaylists.value = new Set(playlists.value);
        if (follows.status === 'fulfilled') following.value = new Set(follows.value);
        if (reposts.status === 'fulfilled') reposted.value = new Set(reposts.value);
    } catch (error) {
        console.warn('session', error);
        session.value = { ready: true, loggedIn: false, me: null };
    }
}

export async function signIn(): Promise<void> {
    const ok = await native.invoke<boolean>('auth:login');
    if (ok) {
        await loadSession();
        toast(`Signed in as ${session.value.me?.username ?? 'you'}`, 'success');
    }
}

export async function signOut(): Promise<void> {
    await native.invoke('auth:logout');
    await loadSession();
}

// ---------------------------------------------------------------- social actions

function requireLogin(): number | null {
    const me = session.value.me;
    if (!me) {
        toast('Sign in to do that', 'info', { label: 'Sign in', run: () => signIn() });
        return null;
    }
    return me.id;
}

/** Actions SoundCloud's bot check stopped; they run again once the check is passed. */
const afterCheck: (() => void)[] = [];

export function runAfterCheck(): void {
    for (const run of afterCheck.splice(0)) run();
}

/** True when the failure was the bot check, in which case `retry` is queued for after it. */
function heldForCheck(error: unknown, retry: () => void): boolean {
    const data = error instanceof api.ApiError ? (error.data as { blocked?: boolean; hard?: boolean } | null) : null;
    // a hard block has no check to pass; that one fails normally
    if (!data?.blocked || data.hard) return false;
    afterCheck.push(retry);
    return true;
}

function toggleIn<T>(set: Set<T>, id: T, on: boolean): Set<T> {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
}

export async function toggleTrackLike(trackId: number): Promise<void> {
    const meId = requireLogin();
    if (!meId) return;
    const on = !likedTracks.value.has(trackId);
    likedTracks.value = toggleIn(likedTracks.value, trackId, on);
    try {
        await api.setTrackLike(meId, trackId, on);
        api.invalidate(`users/${meId}/track_likes`);
    } catch (error) {
        likedTracks.value = toggleIn(likedTracks.value, trackId, !on);
        if (heldForCheck(error, () => likedTracks.value.has(trackId) !== on && toggleTrackLike(trackId))) return;
        toast('Could not update your likes', 'error');
    }
}

export async function togglePlaylistLike(id: number | string): Promise<void> {
    const meId = requireLogin();
    if (!meId) return;
    const on = !likedPlaylists.value.has(id);
    likedPlaylists.value = toggleIn(likedPlaylists.value, id, on);
    try {
        await api.setPlaylistLike(meId, id, on);
        api.invalidate('me/library');
    } catch (error) {
        likedPlaylists.value = toggleIn(likedPlaylists.value, id, !on);
        if (heldForCheck(error, () => likedPlaylists.value.has(id) !== on && togglePlaylistLike(id))) return;
        toast('Could not update your library', 'error');
    }
}

export async function toggleFollow(userId: number): Promise<void> {
    if (!requireLogin()) return;
    const on = !following.value.has(userId);
    following.value = toggleIn(following.value, userId, on);
    try {
        await api.setFollow(userId, on);
    } catch (error) {
        following.value = toggleIn(following.value, userId, !on);
        if (heldForCheck(error, () => following.value.has(userId) !== on && toggleFollow(userId))) return;
        toast('Could not update who you follow', 'error');
    }
}

export async function toggleRepost(trackId: number): Promise<void> {
    if (!requireLogin()) return;
    const on = !reposted.value.has(trackId);
    reposted.value = toggleIn(reposted.value, trackId, on);
    try {
        await api.setTrackRepost(trackId, on);
        toast(on ? 'Reposted to your profile' : 'Repost removed', 'success');
    } catch (error) {
        reposted.value = toggleIn(reposted.value, trackId, !on);
        if (heldForCheck(error, () => reposted.value.has(trackId) !== on && toggleRepost(trackId))) return;
        toast('Could not repost', 'error');
    }
}
