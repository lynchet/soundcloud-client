/* The preload exposes a small, allow-listed IPC surface as window.native. */
export interface NativeBridge {
    send(channel: string, ...args: unknown[]): void;
    invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(channel: string, listener: (...args: any[]) => void): () => void;
}

export const native: NativeBridge = (window as unknown as { native: NativeBridge }).native;
