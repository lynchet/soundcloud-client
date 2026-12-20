import { signal } from '@preact/signals';
import * as api from './sc/api';
import type { SCPlaylist, SCTrack, SCUser } from './sc/types';
import { player, type QueueContext } from './player/player';
import { likedTracks, reposted, session, toast, toggleRepost, toggleTrackLike } from './state';
import { to } from './router';
import { native } from './native';
import { exportLocal, keepJob, makeInstrumental, removeLocal, revealLocal } from './local';
import { confirmAsk } from './ui/Instrumental';

// ---------------------------------------------------------------- play contexts
// SoundCloud's own source / page names, so play events read like the web player's.

export const ctx = {
    feed: (): QueueContext => ({
        label: 'Feed',
        source: 'stream',
        pageName: 'stream:main',
        pageUrl: 'https://soundcloud.com/feed',
    }),
    likes: (): QueueContext => ({
        label: 'Liked tracks',
        source: 'collection',
        pageName: 'collection:likes',
        pageUrl: 'https://soundcloud.com/you/likes',
    }),
    history: (): QueueContext => ({
        label: 'Recently played',
        source: 'history',
        pageName: 'collection:history',
        pageUrl: 'https://soundcloud.com/you/history',
    }),
    home: (label: string): QueueContext => ({
        label,
        source: 'personal-recommended',
        pageName: 'discovery:main',
        pageUrl: 'https://soundcloud.com/discover',
    }),
    search: (q: string): QueueContext => ({
        label: `Search: ${q}`,
        source: 'search',
        pageName: 'search:everything',
        pageUrl: `https://soundcloud.com/search?q=${encodeURIComponent(q)}`,
    }),
    playlist: (p: SCPlaylist): QueueContext => ({
        label: p.title,
        source: 'playlist',
        pageName: 'playlists:main',
        pageUrl: p.permalink_url,
    }),
    user: (u: SCUser, label = u.username): QueueContext => ({
        label,
        source: 'users',
        pageName: 'users:main',
        pageUrl: u.permalink_url,
    }),
    track: (t: SCTrack): QueueContext => ({
        label: t.title,
        source: 'sounds',
        pageName: 'sounds:main',
        pageUrl: t.permalink_url,
    }),
    related: (t: SCTrack): QueueContext => ({
        label: `Related to ${t.title}`,
        source: 'related',
        pageName: 'sounds:related',
        pageUrl: `${t.permalink_url}/recommended`,
    }),
};

// ---------------------------------------------------------------- playing collections

export async function loadPlaylist(id: number | string): Promise<{ playlist: SCPlaylist; tracks: SCTrack[] }> {
    const isSystem = typeof id === 'string' && id.startsWith('soundcloud:system-playlists');
    const playlist = isSystem ? await api.systemPlaylist(String(id)) : await api.playlist(id);
    const tracks = await api.hydrate(playlist.tracks ?? []);
    return { playlist, tracks };
}

export async function playPlaylist(p: SCPlaylist, start = 0): Promise<void> {
    try {
        const { playlist, tracks } = await loadPlaylist(p.urn && p.kind === 'system-playlist' ? p.urn : p.id);
        if (!tracks.length) return toast('Nothing playable in this playlist', 'info');
        player.play(tracks, Math.min(start, tracks.length - 1), ctx.playlist(playlist));
    } catch {
        toast('Could not load this playlist', 'error');
    }
}

export async function playUser(u: SCUser): Promise<void> {
    try {
        const top = await api.userTopTracks(u.id);
        const tracks = top.collection.length ? top.collection : (await api.userTracks(u.id)).collection;
        if (!tracks.length) return toast(`${u.username} has no tracks yet`, 'info');
        player.play(tracks, 0, ctx.user(u, `${u.username}: popular`));
    } catch {
        toast('Could not load tracks', 'error');
    }
}

export async function startStation(t: SCTrack): Promise<void> {
    try {
        const related = await api.relatedTracks(t.id);
        player.play([t, ...related.collection.filter((x) => x.id !== t.id)], 0, ctx.related(t));
    } catch {
        toast('Could not start a station', 'error');
    }
}

// ---------------------------------------------------------------- context menu

export interface MenuItem {
    label: string;
    icon?: string;
    run: () => void;
    danger?: boolean;
    separator?: boolean;
    checked?: boolean;
}

export interface MenuState {
    x: number;
    y: number;
    items: MenuItem[];
    /** the control it opened from; the menu lines up with it instead of the cursor */
    anchor?: { left: number; right: number; top: number; bottom: number; width: number };
    side?: 'top' | 'bottom';
    width?: 'anchor';
}

export const menu = signal<MenuState | null>(null);

