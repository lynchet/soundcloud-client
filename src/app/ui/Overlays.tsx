import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { menu } from '../actions';
import { closePromptOpen, toasts } from '../state';
import { native } from '../native';
import { Icon } from './Icon';
import { JobsDock } from './Instrumental';
import { Button, cn, Modal, Switch } from './orbit';

// ---------------------------------------------------------------- menus

/** Polar's dropdown menu: a popover with tight rows that highlight in the accent. */
export function ContextMenu() {
    const m = menu.value;
    const ref = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

    useLayoutEffect(() => {
        if (!m || !ref.current) {
            setPos(null);
            return;
        }
        const r = ref.current.getBoundingClientRect();
        let x: number;
        let y: number;
        if (m.anchor) {
            const a = m.anchor;
            // line up with the control: its left edge for full-width menus, else its right edge
            x = m.width === 'anchor' ? a.left : a.right - r.width;
            y = m.side === 'top' ? a.top - r.height - 6 : a.bottom + 6;
            if (y + r.height > innerHeight - 8) y = a.top - r.height - 6;
            if (y < 8) y = a.bottom + 6;
        } else {
            x = m.x + r.width > innerWidth - 8 ? m.x - r.width : m.x;
            y = Math.min(m.y, innerHeight - r.height - 8);
        }
        setPos({ x: Math.min(Math.max(8, x), innerWidth - r.width - 8), y: Math.max(8, y) });
    }, [m]);

    useEffect(() => {
        if (!m) return;
        const close = () => {
            menu.value = null;
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                close();
                return;
            }
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
            const at = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
            items[next]?.focus();
        };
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
            class="fixed z-[70] flex max-h-[70vh] min-w-[200px] animate-pop flex-col overflow-y-auto rounded-lg border border-gray-200 bg-popover p-1 text-popover-foreground shadow-lg dark:border-polar-800"
            role="menu"
            style={{
                left: `${pos?.x ?? m.x}px`,
                top: `${pos?.y ?? m.y}px`,
                visibility: pos ? 'visible' : 'hidden',
                width: m.width === 'anchor' && m.anchor ? `${Math.max(200, m.anchor.width)}px` : undefined,
            }}
            onPointerDown={(e) => e.stopPropagation()}
        >
            {m.items.map((item, i) => (
                <div key={i} class="flex flex-col">
                    {item.separator && i > 0 && <div class="-mx-1 my-1 h-px bg-gray-100 dark:bg-polar-800" />}
                    <button
                        type="button"
                        role="menuitem"
                        class={cn(
                            'relative flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm outline-none transition-colors select-none [&_svg]:size-4 [&_svg]:shrink-0',
                            item.danger
                                ? 'text-red-500 hover:bg-red-500 hover:text-white focus:bg-red-500 focus:text-white'
                                : 'hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground',
                        )}
                        onClick={() => {
                            menu.value = null;
                            item.run();
                        }}
                    >
                        {item.icon && <Icon name={item.icon} />}
                        <span class="min-w-0 flex-1 truncate">{item.label}</span>
                        {item.checked && <Icon name="check" />}
                    </button>
                </div>
            ))}
        </div>
    );
}

// ---------------------------------------------------------------- toasts

const TOAST_ICON = {
    info: { icon: 'info', class: 'text-gray-500 dark:text-polar-400' },
    success: { icon: 'check', class: 'text-emerald-500' },
    error: { icon: 'alert', class: 'text-red-500' },
};

