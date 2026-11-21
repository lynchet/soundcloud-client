import { signal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
    cancelJob,
    discardJob,
    jobById,
    jobs,
    keepJob,
    modelQuestion,
    playJob,
    readyQueue,
    timeLeft,
    type Job,
} from '../local';
import { player } from '../player/player';
import { navigate, route } from '../router';
import { saveSetting } from '../state';
import { artistName, trackArt } from '../util';
import { Artwork } from './common';
import { Icon } from './Icon';

function status(job: Job): string {
    const pct = `${Math.round(job.progress * 100)}%`;
    switch (job.stage) {
        case 'model':
            return `Downloading the vocal remover · ${pct}`;
        case 'fetching':
            return 'Getting the audio';
        case 'separating': {
            // the first progress arrives once the model is loaded and the first chunk is through
            if (!job.separatingAt) return 'Starting the vocal remover';
            const left = timeLeft(job);
            const eta =
                left === null
                    ? ''
                    : left < 10_000
                      ? ' · almost done'
                      : left < 90_000
                        ? ` · about ${Math.ceil(left / 10_000) * 10} s left`
                        : ` · about ${Math.round(left / 60_000)} min left`;
            return `Removing vocals · ${pct}${eta}`;
        }
        case 'ready':
            return job.result ? `Ready · took ${Math.round(job.result.seconds)} s` : 'Ready';
        case 'error':
            return job.message ?? 'Failed';
    }
}

