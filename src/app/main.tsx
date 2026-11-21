import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import './styles.css';
import { native } from './native';
import { goBack, goForward, navigate, restoreScroll, route, routeKey, setScroller, type RouteName } from './router';
import {
    closePromptOpen,
    likedTracks,
    loadSession,
    rightPanel,
    searchFocus,
    session,
    setPanel,
    setting,
    settings,
    toast,
    togglePanel,
    runAfterCheck,
} from './state';
import { loadFx } from './fx';
import { dataEpoch } from './hooks';
import { loadPresence } from './presence';
import { player } from './player/player';
import { Titlebar } from './ui/Titlebar';
import { Sidebar } from './ui/Sidebar';
import { PlayerBar } from './ui/PlayerBar';
import { Glow } from './ui/Glow';
import { Queue } from './ui/Queue';
import { Effects } from './ui/Effects';
import { ClosePrompt, ContextMenu, Toasts } from './ui/Overlays';
import { Home } from './views/Home';
import { Feed, History, Library, Likes } from './views/Collections';
import { Search } from './views/Search';
import { PlaylistPage, TrackPage, UserPage } from './views/Detail';
import { Settings } from './views/Settings';
import { LocalFiles } from './views/Local';
import { ConfirmDialog, JobsDock, ModelQuestion, ReadyPrompt } from './ui/Instrumental';
import { loadLocal } from './local';

const VIEWS: Record<RouteName, () => preact.JSX.Element> = {
    home: Home,
    feed: Feed,
    library: Library,
    likes: Likes,
    history: History,
    local: LocalFiles,
    search: Search,
    track: TrackPage,
    playlist: PlaylistPage,
    user: UserPage,
    settings: Settings,
};

function Main() {
    const scroller = useRef<HTMLDivElement>(null);
    const key = routeKey.value;
    const View = VIEWS[route.value.name] ?? Home;

    useEffect(() => {
        setScroller(scroller.current);
        return () => setScroller(null);
    }, []);

    // new pages start at the top; back/forward restore where you were
    useLayoutEffect(() => {
        scroller.current?.scrollTo({ top: restoreScroll.value });
    }, [key]);

    return (
        <main class="main">
            <div class="main-scroll" ref={scroller}>
                <div class="view" key={key}>
                    <View />
                </div>
            </div>
        </main>
    );
}

function RightPanel() {
    const panel = rightPanel.value;
    return (
        <aside class="right-panel">{panel === 'queue' ? <Queue /> : panel === 'effects' ? <Effects /> : null}</aside>
    );
}

function App() {
    const s = settings.value;
    const panel = rightPanel.value;
    useEffect(() => {
        document.documentElement.dataset.theme = s.theme === 'light' ? 'light' : 'dark';
    }, [s.theme]);

    if (!session.value.ready && !Object.keys(s).length) return <div class="boot" />;
    return (
        <div class={`app ${panel !== 'none' ? 'panel-open' : ''}`}>
            <Glow />
            <Titlebar />
            <Sidebar />
            <Main />
            <RightPanel />
            <PlayerBar />
            <JobsDock />
            <ContextMenu />
            <Toasts />
            <ClosePrompt />
            <ModelQuestion />
            <ReadyPrompt />
            <ConfirmDialog />
        </div>
    );
}

// ---------------------------------------------------------------- wiring

function isTyping(e: KeyboardEvent): boolean {
    const el = e.target as HTMLElement;
    return el?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el?.tagName ?? '');
}

window.addEventListener('keydown', (e) => {
    if (isTyping(e)) return;
    if (e.code === 'Space' && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        player.toggle();
    } else if (e.shiftKey && e.key === 'ArrowLeft') {
        player.seek(player.position.value - 5000);
    } else if (e.shiftKey && e.key === 'ArrowRight') {
        player.seek(player.position.value + 5000);
    } else if (e.key === 'MediaTrackNext') {
        player.next();
    } else if (e.key === 'MediaTrackPrevious') {
        player.prev();
    }
});

// mouse back/forward buttons
window.addEventListener('mouseup', (e) => {
    if (e.button === 3) goBack();
    if (e.button === 4) goForward();
});

native.on('player:command', (command: string) => {
    if (command === 'toggle') player.toggle();
    else if (command === 'next') player.next();
    else if (command === 'prev') player.prev();
    else if (command === 'like') player.likeCurrent();
});

native.on('ui', (what: string) => {
    if (what === 'settings') navigate({ name: 'settings' });
    else if (what === 'effects') togglePanel('effects');
    else if (what === 'queue') togglePanel('queue');
    else if (what === 'search') searchFocus.value++;
    else if (what === 'back') goBack();
    else if (what === 'forward') goForward();
    else if (what === 'close-prompt') closePromptOpen.value = true;
});

native.on('toast', ({ message, kind }: { message: string; kind: 'info' | 'success' | 'error' }) =>
    toast(message, kind),
);
native.on('settings:changed', ({ key, value }: { key: string; value: unknown }) => {
    settings.value = { ...settings.value, [key]: value };
});
native.on('session:changed', ({ expired }: { loggedIn: boolean; expired?: boolean }) => {
    loadSession();
    if (expired)
        toast('Your SoundCloud session expired', 'error', {
            label: 'Sign in',
            run: () => native.invoke('auth:login').then(loadSession),
        });
});
native.on('sc:blocked', () => {
    toast(
        'SoundCloud wants a quick check. Finish it in the window that opened.',
        'error',
        { label: 'Show it', run: () => native.invoke('auth:verify') },
        10000,
    );
});
native.on('sc:verified', () => {
    toast('Thanks, you’re verified', 'success');
    dataEpoch.value++;
    player.retryAfterCheck();
    runAfterCheck();
});
native.on('sc:hardblock', () => {
    toast(
        'SoundCloud is blocking likes and other actions from this connection for now. If you use a VPN, try without it.',
        'error',
        undefined,
        9000,
    );
});

// the like state can change from anywhere (thumbar, menus); keep Discord and the taskbar in sync
effect(() => {
    const track = player.current.value;
    void player.playing.value;
    if (track) void likedTracks.value.has(track.id);
    untracked(() => player.sendState());
});

async function boot(): Promise<void> {
    settings.value = await native.invoke<Record<string, unknown>>('settings:get-all');
    const vol = Number(setting('volume', 0.8));
    player.setVolume(isFinite(vol) ? vol : 0.8);
    const panel = setting<string>('rightPanel', 'none');
    if (panel === 'queue' || panel === 'effects') setPanel(panel);
    const start = setting<string>('startPage', 'home') as RouteName;
    if (start !== 'home' && VIEWS[start]) route.value = { name: start };
    await Promise.all([loadFx(), loadPresence(), loadSession(), loadLocal()]);
}

// handy from devtools: __app.navigate({ name: 'track', params: { id } })
(window as unknown as { __app: unknown }).__app = { navigate, player, togglePanel, setPanel, route };

render(<App />, document.getElementById('app')!);
boot().catch((e) => {
    console.error('boot failed', e);
    toast('Could not reach SoundCloud. Check your connection.', 'error');
});
