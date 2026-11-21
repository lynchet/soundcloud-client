import { useEffect, useRef, useState } from 'preact/hooks';
import { player } from '../player/player';
import { likedTracks, rightPanel, saveSetting, togglePanel, toggleTrackLike } from '../state';
import { fxState, isFxNeutral } from '../fx';
import * as api from '../sc/api';
import { navigate, to } from '../router';
import type { SCTrack } from '../sc/types';
import { artistName, clamp, duration, trackArt } from '../util';
import { openMenu, trackMenu } from '../actions';
import { Artwork, Clickable, IconButton } from './common';
import { Icon } from './Icon';

const SOURCE_BARS = 360;

/** Waveform seek bar: SoundCloud's own waveform data, played part drawn bright. */
function Waveform() {
    const canvas = useRef<HTMLCanvasElement>(null);
    const [samples, setSamples] = useState<number[] | null>(null);
    const [hover, setHover] = useState<number | null>(null);
    const track = player.current.value;
    const durationMs = player.durationMs.value;
    const dragging = useRef(false);

    useEffect(() => {
        setSamples(null);
        if (!track) return;
        if (track.local) {
            setSamples(normalize(track.local.peaks));
            return;
        }
        let alive = true;
        api.waveform(track.waveform_url, SOURCE_BARS).then((s) => alive && setSamples(s && normalize(s)));
        return () => {
            alive = false;
        };
    }, [track?.id]);

    useEffect(() => {
        const c = canvas.current;
        if (!c) return;
        const g = c.getContext('2d')!;
        let raf = 0;
        let lastKey = '';
        const draw = () => {
            raf = requestAnimationFrame(draw);
            const dpr = devicePixelRatio;
            const w = c.clientWidth;
            const h = c.clientHeight;
            if (!w) return;
            const pos =
                dragging.current && hover !== null ? hover : player.audio.currentTime * 1000 || player.position.value;
            const total = player.durationMs.value || 1;
            const progress = clamp(pos / total, 0, 1);
            const key = `${w}|${h}|${progress.toFixed(4)}|${samples ? 1 : 0}|${hover}`;
            if (key === lastKey) return;
            lastKey = key;
            if (c.width !== Math.round(w * dpr)) {
                c.width = Math.round(w * dpr);
                c.height = Math.round(h * dpr);
            }
            g.setTransform(dpr, 0, 0, dpr, 0, 0);
            g.clearRect(0, 0, w, h);
            const css = getComputedStyle(c);
            const played = css.getPropertyValue('--wf-played').trim() || '#fff';
            const rest = css.getPropertyValue('--wf-rest').trim() || 'rgba(255,255,255,0.25)';
            const hoverColor = css.getPropertyValue('--wf-hover').trim() || 'rgba(255,255,255,0.5)';
            // chunky bars sized to the width, regrouped from the fine source data
            const pitch = 4.5;
            const n = samples ? Math.max(40, Math.min(samples.length, Math.floor(w / pitch))) : 0;
            if (!n) {
                // no waveform: a slim rounded progress track
                const y = h / 2 - 2;
                g.fillStyle = rest;
                g.beginPath();
                g.roundRect(0, y, w, 4, 2);
                g.fill();
                if (progress > 0) {
                    g.fillStyle = played;
                    g.beginPath();
                    g.roundRect(0, y, Math.max(4, w * progress), 4, 2);
                    g.fill();
                }
                return;
            }
            const gap = 1.75;
            const bw = Math.max(1, (w - gap * (n - 1)) / n);
            const hoverP = hover !== null ? clamp(hover / total, 0, 1) : -1;
            const src = samples!;
            const step = src.length / n;
            for (let i = 0; i < n; i++) {
                const x = i * (bw + gap);
                let peak = 0;
                for (let j = Math.floor(i * step); j < Math.floor((i + 1) * step); j++)
                    peak = Math.max(peak, src[j] ?? 0);
                const amp = Math.max(0.1, peak);
                const bh = Math.max(2, amp * (h - 2));
                const p = (i + 0.5) / n;
                g.fillStyle = p <= progress ? played : hoverP >= 0 && p <= hoverP ? hoverColor : rest;
                g.beginPath();
                g.roundRect(x, (h - bh) / 2, bw, bh, Math.min(bw / 2, 1.5));
                g.fill();
            }
        };
        raf = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(raf);
    }, [samples, hover]);

    const posFrom = (e: PointerEvent) => {
        const r = canvas.current!.getBoundingClientRect();
        return clamp((e.clientX - r.left) / r.width, 0, 1) * (player.durationMs.value || 0);
    };

    return (
        <div class="waveform">
            <span class="wf-time">{duration(hover ?? player.position.value)}</span>
            <div class="wf-track">
                <canvas
                    ref={canvas}
                    onPointerDown={(e) => {
                        if (!track) return;
                        dragging.current = true;
                        (e.target as HTMLElement).setPointerCapture(e.pointerId);
                        setHover(posFrom(e as unknown as PointerEvent));
                    }}
                    onPointerMove={(e) => setHover(posFrom(e as unknown as PointerEvent))}
                    onPointerUp={(e) => {
                        if (dragging.current) player.seek(posFrom(e as unknown as PointerEvent));
                        dragging.current = false;
                    }}
                    onPointerLeave={() => !dragging.current && setHover(null)}
                />
            </div>
            <span class="wf-time end">{duration(durationMs)}</span>
        </div>
    );
}

