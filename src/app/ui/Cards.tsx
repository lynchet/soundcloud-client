import { toChildArray, type ComponentChildren, type VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SCItem, SCPlaylist, SCTrack, SCUser } from '../sc/types';
import { player, type QueueContext } from '../player/player';
import { following, toggleFollow } from '../state';
import { openMenu, playPlaylist, playlistMenu, playUser, trackMenu } from '../actions';
import { to } from '../router';
import { artistName, avatar, compact, playlistArt, trackArt } from '../util';
import { Artwork, PlayButton } from './common';
import { Icon } from './Icon';
import { Button, cn, IconButton, Section } from './orbit';

/** polar.sh's media card: the picture with a small radius, then a plain title under it. */
function Tile({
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
            class="group relative flex min-w-0 cursor-pointer flex-col gap-y-3"
            onClick={onOpen}
            onContextMenu={onMenu ? (e) => onMenu(e as unknown as MouseEvent) : undefined}
            role="link"
            tabIndex={0}
            onKeyDown={(e) => e.key === 'Enter' && onOpen()}
        >
            <div class="relative">
                <Artwork
                    src={cover}
                    round={round}
                    class={cn(
                        'aspect-square w-full transition-[filter] duration-150 group-hover:brightness-90',
                        !round && 'rounded-lg',
                    )}
                />
                {badge && (
                    <span class="absolute top-2 left-2 rounded-full bg-black/60 px-2 py-0.5 text-xs text-white backdrop-blur-sm">
                        {badge}
                    </span>
                )}
                {onPlay && (
                    <div
                        class={cn(
                            'absolute right-2 bottom-2 transition-[opacity,translate] duration-150',
                            playing
                                ? 'translate-y-0 opacity-100'
                                : 'translate-y-1 opacity-0 group-hover:translate-y-0 group-hover:opacity-100',
                        )}
                    >
                        <PlayButton playing={!!playing} onClick={onPlay} size="md" />
                    </div>
                )}
            </div>
            <div class="flex min-w-0 flex-col gap-y-0.5">
                <div class="truncate text-sm text-black dark:text-white" title={title}>
                    {title}
                </div>
                <div class="flex min-w-0 items-center gap-x-2 text-xs text-gray-500 dark:text-polar-400">
                    {subtitle}
                </div>
            </div>
        </div>
    );
}

export function TrackCard({ track, context, list }: { track: SCTrack; context: QueueContext; list?: SCTrack[] }) {
    const playing = player.current.value?.id === track.id && player.playing.value;
    return (
        <Tile
            cover={trackArt(track, 't300x300')}
            title={track.title}
            subtitle={<span class="truncate">{artistName(track)}</span>}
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
        <Tile
            cover={playlistArt(playlist)}
            title={playlist.short_title || playlist.title}
            subtitle={<span class="truncate">{sub}</span>}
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
        <Tile
            cover={avatar(user, 't300x300')}
            round
            title={user.username}
            subtitle={
                <>
                    <span class="min-w-0 flex-1 truncate">{compact(user.followers_count)} followers</span>
                    <button
                        type="button"
                        class={cn(
                            '-my-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors [&_svg]:size-3.5',
                            followed
                                ? 'text-black dark:text-white'
                                : 'text-gray-400 hover:text-black dark:text-polar-500 dark:hover:text-white',
                        )}
                        data-tip={followed ? 'Unfollow' : 'Follow'}
                        aria-label={followed ? 'Unfollow' : 'Follow'}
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

/** A section whose cards scroll sideways; the arrows sit in the header, next to "Show all". */
export function ShelfSection({
    title,
    description,
    action,
    children,
}: {
    title: ComponentChildren;
    description?: ComponentChildren;
    action?: { label: string; run: () => void };
    children: ComponentChildren;
}) {
    const row = useRef<HTMLDivElement>(null);
    const [edges, setEdges] = useState({ left: false, right: false });
    useEffect(() => {
        const el = row.current;
        if (!el) return;
        const update = () =>
            setEdges({ left: el.scrollLeft > 8, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 8 });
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
    const items = toChildArray(children);
    return (
        <Section
            title={title}
            description={description}
            aside={
                <>
                    {action && (
                        <Button variant="ghost" size="sm" onClick={action.run}>
                            {action.label}
                        </Button>
                    )}
                    {(edges.left || edges.right) && (
                        <div class="flex items-center gap-x-1">
                            <IconButton
                                icon="left"
                                label="Scroll left"
                                disabled={!edges.left}
                                onClick={() => page(-1)}
                            />
                            <IconButton
                                icon="right"
                                label="Scroll right"
                                disabled={!edges.right}
                                onClick={() => page(1)}
                            />
                        </div>
                    )}
                </>
            }
        >
            <div ref={row} class="no-scrollbar -mx-10 flex snap-x scroll-px-10 gap-x-5 overflow-x-auto px-10">
                {items.map((child, i) => (
                    <div key={(child as VNode).key ?? i} class="w-40 shrink-0 snap-start">
                        {child}
                    </div>
                ))}
            </div>
        </Section>
    );
}

export function CardGrid({ children }: { children: ComponentChildren }) {
    return <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-x-5 gap-y-8">{children}</div>;
}
