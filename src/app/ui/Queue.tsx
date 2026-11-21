import { player } from '../player/player';
import { setPanel } from '../state';
import { openMenu, trackMenu } from '../actions';
import { to } from '../router';
import { artistName, duration, trackArt } from '../util';
import type { SCTrack } from '../sc/types';
import { Artwork, Clickable, Empty, IconButton } from './common';
import { Icon } from './Icon';

function QueueItem({ track, index, now }: { track: SCTrack; index: number; now?: boolean }) {
    return (
        <div
            class={`q-item ${now ? 'now' : ''}`}
            onDblClick={() => !now && player.jumpTo(index)}
            onContextMenu={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
        >
            <button
                type="button"
                class="q-art"
                onClick={() => (now ? player.toggle() : player.jumpTo(index))}
                aria-label="Play"
            >
                <Artwork src={trackArt(track, 't67x67')} />
                <span class="q-art-play">
                    <Icon name={now && player.playing.value ? 'pause' : 'play'} />
                </span>
            </button>
            <div class="q-meta">
                <Clickable class="q-title" onClick={() => to.track(track.id)} title={track.title}>
                    {track.title}
                </Clickable>
                <Clickable class="q-artist" onClick={() => to.user(track.user_id ?? track.user.id)}>
                    {artistName(track)}
                </Clickable>
            </div>
            <span class="q-time">{duration(track.full_duration ?? track.duration)}</span>
            {!now && (
                <IconButton
                    icon="x"
                    label="Remove from queue"
                    size="sm"
                    class="q-remove"
                    onClick={() => player.removeAt(index)}
                />
            )}
        </div>
    );
}

export function Queue() {
    const current = player.current.value;
    const index = player.index.value;
    const upcoming = player.queue.value.slice(index + 1, index + 201);
    const ctx = player.context.value;
    return (
        <div class="queue">
            <div class="panel-head">
                <h2>Queue</h2>
                <IconButton icon="x" label="Close" onClick={() => setPanel('none')} size="sm" />
            </div>
            {!current ? (
                <Empty icon="queue" title="Nothing queued">
                    Play something, or use “Add to queue” on any track.
                </Empty>
            ) : (
                <>
                    <div class="q-label">Now playing</div>
                    <QueueItem track={current} index={index} now />
                    <div class="q-label row">
                        <span>
                            Next
                            {ctx?.label ? (
                                <>
                                    {' '}
                                    from <strong>{ctx.label}</strong>
                                </>
                            ) : null}
                        </span>
                        {upcoming.length > 0 && (
                            <button type="button" class="link-btn" onClick={() => player.clearUpcoming()}>
                                Clear
                            </button>
                        )}
                    </div>
                    {upcoming.length ? (
                        upcoming.map((t, i) => (
                            <QueueItem key={`${t.id}-${index + 1 + i}`} track={t} index={index + 1 + i} />
                        ))
                    ) : (
                        <p class="q-hint">
                            {player.repeat.value === 'all'
                                ? 'The queue starts over after this track.'
                                : 'When this ends, autoplay continues with similar tracks.'}
                        </p>
                    )}
                </>
            )}
        </div>
    );
}
