import { computed, signal } from '@preact/signals';

export type RouteName =
    | 'home'
    | 'feed'
    | 'library'
    | 'likes'
    | 'history'
    | 'local'
    | 'search'
    | 'track'
    | 'playlist'
    | 'user'
    | 'settings';

export interface Route {
    name: RouteName;
    params?: Record<string, string>;
}

interface Entry {
    route: Route;
    scroll: number;
}

const back = signal<Entry[]>([]);
const forward = signal<Entry[]>([]);
export const route = signal<Route>({ name: 'home' });
export const canGoBack = computed(() => back.value.length > 0);
export const canGoForward = computed(() => forward.value.length > 0);

/** The main scroll container registers itself so history entries keep their scroll. */
let scroller: HTMLElement | null = null;
export const restoreScroll = signal(0);
export function setScroller(el: HTMLElement | null): void {
    scroller = el;
}

const same = (a: Route, b: Route) =>
    a.name === b.name && JSON.stringify(a.params ?? {}) === JSON.stringify(b.params ?? {});

export function navigate(to: Route): void {
    if (same(to, route.value)) {
        scroller?.scrollTo({ top: 0, behavior: 'smooth' });
        return;
    }
    back.value = [...back.value.slice(-60), { route: route.value, scroll: scroller?.scrollTop ?? 0 }];
    forward.value = [];
    restoreScroll.value = 0;
    route.value = to;
}

export function goBack(): void {
    const prev = back.value[back.value.length - 1];
    if (!prev) return;
    back.value = back.value.slice(0, -1);
    forward.value = [...forward.value, { route: route.value, scroll: scroller?.scrollTop ?? 0 }];
    restoreScroll.value = prev.scroll;
    route.value = prev.route;
}

export function goForward(): void {
    const next = forward.value[forward.value.length - 1];
    if (!next) return;
    forward.value = forward.value.slice(0, -1);
    back.value = [...back.value, { route: route.value, scroll: scroller?.scrollTop ?? 0 }];
    restoreScroll.value = next.scroll;
    route.value = next.route;
}

/** Steps back past every page of one kind, so leaving Settings returns to where you were before it. */
export function backOutOf(name: RouteName): void {
    const stack = back.value;
    let i = stack.length - 1;
    while (i >= 0 && stack[i].route.name === name) i--;
    if (i < 0) {
        navigate({ name: 'home' });
        return;
    }
    const target = stack[i];
    back.value = stack.slice(0, i);
    forward.value = [];
    restoreScroll.value = target.scroll;
    route.value = target.route;
}

export const routeKey = computed(() => `${route.value.name}:${JSON.stringify(route.value.params ?? {})}`);

// shorthand builders keep call sites readable
export const to = {
    track: (id: number | string) => navigate({ name: 'track', params: { id: String(id) } }),
    user: (id: number | string, tab?: string) =>
        navigate({ name: 'user', params: { id: String(id), ...(tab ? { tab } : {}) } }),
    playlist: (id: number | string) => navigate({ name: 'playlist', params: { id: String(id) } }),
    search: (q: string, kind = 'all') => navigate({ name: 'search', params: { q, kind } }),
};
