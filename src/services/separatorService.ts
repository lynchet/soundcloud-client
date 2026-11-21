import { app, net, utilityProcess, type UtilityProcess } from 'electron';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ModelKind, WorkerEvent } from './separator/worker';

export type ModelId = 'best' | 'fast';

interface ModelInfo {
    kind: ModelKind;
    file: string;
    url: string;
    bytes: number;
    sha256: string;
}

/** Downloaded on first use and checked against a pinned SHA-256 before it's used. */
const MODELS: Record<ModelId, ModelInfo> = {
    // Kim's Mel-Band RoFormer (MIT), fp16 ONNX export by audiojs, pinned to a commit
    best: {
        kind: 'mel',
        file: 'mel-band-roformer-kim.fp16.onnx',
        url: 'https://huggingface.co/audiojs/mel-roformer/resolve/c1aba02c00a0bee852d6754fe6ede8164f90a4b3/mel-roformer.fp16.onnx',
        bytes: 464_050_097,
        sha256: 'adcbbb826f12453fbb86652b503242d565a9c81cdef1bca2fe0e54752eba91ef',
    },
    // UVR-MDX-NET Inst HQ 5
    fast: {
        kind: 'mdx',
        file: 'UVR-MDX-NET-Inst_HQ_5.onnx',
        url: 'https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_5.onnx',
        bytes: 59_074_342,
        sha256: '811cb24095d865763752310848b7ec86aeede0626cb05749ab35350e46897000',
    },
};

export const isModelId = (v: unknown): v is ModelId => v === 'best' || v === 'fast';
const SAMPLE_RATE = 44_100;
const MAX_SECONDS = 30 * 60;
const IDLE_MS = 90_000;
const PEAK_BARS = 360;

export interface JobMeta {
    title: string;
    artist: string;
    artworkUrl: string | null;
    sourceTrackId: number | null;
    sourceUrl: string;
    sourceUserId: number | null;
}

export interface FinishedJob {
    jobId: string;
    file: string;
    meta: JobMeta;
    peaks: number[];
    durationMs: number;
}

const JOB_ID = /^[a-z0-9-]{8,64}$/i;

function text(v: unknown, max: number): string {
    return typeof v === 'string' ? v.slice(0, max) : '';
}

export function sanitizeMeta(input: unknown): JobMeta {
    const m = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : null);
    const url = (v: unknown) => {
        const s = text(v, 2048);
        return /^https:\/\//.test(s) ? s : '';
    };
    return {
        title: text(m.title, 300) || 'Untitled',
        artist: text(m.artist, 200),
        artworkUrl: url(m.artworkUrl) || null,
        sourceTrackId: num(m.sourceTrackId),
        sourceUrl: url(m.sourceUrl),
        sourceUserId: num(m.sourceUserId),
    };
}

/** 16-bit stereo WAV; scaled down only if the separated audio would clip. */
function encodeWav(left: Float32Array, right: Float32Array): Buffer {
    let peak = 0;
    for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    const gain = peak > 0.999 ? 0.999 / peak : 1;
    const frames = left.length;
    const buf = Buffer.alloc(44 + frames * 4);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + frames * 4, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(2, 22);
    buf.writeUInt32LE(SAMPLE_RATE, 24);
    buf.writeUInt32LE(SAMPLE_RATE * 4, 28);
    buf.writeUInt16LE(4, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(frames * 4, 40);
    let o = 44;
    for (let i = 0; i < frames; i++) {
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(left[i] * gain * 32767))), o);
        buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(right[i] * gain * 32767))), o + 2);
        o += 4;
    }
    return buf;
}

function waveformPeaks(left: Float32Array, right: Float32Array): number[] {
    const out: number[] = [];
    const step = left.length / PEAK_BARS;
    let max = 0;
    for (let b = 0; b < PEAK_BARS; b++) {
        let peak = 0;
        const end = Math.floor((b + 1) * step);
        for (let i = Math.floor(b * step); i < end; i += 4) peak = Math.max(peak, Math.abs(left[i] + right[i]) / 2);
        out.push(peak);
        max = Math.max(max, peak);
    }
    return out.map((v) => Math.round((max ? v / max : 0) * 1000) / 1000);
}

/**
 * Makes instrumentals locally: downloads a separation model once, runs it in a
 * utility process (GPU via DirectML when available), and writes the result to a
 * temporary WAV until the user decides to keep it.
 */
export class SeparatorService extends EventEmitter {
    readonly tempDir: string;
    private readonly modelDir: string;
    private worker: UtilityProcess | null = null;
    private idleTimer: NodeJS.Timeout | null = null;
    private readonly downloads = new Map<ModelId, Promise<void>>();
    private readonly running = new Map<string, JobMeta>();
    private readonly finished = new Map<string, FinishedJob>();

    constructor() {
        super();
        const data = app.getPath('userData');
        this.modelDir = path.join(data, 'models');
        this.tempDir = path.join(data, 'local-temp');
        fs.rmSync(this.tempDir, { recursive: true, force: true });
        fs.mkdirSync(this.tempDir, { recursive: true });
    }

    private modelPath(id: ModelId): string {
        return path.join(this.modelDir, MODELS[id].file);
    }

    modelStatus(id: ModelId): { installed: boolean; bytes: number } {
        let installed = false;
        try {
            installed = fs.statSync(this.modelPath(id)).size === MODELS[id].bytes;
        } catch {
            /* not downloaded */
        }
        return { installed, bytes: MODELS[id].bytes };
    }

