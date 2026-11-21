import { signal } from '@preact/signals';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import * as api from './sc/api';

/** Bumped after SoundCloud's bot check is passed, so anything that failed loads again. */
export const dataEpoch = signal(0);

/** Reloads once the bot check is passed, if the last load failed. */
function useRetryAfterCheck(failed: boolean, reload: () => void): void {
    const epoch = dataEpoch.value;
    const seen = useRef(epoch);
    useEffect(() => {
        if (epoch === seen.current) return;
        seen.current = epoch;
        if (failed) reload();
    }, [epoch]);
}
import type { Page } from './sc/types';

export interface Async<T> {
    data: T | null;
    error: unknown;
    loading: boolean;
    reload: () => void;
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): Async<T> {
    const [state, setState] = useState<{ data: T | null; error: unknown; loading: boolean }>({
        data: null,
        error: null,
        loading: true,
    });
    const [nonce, setNonce] = useState(0);
    useEffect(() => {
        let alive = true;
        setState((s) => ({ data: s.data, error: null, loading: true }));
        fn().then(
            (data) => alive && setState({ data, error: null, loading: false }),
            (error) => alive && setState({ data: null, error, loading: false }),
        );
        return () => {
            alive = false;
        };
    }, [...deps, nonce]);
    const reload = () => setNonce((n) => n + 1);
    useRetryAfterCheck(!!state.error, reload);
    return { ...state, reload };
}

export interface Paged<T> {
    items: T[];
    loading: boolean;
    error: unknown;
    hasMore: boolean;
    more: () => void;
    reload: () => void;
}

/** Loads a paginated endpoint and follows next_href on demand. */
export function usePaged<R, T = R>(
    first: () => Promise<Page<R>>,
    deps: unknown[],
    map: (item: R) => T | null | undefined = (x) => x as unknown as T,
): Paged<T> {
    const [items, setItems] = useState<T[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<unknown>(null);
    const next = useRef<string | null>(null);
    const busy = useRef(false);
    const gen = useRef(0);
    const [nonce, setNonce] = useState(0);

    const ingest = (page: Page<R>, replace: boolean) => {
        const mapped = page.collection.map(map).filter((x): x is T => x !== null && x !== undefined);
        next.current = page.next_href;
        setItems((prev) => (replace ? mapped : [...prev, ...mapped]));
    };

    useEffect(() => {
        const g = ++gen.current;
        busy.current = true;
        setLoading(true);
        setError(null);
        setItems([]);
        first().then(
            (page) => {
                if (g !== gen.current) return;
                ingest(page, true);
                busy.current = false;
                setLoading(false);
            },
            (e) => {
                if (g !== gen.current) return;
                setError(e);
                busy.current = false;
                setLoading(false);
            },
        );
    }, [...deps, nonce]);

    const more = useCallback(() => {
        if (busy.current || !next.current) return;
        const g = gen.current;
        busy.current = true;
        setLoading(true);
        api.nextPage<R>(next.current).then(
            (page) => {
                if (g !== gen.current) return;
                ingest(page, false);
                busy.current = false;
                setLoading(false);
            },
            (e) => {
                if (g !== gen.current) return;
                setError(e);
                next.current = null;
                busy.current = false;
                setLoading(false);
            },
        );
    }, []);

    const reload = () => setNonce((n) => n + 1);
    useRetryAfterCheck(!!error, reload);
    return {
        items,
        loading,
        error,
        hasMore: !!next.current,
        more,
        reload,
    };
}

/** Calls `onHit` when the sentinel scrolls within reach of the main scroller's bottom. */
export function useInfinite(onHit: () => void, enabled: boolean) {
    const ref = useRef<HTMLDivElement>(null);
    const cb = useRef(onHit);
    cb.current = onHit;
    useEffect(() => {
        const el = ref.current;
        if (!el || !enabled) return;
        const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && cb.current(), {
            root: document.querySelector('.main-scroll'),
            rootMargin: '900px 0px',
        });
        io.observe(el);
        return () => io.disconnect();
    }, [enabled]);
    return ref;
}

/** Scroll offset of the main content scroller, rAF-throttled. */
export function useScrollY(): number {
    const [y, setY] = useState(0);
    useEffect(() => {
        const el = document.querySelector('.main-scroll');
        if (!el) return;
        let raf = 0;
        const on = () => {
            if (raf) return;
            raf = requestAnimationFrame(() => {
                raf = 0;
                setY(el.scrollTop);
            });
        };
        el.addEventListener('scroll', on, { passive: true });
        return () => el.removeEventListener('scroll', on);
    }, []);
    return y;
}