/** Polar's toasts, bottom right above the player; instrumental jobs stack with them. */
export function Toasts() {
    return (
        <div
            class="pointer-events-none fixed right-4 bottom-[84px] z-[60] flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-y-2"
            aria-live="polite"
        >
            <JobsDock />
            {toasts.value.map((t) => (
                <div
                    key={t.id}
                    class="pointer-events-auto flex animate-rise items-center gap-x-3 rounded-xl border border-gray-200 bg-white py-3 pr-3 pl-4 shadow-lg dark:border-polar-800 dark:bg-polar-900"
                >
                    <Icon name={TOAST_ICON[t.kind].icon} class={cn('size-4 shrink-0', TOAST_ICON[t.kind].class)} />
                    <span class="min-w-0 flex-1 py-1 text-sm text-black dark:text-white">{t.message}</span>
                    {t.action && (
                        <button
                            type="button"
                            class="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-gray-100 px-3 text-xs font-medium tracking-[0.01em] text-black transition-colors hover:bg-gray-200 dark:bg-polar-800 dark:text-white dark:hover:bg-polar-700"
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

// ---------------------------------------------------------------- tooltips

/**
 * Polar's tooltip for anything with a data-tip: shown after a short hover, above the
 * control. Rows that already show their label only get one when the sidebar is folded.
 */
export function Tooltip() {
    const [tip, setTip] = useState<{ text: string; x: number; y: number; below: boolean; side: boolean } | null>(null);
    const ref = useRef<HTMLDivElement>(null);
    const [shift, setShift] = useState(0);

    useEffect(() => {
        let timer = 0;
        let current: HTMLElement | null = null;
        const compact = matchMedia('(max-width: 1100px)');
        const hide = () => {
            clearTimeout(timer);
            current = null;
            setTip(null);
        };
        const over = (e: PointerEvent) => {
            const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-tip]') ?? null;
            if (el === current) return;
            hide();
            if (!el || (el.hasAttribute('data-tip-compact') && !compact.matches)) return;
            current = el;
            timer = window.setTimeout(() => {
                if (current !== el || !el.isConnected) return;
                const r = el.getBoundingClientRect();
                const below = r.top < 48;
                const side = el.hasAttribute('data-tip-compact');
                setTip({
                    text: el.dataset.tip ?? '',
                    x: side ? r.right + 8 : r.left + r.width / 2,
                    y: side ? r.top + r.height / 2 : below ? r.bottom + 6 : r.top - 6,
                    below: side ? false : below,
                    side,
                });
            }, 450);
        };
        document.addEventListener('pointerover', over);
        document.addEventListener('pointerdown', hide, true);
        document.addEventListener('wheel', hide, { passive: true });
        window.addEventListener('blur', hide);
        return () => {
            document.removeEventListener('pointerover', over);
            document.removeEventListener('pointerdown', hide, true);
            document.removeEventListener('wheel', hide);
            window.removeEventListener('blur', hide);
            clearTimeout(timer);
        };
    }, []);

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || !tip) {
            setShift(0);
            return;
        }
        const r = el.getBoundingClientRect();
        setShift(r.right > innerWidth - 8 ? innerWidth - 8 - r.right : r.left < 8 ? 8 - r.left : 0);
    }, [tip]);

    if (!tip?.text) return null;
    const side = tip.side;
    return (
        <div
            ref={ref}
            role="tooltip"
            class="pointer-events-none fixed z-[80] animate-appear rounded-md border border-gray-200 bg-popover px-2.5 py-1 text-xs whitespace-nowrap text-popover-foreground shadow-md dark:border-polar-800"
            style={{
                left: `${tip.x + shift}px`,
                top: `${tip.y}px`,
                transform: side ? 'translateY(-50%)' : `translate(-50%, ${tip.below ? '0' : '-100%'})`,
            }}
        >
            {tip.text}
        </div>
    );
}

// ---------------------------------------------------------------- close prompt

export function ClosePrompt() {
    const [remember, setRemember] = useState(true);
    if (!closePromptOpen.value) return null;
    const choose = (action: 'tray' | 'quit' | null) => {
        closePromptOpen.value = false;
        if (action) native.invoke('app:close-choice', { action, remember });
    };
    const Choice = ({
        icon,
        title,
        body,
        action,
    }: {
        icon: string;
        title: string;
        body: string;
        action: 'tray' | 'quit';
    }) => (
        <button
            type="button"
            class="group flex w-full cursor-pointer items-center gap-x-4 px-5 py-4 text-left transition-colors hover:bg-gray-50 dark:hover:bg-polar-800"
            onClick={() => choose(action)}
        >
            <span class="flex size-10 shrink-0 items-center justify-center rounded-full bg-gray-100 text-black dark:bg-polar-800 dark:text-white [&_svg]:size-4">
                <Icon name={icon} />
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-y-0.5">
                <span class="text-sm text-black dark:text-white">{title}</span>
                <span class="text-sm text-gray-500 dark:text-polar-400">{body}</span>
            </span>
            <Icon
                name="right"
                class="size-4 text-gray-400 transition-transform group-hover:translate-x-0.5 dark:text-polar-500"
            />
        </button>
    );
    return (
        <Modal title="Close SoundCloud Client" onClose={() => choose(null)}>
            <div class="flex flex-col gap-y-6 p-6">
                <p class="text-sm text-gray-500 dark:text-polar-400">
                    Keep it in the tray so music and your Discord status keep going, or quit completely.
                </p>
                <div class="flex flex-col divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 dark:divide-polar-800 dark:border-polar-800">
                    <Choice
                        icon="panel"
                        title="Keep running in the tray"
                        body="Music keeps playing. Click the tray icon to come back."
                        action="tray"
                    />
                    <Choice icon="logout" title="Quit" body="Stops playback and closes the app." action="quit" />
                </div>
                <div class="flex items-center justify-between gap-x-4">
                    <label class="flex cursor-pointer items-center gap-x-3 text-sm text-black dark:text-white">
                        <Switch checked={remember} onChange={setRemember} label="Don’t ask again" />
                        Don’t ask again
                    </label>
                    <Button variant="ghost" onClick={() => choose(null)}>
                        Cancel
                    </Button>
                </div>
            </div>
        </Modal>
    );
}
