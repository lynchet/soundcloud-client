import { memo } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { SCTrack } from '../sc/types';
import { player, type QueueContext } from '../player/player';
import { likedTracks, toggleTrackLike } from '../state';
import { openMenu, trackMenu } from '../actions';
import { to } from '../router';
import { artistName, compact, duration, timeAgo, trackArt } from '../util';
import { Artwork, Clickable } from './common';
import { Icon } from './Icon';
import { cn } from './orbit';

export interface RowMeta {
    /** optional line under the artist, e.g. "reposted by X" */
    note?: string;
    /** right-hand detail instead of plays, e.g. "3d ago" */
    detail?: string;
}

/** Row height, hairline included; the virtual window is computed from it. */
const ROW_H = 56;

/** Local instrumentals open the original track; everything else opens itself. */
export function openTrack(track: SCTrack): void {
    if (!track.local) return to.track(track.id);
    if (track.local.sourceTrackId) to.track(track.local.sourceTrackId);
}

export function Bars() {
    return (
        <span class="eq-bars" aria-hidden="true">
            <i />
            <i />
            <i />
        </span>
    );
}

const ROW_BUTTON =
    'flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-[background-color,color,opacity] hover:bg-gray-200 dark:hover:bg-polar-700 [&_svg]:size-4';

