import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { menu } from '../actions';
import { closePromptOpen, toasts } from '../state';
import { native } from '../native';
import { Icon } from './Icon';

export function ContextMenu() {
    const m = menu.value;
    const ref = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

    useLayoutEffect(() => {
        if (!m || !ref.current) return setPos(null);
        const r = ref.current.getBoundingClientRect();
        // keep the menu on screen; the "…" buttons anchor by their right edge
        const x = Math.min(Math.max(8, m.x - (m.x > innerWidth / 2 ? r.width : 0)), innerWidth - r.width - 8);
        const y = Math.min(m.y, innerHeight - r.height - 8);
        setPos({ x, y });
    }, [m]);

    useEffect(() => {
        if (!m) return;
        const close = () => (menu.value = null);
        const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
        window.addEventListener('pointerdown', close);
        window.addEventListener('keydown', onKey);
        window.addEventListener('blur', close);
        document.querySelector('.main-scroll')?.addEventListener('scroll', close, { passive: true });
        return () => {
            window.removeEventListener('pointerdown', close);
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('blur', close);
            document.querySelector('.main-scroll')?.removeEventListener('scroll', close);
        };
    }, [m]);

    if (!m) return null;
    return (
        <div
            ref={ref}
            class="ctx-menu"
            role="menu"
            style={{ left: `${pos?.x ?? m.x}px`, top: `${pos?.y ?? m.y}px`, visibility: pos ? 'visible' : 'hidden' }}
            onPointerDown={(e) => e.stopPropagation()}
        >
            {m.items.map((item, i) => (
                <div key={i}>
                    {item.separator && i > 0 && <div class="ctx-sep" />}
                    <button
                        type="button"
                        role="menuitem"
                        class={item.danger ? 'danger' : ''}
                        onClick={() => {
                            menu.value = null;
                            item.run();
                        }}
                    >
                        {item.icon && <Icon name={item.icon} />}
                        <span>{item.label}</span>
                    </button>
                </div>
            ))}
        </div>
    );
}

export function Toasts() {
    return (
        <div class="toasts" aria-live="polite">
            {toasts.value.map((t) => (
                <div key={t.id} class={`toast ${t.kind}`}>
                    <span class="dot" />
                    <span>{t.message}</span>
                    {t.action && (
                        <button
                            type="button"
                            onClick={() => {
                                toasts.value = toasts.value.filter((x) => x.id !== t.id);
                                t.action!.run();
                            }}
                        >
                            {t.action.label}
                        </button>
                    )}
                </div>
            ))}
        </div>
    );
}

export function ClosePrompt() {
    const [remember, setRemember] = useState(true);
    if (!closePromptOpen.value) return null;
    const choose = (action: 'tray' | 'quit' | null) => {
        closePromptOpen.value = false;
        if (action) native.invoke('app:close-choice', { action, remember });
    };
    return (
        <div class="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && choose(null)}>
            <div class="modal" role="dialog" aria-modal="true">
                <h3>Close SoundCloud Client?</h3>
                <p>Keep it in the tray so music and your Discord status keep going, or quit completely.</p>
                <div class="choices">
                    <button type="button" class="choice" onClick={() => choose('tray')}>
                        <Icon name="panel" />
                        <span>
                            <strong>Keep running in the tray</strong>
                            <small>Music keeps playing. Click the tray icon to come back.</small>
                        </span>
                    </button>
                    <button type="button" class="choice" onClick={() => choose('quit')}>
                        <Icon name="logout" />
                        <span>
                            <strong>Quit</strong>
                            <small>Stops playback and closes the app.</small>
                        </span>
                    </button>
                </div>
                <div class="modal-actions">
                    <label class="remember">
                        <span class="switch">
                            <input
                                type="checkbox"
                                checked={remember}
                                onChange={(e) => setRemember((e.target as HTMLInputElement).checked)}
                            />
                            <span />
                        </span>
                        Don’t ask again
                    </label>
                    <button type="button" class="btn ghost" onClick={() => choose(null)}>
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
}
