import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { artPalette } from '../util';
import { Artwork } from '../ui/common';

/** Detail-page header; its backdrop is tinted from the artwork's own colors. */
export function Hero({
    art,
    round = false,
    kind,
    title,
    children,
    actions,
    banner,
}: {
    art: string;
    round?: boolean;
    kind?: ComponentChildren;
    title: string;
    children?: ComponentChildren;
    actions?: ComponentChildren;
    banner?: string;
}) {
    const ref = useRef<HTMLElement>(null);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        el.style.removeProperty('--hero-tint');
        let alive = true;
        artPalette(art).then((p) => alive && p && el.style.setProperty('--hero-tint', p[0]));
        return () => {
            alive = false;
        };
    }, [art]);
    const long = title.length > 38;
    return (
        <header class={`hero ${banner ? 'has-banner' : ''}`} ref={ref}>
            {banner && <div class="hero-banner" style={{ backgroundImage: `url("${banner}")` }} />}
            <div class="hero-body">
                <Artwork src={art} round={round} class="hero-art" eager />
                <div class="hero-text">
                    {kind && <div class="hero-kind">{kind}</div>}
                    <h1 class={long ? 'long' : ''} title={title}>
                        {title}
                    </h1>
                    {children && <div class="hero-meta">{children}</div>}
                </div>
            </div>
            {actions && <div class="hero-actions">{actions}</div>}
        </header>
    );
}

export function PageTitle({ children, sub }: { children: ComponentChildren; sub?: ComponentChildren }) {
    return (
        <div class="page-title">
            <h1>{children}</h1>
            {sub && <p>{sub}</p>}
        </div>
    );
}

/** Turns plain description text into paragraphs with clickable links (no HTML from the API). */
export function RichText({ text, onLink }: { text: string; onLink: (url: string) => void }) {
    const parts = text.split(/(https?:\/\/[^\s]+)/g);
    return (
        <div class="rich-text">
            {parts.map((part, i) =>
                /^https?:\/\//.test(part) ? (
                    <a key={i} onClick={() => onLink(part)}>
                        {part.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60)}
                    </a>
                ) : (
                    <span key={i}>{part}</span>
                ),
            )}
        </div>
    );
}
