import { useEffect, useState } from 'preact/hooks';
import { canGoBack, canGoForward, goBack, goForward } from '../router';
import { appWindow, dragWindow, native } from '../native';
import { cn, IconButton } from './orbit';

const WIN =
    'flex size-8 cursor-pointer items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-200 hover:text-black dark:text-polar-500 dark:hover:bg-polar-700 dark:hover:text-white';

/** Minimize, maximize and close, drawn as Polar's ghost buttons. */
function WindowControls() {
    const [maximized, setMaximized] = useState(false);
    useEffect(() => native.on('window:state', (s: { maximized: boolean }) => setMaximized(s.maximized)), []);
    return (
        <div class="flex items-center gap-x-1">
            <button type="button" class={WIN} aria-label="Minimize" onClick={appWindow.minimize}>
                <svg
                    viewBox="0 0 12 12"
                    class="size-3"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.2"
                    aria-hidden="true"
                >
                    <path d="M2.5 6h7" />
                </svg>
            </button>
            <button
                type="button"
                class={WIN}
                aria-label={maximized ? 'Restore' : 'Maximize'}
                onClick={appWindow.toggleMaximize}
            >
                <svg
                    viewBox="0 0 12 12"
                    class="size-3"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.2"
                    aria-hidden="true"
                >
                    {maximized ? (
                        <path d="M4.5 4.5v-2h5v5h-2M2.5 4.5h5v5h-5z" />
                    ) : (
                        <rect x="2.5" y="2.5" width="7" height="7" rx="1.5" />
                    )}
                </svg>
            </button>
            <button
                type="button"
                class={cn(WIN, 'hover:bg-red-500 hover:text-white dark:hover:bg-red-600 dark:hover:text-white')}
                aria-label="Close"
                onClick={appWindow.close}
            >
                <svg
                    viewBox="0 0 12 12"
                    class="size-3"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.2"
                    aria-hidden="true"
                >
                    <path d="M3 3l6 6M9 3l-6 6" />
                </svg>
            </button>
        </div>
    );
}

/** The strip above the content: history arrows, the window's handle, and its controls. */
export function TopBar() {
    return (
        <header class="flex h-12 shrink-0 items-center gap-x-1 pr-1" onMouseDown={dragWindow}>
            <IconButton icon="left" label="Back (Alt+←)" disabled={!canGoBack.value} onClick={goBack} />
            <IconButton icon="right" label="Forward (Alt+→)" disabled={!canGoForward.value} onClick={goForward} />
            <div class="h-full flex-1" />
            <WindowControls />
        </header>
    );
}
