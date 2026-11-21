export interface SCUser {
    kind: 'user';
    id: number;
    urn?: string;
    username: string;
    full_name?: string;
    avatar_url: string;
    permalink: string;
    permalink_url: string;
    followers_count?: number;
    followings_count?: number;
    track_count?: number;
    playlist_count?: number;
    likes_count?: number;
    description?: string | null;
    city?: string | null;
    country_code?: string | null;
    verified?: boolean;
    badges?: { pro?: boolean; pro_unlimited?: boolean; verified?: boolean };
    visuals?: { visuals?: { visual_url: string }[] } | null;
}

export interface SCTranscoding {
    url: string;
    preset: string;
    snipped: boolean;
    quality: string;
    format: { protocol: string; mime_type: string };
}

export interface SCTrack {
    kind: 'track';
    id: number;
    urn?: string;
    title: string;
    artwork_url: string | null;
    duration: number;
    full_duration?: number;
    permalink_url: string;
    user: SCUser;
    user_id: number;
    waveform_url?: string;
    media?: { transcodings: SCTranscoding[] };
    track_authorization?: string;
    policy?: string;
    monetization_model?: string;
    likes_count?: number;
    reposts_count?: number;
    playback_count?: number;
    comment_count?: number;
    genre?: string;
    tag_list?: string;
    created_at: string;
    display_date?: string;
    release_date?: string | null;
    description?: string | null;
    label_name?: string | null;
    publisher_metadata?: { artist?: string; album_title?: string; explicit?: boolean } | null;
    streamable?: boolean;
    station_urn?: string;
    /** set on instrumentals made in the app; these play from disk and never reach SoundCloud */
    local?: LocalAudio;
}

export interface LocalAudio {
    /** library id, or the job id while it's still unsaved */
    id: string;
    url: string;
    peaks: number[];
    kind: 'instrumental';
    /** made but not kept yet */
    temp?: boolean;
    sourceTrackId: number | null;
}

/** Playlists embed only ids for most tracks until hydrated. */
export interface SCTrackStub {
    id: number;
    kind?: 'track';
    policy?: string;
}

export interface SCPlaylist {
    kind: 'playlist' | 'system-playlist';
    id: number | string;
    urn?: string;
    title: string;
    short_title?: string;
    description?: string | null;
    short_description?: string | null;
    artwork_url: string | null;
    calculated_artwork_url?: string | null;
    permalink_url: string;
    user?: SCUser;
    track_count?: number;
    tracks?: (SCTrack | SCTrackStub)[];
    duration?: number;
    is_album?: boolean;
    set_type?: string;
    likes_count?: number;
    reposts_count?: number;
    created_at?: string;
    release_date?: string | null;
    display_date?: string;
    made_for?: SCUser | null;
}

export type SCItem = SCTrack | SCPlaylist | SCUser;

export interface Page<T> {
    collection: T[];
    next_href: string | null;
    total_results?: number;
}

export interface SCSelection {
    urn?: string;
    title: string;
    description?: string | null;
    tracking_feature_name?: string;
    items: Page<SCItem>;
}

export interface SCStreamItem {
    type: 'track' | 'track-repost' | 'playlist' | 'playlist-repost';
    created_at: string;
    user: SCUser;
    track?: SCTrack;
    playlist?: SCPlaylist;
    uuid?: string;
}

export interface SCComment {
    id: number;
    body: string;
    created_at: string;
    timestamp: number | null;
    user: SCUser;
}

export const isFullTrack = (t: SCTrack | SCTrackStub | null | undefined): t is SCTrack =>
    !!t && typeof (t as SCTrack).title === 'string';