export function JobCard({ job }: { job: Job }) {
    // re-render each second so the time-left estimate keeps moving
    const [, tick] = useState(0);
    useEffect(() => {
        if (job.stage !== 'separating') return;
        const t = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, [job.stage]);
    const busy = job.stage === 'model' || job.stage === 'fetching' || job.stage === 'separating';
    // fetching has no real progress; show a moving sliver instead of a stuck bar
    const indeterminate = job.stage === 'fetching';
    return (
        <div class={`job-card ${job.stage}`}>
            <Artwork src={trackArt(job.track, 't67x67')} class="job-art" />
            <div class="job-main">
                <div class="job-title" title={job.track.title}>
                    {job.track.title}
                </div>
                <div class="job-status">{status(job)}</div>
                {busy && (
                    <div class={`job-bar ${indeterminate ? 'indeterminate' : ''}`}>
                        <span style={{ width: indeterminate ? undefined : `${Math.max(2, job.progress * 100)}%` }} />
                    </div>
                )}
            </div>
            {job.stage === 'ready' ? (
                <div class="job-actions">
                    <button type="button" class="btn sm primary" onClick={() => keepJob(job.id)}>
                        Save
                    </button>
                    <button
                        type="button"
                        class="icon-btn sm"
                        title="Discard"
                        aria-label="Discard"
                        onClick={() => discardJob(job.id)}
                    >
                        <Icon name="x" />
                    </button>
                </div>
            ) : (
                <button
                    type="button"
                    class="icon-btn sm"
                    title={busy ? 'Cancel' : 'Dismiss'}
                    aria-label={busy ? 'Cancel' : 'Dismiss'}
                    onClick={() => cancelJob(job.id)}
                >
                    <Icon name="x" />
                </button>
            )}
        </div>
    );
}

/** Progress cards in the corner, from any page (the Local files page shows them inline instead). */
export function JobsDock() {
    const list = jobs.value.filter((j) => !readyQueue.value.includes(j.id));
    if (!list.length || route.value.name === 'local') return null;
    return (
        <div class="jobs-dock">
            {list.slice(-3).map((j) => (
                <JobCard key={j.id} job={j} />
            ))}
        </div>
    );
}

function fmtMB(bytes: number): string {
    return `${Math.round(bytes / 1_000_000)} MB`;
}

export function ModelQuestion() {
    const q = modelQuestion.value;
    useEffect(() => {
        if (!q) return;
        const onKey = (e: KeyboardEvent) => e.key === 'Escape' && q.answer('no');
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [q]);
    if (!q) return null;
    // someone who already has the fast model is being offered the better one
    const upgrade = q.model === 'best' && q.fastReady;
    return (
        <div class="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && q.answer('no')}>
            <div class="modal" role="dialog" aria-modal="true" aria-labelledby="mq-title">
                <div class="modal-icon">
                    <Icon name="micOff" />
                </div>
                <h3 id="mq-title">{upgrade ? 'Get the better vocal remover?' : 'Set up the vocal remover'}</h3>
                {upgrade ? (
                    <p>
                        The Best quality model leaves less of the voice behind than the Fast one you have. It’s a
                        one-time {fmtMB(q.bytes)} download and takes about a minute per song on a graphics card. You can
                        switch back any time in Settings.
                    </p>
                ) : (
                    <p>
                        Instrumentals are made by an AI separation model that runs on your PC, using your graphics card
                        when it can. Nothing gets uploaded. It’s a one-time {fmtMB(q.bytes)} download.
                    </p>
                )}
                <div class="modal-actions end">
                    <button type="button" class="btn ghost" onClick={() => q.answer('no')}>
                        {upgrade ? 'Cancel' : 'Not now'}
                    </button>
                    {upgrade && (
                        <button type="button" class="btn" onClick={() => q.answer('fast')}>
                            Keep using Fast
                        </button>
                    )}
                    <button type="button" class="btn primary" onClick={() => q.answer('download')}>
                        <Icon name="download" /> Download and continue
                    </button>
                </div>
            </div>
        </div>
    );
}

/** A tiny player inside the prompt, so you can hear the result before deciding. */
function Preview({ url, peaks }: { url: string; peaks: number[] }) {
    const audio = useRef<HTMLAudioElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [pos, setPos] = useState(0);
    useEffect(() => {
        const a = new Audio(url);
        a.preload = 'auto';
        a.addEventListener('timeupdate', () => setPos(a.duration ? a.currentTime / a.duration : 0));
        a.addEventListener('play', () => setPlaying(true));
        a.addEventListener('pause', () => setPlaying(false));
        a.addEventListener('ended', () => setPlaying(false));
        audio.current = a;
        return () => {
            a.pause();
            a.src = '';
        };
    }, [url]);
    const toggle = () => {
        const a = audio.current;
        if (!a) return;
        if (a.paused) {
            if (player.playing.value) player.toggle();
            a.volume = Math.min(1, player.volume.value);
            a.play().catch(() => {});
        } else a.pause();
    };
    const bars = 72;
    const step = peaks.length / bars;
    const lo = Math.min(...peaks);
    const span = Math.max(...peaks) - lo || 1;
    return (
        <div class="inst-preview">
            <button
                type="button"
                class="pl-play sm"
                aria-label={playing ? 'Pause preview' : 'Play preview'}
                onClick={toggle}
            >
                <Icon name={playing ? 'pause' : 'play'} />
            </button>
            <div
                class="inst-wave"
                onPointerDown={(e) => {
                    const a = audio.current;
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    if (a?.duration) a.currentTime = ((e.clientX - r.left) / r.width) * a.duration;
                    if (a?.paused) toggle();
                }}
            >
                {Array.from({ length: bars }, (_, i) => {
                    let peak = 0;
                    for (let j = Math.floor(i * step); j < Math.floor((i + 1) * step); j++)
                        peak = Math.max(peak, peaks[j] ?? 0);
                    return (
                        <i
                            key={i}
                            class={(i + 0.5) / bars <= pos ? 'on' : ''}
                            style={{ height: `${Math.max(8, Math.pow((peak - lo) / span, 1.35) * 100)}%` }}
                        />
                    );
                })}
            </div>
        </div>
    );
}

export function ReadyPrompt() {
    const id = readyQueue.value[0];
    const job = id ? jobById(id) : null;
    const [always, setAlways] = useState(false);
    if (!job?.result) return null;
    const t = job.track;
    const close = () => (readyQueue.value = readyQueue.value.filter((x) => x !== id));
    const where = job.device === 'gpu' ? 'on your graphics card' : 'on your processor';
    return (
        <div class="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && close()}>
            <div class="modal inst-ready" role="dialog" aria-modal="true" aria-labelledby="ir-title">
                <div class="inst-head">
                    <Artwork src={trackArt(t, 't300x300')} class="inst-art" eager />
                    <div>
                        <small>Instrumental ready</small>
                        <h3 id="ir-title">{t.title}</h3>
                        <p>{artistName(t)}</p>
                    </div>
                </div>
                <Preview url={job.result.url} peaks={job.result.peaks} />
                <p class="inst-note">
                    Vocals removed in {Math.round(job.result.seconds)} s {where}. Add it to Local files to keep it?
                </p>
                <label class="remember inst-always">
                    <span class="switch">
                        <input
                            type="checkbox"
                            checked={always}
                            onChange={(e) => setAlways((e.target as HTMLInputElement).checked)}
                        />
                        <span />
                    </span>
                    Always add to Local files without asking
                </label>
                <div class="modal-actions end">
                    <button type="button" class="btn ghost" onClick={() => discardJob(job.id)}>
                        Discard
                    </button>
                    <button type="button" class="btn" onClick={() => playJob(job.id)}>
                        <Icon name="play" /> Play now
                    </button>
                    <button
                        type="button"
                        class="btn primary"
                        onClick={() => {
                            if (always) saveSetting('instrumentalAutoAdd', true);
                            keepJob(job.id);
                        }}
                    >
                        Add to Local files
                    </button>
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------- confirm

const confirmState = signal<{
    title: string;
    body: string;
    action: string;
    danger?: boolean;
    answer: (ok: boolean) => void;
} | null>(null);

export function confirmAsk(opts: { title: string; body: string; action: string; danger?: boolean }): Promise<boolean> {
    return new Promise((answer) => {
        confirmState.value = {
            ...opts,
            answer: (ok) => {
                confirmState.value = null;
                answer(ok);
            },
        };
    });
}

export function ConfirmDialog() {
    const c = confirmState.value;
    useEffect(() => {
        if (!c) return;
        const onKey = (e: KeyboardEvent) => e.key === 'Escape' && c.answer(false);
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [c]);
    if (!c) return null;
    return (
        <div class="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && c.answer(false)}>
            <div class="modal" role="alertdialog" aria-modal="true">
                <h3>{c.title}</h3>
                <p>{c.body}</p>
                <div class="modal-actions end">
                    <button type="button" class="btn ghost" onClick={() => c.answer(false)}>
                        Cancel
                    </button>
                    <button
                        type="button"
                        class={`btn primary ${c.danger ? 'danger' : ''}`}
                        onClick={() => c.answer(true)}
                    >
                        {c.action}
                    </button>
                </div>
            </div>
        </div>
    );
}

/** Jumps to the Local files page (used from toasts and menus). */
export const openLocal = () => navigate({ name: 'local' });
