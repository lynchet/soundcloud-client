import { computed, signal } from '@preact/signals';
import { native } from './native';
import * as api from './sc/api';
import type { SCTrack } from './sc/types';
import { saveSetting, setting, toast } from './state';
import { navigate } from './router';
import { player, type QueueContext } from './player/player';

// ---------------------------------------------------------------- local library

export interface LocalItem {
    id: string;
    numericId: number;
    file: string;
    kind: 'instrumental';
    title: string;
    artist: string;
    artworkUrl: string | null;
    sourceTrackId: number | null;
    sourceUrl: string;
    sourceUserId: number | null;
    durationMs: number;
    peaks: number[];
    sizeBytes: number;
    createdAt: string;
}

export const localItems = signal<LocalItem[]>([]);
export const localTracks = computed(() => localItems.value.map(toTrack));
export const LOCAL_CONTEXT: QueueContext = { label: 'Local files', source: 'local', pageName: 'local', pageUrl: '' };

export async function loadLocal(): Promise<void> {
    localItems.value = await native.invoke<LocalItem[]>('local:list').catch(() => []);
}
native.on('local:changed', () => loadLocal());

/** Presents a local file as a track, so lists, the queue and the player treat it like any other. */
export function toTrack(item: LocalItem): SCTrack {
    return audioTrack(
        {
            title: item.title,
            artist: item.artist,
            artworkUrl: item.artworkUrl,
            sourceUrl: item.sourceUrl,
            sourceUserId: item.sourceUserId,
            durationMs: item.durationMs,
            createdAt: item.createdAt,
        },
        item.numericId,
        {
            id: item.id,
            url: `http://local.localhost/local/${item.file}`,
            peaks: item.peaks,
            kind: 'instrumental',
            sourceTrackId: item.sourceTrackId,
        },
    );
}

function audioTrack(
    m: {
        title: string;
        artist: string;
        artworkUrl: string | null;
        sourceUrl: string;
        sourceUserId: number | null;
        durationMs: number;
        createdAt: string;
    },
    id: number,
    local: NonNullable<SCTrack['local']>,
): SCTrack {
    return {
        kind: 'track',
        id,
        title: `${m.title} (Instrumental)`,
        artwork_url: m.artworkUrl,
        duration: m.durationMs,
        full_duration: m.durationMs,
        permalink_url: m.sourceUrl,
        user: {
            kind: 'user',
            id: m.sourceUserId ?? 0,
            username: m.artist,
            avatar_url: '',
            permalink: '',
            permalink_url: '',
        },
        user_id: m.sourceUserId ?? 0,
        created_at: m.createdAt,
        local,
    };
}

export const removeLocal = (id: string) => native.invoke('local:remove', id);
export const revealLocal = (id: string) => native.invoke('local:reveal', id);
export async function exportLocal(id: string): Promise<void> {
    const saved = await native.invoke<boolean>('local:export', id).catch(() => false);
    if (saved) toast('Saved a copy', 'success');
}

// ---------------------------------------------------------------- instrumental jobs

export type JobStage = 'model' | 'fetching' | 'separating' | 'ready' | 'error';

export interface Job {
    id: string;
    track: SCTrack;
    stage: JobStage;
    /** 0..1 within the current stage */
    progress: number;
    device?: 'gpu' | 'cpu';
    startedAt: number;
    /** when separation started, for the time-left estimate */
    separatingAt?: number;
    message?: string;
    /** which vocal remover is working on it */
    model?: ModelId;
    result?: { url: string; peaks: number[]; durationMs: number; seconds: number };
}

/** best: Mel-Band RoFormer, cleaner and slower. fast: MDX-Net. */
export type ModelId = 'best' | 'fast';
export const chosenModel = (): ModelId => (setting<string>('instrumentalModel', 'best') === 'fast' ? 'fast' : 'best');

export type ModelChoice = 'download' | 'fast' | 'no';
export const jobs = signal<Job[]>([]);
/** a pending "download the model?" question; fastReady offers the installed fast one instead */
export const modelQuestion = signal<{
    model: ModelId;
    bytes: number;
    fastReady: boolean;
    answer: (choice: ModelChoice) => void;
} | null>(null);
/** job ids waiting for "add to Local files?"; the first one is on screen */
export const readyQueue = signal<string[]>([]);