    /** Downloads and verifies a model; concurrent callers share one download. */
    downloadModel(id: ModelId): Promise<void> {
        if (this.modelStatus(id).installed) return Promise.resolve();
        let pending = this.downloads.get(id);
        if (!pending) {
            pending = this.fetchModel(id).finally(() => this.downloads.delete(id));
            this.downloads.set(id, pending);
        }
        return pending;
    }

    private async fetchModel(id: ModelId): Promise<void> {
        const model = MODELS[id];
        const target = this.modelPath(id);
        fs.mkdirSync(this.modelDir, { recursive: true });
        const part = target + '.part';
        const res = await net.fetch(model.url);
        if (!res.ok || !res.body) throw new Error(`Model download failed (${res.status})`);
        const out = fs.createWriteStream(part);
        const hash = createHash('sha256');
        const reader = res.body.getReader();
        let received = 0;
        let lastEmit = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                hash.update(value);
                if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
                if (Date.now() - lastEmit > 150) {
                    lastEmit = Date.now();
                    this.emit('model-progress', { model: id, received, total: model.bytes });
                }
            }
        } finally {
            await new Promise<void>((r) => out.end(r));
        }
        const fail = (why: string) => {
            fs.rmSync(part, { force: true });
            throw new Error(why);
        };
        if (received !== model.bytes) fail('The model download was incomplete');
        if (hash.digest('hex') !== model.sha256) fail('The model file failed verification');
        fs.renameSync(part, target);
        this.emit('model-progress', { model: id, received: model.bytes, total: model.bytes });
    }

    start(jobId: string, left: unknown, right: unknown, meta: JobMeta, model: ModelId): void {
        if (!JOB_ID.test(jobId)) throw new Error('Bad job id');
        if (!(left instanceof Float32Array) || !(right instanceof Float32Array) || left.length !== right.length) {
            throw new Error('Expected two equal-length Float32Array channels');
        }
        if (left.length < SAMPLE_RATE || left.length > SAMPLE_RATE * MAX_SECONDS) throw new Error('Unsupported length');
        if (!this.modelStatus(model).installed) throw new Error('The vocal remover model isn’t installed');
        this.running.set(jobId, meta);
        this.ensureWorker().postMessage({
            type: 'run',
            jobId,
            model: this.modelPath(model),
            kind: MODELS[model].kind,
            left,
            right,
        });
    }

    cancel(jobId: string): void {
        if (this.running.has(jobId)) this.worker?.postMessage({ type: 'cancel', jobId });
    }

    /** Hands a finished job over (for the library) and forgets it. */
    take(jobId: string): FinishedJob | null {
        const job = this.finished.get(jobId) ?? null;
        this.finished.delete(jobId);
        return job;
    }

    discard(jobId: string): void {
        const job = this.take(jobId);
        if (job) fs.rmSync(job.file, { force: true });
    }

    tempFile(name: string): string | null {
        return /^[a-z0-9-]{8,64}\.wav$/i.test(name) ? path.join(this.tempDir, name) : null;
    }

    destroy(): void {
        this.worker?.kill();
        this.worker = null;
        fs.rmSync(this.tempDir, { recursive: true, force: true });
    }

    private ensureWorker(): UtilityProcess {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = null;
        if (this.worker) return this.worker;
        const child = utilityProcess.fork(path.join(__dirname, 'separator', 'worker.js'), [], {
            serviceName: 'Vocal remover',
        });
        child.on('message', (e: WorkerEvent) => this.onWorker(e));
        child.on('exit', (code) => {
            if (this.worker !== child) return;
            this.worker = null;
            for (const jobId of this.running.keys()) {
                this.emit('error', { jobId, message: `The vocal remover stopped unexpectedly (${code})` });
            }
            this.running.clear();
        });
        this.worker = child;
        return child;
    }

    private onWorker(e: WorkerEvent): void {
        const meta = this.running.get(e.jobId);
        if (!meta) return;
        if (e.type === 'progress') {
            this.emit('progress', { jobId: e.jobId, done: e.done, total: e.total, device: e.device });
            return;
        }
        this.running.delete(e.jobId);
        if (!this.running.size) this.scheduleIdle();
        if (e.type === 'error') {
            this.emit('error', { jobId: e.jobId, message: e.message, cancelled: !!e.cancelled });
            return;
        }
        try {
            const file = path.join(this.tempDir, `${e.jobId}.wav`);
            fs.writeFileSync(file, encodeWav(e.left, e.right));
            const job: FinishedJob = {
                jobId: e.jobId,
                file,
                meta,
                peaks: waveformPeaks(e.left, e.right),
                durationMs: Math.round((e.left.length / SAMPLE_RATE) * 1000),
            };
            this.finished.set(e.jobId, job);
            this.emit('done', {
                jobId: e.jobId,
                url: `app://client/local-temp/${e.jobId}.wav`,
                peaks: job.peaks,
                durationMs: job.durationMs,
                device: e.device,
                seconds: Math.round(e.ms / 100) / 10,
            });
        } catch (error) {
            this.emit('error', { jobId: e.jobId, message: error instanceof Error ? error.message : String(error) });
        }
    }

    /** A loaded model holds hundreds of MB of GPU memory; let it go when nothing is queued. */
    private scheduleIdle(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null;
            if (this.running.size) return;
            const w = this.worker;
            this.worker = null;
            w?.kill();
        }, IDLE_MS);
    }
}