const TrackRow = memo(function TrackRow({
    track,
    index,
    active,
    playing,
    liked,
    meta,
    showIndex,
    onPlay,
}: {
    track: SCTrack;
    index: number;
    active: boolean;
    playing: boolean;
    liked: boolean;
    meta?: RowMeta;
    showIndex: boolean;
    onPlay: (track: SCTrack) => void;
}) {
    const blocked = track.policy === 'BLOCK';
    const live = active && playing;
    const detail = meta?.detail ?? (track.playback_count ? `${compact(track.playback_count)} plays` : '');
    return (
        <div
            class={cn(
                'group flex h-14 items-center gap-x-4 rounded-lg px-2 transition-colors',
                active ? 'bg-gray-50 dark:bg-polar-800' : 'hover:bg-gray-50 dark:hover:bg-polar-800',
                blocked && 'opacity-50',
            )}
            onDblClick={() => onPlay(track)}
            onContextMenu={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
        >
            {showIndex && (
                <div class="flex w-6 shrink-0 justify-center text-xs text-gray-400 tabular-nums dark:text-polar-500">
                    {live ? <Bars /> : index + 1}
                </div>
            )}
            <button
                type="button"
                class="relative size-10 shrink-0 cursor-pointer rounded-md"
                aria-label={live ? 'Pause' : 'Play'}
                onClick={(e) => {
                    e.stopPropagation();
                    onPlay(track);
                }}
            >
                <Artwork src={trackArt(track, 't67x67')} class="size-10" />
                <span
                    class={cn(
                        'absolute inset-0 flex items-center justify-center rounded-md bg-black/55 text-white transition-opacity [&_svg]:size-4',
                        live && !showIndex ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                    )}
                >
                    {live && !showIndex ? (
                        <>
                            <span class="group-hover:hidden">
                                <Bars />
                            </span>
                            <span class="hidden group-hover:flex">
                                <Icon name="pause" filled />
                            </span>
                        </>
                    ) : (
                        <Icon name={live ? 'pause' : 'play'} filled />
                    )}
                </span>
            </button>
            <div class="flex min-w-0 flex-1 flex-col gap-y-0.5">
                <Clickable
                    class="truncate text-sm text-black dark:text-white"
                    onClick={() => openTrack(track)}
                    title={track.title}
                >
                    {track.title}
                </Clickable>
                <div class="flex min-w-0 items-center gap-x-1.5 text-xs text-gray-500 dark:text-polar-400">
                    <Clickable class="truncate" onClick={() => track.user_id && to.user(track.user_id)}>
                        {artistName(track)}
                    </Clickable>
                    {meta?.note && <span class="truncate">· {meta.note}</span>}
                    {track.policy === 'SNIP' && (
                        <span class="shrink-0 rounded-full bg-gray-100 px-1.5 py-px text-[9px] text-gray-600 dark:bg-polar-700 dark:text-polar-300">
                            Preview
                        </span>
                    )}
                </div>
            </div>
            <div class="hidden w-24 shrink-0 truncate text-right text-xs text-gray-500 @xl:block dark:text-polar-400">
                {detail}
            </div>
            {track.local ? (
                <span class="size-8 shrink-0" aria-hidden="true" />
            ) : (
                <button
                    type="button"
                    class={cn(
                        ROW_BUTTON,
                        liked
                            ? 'text-black dark:text-white'
                            : 'text-gray-400 opacity-0 group-hover:opacity-100 hover:text-black dark:text-polar-500 dark:hover:text-white',
                    )}
                    aria-label={liked ? 'Remove from likes' : 'Like'}
                    data-tip={liked ? 'Remove from likes' : 'Like'}
                    onClick={(e) => {
                        e.stopPropagation();
                        toggleTrackLike(track.id);
                    }}
                >
                    <Icon name={liked ? 'heartFill' : 'heart'} />
                </button>
            )}
            <div class="w-10 shrink-0 text-right text-xs text-gray-500 tabular-nums dark:text-polar-400">
                {duration(track.full_duration ?? track.duration)}
            </div>
            <button
                type="button"
                class={cn(
                    ROW_BUTTON,
                    'text-gray-400 opacity-0 group-hover:opacity-100 hover:text-black dark:text-polar-500 dark:hover:text-white',
                )}
                aria-label="More"
                data-tip="More"
                onClick={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
            >
                <Icon name="more" />
            </button>
        </div>
    );
});

/**
 * Tracks as plain rows that light up under the pointer. Long lists only render the rows near the viewport; the
 * main scroller is shared, so the window is computed from the list's offset inside it.
 */
export function TrackList({
    tracks,
    context,
    meta,
    showIndex = true,
    onEnd,
}: {
    tracks: SCTrack[];
    context: QueueContext;
    meta?: (t: SCTrack, i: number) => RowMeta | undefined;
    showIndex?: boolean;
    onEnd?: () => void;
}) {
    const current = player.current.value;
    const playing = player.playing.value;
    const liked = likedTracks.value;
    const host = useRef<HTMLDivElement>(null);
    const [range, setRange] = useState<[number, number]>([0, 60]);
    const virtual = tracks.length > 80;

    useLayoutEffect(() => {
        if (!virtual) return;
        const scroller = document.querySelector('.main-scroll') as HTMLElement | null;
        const el = host.current;
        if (!scroller || !el) return;
        let raf = 0;
        const update = () => {
            raf = 0;
            const top = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
            const start = Math.max(0, Math.floor(-top / ROW_H) - 12);
            const end = Math.min(tracks.length, Math.ceil((scroller.clientHeight - top) / ROW_H) + 12);
            setRange((r) => (r[0] === start && r[1] === end ? r : [start, end]));
            if (end >= tracks.length - 20) onEnd?.();
        };
        const on = () => {
            if (!raf) raf = requestAnimationFrame(update);
        };
        update();
        scroller.addEventListener('scroll', on, { passive: true });
        const ro = new ResizeObserver(on);
        ro.observe(scroller);
        return () => {
            scroller.removeEventListener('scroll', on);
            ro.disconnect();
            cancelAnimationFrame(raf);
        };
    }, [virtual, tracks.length, onEnd]);

    useEffect(() => {
        if (virtual || !onEnd || !host.current) return;
        const io = new IntersectionObserver((e) => e[0].isIntersecting && onEnd(), {
            root: document.querySelector('.main-scroll'),
            rootMargin: '600px 0px',
        });
        const last = host.current.lastElementChild;
        if (last) io.observe(last);
        return () => io.disconnect();
    }, [virtual, tracks.length, onEnd]);

    if (!tracks.length) return null;
    const play = (t: SCTrack) => player.playTrack(t, context, tracks);
    const [start, end] = virtual ? range : [0, tracks.length];

    return (
        <div
            ref={host}
            class="@container -mx-2 flex flex-col"
            style={
                virtual
                    ? { paddingTop: `${start * ROW_H}px`, paddingBottom: `${(tracks.length - end) * ROW_H}px` }
                    : undefined
            }
        >
            {tracks.slice(start, end).map((t, i) => (
                <TrackRow
                    key={`${t.id}-${start + i}`}
                    track={t}
                    index={start + i}
                    active={current?.id === t.id}
                    playing={playing}
                    liked={liked.has(t.id)}
                    meta={meta?.(t, start + i)}
                    showIndex={showIndex}
                    onPlay={play}
                />
            ))}
        </div>
    );
}

export const addedAgo = (iso?: string) => (iso ? { detail: timeAgo(iso) } : undefined);
