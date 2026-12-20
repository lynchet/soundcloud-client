import type { ComponentChildren } from 'preact';
import { player } from '../player/player';
import { setPanel } from '../state';
import { openMenu, trackMenu } from '../actions';
import { to } from '../router';
import { artistName, duration, trackArt } from '../util';
import type { SCTrack } from '../sc/types';
import { Artwork, Clickable, PanelHeader } from './common';
import { Bars } from './TrackList';
import { Icon } from './Icon';
import { Button, cn, EmptyState, IconButton } from './orbit';

function QueueItem({ track, index, now }: { track: SCTrack; index: number; now?: boolean }) {
    const live = now && player.playing.value;
    return (
        <div
            class={cn(
                'group flex h-14 items-center gap-x-3 rounded-lg px-2 transition-colors',
                now ? 'bg-gray-50 dark:bg-polar-800' : 'hover:bg-gray-50 dark:hover:bg-polar-800',
            )}
            onDblClick={() => !now && player.jumpTo(index)}
            onContextMenu={(e) => openMenu(e as unknown as MouseEvent, trackMenu(track))}
        >
            <button
                type="button"
                class="relative size-10 shrink-0 cursor-pointer rounded-md"
                onClick={() => (now ? player.toggle() : player.jumpTo(index))}
                aria-label={live ? 'Pause' : 'Play'}
            >
                <Artwork src={trackArt(track, 't67x67')} class="size-10" />
                <span
                    class={cn(
                        'absolute inset-0 flex items-center justify-center rounded-md bg-black/55 text-white transition-opacity [&_svg]:size-4',
                        live ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                    )}
                >
                    {live ? (
                        <>
                            <span class="group-hover:hidden">
                                <Bars />
                            </span>
                            <span class="hidden group-hover:flex">
                                <Icon name="pause" filled />
                            </span>
                        </>
                    ) : (
                        <Icon name="play" filled />
                    )}
                </span>
            </button>
            <div class="flex min-w-0 flex-1 flex-col gap-y-0.5">
                <Clickable
                    class="truncate text-sm text-black dark:text-white"
                    onClick={() => to.track(track.id)}
                    title={track.title}
                >
                    {track.title}
                </Clickable>
                <Clickable
                    class="truncate text-xs text-gray-500 dark:text-polar-400"
                    onClick={() => to.user(track.user_id ?? track.user.id)}
                >
                    {artistName(track)}
                </Clickable>
            </div>
            {now ? (
                <span class="shrink-0 text-xs text-gray-500 tabular-nums dark:text-polar-500">
                    {duration(track.full_duration ?? track.duration)}
                </span>
            ) : (
                <>
                    <span class="shrink-0 text-xs text-gray-500 tabular-nums group-hover:hidden dark:text-polar-500">
                        {duration(track.full_duration ?? track.duration)}
                    </span>
                    <span class="-mr-1 hidden shrink-0 group-hover:flex">
                        <IconButton
                            icon="x"
                            label="Remove from queue"
                            size="sm"
                            onClick={() => player.removeAt(index)}
                        />
                    </span>
                </>
            )}
        </div>
    );
}

function Group({
    label,
    action,
    children,
}: {
    label: ComponentChildren;
    action?: ComponentChildren;
    children: ComponentChildren;
}) {
    return (
        <section class="flex flex-col gap-y-3">
            <div class="flex min-h-8 items-center justify-between gap-x-3">
                <h3 class="min-w-0 truncate text-sm text-gray-500 dark:text-polar-400">{label}</h3>
                {action}
            </div>
            {children}
        </section>
    );
}

export function Queue() {
    const current = player.current.value;
    const index = player.index.value;
    const upcoming = player.queue.value.slice(index + 1, index + 201);
    const ctx = player.context.value;
    return (
        <div class="flex flex-col gap-y-6 p-6">
            <PanelHeader title="Queue" onClose={() => setPanel('none')} />
            {!current ? (
                <EmptyState icon="queue" title="Nothing queued">
                    Play something, or use Add to queue on any track.
                </EmptyState>
            ) : (
                <>
                    <Group label="Now playing">
                        <div class="-mx-2 flex flex-col">
                            <QueueItem track={current} index={index} now />
                        </div>
                    </Group>
                    <Group
                        label={
                            <>
                                Next
                                {ctx?.label ? (
                                    <>
                                        {' '}
                                        from <span class="text-black dark:text-white">{ctx.label}</span>
                                    </>
                                ) : null}
                            </>
                        }
                        action={
                            upcoming.length > 0 && (
                                <Button variant="ghost" size="sm" onClick={() => player.clearUpcoming()}>
                                    Clear
                                </Button>
                            )
                        }
                    >
                        {upcoming.length ? (
                            <div class="-mx-2 flex flex-col">
                                {upcoming.map((t, i) => (
                                    <QueueItem key={`${t.id}-${index + 1 + i}`} track={t} index={index + 1 + i} />
                                ))}
                            </div>
                        ) : (
                            <p class="text-sm text-gray-500 dark:text-polar-400">
                                {player.repeat.value === 'all'
                                    ? 'The queue starts over after this track.'
                                    : 'When this ends, autoplay continues with similar tracks.'}
                            </p>
                        )}
                    </Group>
                </>
            )}
        </div>
    );
}
