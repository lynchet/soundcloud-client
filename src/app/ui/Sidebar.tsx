/*
 * The sidebar, laid out like Polar's dashboard navigation: logotype and search in the
 * header, one list of routes, and the account switcher at the foot. Inside Settings it
 * turns into Settings' own grouped navigation with a way back, as Polar's does.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { backOutOf, navigate, route, to, type RouteName } from '../router';
import { rightPanel, searchOpen, session, signIn, signOut, togglePanel } from '../state';
import { fxState, isFxNeutral } from '../fx';
import { jobs } from '../local';
import * as api from '../sc/api';
import type { SCPlaylist, SCUser } from '../sc/types';
import { player } from '../player/player';
import { avatar, playlistArt } from '../util';
import { openMenu, type MenuItem } from '../actions';
import { presence } from '../presence';
import { useAsync } from '../hooks';
import { dragWindow, native } from '../native';
import { SETTINGS_GROUPS } from '../views/Settings';
import { Artwork } from './common';
import { Icon, NavIcon } from './Icon';
import { Avatar, Button, cn, IconButton, Separator } from './orbit';
import { confirmAsk } from './Instrumental';

const NAV: { name: RouteName; label: string; icon: string; activeIcon?: string; auth?: boolean }[] = [
    { name: 'home', label: 'Home', icon: 'home' },
    { name: 'feed', label: 'Feed', icon: 'feed', auth: true },
    { name: 'library', label: 'Library', icon: 'library', auth: true },
    { name: 'likes', label: 'Likes', icon: 'likes', activeIcon: 'likesActive', auth: true },
    { name: 'history', label: 'History', icon: 'history', auth: true },
    { name: 'local', label: 'Local files', icon: 'local' },
];

/** Narrow windows fold the sidebar down to its icons. */
const COMPACT = 'max-[1100px]:hidden';

function NavItem({
    label,
    icon,
    art,
    active,
    badge,
    note,
    tip,
    onClick,
    class: cls,
}: {
    label: string;
    icon?: string;
    art?: ComponentChildren;
    active?: boolean;
    badge?: boolean;
    note?: string;
    tip?: string;
    onClick: () => void;
    class?: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            aria-label={label}
            aria-current={active ? 'page' : undefined}
            data-tip={tip ?? label}
            data-tip-compact=""
            class={cn(
                'relative flex h-8 w-full shrink-0 cursor-pointer flex-row items-center rounded-lg px-2.5 text-left transition-colors max-[1100px]:justify-center max-[1100px]:px-0',
                active
                    ? 'bg-gray-100 text-black dark:bg-polar-900 dark:text-white'
                    : 'text-gray-500 hover:text-black dark:text-polar-400 dark:hover:text-white',
                cls,
            )}
        >
            {art ?? (
                <span class="flex text-[14px]">
                    <NavIcon name={icon ?? 'home'} />
                </span>
            )}
            <span class={cn('ml-3 min-w-0 flex-1 truncate text-sm', COMPACT)}>{label}</span>
            {note && (
                <span class={cn('ml-2 shrink-0 text-xs text-gray-400 tabular-nums dark:text-polar-500', COMPACT)}>
                    {note}
                </span>
            )}
            {badge && (
                <span class="ml-2 size-1.5 shrink-0 rounded-full bg-blue-500 max-[1100px]:absolute max-[1100px]:top-1 max-[1100px]:right-2 max-[1100px]:ml-0" />
            )}
        </button>
    );
}

function Playlists() {
    const [items, setItems] = useState<SCPlaylist[]>([]);
    const loggedIn = session.value.loggedIn;
    useEffect(() => {
        if (!loggedIn) return setItems([]);
        api.library()
            .then((page) =>
                setItems(
                    page.collection
                        .map((x) => x.playlist ?? x.system_playlist)
                        .filter((p): p is SCPlaylist => !!p)
                        .slice(0, 40),
                ),
            )
            .catch(() => {});
    }, [loggedIn]);
    if (!items.length) return <div class="flex-1" />;
    const currentId = route.value.name === 'playlist' ? route.value.params?.id : null;
    const playingContext = player.playing.value ? player.context.value?.label : null;
    return (
        <div class={cn('flex min-h-0 flex-1 flex-col', COMPACT)}>
            <div class="px-[18px] pt-7 pb-2 text-xs text-gray-400 dark:text-polar-500">Playlists</div>
            <div class="no-scrollbar flex min-h-0 flex-1 flex-col gap-y-1 overflow-y-auto px-2 pb-2">
                {items.map((p) => {
                    const id = p.kind === 'system-playlist' ? (p.urn ?? String(p.id)) : String(p.id);
                    return (
                        <NavItem
                            key={id}
                            label={p.title}
                            art={<Artwork src={playlistArt(p, 't67x67')} class="size-5 rounded-md" />}
                            active={currentId === id}
                            badge={playingContext === p.title}
                            onClick={() => to.playlist(id)}
                        />
                    );
                })}
            </div>
        </div>
    );
}

