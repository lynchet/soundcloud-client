/* Media pieces every page shares, drawn with Polar's tokens. */
import { Fragment, type ComponentChildren } from 'preact';
import { native } from '../native';
import { Icon } from './Icon';
import { cn, EmptyState, IconButton, Spinner } from './orbit';

/** Artwork that fades in once decoded, over a quiet placeholder; a hairline keeps the edge crisp. */
export function Artwork({
    src,
    alt = '',
    class: cls,
    round = false,
    eager = false,
    icon,
}: {
    src: string;
    alt?: string;
    class?: string;
    round?: boolean;
    eager?: boolean;
    icon?: string;
}) {
    return (
        <div
            class={cn(
                'relative shrink-0 overflow-hidden bg-gray-100 dark:bg-polar-800',
                round ? 'rounded-full' : 'rounded-md',
                cls,
            )}
        >
            {src ? (
                <img
                    key={src}
                    src={src}
                    alt={alt}
                    loading={eager ? 'eager' : 'lazy'}
                    decoding="async"
                    draggable={false}
                    class="art-img absolute inset-0 size-full object-cover"
                    onLoad={(e) => (e.currentTarget as HTMLElement).classList.add('loaded')}
                />
            ) : (
                <div class="absolute inset-0 flex items-center justify-center text-gray-400 dark:text-polar-600 [&_svg]:size-[38%]">
                    <Icon name={icon ?? (round ? 'user' : 'wave')} />
                </div>
            )}
            <span class="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-black/5 ring-inset dark:ring-white/5" />
        </div>
    );
}

const PLAY_SIZES = {
    sm: 'size-8 [&_svg]:size-3.5',
    md: 'size-10 [&_svg]:size-4',
    lg: 'size-12 [&_svg]:size-5',
    xl: 'size-14 [&_svg]:size-6',
};

/** Polar's default button as a circle: black on light, white on dark. */
export function PlayButton({
    playing,
    onClick,
    size = 'md',
    label,
    class: cls,
}: {
    playing: boolean;
    onClick: (e: MouseEvent) => void;
    size?: keyof typeof PLAY_SIZES;
    label?: string;
    class?: string;
}) {
    return (
        <button
            type="button"
            class={cn(
                'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full bg-black text-white transition-[opacity,transform] duration-100 hover:opacity-85 active:scale-95 dark:bg-white dark:text-black',
                PLAY_SIZES[size],
                cls,
            )}
            aria-label={label ?? (playing ? 'Pause' : 'Play')}
            onClick={(e) => {
                e.stopPropagation();
                onClick(e as unknown as MouseEvent);
            }}
        >
            <Icon name={playing ? 'pause' : 'play'} filled class={playing ? '' : 'translate-x-px'} />
        </button>
    );
}

export function Clickable({
    onClick,
    children,
    class: cls,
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
            class={cn('cursor-pointer underline-offset-2 hover:underline', cls)}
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

/** Items separated by quiet dots, for the line of facts under a title. */
export function MetaLine({ items, class: cls }: { items: ComponentChildren[]; class?: string }) {
    const shown = items.filter((x) => x !== null && x !== undefined && x !== false && x !== '');
    return (
        <div class={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-gray-500 dark:text-polar-400', cls)}>
            {shown.map((x, i) => (
                <Fragment key={i}>
                    {i > 0 && (
                        <span aria-hidden="true" class="text-gray-300 dark:text-polar-700">
                            ·
                        </span>
                    )}
                    <span class="inline-flex items-center gap-1.5 [&_svg]:size-3.5">{x}</span>
                </Fragment>
            ))}
        </div>
    );
}

/** Header of the queue and effects cards. */
export function PanelHeader({
    title,
    children,
    onClose,
}: {
    title: ComponentChildren;
    children?: ComponentChildren;
    onClose: () => void;
}) {
    return (
        <div class="flex items-center justify-between gap-x-3">
            <h2 class="text-xl font-normal text-black dark:text-white">{title}</h2>
            <div class="flex items-center gap-x-2">
                {children}
                <IconButton icon="x" label="Close" onClick={onClose} />
            </div>
        </div>
    );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
    const status = (error as { status?: number })?.status;
    const blocked = !!(error as { data?: { blocked?: boolean } })?.data?.blocked;
    if (blocked) {
        // SoundCloud's bot check: the challenge opens in its own window; this page reloads once it's passed
        return (
            <EmptyState
                icon="info"
                title="SoundCloud wants a quick check"
                action={{ label: 'Show the check', run: () => native.invoke('auth:verify').catch(() => {}) }}
            >
                It thinks this might be a bot. Finish the check in the window that opened and this page loads again.
            </EmptyState>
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
        <EmptyState icon="alert" title="Couldn’t load this" action={retry && { label: 'Try again', run: retry }}>
            {message}
        </EmptyState>
    );
}

export function PageLoader() {
    return (
        <div class="flex h-72 items-center justify-center text-gray-400 dark:text-polar-500">
            <Spinner />
        </div>
    );
}

export function Skeleton({ class: cls, width }: { class?: string; width?: string }) {
    return (
        <div
            class={cn('animate-pulse rounded-md bg-gray-100 dark:bg-polar-800', cls)}
            style={width ? { width } : undefined}
        />
    );
}

export function SkeletonRows({ count = 8 }: { count?: number }) {
    return (
        <div class="flex flex-col">
            {Array.from({ length: count }, (_, i) => (
                <div key={i} class="flex h-14 items-center gap-x-4 px-2">
                    <Skeleton class="size-10 rounded-md" />
                    <div class="flex flex-1 flex-col gap-y-2">
                        <Skeleton class="h-3" width={`${36 + ((i * 17) % 30)}%`} />
                        <Skeleton class="h-2.5" width={`${18 + ((i * 11) % 18)}%`} />
                    </div>
                </div>
            ))}
        </div>
    );
}

export function SkeletonCards({ count = 6 }: { count?: number }) {
    return (
        <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-x-5 gap-y-8 overflow-hidden">
            {Array.from({ length: count }, (_, i) => (
                <div key={i} class="flex flex-col gap-y-3">
                    <div class="aspect-square w-full animate-pulse rounded-lg bg-gray-100 dark:bg-polar-800" />
                    <div class="flex flex-col gap-y-2">
                        <div class="h-3 w-3/4 animate-pulse rounded-md bg-gray-100 dark:bg-polar-800" />
                        <div class="h-2.5 w-1/2 animate-pulse rounded-md bg-gray-100 dark:bg-polar-800" />
                    </div>
                </div>
            ))}
        </div>
    );
}
