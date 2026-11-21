import type { ComponentChildren } from 'preact';
import { useRef, useState, useEffect } from 'preact/hooks';
import type { SCItem, SCPlaylist, SCTrack, SCUser } from '../sc/types';
import { player, type QueueContext } from '../player/player';
import { following, toggleFollow } from '../state';
import { openMenu, playPlaylist, playlistMenu, playUser, trackMenu } from '../actions';
import { to } from '../router';
import { artistName, avatar, compact, playlistArt, trackArt } from '../util';
import { Artwork, PlayButton } from './common';
import { Icon } from './Icon';

function CardShell({
    cover,
    round,
    title,
    subtitle,
    onOpen,
    onPlay,
    playing,
    onMenu,
    badge,
}: {
    cover: string;
    round?: boolean;
    title: string;
    subtitle: ComponentChildren;
    onOpen: () => void;
    onPlay?: () => void;
    playing?: boolean;
    onMenu?: (e: MouseEvent) => void;
    badge?: string;
}) {
    return (
        <div
            class={`card ${round ? 'card-round' : ''} ${playing ? 'card-playing' : ''}`}
            onClick={onOpen}
            onContextMenu={onMenu ? (e) => onMenu(e as unknown as MouseEvent) : undefined}
            role="link"
            tabIndex={0}
            onKeyDown={(e) => e.key === 'Enter' && onOpen()}
        >
            <div class="card-cover">
                <Artwork src={cover} round={round} />
                {badge && <span class="card-badge">{badge}</span>}
                {onPlay && (
                    <div class="card-play">
                        <PlayButton playing={!!playing} onClick={onPlay} size="md" />
                    </div>
                )}
            </div>
            <div class="card-title" title={title}>
                {title}
            </div>
            <div class="card-sub">{subtitle}</div>
        </div>
    );
}

export function TrackCard({ track, context, list }: { track: SCTrack; context: QueueContext; list?: SCTrack[] }) {
    const playing = player.current.value?.id === track.id && player.playing.value;
    return (
        <CardShell
            cover={trackArt(track, 't300x300')}
            title={track.title}
            subtitle={artistName(track)}
            onOpen={() => to.track(track.id)}
            onPlay={() => player.playTrack(track, context, list)}
            playing={playing}
            onMenu={(e) => openMenu(e, trackMenu(track))}
        />
    );
}

export function PlaylistCard({ playlist }: { playlist: SCPlaylist }) {
    const id = playlist.kind === 'system-playlist' ? (playlist.urn ?? String(playlist.id)) : playlist.id;
    const sub =
        playlist.short_description ||
        (playlist.user ? playlist.user.username : '') ||
        (playlist.track_count ? `${playlist.track_count} tracks` : '');
    const badge = playlist.is_album || playlist.set_type === 'album' ? 'Album' : undefined;
    return (
        <CardShell
            cover={playlistArt(playlist)}
            title={playlist.short_title || playlist.title}
            subtitle={sub}
            badge={badge}
            onOpen={() => to.playlist(id)}
            onPlay={() => playPlaylist(playlist)}
            onMenu={(e) => openMenu(e, playlistMenu(playlist))}
        />
    );
}

export function UserCard({ user }: { user: SCUser }) {
    const followed = following.value.has(user.id);
    return (
        <CardShell
            cover={avatar(user, 't300x300')}
            round
            title={user.username}
            subtitle={
                <>
                    {compact(user.followers_count)} followers
                    <button
                        type="button"
                        class={`mini-follow ${followed ? 'on' : ''}`}
                        title={followed ? 'Unfollow' : 'Follow'}
                        onClick={(e) => {
                            e.stopPropagation();
                            toggleFollow(user.id);
                        }}
                    >
                        <Icon name={followed ? 'userCheck' : 'userPlus'} />
                    </button>
                </>
            }
            onOpen={() => to.user(user.id)}
            onPlay={() => playUser(user)}
        />
    );
}

export function ItemCard({ item, context, list }: { item: SCItem; context: QueueContext; list?: SCTrack[] }) {
    if (item.kind === 'track') return <TrackCard track={item} context={context} list={list} />;
    if (item.kind === 'user') return <UserCard user={item} />;
    return <PlaylistCard playlist={item as SCPlaylist} />;
}

/** Horizontal shelf with edge fades and arrow buttons once it overflows. */
export function Shelf({ children }: { children: ComponentChildren }) {
    const row = useRef<HTMLDivElement>(null);
    const [edges, setEdges] = useState({ left: false, right: false });
    useEffect(() => {
        const el = row.current;
        if (!el) return;
        const update = () =>
            setEdges({ left: el.scrollLeft > 16, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 16 });
        update();
        el.addEventListener('scroll', update, { passive: true });
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => {
            el.removeEventListener('scroll', update);
            ro.disconnect();
        };
    }, []);
    const page = (dir: number) => {
        const el = row.current;
        if (el) el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: 'smooth' });
    };
    return (
        <div class={`shelf ${edges.left ? 'fade-l' : ''} ${edges.right ? 'fade-r' : ''}`}>
            {edges.left && (
                <button type="button" class="shelf-nav left" aria-label="Scroll left" onClick={() => page(-1)}>
                    <Icon name="left" />
                </button>
            )}
            <div class="card-row" ref={row}>
                {children}
            </div>
            {edges.right && (
                <button type="button" class="shelf-nav right" aria-label="Scroll right" onClick={() => page(1)}>
                    <Icon name="right" />
                </button>
            )}
        </div>
    );
}

export function CardGrid({ children }: { children: ComponentChildren }) {
    return <div class="card-grid">{children}</div>;
}
