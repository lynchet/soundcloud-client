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

export interface RowMeta {
    /** optional line under the artist, e.g. "Reposted by X · 2d ago" */
    note?: string;
    /** right-hand detail instead of plays, e.g. "added 3d ago" */
    detail?: string;
}

const ROW_H = 58;

/** Local instrumentals open the original track; everything else opens itself. */
export function openTrack(track: SCTrack): void {
    if (!track.local) return to.track(track.id);
    if (track.local.sourceTrackId) to.track(track.local.sourceTrackId);
}

function Bars() {
    return (
        <span class="eq-bars" aria-hidden="true">
            <i />
            <i />
            <i />
        </span>
    );
}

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
    return (
        <div
            class={`track-row ${active ? 'active' : ''} ${blocked ? 'blocked' : ''}`}
            onDblClick={() => onPlay(track)}
            onContextMenu={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
        >
            <div class="tr-lead">
                {showIndex && <span class="tr-index">{active && playing ? <Bars /> : index + 1}</span>}
                <button
                    type="button"
                    class="tr-play"
                    aria-label={active && playing ? 'Pause' : 'Play'}
                    onClick={(e) => {
                        e.stopPropagation();
                        onPlay(track);
                    }}
                >
                    <Icon name={active && playing ? 'pause' : 'play'} />
                </button>
            </div>
            <Artwork src={trackArt(track, 't67x67')} class="tr-art" />
            <div class="tr-main">
                <Clickable class="tr-title" onClick={() => openTrack(track)} title={track.title}>
                    {track.title}
                </Clickable>
                <div class="tr-sub">
                    <Clickable onClick={() => track.user_id && to.user(track.user_id)}>{artistName(track)}</Clickable>
                    {meta?.note && <span class="tr-note"> · {meta.note}</span>}
                    {track.policy === 'SNIP' && <span class="badge">Preview</span>}
                </div>
            </div>
            <div class="tr-detail">
                {meta?.detail ?? (track.playback_count ? `${compact(track.playback_count)} plays` : '')}
            </div>
            {track.local ? (
                <span class="tr-like" aria-hidden="true" />
            ) : (
                <button
                    type="button"
                    class={`tr-like ${liked ? 'on' : ''}`}
                    aria-label={liked ? 'Remove from likes' : 'Like'}
                    title={liked ? 'Remove from likes' : 'Like'}
                    onClick={(e) => {
                        e.stopPropagation();
                        toggleTrackLike(track.id);
                    }}
                >
                    <Icon name={liked ? 'heartFill' : 'heart'} />
                </button>
            )}
            <div class="tr-time">{duration(track.full_duration ?? track.duration)}</div>
            <button
                type="button"
                class="tr-more"
                aria-label="More"
                onClick={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
            >
                <Icon name="more" />
            </button>
        </div>
    );
});

/**
 * Track list that only renders the rows near the viewport once it gets long; the main
 * scroller is shared, so the window is computed from the list's offset inside it.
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

    const play = (t: SCTrack) => player.playTrack(t, context, tracks);
    const [start, end] = virtual ? range : [0, tracks.length];

    return (
        <div
            ref={host}
            class="track-list"
            style={virtual ? { height: `${tracks.length * ROW_H}px`, position: 'relative' } : undefined}
        >
            {virtual && <div style={{ height: `${start * ROW_H}px` }} />}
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
