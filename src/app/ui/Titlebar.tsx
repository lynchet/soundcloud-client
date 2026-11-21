import { useEffect, useRef, useState } from 'preact/hooks';
import { canGoBack, canGoForward, goBack, goForward, navigate, route, to } from '../router';
import { searchFocus, session, signIn } from '../state';
import { presence } from '../presence';
import * as api from '../sc/api';
import { openMenu } from '../actions';
import { native } from '../native';
import { avatar } from '../util';
import { Artwork } from './common';
import { Icon } from './Icon';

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

async function submit(q: string): Promise<void> {
    const query = q.trim();
    if (!query) return;
    // pasted soundcloud.com links open the thing directly
    if (/^https?:\/\/(www\.|m\.)?soundcloud\.com\//i.test(query) || /^https?:\/\/on\.soundcloud\.com\//i.test(query)) {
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

function Search() {
    const input = useRef<HTMLInputElement>(null);
    const initial = route.value.name === 'search' ? (route.value.params?.q ?? '') : '';
    const [value, setValue] = useState(initial);
    const [open, setOpen] = useState(false);
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [cursor, setCursor] = useState(-1);

    useEffect(() => {
        if (route.value.name === 'search') setValue(route.value.params?.q ?? '');
    }, [route.value]);

    useEffect(() => {
        if (searchFocus.value) {
            input.current?.focus();
            input.current?.select();
        }
    }, [searchFocus.value]);

    useEffect(() => {
        const q = value.trim();
        if (!open) return;
        if (!q) {
            setSuggestions(recent());
            return;
        }
        const t = setTimeout(() => {
            api.searchSuggest(q)
                .then((r) => setSuggestions(r.collection.map((s) => s.output).slice(0, 8)))
                .catch(() => {});
        }, 140);
        return () => clearTimeout(t);
    }, [value, open]);

    const go = (q: string) => {
        setValue(q);
        setOpen(false);
        input.current?.blur();
        submit(q);
    };

    return (
        <div class={`search ${open ? 'open' : ''}`}>
            <Icon name="search" />
            <input
                ref={input}
                type="text"
                placeholder="Search tracks, artists, playlists, or paste a link"
                spellcheck={false}
                value={value}
                onInput={(e) => {
                    setValue((e.target as HTMLInputElement).value);
                    setCursor(-1);
                }}
                onFocus={() => setOpen(true)}
                onBlur={() => setTimeout(() => setOpen(false), 120)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') go(cursor >= 0 ? suggestions[cursor] : value);
                    else if (e.key === 'Escape') (e.target as HTMLInputElement).blur();
                    else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setCursor((c) => Math.min(suggestions.length - 1, c + 1));
                    } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setCursor((c) => Math.max(-1, c - 1));
                    }
                }}
            />
            {value ? (
                <button
                    type="button"
                    class="search-clear"
                    aria-label="Clear"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setValue('')}
                >
                    <Icon name="x" />
                </button>
            ) : (
                <kbd>Ctrl K</kbd>
            )}
            {open && suggestions.length > 0 && (
                <div class="suggest">
                    {!value.trim() && <div class="suggest-head">Recent searches</div>}
                    {suggestions.map((s, i) => (
                        <button
                            type="button"
                            key={s}
                            class={i === cursor ? 'active' : ''}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => go(s)}
                        >
                            <Icon name={value.trim() ? 'search' : 'history'} />
                            <span>{s}</span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

function PresenceChip() {
    const p = presence.value;
    const label = {
        connected: p.user?.username ?? 'Discord',
        connecting: 'Connecting',
        disconnected: 'Offline',
        disabled: 'Off',
    }[p.state];
    return (
        <button
            type="button"
            class={`tb-chip presence ${p.state}`}
            title={p.state === 'connected' ? 'Discord Rich Presence is live' : (p.lastError ?? 'Discord Rich Presence')}
            onClick={() => navigate({ name: 'settings', params: { section: 'discord' } })}
        >
            <Icon name="discord" />
            <span class="dot" />
            <span>{label}</span>
        </button>
    );
}

function Account() {
    const s = session.value;
    if (!s.ready) return <div class="tb-account" />;
    if (!s.loggedIn || !s.me) {
        return (
            <button type="button" class="btn primary sm" onClick={() => signIn()}>
                Sign in
            </button>
        );
    }
    const me = s.me;
    return (
        <button
            type="button"
            class="tb-account"
            title={me.username}
            onClick={(e) =>
                openMenu(e as unknown as MouseEvent, [
                    { label: 'Your profile', icon: 'user', run: () => to.user(me.id) },
                    { label: 'Settings', icon: 'settings', run: () => navigate({ name: 'settings' }) },
                    {
                        label: 'Open soundcloud.com',
                        icon: 'external',
                        run: () => native.invoke('app:open-external', me.permalink_url),
                    },
                    {
                        label: 'Sign out',
                        icon: 'logout',
                        separator: true,
                        run: () => navigate({ name: 'settings', params: { section: 'account' } }),
                    },
                ])
            }
        >
            <Artwork src={avatar(me, 't67x67')} round />
        </button>
    );
}

export function Titlebar() {
    return (
        <header class="titlebar">
            <div class="brand" title="SoundCloud">
                <Icon name="logo" class="brand-logo" />
            </div>
            <div class="tb-nav">
                <button
                    type="button"
                    class="icon-btn sm"
                    title="Back (Alt+←)"
                    disabled={!canGoBack.value}
                    onClick={goBack}
                >
                    <Icon name="left" />
                </button>
                <button
                    type="button"
                    class="icon-btn sm"
                    title="Forward (Alt+→)"
                    disabled={!canGoForward.value}
                    onClick={goForward}
                >
                    <Icon name="right" />
                </button>
            </div>
            <div class="tb-center">
                <Search />
            </div>
            <div class="tb-actions">
                <PresenceChip />
                <Account />
            </div>
        </header>
    );
}
