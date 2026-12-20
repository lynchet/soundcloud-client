/*
 * Polar's design system, ported to Preact: the recipes of Polar's Orbit package and
 * @polar-sh/ui (github.com/polarsource/polar, Apache-2.0), tuned to polar.sh itself. Type is
 * light (400 for headings, 450 for text, 550 only on buttons), hierarchy comes from white
 * against grey rather than weight, surfaces are flat with hairlines, and buttons are plain
 * pills with no border, ring or shadow, like the "Get Started" button in polar.sh's hero.
 */
import type { ButtonHTMLAttributes, ComponentChildren } from 'preact';
import { twMerge, type ClassNameValue } from 'tailwind-merge';
import { Icon } from './Icon';

export function cn(...inputs: ClassNameValue[]): string {
    return twMerge(inputs);
}

// ---------------------------------------------------------------- button

export type ButtonVariant = 'default' | 'destructive' | 'secondary' | 'ghost' | 'link';
export type ButtonSize = 'default' | 'sm' | 'lg' | 'icon' | 'icon-sm';

/** A plain pill in the display cut, with nothing around it: no border, ring or shadow. */
const BUTTON_BASE =
    "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-2 whitespace-nowrap rounded-full font-display font-medium tracking-[0.01em] [font-variation-settings:'opsz'_32] transition-[opacity,background-color,color] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/50 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
    default: 'bg-black text-white hover:opacity-85 dark:bg-white dark:text-black',
    destructive: 'bg-red-500 text-white hover:opacity-85',
    secondary: 'bg-gray-100 text-black hover:bg-gray-200 dark:bg-polar-800 dark:text-white dark:hover:bg-polar-700',
    ghost: 'text-gray-600 hover:bg-gray-100 hover:text-black dark:text-polar-300 dark:hover:bg-polar-800 dark:hover:text-white',
    link: 'text-blue-500 underline-offset-4 hover:underline',
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
    default: 'h-9 px-3.5 text-sm',
    sm: 'h-7 px-2.5 text-xs',
    lg: 'h-11 px-5 text-sm',
    icon: 'size-9 p-0',
    'icon-sm': 'size-7 p-0',
};

export function buttonClass(variant: ButtonVariant = 'default', size: ButtonSize = 'default', extra?: string): string {
    return cn(BUTTON_BASE, BUTTON_VARIANTS[variant], BUTTON_SIZES[size], extra);
}

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'size' | 'class' | 'disabled'> & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    class?: string;
    loading?: boolean;
    disabled?: boolean;
};

export function Button({ variant, size, class: cls, loading, disabled, children, ...rest }: ButtonProps) {
    return (
        <button type="button" {...rest} disabled={disabled || loading} class={buttonClass(variant, size, cls)}>
            {loading ? (
                <>
                    <span class="absolute inset-0 flex items-center justify-center">
                        <Spinner class="size-4" />
                    </span>
                    <span class="flex items-center gap-2 opacity-0">{children}</span>
                </>
            ) : (
                children
            )}
        </button>
    );
}

