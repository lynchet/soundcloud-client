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
import { Button, cn, IconButton, Modal, Switch } from './orbit';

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

export function JobCard({ job, flat = false }: { job: Job; flat?: boolean }) {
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
        <div
            class={cn(
                'pointer-events-auto flex items-center gap-x-3 p-3',
                !flat &&
                    'animate-rise rounded-xl border border-gray-200 bg-white shadow-lg dark:border-polar-800 dark:bg-polar-900',
            )}
        >
            <Artwork src={trackArt(job.track, 't67x67')} class="size-10" />
            <div class="flex min-w-0 flex-1 flex-col gap-y-1">
                <div class="truncate text-sm text-black dark:text-white" title={job.track.title}>
                    {job.track.title}
                </div>
                <div
                    class={cn(
                        'truncate text-xs',
                        job.stage === 'error' ? 'text-red-500' : 'text-gray-500 dark:text-polar-400',
                    )}
                >
                    {status(job)}
                </div>
                {busy && (
                    <div class="relative mt-0.5 h-1 overflow-hidden rounded-full bg-gray-200 dark:bg-polar-700">
                        <span
                            class={cn(
                                'absolute inset-y-0 left-0 rounded-full bg-blue-500 transition-[width] duration-300',
                                indeterminate && 'progress-indeterminate',
                            )}
                            style={{ width: indeterminate ? undefined : `${Math.max(2, job.progress * 100)}%` }}
                        />
                    </div>
                )}
            </div>
            {job.stage === 'ready' ? (
                <div class="flex shrink-0 items-center gap-x-1">
                    <Button size="sm" onClick={() => keepJob(job.id)}>
                        Save
                    </Button>
                    <IconButton icon="x" label="Discard" onClick={() => discardJob(job.id)} />
                </div>
            ) : (
                <IconButton icon="x" label={busy ? 'Cancel' : 'Dismiss'} onClick={() => cancelJob(job.id)} />
            )}
        </div>
    );
}

/** Progress cards above the toasts, from any page (Local files shows them inline instead). */
export function JobsDock() {
    const list = jobs.value.filter((j) => !readyQueue.value.includes(j.id));
    if (!list.length || route.value.name === 'local') return null;
    return (
        <>
            {list.slice(-3).map((j) => (
                <JobCard key={j.id} job={j} />
            ))}
        </>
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
        <Modal title="Vocal remover" onClose={() => q.answer('no')}>
            <div class="flex flex-col gap-y-6 p-6">
                <div class="flex size-12 items-center justify-center rounded-full bg-gray-100 text-black dark:bg-polar-800 dark:text-white [&_svg]:size-5">
                    <Icon name="micOff" />
                </div>
                <div class="flex flex-col gap-y-2">
                    <h3 class="text-xl font-normal text-black dark:text-white">
                        {upgrade ? 'Get the better vocal remover?' : 'Set up the vocal remover'}
                    </h3>
                    <p class="text-sm leading-relaxed text-gray-500 dark:text-polar-400">
                        {upgrade
                            ? `The Best quality model leaves less of the voice behind than the Fast one you have. It’s a one-time ${fmtMB(q.bytes)} download and takes about a minute per song on a graphics card. You can switch back any time in Settings.`
                            : `Instrumentals are made by an AI separation model that runs on your PC, using your graphics card when it can. Nothing gets uploaded. It’s a one-time ${fmtMB(q.bytes)} download.`}
                    </p>
                </div>
                <div class="flex flex-wrap justify-end gap-2">
                    <Button variant="ghost" onClick={() => q.answer('no')}>
                        {upgrade ? 'Cancel' : 'Not now'}
                    </Button>
                    {upgrade && (
                        <Button variant="secondary" onClick={() => q.answer('fast')}>
                            Keep using Fast
                        </Button>
                    )}
                    <Button onClick={() => q.answer('download')}>
                        <Icon name="download" class="size-4" /> Download and continue
                    </Button>
                </div>
            </div>
        </Modal>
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
        <div class="flex items-center gap-x-4 rounded-xl border border-gray-200 p-3 dark:border-polar-800">
            <button
                type="button"
                class="flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-black text-white transition-opacity hover:opacity-85 dark:bg-white dark:text-black [&_svg]:size-4"
                aria-label={playing ? 'Pause preview' : 'Play preview'}
                onClick={toggle}
            >
                <Icon name={playing ? 'pause' : 'play'} filled class={playing ? '' : 'translate-x-px'} />
            </button>
            <div
                class="wave-bars flex h-10 flex-1 cursor-pointer items-center gap-[2px]"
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
        <Modal title="Instrumental ready" onClose={close} width="w-[520px]">
            <div class="flex flex-col gap-y-6 p-6">
                <div class="flex items-center gap-x-4">
                    <Artwork src={trackArt(t, 't300x300')} class="size-20 rounded-lg" eager />
                    <div class="flex min-w-0 flex-col gap-y-1">
                        <h3 class="truncate text-xl font-normal text-black dark:text-white">{t.title}</h3>
                        <p class="truncate text-xl font-normal text-gray-400 dark:text-polar-400">{artistName(t)}</p>
                    </div>
                </div>
                <Preview url={job.result.url} peaks={job.result.peaks} />
                <p class="text-sm text-gray-500 dark:text-polar-400">
                    Vocals removed in {Math.round(job.result.seconds)} s {where}. Add it to Local files to keep it?
                </p>
                <label class="flex cursor-pointer items-center gap-x-3 text-sm text-black dark:text-white">
                    <Switch checked={always} onChange={setAlways} label="Always add to Local files without asking" />
                    Always add to Local files without asking
                </label>
                <div class="flex flex-wrap justify-end gap-2">
                    <Button variant="ghost" onClick={() => discardJob(job.id)}>
                        Discard
                    </Button>
                    <Button variant="secondary" onClick={() => playJob(job.id)}>
                        <Icon name="play" filled class="size-3.5" /> Play now
                    </Button>
                    <Button
                        onClick={() => {
                            if (always) saveSetting('instrumentalAutoAdd', true);
                            keepJob(job.id);
                        }}
                    >
                        Add to Local files
                    </Button>
                </div>
            </div>
        </Modal>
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
        <Modal title={c.title} onClose={() => c.answer(false)} role="alertdialog" width="w-[440px]">
            <div class="flex flex-col gap-y-6 p-6">
                <p class="text-sm leading-relaxed text-gray-500 dark:text-polar-400">{c.body}</p>
                <div class="flex justify-end gap-2">
                    <Button variant="ghost" onClick={() => c.answer(false)}>
                        Cancel
                    </Button>
                    <Button variant={c.danger ? 'destructive' : 'default'} onClick={() => c.answer(true)}>
                        {c.action}
                    </Button>
                </div>
            </div>
        </Modal>
    );
}

/** Jumps to the Local files page (used from toasts and menus). */
export const openLocal = () => navigate({ name: 'local' });
