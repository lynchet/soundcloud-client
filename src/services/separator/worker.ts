/**
 * Vocal-removal worker. Runs in an Electron utility process so the model and the DSP
 * never block the app. Talks to SeparatorService over process.parentPort.
 */
import { readFileSync } from 'fs';
import { Cancelled, INST_HQ_5, separate } from './mdx';
import { MEL_ROFORMER_KIM, removeVocals, roformerShape } from './roformer';

type Ort = typeof import('onnxruntime-node');

/** mdx: MDX-Net, predicts the instrumental. mel: Mel-Band RoFormer, predicts the vocals. */
export type ModelKind = 'mdx' | 'mel';

interface RunMessage {
    type: 'run';
    jobId: string;
    model: string;
    kind: ModelKind;
    left: Float32Array;
    right: Float32Array;
}
type Incoming = RunMessage | { type: 'cancel'; jobId: string };

export type WorkerEvent =
    | { type: 'progress'; jobId: string; done: number; total: number; device: 'gpu' | 'cpu' }
    | { type: 'done'; jobId: string; left: Float32Array; right: Float32Array; device: 'gpu' | 'cpu'; ms: number }
    | { type: 'error'; jobId: string; message: string; cancelled?: boolean };

interface ParentPort {
    on(event: 'message', listener: (e: { data: Incoming }) => void): void;
    postMessage(message: WorkerEvent): void;
}

const port = (process as unknown as { parentPort: ParentPort }).parentPort;
let ort: Ort | null = null;
let session: {
    path: string;
    device: 'gpu' | 'cpu';
    run: (x: Float32Array, batch: number) => Promise<Float32Array>;
    release: () => Promise<void>;
} | null = null;
const cancelled = new Set<string>();
let queue: Promise<void> = Promise.resolve();

async function load(path: string, kind: ModelKind) {
    if (session?.path === path) return session;
    // only one model fits comfortably in GPU memory next to everything else
    await session?.release().catch(() => {});
    session = null;
    ort ??= require('onnxruntime-node') as Ort;
    // pass bytes, not a path: ONNX Runtime can't open paths past 260 characters on Windows
    const bytes = readFileSync(path);
    const shape = kind === 'mel' ? roformerShape(MEL_ROFORMER_KIM) : INST_HQ_5;
    const dims = [4, shape.dimF, shape.dimT];
    const attempt = async (device: 'gpu' | 'cpu') => {
        const s = await ort!.InferenceSession.create(bytes, {
            executionProviders: [device === 'gpu' ? 'dml' : 'cpu'],
            graphOptimizationLevel: 'all',
        });
        const input = s.inputNames[0];
        const output = s.outputNames[0];
        const run = async (x: Float32Array, batch: number) => {
            const tensor = new ort!.Tensor('float32', x, [batch, ...dims]);
            const res = await s.run({ [input]: tensor });
            return res[output].data as Float32Array;
        };
        try {
            // a warm-up run surfaces driver problems now instead of mid-song
            await run(new Float32Array(4 * shape.dimF * shape.dimT), 1);
        } catch (error) {
            await s.release().catch(() => {});
            throw error;
        }
        return { path, device, run, release: () => s.release() };
    };
    try {
        session = await attempt('gpu');
    } catch {
        session = await attempt('cpu');
    }
    return session;
}

async function handle(msg: RunMessage): Promise<void> {
    const started = Date.now();
    try {
        const s = await load(msg.model, msg.kind);
        const gpu = s.device === 'gpu';
        const isCancelled = () => cancelled.has(msg.jobId);
        const onProgress = (done: number, total: number) =>
            port.postMessage({ type: 'progress', jobId: msg.jobId, done, total, device: s.device });
        const res =
            msg.kind === 'mel'
                ? await removeVocals(msg.left, msg.right, MEL_ROFORMER_KIM, s.run, { isCancelled, onProgress })
                : await separate(msg.left, msg.right, INST_HQ_5, s.run, {
                      // on a GPU the extra passes cost seconds; on a CPU they'd cost minutes
                      overlap: gpu ? 0.5 : 0.25,
                      denoise: gpu,
                      isCancelled,
                      onProgress,
                  });
        port.postMessage({
            type: 'done',
            jobId: msg.jobId,
            left: res.left,
            right: res.right,
            device: s.device,
            ms: Date.now() - started,
        });
    } catch (error) {
        port.postMessage({
            type: 'error',
            jobId: msg.jobId,
            message: error instanceof Error ? error.message : String(error),
            cancelled: error instanceof Cancelled,
        });
    } finally {
        cancelled.delete(msg.jobId);
    }
}

port.on('message', ({ data }) => {
    if (data.type === 'cancel') {
        cancelled.add(data.jobId);
        return;
    }
    if (data.type === 'run') {
        // one song at a time; the GPU is shared
        queue = queue.then(() => handle(data));
    }
});
