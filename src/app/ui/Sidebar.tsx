import { useEffect, useState } from 'preact/hooks';
import { navigate, route, to, type RouteName } from '../router';
import { rightPanel, session, signIn, togglePanel } from '../state';
import { fxState, isFxNeutral } from '../fx';
import { jobs } from '../local';
import * as api from '../sc/api';
import type { SCPlaylist } from '../sc/types';
import { player } from '../player/player';
import { playlistArt } from '../util';
import { Artwork } from './common';
import { Icon } from './Icon';

const NAV: { name: RouteName; label: string; icon: string; auth?: boolean }[] = [
    { name: 'home', label: 'Home', icon: 'home' },
    { name: 'feed', label: 'Feed', icon: 'feed', auth: true },
    { name: 'library', label: 'Library', icon: 'library', auth: true },
    { name: 'likes', label: 'Likes', icon: 'heart', auth: true },
    { name: 'history', label: 'History', icon: 'history', auth: true },
    { name: 'local', label: 'Local files', icon: 'folder' },
];

/** Icon button for the rail; the label shows as a tooltip to the right. */
function RailButton(props: { label: string; icon: string; active?: boolean; badge?: boolean; onClick: () => void }) {
    return (
        <button
            type="button"
            class={`rail-btn ${props.active ? 'active' : ''}`}
            data-tip={props.label}
            aria-label={props.label}
            onClick={props.onClick}
        >
            <Icon name={props.icon} />
            {props.badge && <span class="rail-badge" />}
        </button>
    );
}

function YourPlaylists() {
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
                        .slice(0, 30),
                ),
            )
            .catch(() => {});
    }, [loggedIn]);
    if (!items.length) return null;
    const currentId = route.value.name === 'playlist' ? route.value.params?.id : null;
    const playingContext = player.playing.value ? player.context.value?.label : null;
    return (
        <div class="rail-playlists">
            {items.map((p) => {
                const id = p.kind === 'system-playlist' ? (p.urn ?? String(p.id)) : String(p.id);
                const playing = playingContext === p.title;
                return (
                    <button
                        type="button"
                        key={id}
                        class={`rail-pl ${currentId === id ? 'active' : ''} ${playing ? 'playing' : ''}`}
                        onClick={() => to.playlist(id)}
                        title={p.title}
                        aria-label={p.title}
                    >
                        <Artwork src={playlistArt(p, 't67x67')} />
                    </button>
                );
            })}
        </div>
    );
}

export function Sidebar() {
    const loggedIn = session.value.loggedIn;
    const current = route.value.name;
    const fx = fxState.value;
    const fxLive = !isFxNeutral(fx);
    const busy = jobs.value.some((j) => j.stage !== 'ready' && j.stage !== 'error');
    const fxLabel = !fxLive
        ? 'Effects'
        : Math.abs(fx.speed - 1) > 0.001
          ? `Effects · ${fx.speed.toFixed(2)}×`
          : 'Effects · on';
    return (
        <aside class="sidebar">
            <nav class="rail-nav">
                {NAV.map((n) => (
                    <RailButton
                        key={n.name}
                        label={n.name === 'local' && busy ? 'Local files · making an instrumental' : n.label}
                        icon={current === n.name && n.icon === 'heart' ? 'heartFill' : n.icon}
                        active={current === n.name}
                        badge={n.name === 'local' && busy}
                        onClick={() => (n.auth && !loggedIn ? signIn() : navigate({ name: n.name }))}
                    />
                ))}
                <RailButton
                    label={`${fxLabel} (Ctrl+E)`}
                    icon="fx"
                    active={rightPanel.value === 'effects'}
                    badge={fxLive}
                    onClick={() => togglePanel('effects')}
                />
            </nav>
            <div class="rail-divider" />
            <YourPlaylists />
            <div class="rail-foot">
                <RailButton
                    label="Settings (F1)"
                    icon="settings"
                    active={current === 'settings'}
                    onClick={() => navigate({ name: 'settings' })}
                />
            </div>
        </aside>
    );
}