export function openMenu(
    e: MouseEvent,
    items: MenuItem[],
    opts: { side?: 'top' | 'bottom'; width?: 'anchor' } = {},
): void {
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget as HTMLElement | null;
    // the "…" buttons anchor to themselves; right-click opens at the cursor
    if (e.type === 'click' && target) {
        const r = target.getBoundingClientRect();
        menu.value = {
            x: r.right,
            y: r.bottom + 4,
            items,
            anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width },
            ...opts,
        };
    } else {
        menu.value = { x: e.clientX, y: e.clientY, items };
    }
}

export async function copyLink(url: string): Promise<void> {
    try {
        await navigator.clipboard.writeText(url);
        toast('Link copied', 'success');
    } catch {
        toast('Could not copy the link', 'error');
    }
}

function localMenu(t: SCTrack): MenuItem[] {
    const local = t.local!;
    const items: MenuItem[] = [
        { label: 'Play next', icon: 'queue', run: () => player.addNext(t) },
        { label: 'Add to queue', icon: 'plus', run: () => player.addToQueue(t) },
    ];
    if (local.sourceTrackId) {
        items.push({
            label: 'Go to original',
            icon: 'wave',
            run: () => to.track(local.sourceTrackId!),
            separator: true,
        });
    }
    if (t.user_id)
        items.push({ label: `Go to ${t.user.username || 'artist'}`, icon: 'user', run: () => to.user(t.user_id) });
    if (local.temp) {
        items.push({ label: 'Save to Local files', icon: 'download', run: () => keepJob(local.id), separator: true });
        return items;
    }
    items.push(
        { label: 'Show in folder', icon: 'folder', run: () => revealLocal(local.id), separator: true },
        { label: 'Save a copy…', icon: 'download', run: () => exportLocal(local.id) },
        {
            label: 'Delete',
            icon: 'trash',
            danger: true,
            separator: true,
            run: async () => {
                const ok = await confirmAsk({
                    title: 'Delete this instrumental?',
                    body: `“${t.title}” will be removed from Local files and deleted from this PC.`,
                    action: 'Delete',
                    danger: true,
                });
                if (!ok) return;
                if (player.current.value?.id === t.id) await player.next();
                player.queue.value = player.queue.value.filter((x) => x.id !== t.id || x === player.current.value);
                await removeLocal(local.id);
                toast('Deleted', 'info');
            },
        },
    );
    return items;
}

export function trackMenu(t: SCTrack): MenuItem[] {
    if (t.local) return localMenu(t);
    const liked = likedTracks.value.has(t.id);
    const items: MenuItem[] = [
        { label: 'Play next', icon: 'queue', run: () => player.addNext(t) },
        { label: 'Add to queue', icon: 'plus', run: () => player.addToQueue(t) },
        { label: 'Start station', icon: 'station', run: () => startStation(t) },
        { label: 'Make instrumental', icon: 'micOff', run: () => makeInstrumental(t) },
        {
            label: liked ? 'Remove from likes' : 'Like',
            icon: liked ? 'heartFill' : 'heart',
            run: () => toggleTrackLike(t.id),
            separator: true,
        },
    ];
    if (session.value.me && t.user_id !== session.value.me.id) {
        const on = reposted.value.has(t.id);
        items.push({ label: on ? 'Remove repost' : 'Repost', icon: 'repost', run: () => toggleRepost(t.id) });
    }
    items.push(
        { label: 'Go to track', icon: 'wave', run: () => to.track(t.id), separator: true },
        { label: `Go to ${t.user?.username ?? 'artist'}`, icon: 'user', run: () => to.user(t.user_id ?? t.user.id) },
        { label: 'Copy link', icon: 'link', run: () => copyLink(t.permalink_url), separator: true },
        {
            label: 'Open on soundcloud.com',
            icon: 'external',
            run: () => native.invoke('app:open-external', t.permalink_url),
        },
    );
    return items;
}

export function playlistMenu(p: SCPlaylist): MenuItem[] {
    return [
        { label: 'Play', icon: 'play', run: () => playPlaylist(p) },
        {
            label: 'Add to queue',
            icon: 'plus',
            run: async () => {
                const { tracks } = await loadPlaylist(p.urn && p.kind === 'system-playlist' ? p.urn : p.id);
                player.queue.value = [...player.queue.value, ...tracks];
                toast(`Added ${tracks.length} tracks to the queue`, 'success');
            },
        },
        { label: 'Copy link', icon: 'link', run: () => copyLink(p.permalink_url), separator: true },
        {
            label: 'Open on soundcloud.com',
            icon: 'external',
            run: () => native.invoke('app:open-external', p.permalink_url),
        },
    ];
}