/** A bare round icon button: grey until hovered, white when it is on. */
export function IconButton({
    icon,
    label,
    onClick,
    active = false,
    size = 'md',
    class: cls,
    disabled,
    tone = 'muted',
}: {
    icon: string;
    label: string;
    onClick?: (e: MouseEvent) => void;
    active?: boolean;
    size?: 'sm' | 'md' | 'lg';
    class?: string;
    disabled?: boolean;
    tone?: 'muted' | 'strong';
}) {
    const dims = { sm: 'size-7 [&_svg]:size-3.5', md: 'size-8 [&_svg]:size-4', lg: 'size-10 [&_svg]:size-[18px]' }[
        size
    ];
    return (
        <button
            type="button"
            class={cn(
                'inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-30',
                tone === 'muted'
                    ? 'text-gray-500 hover:bg-gray-100 hover:text-black dark:text-polar-400 dark:hover:bg-polar-800 dark:hover:text-white'
                    : 'text-black hover:bg-gray-100 dark:text-white dark:hover:bg-polar-800',
                active && 'text-black dark:text-white',
                dims,
                cls,
            )}
            data-tip={label}
            aria-label={label}
            aria-pressed={active || undefined}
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

// ---------------------------------------------------------------- switch

/** Polar's switch: a slim track with a small dot that slides across when on. */
export function Switch({
    checked,
    onChange,
    label,
    disabled,
}: {
    checked: boolean;
    onChange: (v: boolean) => void;
    label?: string;
    disabled?: boolean;
}) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            onClick={(e) => {
                e.stopPropagation();
                onChange(!checked);
            }}
            class={cn(
                'peer inline-flex h-[18px] w-[37px] shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                checked ? 'bg-primary' : 'bg-gray-200 dark:bg-polar-700',
            )}
        >
            <span
                class={cn(
                    'pointer-events-none block size-2 rounded-full ring-0 transition-transform',
                    checked ? 'translate-x-[22px] bg-white' : 'translate-x-1 bg-white dark:bg-polar-500',
                )}
            />
        </button>
    );
}

// ---------------------------------------------------------------- segmented control + tabs

/** Options in a quiet track; the chosen one lifts a step. No shadows, no outlines. */
export function SegmentedControl<T extends string | number>({
    options,
    value,
    onChange,
    class: cls,
}: {
    options: { value: T; label: ComponentChildren }[];
    value: T;
    onChange: (v: T) => void;
    size?: 'sm' | 'md' | 'lg';
    class?: string;
}) {
    return (
        <div
            class={cn('inline-flex w-fit items-center gap-x-0.5 rounded-full bg-gray-100 p-0.5 dark:bg-polar-800', cls)}
            role="radiogroup"
        >
            {options.map((o) => {
                const active = o.value === value;
                return (
                    <button
                        type="button"
                        key={String(o.value)}
                        role="radio"
                        aria-checked={active}
                        onClick={() => onChange(o.value)}
                        class={cn(
                            'cursor-pointer rounded-full px-3 py-1 text-xs whitespace-nowrap tabular-nums transition-colors',
                            active
                                ? 'bg-white text-black dark:bg-polar-600 dark:text-white'
                                : 'text-gray-500 hover:text-black dark:text-polar-400 dark:hover:text-white',
                        )}
                    >
                        {o.label}
                    </button>
                );
            })}
        </div>
    );
}

/** Like polar.sh's navigation: plain words, the current one white, the rest grey. */
export function Tabs<T extends string>({
    value,
    options,
    onChange,
    class: cls,
}: {
    value: T;
    options: [T, string][];
    onChange: (v: T) => void;
    class?: string;
}) {
    return (
        <div class={cn('flex flex-row flex-wrap items-center gap-x-6 gap-y-2', cls)} role="tablist">
            {options.map(([v, label]) => {
                const active = v === value;
                return (
                    <button
                        key={v}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => onChange(v)}
                        class={cn(
                            'cursor-pointer py-1 text-base transition-colors',
                            active
                                ? 'text-black dark:text-white'
                                : 'text-gray-500 hover:text-black dark:text-polar-400 dark:hover:text-white',
                        )}
                    >
                        {label}
                    </button>
                );
            })}
        </div>
    );
}

// ---------------------------------------------------------------- inputs

export const INPUT_CLASS =
    'h-9 w-full rounded-lg border border-gray-200 bg-white px-3 text-sm text-gray-950 outline-none transition-colors placeholder:text-gray-400 focus:border-gray-400 dark:border-polar-700 dark:bg-polar-800 dark:text-white dark:placeholder:text-polar-500 dark:focus:border-polar-500';