/** Like Polar's documentation link at the foot: a quiet row, here showing Discord's state. */
function PresenceLink() {
    const p = presence.value;
    const label =
        p.state === 'connected'
            ? (p.user?.username ?? 'Discord')
            : { connecting: 'Connecting to Discord', disconnected: 'Discord offline', disabled: 'Discord status off' }[
                  p.state
              ];
    const dot = {
        connected: 'bg-emerald-500',
        connecting: 'bg-yellow-500',
        disconnected: 'bg-red-500',
        disabled: 'bg-gray-300 dark:bg-polar-600',
    }[p.state];
    return (
        <button
            type="button"
            class="flex h-8 w-full cursor-pointer flex-row items-center rounded-lg px-2.5 text-sm text-gray-500 transition-colors hover:text-black max-[1100px]:justify-center max-[1100px]:px-0 dark:text-polar-400 dark:hover:text-white"
            data-tip={p.state === 'connected' ? 'Discord Rich Presence is live' : (p.lastError ?? label)}
            onClick={() => navigate({ name: 'settings', params: { section: 'discord' } })}
        >
            <span class="relative flex text-[14px]">
                <Icon name="discord" />
                <span
                    class={cn(
                        'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-gray-100 dark:ring-polar-950',
                        dot,
                    )}
                />
            </span>
            <span class={cn('ml-3 min-w-0 flex-1 truncate text-left', COMPACT)}>{label}</span>
        </button>
    );
}

function AccountButton({ me }: { me: SCUser }) {
    const accounts = useAsync(
        () => native.invoke<{ accounts: { id: string; name: string }[]; currentAccountId: string }>('accounts:get'),
        [me.id],
    );
    const list = accounts.data;
    const items: MenuItem[] = [
        ...(list?.accounts ?? []).map((a) => ({
            label: a.name,
            icon: 'user',
            checked: a.id === list!.currentAccountId,
            run: () => a.id !== list!.currentAccountId && native.send('accounts:switch', a.id),
        })),
        { label: 'Add another account', icon: 'userPlus', run: () => native.send('accounts:add') },
        { label: 'Your profile', icon: 'user', run: () => to.user(me.id), separator: true },
        {
            label: 'Open soundcloud.com',
            icon: 'external',
            run: () => native.invoke('app:open-external', me.permalink_url),
        },
        { label: 'Settings', icon: 'settings', run: () => navigate({ name: 'settings' }) },
        {
            label: 'Sign out',
            icon: 'logout',
            separator: true,
            danger: true,
            run: async () => {
                const ok = await confirmAsk({
                    title: 'Sign out?',
                    body: `You’ll be signed out of ${me.username} on this PC. Local files stay.`,
                    action: 'Sign out',
                    danger: true,
                });
                if (ok) signOut();
            },
        },
    ];
    return (
        <button
            type="button"
            class="flex h-9 w-full cursor-pointer items-center gap-3 overflow-hidden rounded-lg px-2 text-left text-sm text-black transition-colors hover:bg-gray-100 max-[1100px]:justify-center dark:text-white dark:hover:bg-polar-900"
            onClick={(e) => openMenu(e as unknown as MouseEvent, items, { side: 'top', width: 'anchor' })}
            data-tip={me.username}
            data-tip-compact=""
        >
            <Avatar name={me.username} src={avatar(me, 't67x67')} class="size-6" />
            <span class={cn('min-w-0 flex-1 truncate', COMPACT)}>{me.username}</span>
            <span class={cn('flex text-gray-500 dark:text-polar-500 [&_svg]:size-4', COMPACT)}>
                <Icon name="down" />
            </span>
        </button>
    );
}

