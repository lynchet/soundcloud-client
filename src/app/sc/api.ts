import { native } from '../native';
import {
    isFullTrack,
    type Page,
    type SCComment,
    type SCItem,
    type SCPlaylist,
    type SCSelection,
    type SCStreamItem,
    type SCTrack,
    type SCTrackStub,
    type SCTranscoding,
    type SCUser,
} from './types';

export class ApiError extends Error {
    constructor(
        public readonly status: number,
        public readonly data: unknown,
    ) {
        super(`SoundCloud API ${status}`);
    }
}

type Query = Record<string, string | number | boolean | undefined>;
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

interface RawResponse {
    status: number;
    data: unknown;
}

// Short-lived GET cache: back/forward and re-renders don't refetch, and concurrent
// identical requests share one round trip.
const cache = new Map<string, { at: number; data: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
const CACHE_MS = 60_000;

export const trackCache = new Map<number, SCTrack>();

function remember<T>(data: T): T {
    // every full track that passes through warms the cache used to hydrate playlists
    const visit = (v: unknown, depth: number) => {
        if (!v || typeof v !== 'object' || depth > 4) return;
        if (Array.isArray(v)) {
            for (const x of v) visit(x, depth + 1);
            return;
        }
        const o = v as Record<string, unknown>;
        if (o.kind === 'track' && isFullTrack(o as unknown as SCTrack))
            trackCache.set(o.id as number, o as unknown as SCTrack);
        for (const key of ['collection', 'track', 'tracks', 'items', 'playlist'])
            if (key in o) visit(o[key], depth + 1);
    };
    visit(data, 0);
    return data;
}

export async function request<T>(
    method: Method,
    path: string,
    query?: Query,
    body?: unknown,
    opts: { raw?: boolean; fresh?: boolean } = {},
): Promise<T> {
    const key = method === 'GET' ? `${path}?${JSON.stringify(query ?? {})}` : '';
    if (key && !opts.fresh) {
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < CACHE_MS) return hit.data as T;
        const pending = inflight.get(key);
        if (pending) return pending as Promise<T>;
    }
    const run = (async () => {
        const res = await native.invoke<RawResponse>('sc:request', { method, path, query, body, raw: opts.raw });
        if (res.status < 200 || res.status >= 300) throw new ApiError(res.status, res.data);
        if (key) cache.set(key, { at: Date.now(), data: res.data });
        return remember(res.data as T);
    })();
    if (key) {
        inflight.set(key, run);
        run.finally(() => inflight.delete(key)).catch(() => {});
    }
    return run;
}

export const get = <T>(path: string, query?: Query, opts?: { raw?: boolean; fresh?: boolean }) =>
    request<T>('GET', path, query, undefined, opts);

export function invalidate(prefix: string): void {
    for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}

const paged = { linked_partitioning: 1 };

// ---------------------------------------------------------------- reads

export const me = () => get<SCUser>('me', undefined, { fresh: true });
export const user = (id: number | string) => get<SCUser>(`users/${id}`);
export const resolve = (url: string) => get<SCItem>('resolve', { url });
export const track = (id: number | string) => get<SCTrack>(`tracks/${id}`);
export const playlist = (id: number | string) => get<SCPlaylist>(`playlists/${id}`, { representation: 'full' });
export const systemPlaylist = (urn: string) => get<SCPlaylist>(`system-playlists/${urn}`);

/** Follows next_href links; the bridge re-appends client_id and app params. */
export const nextPage = <T>(href: string) => get<Page<T>>(href);

export const stream = () => get<Page<SCStreamItem>>('stream', { limit: 30, ...paged });
export const mixedSelections = () => get<Page<SCSelection>>('mixed-selections', { limit: 10, ...paged });
export const playHistory = () =>
    get<Page<{ played_at: number; track: SCTrack }>>('me/play-history/tracks', { limit: 25, ...paged });
export const trackLikes = (userId: number) =>
    get<Page<{ created_at: string; track: SCTrack }>>(`users/${userId}/track_likes`, { limit: 50, ...paged });
export const library = () =>
    get<Page<{ type: string; playlist?: SCPlaylist; system_playlist?: SCPlaylist; created_at: string }>>(
        'me/library/all',
        {
            limit: 50,
            ...paged,
        },
    );
export const followings = (userId: number) => get<Page<SCUser>>(`users/${userId}/followings`, { limit: 50, ...paged });
export const followers = (userId: number) => get<Page<SCUser>>(`users/${userId}/followers`, { limit: 50, ...paged });