export function Select<T extends string>({
    value,
    options,
    onChange,
    class: cls,
}: {
    value: T;
    options: [T, string][];
    onChange: (v: T) => void;
    class?: string;
}) {
    return (
        <div class={cn('relative w-44', cls)}>
            <select
                class="h-9 w-full cursor-pointer appearance-none rounded-lg border border-gray-200 bg-white pr-9 pl-3 text-sm text-gray-950 outline-none transition-colors hover:border-gray-300 focus:border-gray-400 dark:border-polar-700 dark:bg-polar-800 dark:text-white dark:hover:border-polar-600 dark:focus:border-polar-500"
                value={value}
                onChange={(e) => onChange((e.target as HTMLSelectElement).value as T)}
            >
                {options.map(([v, label]) => (
                    <option key={v} value={v}>
                        {label}
                    </option>
                ))}
            </select>
            <span class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-gray-500 dark:text-polar-500 [&_svg]:size-4">
                <Icon name="down" />
            </span>
        </div>
    );
}

// ---------------------------------------------------------------- chips

export type PillColor = 'gray' | 'blue' | 'purple' | 'yellow' | 'red' | 'green';

export function Pill({
    children,
    color = 'gray',
    class: cls,
}: {
    children: ComponentChildren;
    color?: PillColor;
    class?: string;
}) {
    const colors: Record<PillColor, string> = {
        blue: 'bg-blue-50 text-blue-600 dark:bg-blue-950 dark:text-blue-300',
        gray: 'bg-gray-100 text-gray-600 dark:bg-polar-800 dark:text-polar-300',
        purple: 'bg-purple-100 text-purple-600 dark:bg-purple-950 dark:text-purple-300',
        yellow: 'bg-yellow-100 text-yellow-600 dark:bg-yellow-950 dark:text-yellow-400',
        red: 'bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400',
        green: 'bg-emerald-100 text-emerald-600 dark:bg-emerald-950 dark:text-emerald-400',
    };
    return (
        <span
            class={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs whitespace-nowrap [&_svg]:size-3',
                colors[color],
                cls,
            )}
        >
            {children}
        </span>
    );
}

export type StatusColor = 'green' | 'red' | 'yellow' | 'blue' | 'purple' | 'gray';

export function Status({
    status,
    color,
}: {
    status: ComponentChildren;
    color?: StatusColor;
    size?: 'small' | 'medium';
}) {
    const colors: Record<StatusColor, string> = {
        green: 'bg-emerald-100 text-emerald-600 dark:bg-emerald-950 dark:text-emerald-400',
        red: 'bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400',
        yellow: 'bg-yellow-100 text-yellow-600 dark:bg-yellow-950 dark:text-yellow-400',
        blue: 'bg-indigo-100 text-indigo-600 dark:bg-indigo-950 dark:text-indigo-400',
        purple: 'bg-violet-100 text-violet-600 dark:bg-violet-950 dark:text-violet-400',
        gray: 'bg-gray-100 text-gray-500 dark:bg-polar-800 dark:text-polar-400',
    };
    return (
        <span
            class={cn(
                'inline-flex w-fit items-center rounded-md px-1.5 py-0.5 text-xs whitespace-nowrap',
                color && colors[color],
            )}
        >
            {status}
        </span>
    );
}

export function Kbd({ children }: { children: ComponentChildren }) {
    return (
        <kbd class="inline-flex h-5 min-w-5 items-center justify-center rounded-md bg-gray-100 px-1.5 font-sans text-[10px] text-gray-500 dark:bg-polar-800 dark:text-polar-400">
            {children}
        </kbd>
    );
}

// ---------------------------------------------------------------- avatar

