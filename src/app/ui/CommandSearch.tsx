/*
 * Search as a command palette, the way Polar's dashboard opens it from the sidebar:
 * type to search SoundCloud, paste a link to open it, or jump to any page.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { navigate, route, to, type RouteName } from '../router';
import { searchOpen, session, signIn, togglePanel } from '../state';
import * as api from '../sc/api';
import { Icon } from './Icon';
import { cn, Kbd } from './orbit';

const RECENT_KEY = 'search.recent';

function recent(): string[] {
    try {
        return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    } catch {
        return [];
    }
}

function remember(q: string): void {
    const list = [q, ...recent().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
    try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    } catch {
        /* storage unavailable */
    }
}

const isLink = (q: string) => /^https?:\/\/((www|m|on)\.)?soundcloud\.com\//i.test(q);

async function submit(q: string): Promise<void> {
    const query = q.trim();
    if (!query) return;
    // pasted soundcloud.com links open the thing directly
    if (isLink(query)) {
        try {
            const item = await api.resolve(query);
            if (item.kind === 'track') return to.track(item.id);
            if (item.kind === 'user') return to.user(item.id);
            return to.playlist(item.id);
        } catch {
            /* fall back to a text search */
        }
    }
    remember(query);
    to.search(query, route.value.name === 'search' ? (route.value.params?.kind ?? 'all') : 'all');
}

interface Command {
    icon: string;
    label: string;
    hint?: string;
    run: () => void;
}

const page =
    (name: RouteName, auth = false) =>
    () =>
        auth && !session.value.loggedIn ? signIn() : navigate({ name });

const PAGES: Command[] = [
    { icon: 'home', label: 'Home', run: page('home') },
    { icon: 'feed', label: 'Feed', run: page('feed', true) },
    { icon: 'library', label: 'Library', run: page('library', true) },
    { icon: 'heart', label: 'Likes', run: page('likes', true) },
    { icon: 'history', label: 'History', run: page('history', true) },
    { icon: 'folder', label: 'Local files', run: page('local') },
    { icon: 'fx', label: 'Effects', hint: 'Ctrl E', run: () => togglePanel('effects') },
    { icon: 'queue', label: 'Queue', hint: 'Ctrl J', run: () => togglePanel('queue') },
    { icon: 'settings', label: 'Settings', hint: 'F1', run: page('settings') },
];

function Palette({ onClose }: { onClose: () => void }) {
    const input = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const [value, setValue] = useState(route.value.name === 'search' ? (route.value.params?.q ?? '') : '');
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [cursor, setCursor] = useState(0);
    const q = value.trim();

    useEffect(() => {
        input.current?.focus();
        input.current?.select();
    }, []);

    useEffect(() => {
        setCursor(0);
        if (!q || isLink(q)) return setSuggestions([]);
        const t = setTimeout(() => {
            api.searchSuggest(q)
                .then((r) => setSuggestions(r.collection.map((s) => s.output).slice(0, 6)))
                .catch(() => {});
        }, 140);
        return () => clearTimeout(t);
    }, [q]);

    const groups: { heading: string; items: Command[] }[] = [];
    if (q) {
        groups.push({
            heading: 'SoundCloud',
            items: [
                {
                    icon: isLink(q) ? 'link' : 'search',
                    label: isLink(q) ? 'Open this link' : `Search for “${q}”`,
                    hint: '↵',
                    run: () => submit(q),
                },
                ...suggestions
                    .filter((s) => s.toLowerCase() !== q.toLowerCase())
                    .map((s) => ({ icon: 'search', label: s, run: () => submit(s) })),
            ],
        });
    } else {
        const past = recent();
        if (past.length)
            groups.push({
                heading: 'Recent searches',
                items: past.map((s) => ({ icon: 'history', label: s, run: () => submit(s) })),
            });
    }
    const pages = PAGES.filter((c) => !q || c.label.toLowerCase().includes(q.toLowerCase()));
    if (pages.length) groups.push({ heading: 'Go to', items: pages });
    const flat = groups.flatMap((g) => g.items);

    const run = (c: Command | undefined) => {
        if (!c) return;
        onClose();
        c.run();
    };

    useEffect(() => {
        list.current?.querySelector(`[data-index="${cursor}"]`)?.scrollIntoView({ block: 'nearest' });
    }, [cursor]);

    let n = -1;
    return (
        <div
            class="fixed inset-0 z-50 flex animate-appear justify-center bg-black/70 p-2 pt-[12vh]"
            onPointerDown={(e) => e.target === e.currentTarget && onClose()}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Search"
                class="flex h-fit max-h-[70vh] w-[580px] max-w-full animate-pop flex-col overflow-hidden rounded-xl border border-gray-200 bg-popover text-popover-foreground shadow-lg dark:border-polar-800"
            >
                <div class="flex items-center gap-x-3 border-b border-gray-100 px-4 dark:border-polar-800">
                    <Icon name="search" class="size-4 shrink-0 text-gray-500 dark:text-polar-500" />
                    <input
                        ref={input}
                        type="text"
                        spellcheck={false}
                        placeholder="Search tracks, artists and playlists, or paste a link"
                        class="h-12 min-w-0 flex-1 bg-transparent text-sm text-black outline-none placeholder:text-gray-400 dark:text-white dark:placeholder:text-polar-500"
                        value={value}
                        onInput={(e) => setValue((e.target as HTMLInputElement).value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                                e.preventDefault();
                                onClose();
                            } else if (e.key === 'Enter') {
                                e.preventDefault();
                                run(flat[cursor]);
                            } else if (e.key === 'ArrowDown') {
                                e.preventDefault();
                                setCursor((c) => (c + 1) % Math.max(1, flat.length));
                            } else if (e.key === 'ArrowUp') {
                                e.preventDefault();
                                setCursor((c) => (c - 1 + flat.length) % Math.max(1, flat.length));
                            }
                        }}
                    />
                    <Kbd>Esc</Kbd>
                </div>
                <div ref={list} class="overflow-y-auto p-1">
                    {!flat.length && (
                        <div class="py-6 text-center text-sm text-gray-500 dark:text-polar-500">Nothing matches.</div>
                    )}
                    {groups.map((g) => (
                        <div key={g.heading} class="flex flex-col p-1">
                            <div class="px-2 py-1.5 text-xs text-gray-500 dark:text-polar-500">{g.heading}</div>
                            {g.items.map((c) => {
                                const i = ++n;
                                const active = i === cursor;
                                return (
                                    <button
                                        type="button"
                                        key={`${g.heading}-${c.label}`}
                                        data-index={i}
                                        class={cn(
                                            'flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm outline-none select-none [&_svg]:size-4 [&_svg]:shrink-0',
                                            active && 'bg-accent text-accent-foreground',
                                        )}
                                        onPointerMove={() => cursor !== i && setCursor(i)}
                                        onClick={() => run(c)}
                                    >
                                        <Icon name={c.icon} />
                                        <span class="min-w-0 flex-1 truncate">{c.label}</span>
                                        {c.hint && (
                                            <span
                                                class={cn(
                                                    'text-xs',
                                                    active ? 'text-white/70' : 'text-gray-400 dark:text-polar-500',
                                                )}
                                            >
                                                {c.hint}
                                            </span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

export function CommandSearch() {
    if (!searchOpen.value) return null;
    return <Palette onClose={() => (searchOpen.value = false)} />;
}
