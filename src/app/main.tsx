import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import { native } from './native';
import { goBack, goForward, navigate, restoreScroll, route, routeKey, setScroller, type RouteName } from './router';
import {
    closePromptOpen,
    likedTracks,
    loadSession,
    rightPanel,
    searchOpen,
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
import { AudioGraph } from './audio/graph';
import { TopBar } from './ui/TopBar';
import { CommandSearch } from './ui/CommandSearch';
import { Sidebar } from './ui/Sidebar';
import { PlayerBar } from './ui/PlayerBar';
import { Glow, glowSource } from './ui/Glow';
import { Queue } from './ui/Queue';
import { Effects } from './ui/Effects';
import { ClosePrompt, ContextMenu, Toasts, Tooltip } from './ui/Overlays';
import { Home } from './views/Home';
import { Feed, History, Library, Likes } from './views/Collections';
import { Search } from './views/Search';
import { PlaylistPage, TrackPage, UserPage } from './views/Detail';
import { Settings } from './views/Settings';
import { LocalFiles } from './views/Local';
import { ConfirmDialog, ModelQuestion, ReadyPrompt } from './ui/Instrumental';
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

/** The page, on Polar's raised content card. */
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
        <main class="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-transparent dark:bg-polar-900">
            <div class="main-scroll h-full overflow-y-auto" ref={scroller}>
                <div key={key} class="@container animate-appear">
                    <View />
                </div>
            </div>
        </main>
    );
}

/** Queue or Effects, on a second card beside the page (Polar's context view). */
function ContextCard() {
    const panel = rightPanel.value;
    if (panel === 'none') return null;
    return (
        <aside class="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-xl border border-gray-200 bg-white xl:w-[380px] dark:border-transparent dark:bg-polar-900">
            <div class="h-full overflow-y-auto">{panel === 'queue' ? <Queue /> : <Effects />}</div>
        </aside>
    );
}

function App() {
    const s = settings.value;
    useEffect(() => {
        const light = s.theme === 'light';
        document.documentElement.classList.toggle('dark', !light);
        document.documentElement.style.colorScheme = light ? 'light' : 'dark';
    }, [s.theme]);

    if (!session.value.ready && !Object.keys(s).length) return <div class="h-full bg-white dark:bg-polar-950" />;
    return (
        <div class="relative flex h-full flex-col overflow-hidden bg-white dark:bg-polar-950">
            <Glow />
            <div class="relative z-1 flex min-h-0 flex-1 flex-row">
                <Sidebar />
                <div class="flex min-w-0 flex-1 flex-col pr-2">
                    <TopBar />
                    <div class="flex min-h-0 flex-1 flex-row gap-x-2">
                        <Main />
                        <ContextCard />
                    </div>
                </div>
            </div>
            <PlayerBar />
            <ContextMenu />
            <Toasts />
            <Tooltip />
            <CommandSearch />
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
    else if (what === 'search') searchOpen.value = true;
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

/** PP Neue Montreal is used when the PC has it; otherwise Inter stands in, a step lighter. */
async function detectPolarFont(): Promise<void> {
    let found = false;
    const faces: FontFace[] = [];
    document.fonts.forEach((face) => {
        if (face.family.replace(/["']/g, '') === 'PP Neue Montreal') faces.push(face);
    });
    for (const face of faces) {
        await face.load().catch(() => {});
        if (face.status === 'loaded') found = true;
    }
    document.documentElement.classList.toggle('font-fallback', !found);
}

async function boot(): Promise<void> {
    detectPolarFont().catch(() => {});
    settings.value = await native.invoke<Record<string, unknown>>('settings:get-all');
    const vol = Number(setting('volume', 0.8));
    player.setVolume(isFinite(vol) ? vol : 0.8);
    const panel = setting<string>('rightPanel', 'none');
    if (panel === 'queue' || panel === 'effects') setPanel(panel);
    const start = setting<string>('startPage', 'home') as RouteName;
    if (start !== 'home' && VIEWS[start]) route.value = { name: start };
    await Promise.all([loadFx(), loadPresence(), loadSession(), loadLocal()]);
}

// handy from devtools: __app.navigate({ name: 'track', params: { id } }); AudioGraph.offline() renders
// the effect chain on an OfflineAudioContext, to measure it with test signals; glowSource feeds the
// glow from any analyser, to try it without playing through the player
(window as unknown as { __app: unknown }).__app = {
    navigate,
    player,
    togglePanel,
    setPanel,
    route,
    AudioGraph,
    glowSource,
};

render(<App />, document.getElementById('app')!);
boot().catch((e) => {
    console.error('boot failed', e);
    toast('Could not reach SoundCloud. Check your connection.', 'error');
});