/** Stretch each track's own range so quiet intros and drops stay visible. */
function normalize(samples: number[]): number[] {
    let lo = Infinity;
    let hi = 0;
    for (const v of samples) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
    }
    const span = hi - lo || 1;
    return samples.map((v) => Math.pow((v - lo) / span, 1.35));
}

function Volume() {
    const v = player.muted.value ? 0 : player.volume.value;
    const icon = v === 0 ? 'mute' : v < 0.5 ? 'volumeLow' : 'volume';
    return (
        <div class="volume">
            <IconButton icon={icon} label={v === 0 ? 'Unmute' : 'Mute'} onClick={() => player.toggleMute()} size="sm" />
            <input
                type="range"
                class="slider"
                min={0}
                max={1}
                step={0.01}
                value={v}
                style={{ '--fill': `${v * 100}%` }}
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
    return (
        <footer class={`player ${t ? '' : 'empty'}`}>
            <div class="pl-now">
                {t ? (
                    <>
                        <button type="button" class="pl-art" onClick={() => openNow(t)} aria-label="Open track">
                            <Artwork src={trackArt(t, 't120x120')} eager />
                        </button>
                        <div class="pl-meta">
                            <Clickable class="pl-title" onClick={() => openNow(t)} title={t.title}>
                                {t.title}
                            </Clickable>
                            <Clickable class="pl-artist" onClick={() => t.user_id && to.user(t.user_id)}>
                                {artistName(t)}
                            </Clickable>
                        </div>
                        {!t.local && (
                            <IconButton
                                icon={liked ? 'heartFill' : 'heart'}
                                label={liked ? 'Remove from likes' : 'Like'}
                                class={liked ? 'liked' : ''}
                                onClick={() => toggleTrackLike(t.id)}
                                size="sm"
                            />
                        )}
                        <IconButton icon="more" label="More" size="sm" onClick={(e) => openMenu(e, trackMenu(t))} />
                    </>
                ) : (
                    <div class="pl-idle">Pick something to play</div>
                )}
            </div>

            <div class="pl-center">
                <div class="pl-controls">
                    <IconButton
                        icon="shuffle"
                        label={player.shuffle.value ? 'Shuffle on' : 'Shuffle'}
                        active={player.shuffle.value}
                        onClick={() => player.toggleShuffle()}
                        size="sm"
                    />
                    <IconButton icon="prev" label="Previous" onClick={() => player.prev()} disabled={!t} />
                    <button
                        type="button"
                        class={`pl-play ${player.buffering.value && playing ? 'busy' : ''}`}
                        aria-label={playing ? 'Pause' : 'Play'}
                        title={playing ? 'Pause (Space)' : 'Play (Space)'}
                        disabled={!t}
                        onClick={() => player.toggle()}
                    >
                        <Icon name={playing ? 'pause' : 'play'} />
                    </button>
                    <IconButton icon="next" label="Next" onClick={() => player.next()} disabled={!t} />
                    <IconButton
                        icon={repeat === 'one' ? 'repeatOne' : 'repeat'}
                        label={repeat === 'off' ? 'Repeat' : repeat === 'all' ? 'Repeat all' : 'Repeat one'}
                        active={repeat !== 'off'}
                        onClick={() => player.cycleRepeat()}
                        size="sm"
                    />
                </div>
                <Waveform />
            </div>

            <div class="pl-right">
                <button
                    type="button"
                    class={`fx-pill ${fxOn ? 'on' : ''} ${rightPanel.value === 'effects' ? 'open' : ''}`}
                    title="Speed, pitch, reverb and EQ (Ctrl+E)"
                    onClick={() => togglePanel('effects')}
                >
                    <Icon name="fx" />
                    Effects
                </button>
                <IconButton
                    icon="queue"
                    label="Queue (Ctrl+J)"
                    active={rightPanel.value === 'queue'}
                    onClick={() => togglePanel('queue')}
                    size="sm"
                />
                <Volume />
            </div>
        </footer>
    );
}