export async function allIds(path: string): Promise<number[]> {
    const ids: number[] = [];
    let page = await get<Page<number>>(path, { limit: 5000, ...paged }, { fresh: true });
    for (let guard = 0; guard < 20; guard++) {
        ids.push(...page.collection);
        if (!page.next_href) break;
        page = await nextPage<number>(page.next_href);
    }
    return ids;
}

export const userTracks = (id: number) => get<Page<SCTrack>>(`users/${id}/tracks`, { limit: 30, ...paged });
export const userTopTracks = (id: number) => get<Page<SCTrack>>(`users/${id}/toptracks`, { limit: 10, ...paged });
export const userPlaylists = (id: number) =>
    get<Page<SCPlaylist>>(`users/${id}/playlists_without_albums`, { limit: 20, ...paged });
export const userAlbums = (id: number) => get<Page<SCPlaylist>>(`users/${id}/albums`, { limit: 20, ...paged });
export const userReposts = (id: number) =>
    get<Page<SCStreamItem>>(`stream/users/${id}/reposts`, { limit: 30, ...paged });
export const userLikes = (id: number) =>
    get<Page<{ created_at: string; track?: SCTrack; playlist?: SCPlaylist }>>(`users/${id}/likes`, {
        limit: 30,
        ...paged,
    });
export const relatedArtists = (id: number) => get<Page<SCUser>>(`users/${id}/relatedartists`, { limit: 12, ...paged });

export const relatedTracks = (id: number) => get<Page<SCTrack>>(`tracks/${id}/related`, { limit: 20, ...paged });
export const trackComments = (id: number) =>
    get<Page<SCComment>>(`tracks/${id}/comments`, { threaded: 0, filter_replies: 1, limit: 20, ...paged });
export const trackInPlaylists = (id: number) =>
    get<Page<SCPlaylist>>(`tracks/${id}/playlists_without_albums`, { limit: 10, ...paged });

export type SearchKind = 'all' | 'tracks' | 'users' | 'playlists' | 'albums';
export const search = (q: string, kind: SearchKind) =>
    get<Page<SCItem>>(kind === 'all' ? 'search' : `search/${kind}`, {
        q,
        limit: 30,
        facet: kind === 'tracks' ? 'genre' : undefined,
        ...paged,
    });
export const searchSuggest = (q: string) =>
    get<{ collection: { output: string; query: string }[] }>('search/queries', { q, limit: 8 });

/** Fills in id-only playlist entries, 50 at a time, keeping order. */
export async function hydrate(list: (SCTrack | SCTrackStub)[]): Promise<SCTrack[]> {
    const missing = list.filter((t) => !isFullTrack(t) && !trackCache.has(t.id)).map((t) => t.id);
    for (let i = 0; i < missing.length; i += 50) {
        const ids = missing.slice(i, i + 50).join(',');
        const tracks = await get<SCTrack[]>('tracks', { ids });
        for (const t of tracks) trackCache.set(t.id, t);
    }
    return list.map((t) => (isFullTrack(t) ? t : trackCache.get(t.id))).filter((t): t is SCTrack => !!t);
}

/** Track objects from some lists come without media/auth; refetch when needed. */
export async function playable(t: SCTrack): Promise<SCTrack> {
    if (t.local) return t;
    if (t.media?.transcodings?.length && t.track_authorization) return t;
    const full = await get<SCTrack>(`tracks/${t.id}`, undefined, { fresh: true });
    trackCache.set(full.id, full);
    return full;
}

// ---------------------------------------------------------------- streams

export interface StreamInfo {
    url: string;
    preset: string;
    quality: string;
    protocol: string;
    snipped: boolean;
    /** set for DRM-protected streams: played through Widevine with SoundCloud's license server */
    drm?: { licenseToken: string };
}

export class UnplayableError extends Error {}

/**
 * Clear streams win when there are any. Label-distributed tracks often only come as
 * encrypted HLS; for those the Widevine flavour (ctr / cenc) is used, like the web app
 * does in Chrome. The cbc flavour is FairPlay, which only Safari can play.
 */