const patch = (id: string, p: Partial<Job>) => {
    jobs.value = jobs.value.map((j) => (j.id === id ? { ...j, ...p } : j));
};
const drop = (id: string) => {
    jobs.value = jobs.value.filter((j) => j.id !== id);
    readyQueue.value = readyQueue.value.filter((x) => x !== id);
};
export const jobById = (id: string) => jobs.value.find((j) => j.id === id) ?? null;

native.on('sep:model-progress', ({ model, received, total }: { model: ModelId; received: number; total: number }) => {
    for (const j of jobs.value)
        if (j.stage === 'model' && j.model === model) patch(j.id, { progress: received / total });
});
native.on(
    'sep:progress',
    ({ jobId, done, total, device }: { jobId: string; done: number; total: number; device: 'gpu' | 'cpu' }) => {
        const job = jobById(jobId);
        if (!job) return;
        patch(jobId, { progress: done / total, device, separatingAt: job.separatingAt ?? Date.now() });
    },
);
native.on('sep:done', (res: { jobId: string; url: string; peaks: number[]; durationMs: number; seconds: number }) => {
    const job = jobById(res.jobId);
    if (!job) return;
    patch(res.jobId, { stage: 'ready', progress: 1, result: res });
    if (setting('instrumentalAutoAdd', false)) {
        keepJob(res.jobId);
    } else {
        readyQueue.value = [...readyQueue.value, res.jobId];
    }
});
native.on('sep:error', ({ jobId, message, cancelled }: { jobId: string; message: string; cancelled?: boolean }) => {
    if (!jobById(jobId)) return;
    if (cancelled) return drop(jobId);
    patch(jobId, { stage: 'error', message: friendlyError(message) });
});

function friendlyError(message: string): string {
    if (/stopped unexpectedly/.test(message)) return 'The vocal remover crashed. Try again.';
    if (/Unsupported length/.test(message)) return 'This track is too long to process (30 minutes max).';
    return message || 'Something went wrong';
}

