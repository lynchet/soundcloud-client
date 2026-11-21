import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import { native } from '../native';
import { Icon } from './Icon';

/** Image that fades in once decoded, over a soft placeholder. */
export function Artwork({
    src,
    alt = '',
    class: cls = '',
    round = false,
    eager = false,
}: {
    src: string;
    alt?: string;
    class?: string;
    round?: boolean;
    eager?: boolean;
}) {
    const [loaded, setLoaded] = useState(false);
    return (
        <div class={`art ${round ? 'round' : ''} ${cls}`}>
            {src ? (
                <img
                    src={src}
                    alt={alt}
                    loading={eager ? 'eager' : 'lazy'}
                    decoding="async"
                    draggable={false}
                    class={loaded ? 'loaded' : ''}
                    onLoad={() => setLoaded(true)}
                />
            ) : (
                <div class="art-empty">
                    <Icon name={round ? 'user' : 'wave'} />
                </div>
            )}
        </div>
    );
}

export function IconButton({
    icon,
    label,
    onClick,
    active = false,
    size = 'md',
    class: cls = '',
    disabled = false,
}: {
    icon: string;
    label: string;
    onClick?: (e: MouseEvent) => void;
    active?: boolean;
    size?: 'sm' | 'md' | 'lg';
    class?: string;
    disabled?: boolean;
}) {
    return (
        <button
            type="button"
            class={`icon-btn ${size} ${active ? 'active' : ''} ${cls}`}
            title={label}
            aria-label={label}
            aria-pressed={active}
            disabled={disabled}
            onClick={(e) => {
                e.stopPropagation();
                onClick?.(e as unknown as MouseEvent);
            }}
        >
            <Icon name={icon} />
        </button>
    );
}

export function PlayButton({
    playing,
    onClick,
    size = 'md',
    label,
}: {
    playing: boolean;
    onClick: (e: MouseEvent) => void;
    size?: 'sm' | 'md' | 'lg' | 'xl';
    label?: string;
}) {
    return (
        <button
            type="button"
            class={`play-btn ${size}`}
            title={label ?? (playing ? 'Pause' : 'Play')}
            aria-label={label ?? (playing ? 'Pause' : 'Play')}
            onClick={(e) => {
                e.stopPropagation();
                onClick(e as unknown as MouseEvent);
            }}
        >
            <Icon name={playing ? 'pause' : 'play'} />
        </button>
    );
}

export function Pill({
    children,
    active,
    onClick,
    icon,
}: {
    children: ComponentChildren;
    active?: boolean;
    onClick?: () => void;
    icon?: string;
}) {
    return (
        <button type="button" class={`pill ${active ? 'active' : ''}`} onClick={onClick}>
            {icon && <Icon name={icon} />}
            {children}
        </button>
    );
}

export function Tabs<T extends string>({
    value,
    options,
    onChange,
}: {
    value: T;
    options: [T, string][];
    onChange: (v: T) => void;
}) {
    return (
        <div class="tabs" role="tablist">
            {options.map(([v, label]) => (
                <button
                    key={v}
                    type="button"
                    role="tab"
                    aria-selected={v === value}
                    class={v === value ? 'active' : ''}
                    onClick={() => onChange(v)}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}

export function Empty({
    icon = 'wave',
    title,
    children,
    action,
}: {
    icon?: string;
    title: string;
    children?: ComponentChildren;
    action?: { label: string; run: () => void };
}) {
    return (
        <div class="empty">
            <div class="empty-icon">
                <Icon name={icon} />
            </div>
            <h3>{title}</h3>
            {children && <p>{children}</p>}
            {action && (
                <button type="button" class="btn primary" onClick={action.run}>
                    {action.label}
                </button>
            )}
        </div>
    );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
    const status = (error as { status?: number })?.status;
    const blocked = !!(error as { data?: { blocked?: boolean } })?.data?.blocked;
    if (blocked) {
        // SoundCloud's bot check: the challenge opens in its own window; this page reloads once it's passed
        return (
            <Empty
                icon="info"
                title="SoundCloud wants a quick check"
                action={{ label: 'Show the check', run: () => native.invoke('auth:verify').catch(() => {}) }}
            >
                It thinks this might be a bot. Finish the check in the window that opened and this page loads again.
            </Empty>
        );
    }
    const message =
        status === 404
            ? 'This page doesn’t exist anymore.'
            : status === 401
              ? 'Your SoundCloud session expired. Sign in again.'
              : status === 0
                ? navigator.onLine
                    ? 'Couldn’t reach SoundCloud. Try again in a moment.'
                    : 'You seem to be offline.'
                : 'SoundCloud didn’t answer. Try again in a moment.';
    return (
        <Empty icon="info" title="Couldn’t load this" action={retry && { label: 'Try again', run: retry }}>
            {message}
        </Empty>
    );
}

export function Spinner() {
    return <div class="spinner" aria-label="Loading" />;
}

export function SkeletonRows({ count = 8 }: { count?: number }) {
    return (
        <div class="skeleton-rows">
            {Array.from({ length: count }, (_, i) => (
                <div key={i} class="skeleton-row" style={{ animationDelay: `${i * 40}ms` }}>
                    <div class="sk sk-art" />
                    <div class="sk-lines">
                        <div class="sk sk-line" style={{ width: `${40 + ((i * 17) % 35)}%` }} />
                        <div class="sk sk-line short" style={{ width: `${20 + ((i * 11) % 20)}%` }} />
                    </div>
                </div>
            ))}
        </div>
    );
}

export function SkeletonCards({ count = 6 }: { count?: number }) {
    return (
        <div class="card-row">
            {Array.from({ length: count }, (_, i) => (
                <div key={i} class="card skeleton-card" style={{ animationDelay: `${i * 50}ms` }}>
                    <div class="sk sk-cover" />
                    <div class="sk sk-line" />
                    <div class="sk sk-line short" />
                </div>
            ))}
        </div>
    );
}

export function Section({
    title,
    action,
    children,
}: {
    title?: ComponentChildren;
    action?: { label: string; run: () => void };
    children: ComponentChildren;
}) {
    return (
        <section class="section">
            {(title || action) && (
                <header class="section-head">
                    {title && <h2>{title}</h2>}
                    {action && (
                        <button type="button" class="link-btn" onClick={action.run}>
                            {action.label}
                        </button>
                    )}
                </header>
            )}
            {children}
        </section>
    );
}

export function Clickable({
    onClick,
    children,
    class: cls = '',
    title,
}: {
    onClick: () => void;
    children: ComponentChildren;
    class?: string;
    title?: string;
}) {
    return (
        <span
            role="link"
            tabIndex={0}
            class={`clickable ${cls}`}
            onClick={(e) => {
                e.stopPropagation();
                onClick();
            }}
            onKeyDown={(e) => e.key === 'Enter' && onClick()}
            title={title}
        >
            {children}
        </span>
    );
}