function Account() {
    const s = session.value;
    if (!s.ready) return <div class="h-9" />;
    if (!s.loggedIn || !s.me) {
        return (
            <Button
                size="sm"
                class="ml-1.5 w-fit max-[1100px]:ml-0 max-[1100px]:size-8 max-[1100px]:self-center max-[1100px]:px-0"
                onClick={() => signIn()}
            >
                <Icon name="login" class="hidden max-[1100px]:block" />
                <span class={COMPACT}>Sign in</span>
            </Button>
        );
    }
    return <AccountButton me={s.me} />;
}

function MainNav() {
    const loggedIn = session.value.loggedIn;
    const current = route.value.name;
    const fx = fxState.value;
    const fxLive = !isFxNeutral(fx);
    const busy = jobs.value.some((j) => j.stage !== 'ready' && j.stage !== 'error');
    const fxNote = !fxLive ? undefined : Math.abs(fx.speed - 1) > 0.001 ? `${fx.speed.toFixed(2)}×` : 'On';
    return (
        <>
            <nav class="flex flex-col gap-y-1 px-2 pt-2">
                <NavItem
                    label="Search"
                    tip="Search (Ctrl K)"
                    icon="search"
                    class="hidden max-[1100px]:flex"
                    onClick={() => (searchOpen.value = true)}
                />
                {NAV.map((n) => (
                    <NavItem
                        key={n.name}
                        label={n.label}
                        tip={n.name === 'local' && busy ? 'Local files · making an instrumental' : n.label}
                        icon={current === n.name && n.activeIcon ? n.activeIcon : n.icon}
                        active={current === n.name}
                        badge={n.name === 'local' && busy}
                        onClick={() => (n.auth && !loggedIn ? signIn() : navigate({ name: n.name }))}
                    />
                ))}
                <NavItem
                    label="Effects"
                    tip="Effects (Ctrl E)"
                    icon="effects"
                    active={rightPanel.value === 'effects'}
                    note={fxNote}
                    badge={fxLive && rightPanel.value !== 'effects'}
                    onClick={() => togglePanel('effects')}
                />
                <NavItem
                    label="Settings"
                    tip="Settings (F1)"
                    icon="settings"
                    active={current === 'settings'}
                    onClick={() => navigate({ name: 'settings' })}
                />
            </nav>
            <Playlists />
        </>
    );
}

function SettingsNav() {
    const section = route.value.params?.section ?? 'general';
    return (
        <nav class="flex flex-1 flex-col gap-y-5 overflow-y-auto px-2 pt-2">
            <button
                type="button"
                class="flex h-8 cursor-pointer items-center gap-x-3 rounded-lg px-2.5 text-sm text-gray-500 transition-colors hover:text-black max-[1100px]:justify-center dark:text-polar-400 dark:hover:text-white"
                data-tip="Back"
                data-tip-compact=""
                onClick={() => backOutOf('settings')}
            >
                <span class="flex text-[14px]">
                    <NavIcon name="back" />
                </span>
                <span class={COMPACT}>Settings</span>
            </button>
            {SETTINGS_GROUPS.map((g) => (
                <div key={g.title} class="flex flex-col gap-y-1">
                    <div class={cn('px-2.5 pb-1 text-xs text-gray-400 dark:text-polar-500', COMPACT)}>{g.title}</div>
                    {g.items.map((it) => (
                        <NavItem
                            key={it.id}
                            label={it.title}
                            icon={it.icon}
                            active={section === it.id}
                            onClick={() => navigate({ name: 'settings', params: { section: it.id } })}
                        />
                    ))}
                </div>
            ))}
        </nav>
    );
}

export function Sidebar() {
    const inSettings = route.value.name === 'settings';
    return (
        <aside class="relative z-1 flex w-56 shrink-0 flex-col max-[1100px]:w-14">
            <div
                class="flex h-12 shrink-0 items-center justify-between pr-2 pl-4 max-[1100px]:justify-center max-[1100px]:px-0"
                onMouseDown={dragWindow}
            >
                <div class="flex items-center gap-x-2 text-black dark:text-white">
                    <Icon name="logo" class="size-6" />
                    <span class={cn('text-[15px] tracking-[-0.02em] text-black dark:text-polar-50', COMPACT)}>
                        SoundCloud
                    </span>
                </div>
                <div class={cn('flex items-center', COMPACT)}>
                    <IconButton icon="search" label="Search (Ctrl K)" onClick={() => (searchOpen.value = true)} />
                </div>
            </div>
            {inSettings ? <SettingsNav /> : <MainNav />}
            <div class="flex shrink-0 flex-col gap-y-2 p-2">
                <PresenceLink />
                <Separator />
                <Account />
            </div>
        </aside>
    );
}