function newJobId(): string {
    return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

type ModelStatus = { installed: boolean; bytes: number };

/** Asks once before a model's one-time download. Returns the model to use, or null to stop. */
async function ensureModel(jobId: string, model: ModelId): Promise<ModelId | null> {
    const status = await native.invoke<ModelStatus>('sep:model-status', model);
    if (status.installed) return model;
    const fastReady = model === 'best' && (await native.invoke<ModelStatus>('sep:model-status', 'fast')).installed;
    const choice = await new Promise<ModelChoice>(
        (answer) => (modelQuestion.value = { model, bytes: status.bytes, fastReady, answer }),
    );
    modelQuestion.value = null;
    if (choice === 'no') return null;
    if (choice === 'fast') {
        saveSetting('instrumentalModel', 'fast').catch(() => {});
        return 'fast';
    }
    patch(jobId, { stage: 'model', progress: 0, model });
    await native.invoke('sep:download-model', model);
    return model;
}

/** Downloads the full stream and decodes it to 44.1 kHz stereo, the rate the model expects. */
async function decodeTrack(track: SCTrack): Promise<{ left: Float32Array; right: Float32Array }> {
    const info = await api.streamFor(track, 'high', true, { clearOnly: true });
    if (info.snipped) throw new Error('SoundCloud only gives your account a 30-second preview of this track');
    let bytes: ArrayBuffer;
    if (info.protocol === 'hls') {
        const playlist = await (await fetch(info.url)).text();
        const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(playlist)?.[1];
        const parts = playlist
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#'));
        const urls = [...(init ? [init] : []), ...parts].map((u) => new URL(u, info.url).href);
        const chunks: ArrayBuffer[] = [];
        // a few at a time: quick, without hammering the CDN
        for (let i = 0; i < urls.length; i += 6) {
            const batch = await Promise.all(
                urls.slice(i, i + 6).map(async (u) => {
                    const res = await fetch(u);
                    if (!res.ok) throw new Error(`Couldn't download the audio (${res.status})`);
                    return res.arrayBuffer();
                }),
            );
            chunks.push(...batch);
        }
        const all = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let o = 0;
        for (const c of chunks) {
            all.set(new Uint8Array(c), o);
            o += c.byteLength;
        }
        bytes = all.buffer;
    } else {
        const res = await fetch(info.url);
        if (!res.ok) throw new Error(`Couldn't download the audio (${res.status})`);
        bytes = await res.arrayBuffer();
    }
    const audio = await new OfflineAudioContext(2, 1, 44_100).decodeAudioData(bytes);
    const left = audio.getChannelData(0).slice();
    const right = audio.numberOfChannels > 1 ? audio.getChannelData(1).slice() : left.slice();
    return { left, right };
}

export async function makeInstrumental(track: SCTrack): Promise<void> {
    if (track.local) return;
    if (jobs.value.some((j) => j.track.id === track.id && j.stage !== 'error' && j.stage !== 'ready')) {
        toast('Already working on that one', 'info');
        return;
    }
    const id = newJobId();
    jobs.value = [...jobs.value, { id, track, stage: 'fetching', progress: 0, startedAt: Date.now() }];
    try {
        const model = await ensureModel(id, chosenModel());
        if (!model) return drop(id);
        if (!jobById(id)) return;
        patch(id, { stage: 'fetching', progress: 0, model });
        const { left, right } = await decodeTrack(track);
        if (!jobById(id)) return;
        patch(id, { stage: 'separating', progress: 0 });
        await native.invoke('sep:start', {
            jobId: id,
            model,
            left,
            right,
            meta: {
                title: track.title,
                artist: track.publisher_metadata?.artist || track.user?.username || '',
                artworkUrl: track.artwork_url ?? track.user?.avatar_url ?? null,
                sourceTrackId: track.id,
                sourceUrl: track.permalink_url,
                sourceUserId: track.user_id ?? track.user?.id ?? null,
            },
        });
    } catch (error) {
        const message =
            error instanceof Error
                ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
                : '';
        if (jobById(id)) patch(id, { stage: 'error', message: friendlyError(message) });
    }
}

export function cancelJob(id: string): void {
    const job = jobById(id);
    if (!job) return;
    if (job.stage === 'separating') native.invoke('sep:cancel', id).catch(() => {});
    if (job.stage === 'ready') native.invoke('sep:discard', id).catch(() => {});
    drop(id);
}

export async function keepJob(id: string): Promise<void> {
    try {
        const item = await native.invoke<LocalItem>('sep:keep', id);
        drop(id);
        await loadLocal();
        const track = toTrack(item);
        // if it was playing from the temp file, the queue entry now points at the kept one
        player.queue.value = player.queue.value.map((t) => (t.local?.id === id ? track : t));
        if (player.current.value?.local?.id === id) player.current.value = track;
        toast('Added to Local files', 'success', { label: 'Open', run: () => navigate({ name: 'local' }) });
    } catch {
        toast('Couldn’t save that instrumental', 'error');
    }
}

export function discardJob(id: string): void {
    native.invoke('sep:discard', id).catch(() => {});
    drop(id);
}

/** Plays a finished instrumental straight from its temp file, without keeping it. */
export function playJob(id: string): void {
    const job = jobById(id);
    if (!job?.result) return;
    readyQueue.value = readyQueue.value.filter((x) => x !== id);
    const t = job.track;
    const track = audioTrack(
        {
            title: t.title,
            artist: t.publisher_metadata?.artist || t.user?.username || '',
            artworkUrl: t.artwork_url,
            sourceUrl: t.permalink_url,
            sourceUserId: t.user_id ?? t.user?.id ?? null,
            durationMs: job.result.durationMs,
            createdAt: new Date().toISOString(),
        },
        -Math.floor(Math.random() * 1e9) - 1,
        { id, url: job.result.url, peaks: job.result.peaks, kind: 'instrumental', temp: true, sourceTrackId: t.id },
    );
    player.playTrack(track, { ...LOCAL_CONTEXT, label: 'Instrumental' });
}

/** Rough time left for a job that's separating, from its pace so far. */
export function timeLeft(job: Job): number | null {
    if (job.stage !== 'separating' || !job.separatingAt || job.progress < 0.08) return null;
    const elapsed = Date.now() - job.separatingAt;
    return Math.max(0, (elapsed / job.progress) * (1 - job.progress));
}