export function Avatar({ name, src, class: cls }: { name: string; src: string | null | undefined; class?: string }) {
    const initials = name
        .replace(/[^a-zA-Z ]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((_, i, all) => i === 0 || i === all.length - 1)
        .map((w) => w.charAt(0).toUpperCase())
        .join('');
    return (
        <div
            class={cn(
                'relative z-2 flex size-6 shrink-0 items-center justify-center rounded-full bg-gray-100 font-sans text-[9px] text-gray-600 dark:bg-polar-800 dark:text-polar-400',
                cls,
            )}
        >
            <span class="absolute inset-0 z-2 rounded-full ring-1 ring-black/5 ring-inset dark:ring-white/5" />
            {src ? (
                <img
                    src={src}
                    alt={name}
                    draggable={false}
                    class="art-img z-1 aspect-square size-full rounded-full object-cover"
                    onLoad={(e) => (e.target as HTMLElement).classList.add('loaded')}
                />
            ) : (
                <span>{initials}</span>
            )}
        </div>
    );
}

// ---------------------------------------------------------------- lists + groups

/** Rows split by hairlines, no box around them. */
export function List({
    children,
    class: cls,
}: {
    children: ComponentChildren;
    class?: string;
    size?: 'small' | 'default';
}) {
    return <div class={cn('flex flex-col divide-y divide-gray-100 dark:divide-polar-800', cls)}>{children}</div>;
}

/** A titled block: the title in white, its note in grey underneath. */
export function SettingsSection({
    title,
    description,
    children,
}: {
    title?: ComponentChildren;
    description?: ComponentChildren;
    children: ComponentChildren;
}) {
    return (
        <section class="flex w-full flex-col gap-y-4">
            {(title || description) && (
                <div class="flex flex-col gap-y-1">
                    {title && <h2 class="text-xl font-normal text-black dark:text-white">{title}</h2>}
                    {description && <p class="text-sm text-gray-500 dark:text-polar-400">{description}</p>}
                </div>
            )}
            {children}
        </section>
    );
}

/** Settings rows in one hairline box. */
export function SettingsGroup({
    title,
    description,
    children,
}: {
    title?: ComponentChildren;
    description?: ComponentChildren;
    children: ComponentChildren;
}) {
    return (
        <SettingsSection title={title} description={description}>
            <div class="flex w-full flex-col divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 dark:divide-polar-800 dark:border-polar-800">
                {children}
            </div>
        </SettingsSection>
    );
}

export function SettingsItem({
    title,
    description,
    children,
    layout = 'inline',
    disabled,
}: {
    title: ComponentChildren;
    description?: ComponentChildren;
    children?: ComponentChildren;
    layout?: 'inline' | 'stacked';
    disabled?: boolean;
}) {
    return (
        <div
            class={cn(
                'flex gap-4 px-5 py-4',
                layout === 'inline' ? 'flex-row items-center justify-between gap-x-10' : 'flex-col',
                disabled && 'pointer-events-none opacity-40',
            )}
        >
            <div class={cn('flex flex-col gap-y-0.5', layout === 'inline' && 'min-w-0 flex-1')}>
                <h3 class="text-sm text-black dark:text-white">{title}</h3>
                {description && <div class="text-sm text-gray-500 dark:text-polar-400">{description}</div>}
            </div>
            {children && <div class="flex shrink-0 flex-row items-center justify-end gap-2">{children}</div>}
        </div>
    );
}

// ---------------------------------------------------------------- page + sections

/**
 * A page: polar.sh's two-tone headline (the title in white, the line after it in grey, both
 * at the same light weight), then the content.
 */
export function Page({
    title,
    description,
    titleActions,
    header,
    children,
    wide,
}: {
    title?: ComponentChildren;
    description?: ComponentChildren;
    titleActions?: ComponentChildren;
    header?: ComponentChildren;
    children: ComponentChildren;
    wide?: boolean;
}) {
    return (
        <div class={cn('mx-auto flex w-full flex-col gap-12 px-10 pt-10', !wide && 'max-w-screen-xl')}>
            {(title || header || titleActions) && (
                <div class="flex flex-col gap-y-8">
                    {(title || titleActions) && (
                        <div class="flex flex-row items-end justify-between gap-x-8">
                            <div class="flex min-w-0 flex-col">
                                {typeof title === 'string' ? <Headline>{title}</Headline> : title}
                                {description && (
                                    <p class="text-[30px] leading-[1.25] font-normal tracking-normal text-gray-400 dark:text-polar-400">
                                        {description}
                                    </p>
                                )}
                            </div>
                            {titleActions && <div class="flex shrink-0 items-center gap-x-2 pb-1">{titleActions}</div>}
                        </div>
                    )}
                    {header}
                </div>
            )}
            <div class="flex w-full flex-col gap-14 pb-14">{children}</div>
        </div>
    );
}

export function Headline({ children, class: cls }: { children: ComponentChildren; class?: string }) {
    return (
        <h1 class={cn('text-[30px] leading-[1.25] font-normal tracking-normal text-black dark:text-white', cls)}>
            {children}
        </h1>
    );
}

/** A section: its title in white, a note in grey, and an action on the right. */
export function Section({
    title,
    description,
    action,
    aside,
    children,
}: {
    title?: ComponentChildren;
    description?: ComponentChildren;
    action?: { label: string; run: () => void };
    aside?: ComponentChildren;
    children: ComponentChildren;
}) {
    return (
        <section class="flex min-w-0 flex-col gap-5">
            {(title || action || aside) && (
                <div class="flex min-h-8 flex-row items-end justify-between gap-4">
                    <div class="flex min-w-0 flex-col gap-0.5">
                        {title && <h2 class="truncate text-xl font-normal text-black dark:text-white">{title}</h2>}
                        {description && <p class="text-sm text-gray-500 dark:text-polar-400">{description}</p>}
                    </div>
                    <div class="flex shrink-0 items-center gap-2">
                        {action && (
                            <Button variant="ghost" size="sm" onClick={action.run}>
                                {action.label}
                            </Button>
                        )}
                        {aside}
                    </div>
                </div>
            )}
            {children}
        </section>
    );
}

export function Spinner({ class: cls }: { class?: string }) {
    return (
        <svg
            class={cn('size-5 animate-spin', cls)}
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-label="Loading"
        >
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
            <path
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
        </svg>
    );
}

export function Separator({ class: cls }: { class?: string }) {
    return <div class={cn('h-px w-full shrink-0 bg-gray-100 dark:bg-polar-800', cls)} />;
}

// ---------------------------------------------------------------- modal

/** A dialog: one flat panel with a hairline edge, over a dark backdrop. */
export function Modal({
    title,
    onClose,
    children,
    width = 'w-[460px]',
    role = 'dialog',
}: {
    title: ComponentChildren;
    onClose: () => void;
    children: ComponentChildren;
    width?: string;
    role?: 'dialog' | 'alertdialog';
}) {
    return (
        <div
            class="fixed inset-0 z-50 flex animate-appear flex-col items-center overflow-hidden bg-black/70 p-4 pt-[14vh]"
            onPointerDown={(e) => e.target === e.currentTarget && onClose()}
            onKeyDown={(e) => e.key === 'Escape' && onClose()}
        >
            <div
                role={role}
                aria-modal="true"
                class={cn(
                    'relative z-10 flex max-h-full max-w-full animate-pop flex-col overflow-y-auto rounded-xl border border-gray-200 bg-white dark:border-polar-800 dark:bg-polar-900',
                    width,
                )}
            >
                <div class="flex flex-row items-center justify-between gap-x-4 pt-4 pr-3 pl-6">
                    <span class="text-base text-black dark:text-white">{title}</span>
                    <IconButton icon="x" label="Close" onClick={onClose} />
                </div>
                {children}
            </div>
        </div>
    );
}

// ---------------------------------------------------------------- empty state

export function EmptyState({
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
        <div class="flex w-full flex-col items-center justify-center gap-y-5 py-16 text-center">
            <div class="flex size-10 items-center justify-center rounded-full bg-gray-100 text-gray-500 dark:bg-polar-800 dark:text-polar-400 [&_svg]:size-[18px]">
                <Icon name={icon} />
            </div>
            <div class="flex max-w-sm flex-col gap-y-1.5">
                <h3 class="text-xl font-normal text-black dark:text-white">{title}</h3>
                {children && <p class="text-sm leading-relaxed text-gray-500 dark:text-polar-400">{children}</p>}
            </div>
            {action && <Button onClick={action.run}>{action.label}</Button>}
        </div>
    );
}
