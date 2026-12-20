import { effect } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { player } from '../player/player';
import { likedTracks, rightPanel, saveSetting, togglePanel, toggleTrackLike } from '../state';
import { fxState, isFxNeutral } from '../fx';
import { navigate, to } from '../router';
import type { SCTrack } from '../sc/types';
import { artistName, clamp, duration, trackArt } from '../util';
import { openMenu, trackMenu } from '../actions';
import { Artwork, Clickable } from './common';
import { Icon } from './Icon';
import { Button, cn, IconButton, Spinner } from './orbit';

/**
 * Seek bar: one thin rounded rail that fills as the song plays; a knob appears on hover.
 * Drag or click to seek, arrow keys step 5 s. While playing (or dragging) the fill follows
 * through a CSS variable, so playing never re-renders the component; paused, it is painted
 * once per change and nothing runs.
 */
function SeekBar() {
    const bar = useRef<HTMLDivElement>(null);
    const drag = useRef<number | null>(null);
    const kick = useRef<() => void>(() => {});
    const [dragMs, setDragMs] = useState<number | null>(null);
    const track = player.current.value;
    const durationMs = player.durationMs.value;

    useEffect(() => {
        const el = bar.current;
        if (!el) return;
        let raf = 0;
        let last = -1;
        // The fill moves in steps of half a device pixel of the rail, the least the eye can see.
        // A three-minute song moves it a couple of pixels a second, and every change costs the
        // window a new frame, so most frames now change nothing.
        let steps = 1;
        const measure = () => (steps = Math.max(1, el.clientWidth * (window.devicePixelRatio || 1) * 2));
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        measure();
        const frame = () => {
            raf = 0;
            const total = player.durationMs.value || 1;
            const pos = drag.current ?? (player.audio.currentTime * 1000 || player.position.value);
            const p = Math.round(clamp(pos / total, 0, 1) * steps) / steps;
            if (p !== last) {
                last = p;
                el.style.setProperty('--progress', String(p));
            }
            if (player.playing.value || drag.current !== null) raf = requestAnimationFrame(frame);
        };
        const start = () => {
            if (!raf) raf = requestAnimationFrame(frame);
        };
        kick.current = start;
        // playing, a seek or a new track paints again; paused and untouched, nothing runs
        const unwatch = effect(() => {
            void player.playing.value;
            void player.position.value;
            void player.durationMs.value;
            start();
        });
        return () => {
            cancelAnimationFrame(raf);
            unwatch();
            ro.disconnect();
            kick.current = () => {};
        };
    }, []);

    const posFrom = (e: PointerEvent) => {
        const r = bar.current!.getBoundingClientRect();
        return clamp((e.clientX - r.left) / r.width, 0, 1) * (player.durationMs.value || 0);
    };
    const move = (ms: number) => {
        drag.current = ms;
        setDragMs(ms);
        kick.current();
    };
    const dragging = dragMs !== null;

    return (
        <div class="flex w-full max-w-[640px] items-center gap-x-3">
            <span class="w-10 shrink-0 text-right text-xs text-gray-500 tabular-nums dark:text-polar-300">
                {duration(dragMs ?? player.position.value)}
            </span>
            <div
                ref={bar}
                class={cn(
                    'group relative flex h-4 flex-1 items-center',
                    track ? 'cursor-pointer' : 'pointer-events-none',
                )}
                style={{ '--progress': '0' }}
                role="slider"
                tabIndex={track ? 0 : -1}
                aria-label="Seek"
                aria-valuemin={0}
                aria-valuemax={Math.round(durationMs / 1000)}
                aria-valuenow={Math.round(player.position.value / 1000)}
                aria-valuetext={duration(player.position.value)}
                onPointerDown={(e) => {
                    if (!track || e.button !== 0) return;
                    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                    move(posFrom(e as unknown as PointerEvent));
                }}
                onPointerMove={(e) => drag.current !== null && move(posFrom(e as unknown as PointerEvent))}
                onPointerUp={(e) => {
                    if (drag.current === null) return;
                    player.seek(posFrom(e as unknown as PointerEvent));
                    drag.current = null;
                    setDragMs(null);
                }}
                onPointerCancel={() => {
                    drag.current = null;
                    setDragMs(null);
                }}
                onKeyDown={(e) => {
                    if (!track || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const now = player.audio.currentTime * 1000 || player.position.value;
                    player.seek(clamp(now + (e.key === 'ArrowRight' ? 5000 : -5000), 0, durationMs));
                }}
            >
                <div class="relative h-1 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-polar-700 dark:shadow-[0_0_0_2px_rgb(0_0_0/0.55)]">
                    <div
                        class="absolute inset-y-0 left-0 rounded-full bg-black dark:bg-white"
                        style={{ width: 'calc(var(--progress) * 100%)' }}
                    />
                </div>
                <div
                    class={cn(
                        'absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-black shadow-md transition-[scale] duration-100 dark:bg-white',
                        dragging ? 'scale-100' : 'scale-0 group-hover:scale-100 group-focus-visible:scale-100',
                    )}
                    style={{ left: 'calc(var(--progress) * 100%)' }}
                />
            </div>
            <span class="w-10 shrink-0 text-xs text-gray-500 tabular-nums dark:text-polar-300">
                {duration(durationMs)}
            </span>
        </div>
    );
}

function Volume() {
    const v = player.muted.value ? 0 : player.volume.value;
    const icon = v === 0 ? 'mute' : v < 0.5 ? 'volumeLow' : 'volume';
    return (
        <div class="flex items-center gap-x-1">
            <IconButton icon={icon} label={v === 0 ? 'Unmute' : 'Mute'} onClick={() => player.toggleMute()} />
            <input
                type="range"
                class="range w-24"
                min={0}
                max={1}
                step={0.01}
                value={v}
                style={{ '--from': '0%', '--to': `${v * 100}%` }}
                onInput={(e) => player.setVolume(Number((e.target as HTMLInputElement).value))}
                onChange={(e) => saveSetting('volume', Number((e.target as HTMLInputElement).value))}
                onWheel={(e) => {
                    e.preventDefault();
                    player.setVolume(v + (e.deltaY < 0 ? 0.05 : -0.05));
                }}
                aria-label="Volume"
            />
        </div>
    );
}

/** A control that can be switched on: the icon brightens and a blue dot sits under it. */
function Toggle({ on, children }: { on: boolean; children: ComponentChildren }) {
    return (
        <span class="relative flex">
            {children}
            {on && (
                <span class="pointer-events-none absolute -bottom-0.5 left-1/2 size-1 -translate-x-1/2 rounded-full bg-blue-500" />
            )}
        </span>
    );
}

/** The now-playing title opens the track page, or Local files for an instrumental. */
function openNow(t: SCTrack): void {
    if (t.local) navigate({ name: 'local' });
    else to.track(t.id);
}

export function PlayerBar() {
    const t = player.current.value;
    const playing = player.playing.value;
    const liked = t ? likedTracks.value.has(t.id) : false;
    const repeat = player.repeat.value;
    const fxOn = !isFxNeutral(fxState.value);
    const panel = rightPanel.value;
    // In the dark theme the glow shines up behind the bar. Text and icons get a dark halo (several
    // tight shadows stacked, since one soft shadow of a thin stroke is mostly transparent), which
    // clears the dots right behind them and leaves the light around them.
    return (
        <footer class="relative z-1 grid h-[76px] shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1fr)] items-center gap-x-6 px-4 dark:[text-shadow:0_0_1px_#000,0_0_2px_#000,0_0_3px_#000,0_0_5px_#000,0_0_8px_rgb(0_0_0/0.8)]">
            <div class="flex min-w-0 items-center gap-x-3">
                {t ? (
                    <>
                        <button
                            type="button"
                            class="shrink-0 cursor-pointer rounded-md"
                            onClick={() => openNow(t)}
                            aria-label="Open track"
                        >
                            <Artwork src={trackArt(t, 't120x120')} eager class="size-12" />
                        </button>
                        <div class="flex min-w-0 flex-col gap-y-0.5">
                            <Clickable
                                class="truncate text-sm text-black dark:text-white"
                                onClick={() => openNow(t)}
                                title={t.title}
                            >
                                {t.title}
                            </Clickable>
                            <Clickable
                                class="truncate text-xs text-gray-500 dark:text-polar-300"
                                onClick={() => t.user_id && to.user(t.user_id)}
                            >
                                {artistName(t)}
                            </Clickable>
                        </div>
                        <div class="flex shrink-0 items-center dark:[filter:drop-shadow(0_0_1px_#000)_drop-shadow(0_0_2px_#000)_drop-shadow(0_0_4px_rgb(0_0_0/0.8))]">
                            {!t.local && (
                                <IconButton
                                    icon={liked ? 'heartFill' : 'heart'}
                                    label={liked ? 'Remove from likes' : 'Like'}
                                    active={liked}
                                    onClick={() => toggleTrackLike(t.id)}
                                />
                            )}
                            <IconButton
                                icon="more"
                                label="More"
                                onClick={(e) => openMenu(e, trackMenu(t), { side: 'top' })}
                            />
                        </div>
                    </>
                ) : (
                    <div class="flex items-center gap-x-3 text-sm text-gray-500 dark:text-polar-400">
                        <div class="flex size-12 items-center justify-center rounded-md bg-gray-100 text-gray-400 dark:bg-polar-900 dark:text-polar-600 [&_svg]:size-5">
                            <Icon name="wave" />
                        </div>
                        Pick something to play
                    </div>
                )}
            </div>

            <div class="flex min-w-0 flex-col items-center gap-y-1">
                <div class="flex items-center gap-x-2 dark:[filter:drop-shadow(0_0_1px_#000)_drop-shadow(0_0_2px_#000)_drop-shadow(0_0_4px_rgb(0_0_0/0.8))]">
                    <Toggle on={player.shuffle.value}>
                        <IconButton
                            icon="shuffle"
                            label={player.shuffle.value ? 'Shuffle on' : 'Shuffle'}
                            active={player.shuffle.value}
                            onClick={() => player.toggleShuffle()}
                        />
                    </Toggle>
                    <IconButton
                        icon="prev"
                        label="Previous"
                        onClick={() => player.prev()}
                        disabled={!t}
                        tone="strong"
                    />
                    <button
                        type="button"
                        class="relative flex size-9 cursor-pointer items-center justify-center rounded-full bg-black text-white transition-[opacity,scale] duration-100 hover:opacity-85 active:scale-95 disabled:pointer-events-none disabled:opacity-40 dark:bg-white dark:text-black [&_svg]:size-4"
                        aria-label={playing ? 'Pause' : 'Play'}
                        data-tip={playing ? 'Pause (Space)' : 'Play (Space)'}
                        disabled={!t}
                        onClick={() => player.toggle()}
                    >
                        {player.buffering.value && playing ? (
                            <Spinner class="size-4" />
                        ) : (
                            <Icon name={playing ? 'pause' : 'play'} filled class={playing ? '' : 'translate-x-px'} />
                        )}
                    </button>
                    <IconButton icon="next" label="Next" onClick={() => player.next()} disabled={!t} tone="strong" />
                    <Toggle on={repeat !== 'off'}>
                        <IconButton
                            icon={repeat === 'one' ? 'repeatOne' : 'repeat'}
                            label={repeat === 'off' ? 'Repeat' : repeat === 'all' ? 'Repeat all' : 'Repeat one'}
                            active={repeat !== 'off'}
                            onClick={() => player.cycleRepeat()}
                        />
                    </Toggle>
                </div>
                <SeekBar />
            </div>

            <div class="flex min-w-0 items-center justify-end gap-x-2 dark:[filter:drop-shadow(0_0_1px_#000)_drop-shadow(0_0_2px_#000)_drop-shadow(0_0_4px_rgb(0_0_0/0.8))]">
                <Button
                    variant={panel === 'effects' ? 'secondary' : 'ghost'}
                    size="sm"
                    class="gap-1.5 [&_svg]:size-3.5"
                    data-tip="Speed, pitch, reverb and EQ (Ctrl E)"
                    onClick={() => togglePanel('effects')}
                >
                    <Icon name="fx" />
                    Effects
                    {fxOn && <span class="size-1.5 rounded-full bg-blue-500" />}
                </Button>
                <Toggle on={panel === 'queue'}>
                    <IconButton
                        icon="queue"
                        label="Queue (Ctrl J)"
                        active={panel === 'queue'}
                        onClick={() => togglePanel('queue')}
                    />
                </Toggle>
                <Volume />
            </div>
        </footer>
    );
}