function pickTranscoding(list: SCTranscoding[], quality: 'high' | 'low', clearOnly: boolean): SCTranscoding | null {
    const order =
        quality === 'high'
            ? ['aac_160k', 'aac_256k', 'opus_0_0', 'aac_96k', 'abr_sq', 'mp3_1_0', 'mp3_0_0', 'mp3_128']
            : ['aac_96k', 'abr_sq', 'opus_0_0', 'mp3_1_0', 'mp3_0_0', 'aac_160k'];
    const score = (t: SCTranscoding) => {
        const i = order.indexOf(t.preset);
        const p = t.format.protocol;
        const kind = p === 'hls' ? 0 : p === 'progressive' ? 50 : 200;
        return (i === -1 ? 40 : i) + kind + (t.snipped ? 100 : 0);
    };
    const usable = list.filter((t) =>
        clearOnly ? !/encrypted/.test(t.format.protocol) : t.format.protocol !== 'cbc-encrypted-hls',
    );
    return usable.sort((a, b) => score(a) - score(b))[0] ?? null;
}

const streamCache = new Map<string, { at: number; info: StreamInfo }>();
const STREAM_TTL = 4 * 60_000;
/** after a 429, stream lookups pause instead of adding to the pile */
let streamsBlockedUntil = 0;

export async function streamFor(
    t: SCTrack,
    quality: 'high' | 'low',
    fresh = false,
    opts: { clearOnly?: boolean } = {},
): Promise<StreamInfo> {
    if (t.local) return { url: t.local.url, preset: 'local', quality: 'local', protocol: 'file', snipped: false };
    const full = await playable(t);
    const clearOnly = !!opts.clearOnly;
    const tc = pickTranscoding(full.media?.transcodings ?? [], quality, clearOnly);
    if (!tc) {
        const encrypted = (full.media?.transcodings ?? []).some((x) => /encrypted/.test(x.format.protocol));
        throw new UnplayableError(
            encrypted && clearOnly
                ? 'SoundCloud only streams this track with DRM, so its audio can’t be processed'
                : 'This track has no playable stream',
        );
    }
    const key = `${full.id}:${tc.preset}:${tc.format.protocol}`;
    const hit = streamCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < STREAM_TTL) return hit.info;
    if (Date.now() < streamsBlockedUntil) throw new ApiError(429, null);
    let res: { url: string; licenseAuthToken?: string };
    try {
        res = await get<{ url: string; licenseAuthToken?: string }>(
            tc.url,
            { track_authorization: full.track_authorization },
            { raw: true, fresh: true },
        );
    } catch (error) {
        if (error instanceof ApiError && error.status === 429) streamsBlockedUntil = Date.now() + 60_000;
        throw error;
    }
    const encrypted = /encrypted/.test(tc.format.protocol);
    if (encrypted && !res.licenseAuthToken)
        throw new UnplayableError('SoundCloud didn’t send a license for this track');
    const info: StreamInfo = {
        url: res.url,
        preset: tc.preset,
        quality: tc.quality,
        protocol: tc.format.protocol,
        snipped: tc.snipped,
        ...(encrypted ? { drm: { licenseToken: res.licenseAuthToken! } } : {}),
    };
    streamCache.set(key, { at: Date.now(), info });
    return info;
}

// ---------------------------------------------------------------- writes

export const setTrackLike = (meId: number, trackId: number, on: boolean) =>
    request(on ? 'PUT' : 'DELETE', `users/${meId}/track_likes/${trackId}`);
export const setPlaylistLike = (meId: number, playlistId: number | string, on: boolean) =>
    request(on ? 'PUT' : 'DELETE', `users/${meId}/playlist_likes/${playlistId}`);
export const setFollow = (userId: number, on: boolean) => request(on ? 'PUT' : 'DELETE', `me/followings/${userId}`);
export const setTrackRepost = (trackId: number, on: boolean) =>
    request(on ? 'PUT' : 'DELETE', `me/track_reposts/${trackId}`);

// ---------------------------------------------------------------- waveform

const waveCache = new Map<string, number[]>();
export async function waveform(url: string | undefined, bars: number): Promise<number[] | null> {
    if (!url || !/\.json/.test(url)) return null;
    const key = `${url}|${bars}`;
    const hit = waveCache.get(key);
    if (hit) return hit;
    try {
        const res = await fetch(url);
        const data = (await res.json()) as { height: number; samples: number[] };
        const step = data.samples.length / bars;
        const out: number[] = [];
        for (let i = 0; i < bars; i++) {
            let peak = 0;
            for (let j = Math.floor(i * step); j < Math.floor((i + 1) * step); j++)
                peak = Math.max(peak, data.samples[j] ?? 0);
            out.push(peak / (data.height || 140));
        }
        waveCache.set(key, out);
        return out;
    } catch {
        return null;
    }
}
