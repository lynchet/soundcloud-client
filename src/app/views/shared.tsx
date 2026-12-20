import type { ComponentChildren } from 'preact';
import { Artwork } from '../ui/common';
import { cn } from '../ui/orbit';

/**
 * Detail-page header in polar.sh's manner: the artwork, then a two-tone headline (the title
 * in white, who made it in grey, both at the same light weight), the facts, the actions.
 */
export function Hero({
    art,
    round = false,
    kind,
    title,
    subtitle,
    meta,
    actions,
    banner,
}: {
    art: string;
    round?: boolean;
    kind?: ComponentChildren;
    title: string;
    subtitle?: ComponentChildren;
    meta?: ComponentChildren;
    actions?: ComponentChildren;
    banner?: string;
}) {
    const long = title.length > 48;
    return (
        <header class="flex flex-col gap-y-8">
            {banner && (
                <div class="relative h-40 w-full overflow-hidden rounded-xl bg-gray-100 dark:bg-polar-800">
                    <img
                        src={banner}
                        alt=""
                        draggable={false}
                        class="art-img absolute inset-0 size-full object-cover"
                        onLoad={(e) => (e.currentTarget as HTMLElement).classList.add('loaded')}
                    />
                </div>
            )}
            <div class="flex flex-row items-end gap-x-8">
                <Artwork
                    src={art}
                    round={round}
                    eager
                    class={cn(
                        'size-40',
                        !round && 'rounded-lg',
                        banner && '-mt-20 ring-4 ring-white dark:ring-polar-900',
                    )}
                />
                <div class="flex min-w-0 flex-1 flex-col gap-y-4 pb-1">
                    {kind && <div class="flex items-center gap-2">{kind}</div>}
                    <div class="flex min-w-0 flex-col">
                        <h1
                            class={cn(
                                'line-clamp-2 leading-[1.25] font-normal tracking-normal break-words text-black dark:text-white',
                                long ? 'text-2xl' : 'text-[30px]',
                            )}
                            title={title}
                        >
                            {title}
                        </h1>
                        {subtitle && (
                            <div
                                class={cn(
                                    'truncate leading-[1.25] font-normal tracking-normal text-gray-400 dark:text-polar-400',
                                    long ? 'text-2xl' : 'text-[30px]',
                                )}
                            >
                                {subtitle}
                            </div>
                        )}
                    </div>
                    {meta}
                </div>
            </div>
            {actions && <div class="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
    );
}

/** Plain description text with clickable links (no HTML from the API). */
export function RichText({
    text,
    onLink,
    class: cls,
}: {
    text: string;
    onLink: (url: string) => void;
    class?: string;
}) {
    const parts = text.split(/(https?:\/\/[^\s]+)/g);
    return (
        <div
            class={cn(
                'text-sm leading-relaxed break-words whitespace-pre-line text-gray-600 select-text dark:text-polar-400',
                cls,
            )}
        >
            {parts.map((part, i) =>
                /^https?:\/\//.test(part) ? (
                    <a
                        key={i}
                        class="cursor-pointer text-blue-500 hover:text-blue-400 hover:underline"
                        onClick={() => onLink(part)}
                    >
                        {part.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60)}
                    </a>
                ) : (
                    <span key={i}>{part}</span>
                ),
            )}
        </div>
    );
}
