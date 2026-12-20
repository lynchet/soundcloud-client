/*
 * Icons. Controls use Lucide (ISC), as Polar's Orbit does; navigation uses Material Icons
 * Outlined (Apache-2.0), as Polar's dashboard sidebar does. Callers name an icon; this
 * file decides which glyph that is.
 */
import type { ComponentType } from 'preact';
import {
    ArrowLeft,
    ArrowRight,
    ArrowUpRight,
    AudioLines,
    BadgeCheck,
    Check,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    CircleAlert,
    Clock,
    Command,
    CornerDownLeft,
    Disc3,
    Download,
    Ellipsis,
    Folder,
    Globe,
    Heart,
    History,
    House,
    Info,
    Keyboard,
    Library,
    Link,
    ListMusic,
    LogIn,
    LogOut,
    MessageSquare,
    MicOff,
    Minus,
    Palette,
    PanelRight,
    Pause,
    Play,
    Plus,
    Radio,
    RadioTower,
    Repeat,
    Repeat1,
    Repeat2,
    RotateCcw,
    Rss,
    Search,
    Settings,
    Shuffle,
    SkipBack,
    SkipForward,
    SlidersHorizontal,
    Sparkles,
    Trash2,
    User,
    UserCheck,
    UserPlus,
    Volume1,
    Volume2,
    VolumeX,
    Webhook,
    X,
} from 'lucide-preact';
import { NAV_ICONS } from './nav-icons';

type Lucide = ComponentType<{ size?: number | string; strokeWidth?: number | string; class?: string; fill?: string }>;

const LUCIDE: Record<string, Lucide> = {
    home: House,
    feed: Rss,
    library: Library,
    heart: Heart,
    history: History,
    search: Search,
    settings: Settings,
    play: Play,
    pause: Pause,
    prev: SkipBack,
    next: SkipForward,
    shuffle: Shuffle,
    repeat: Repeat,
    repeatOne: Repeat1,
    queue: ListMusic,
    fx: SlidersHorizontal,
    volume: Volume2,
    volumeLow: Volume1,
    mute: VolumeX,
    more: Ellipsis,
    left: ChevronLeft,
    right: ChevronRight,
    down: ChevronDown,
    back: ArrowLeft,
    forward: ArrowRight,
    x: X,
    check: Check,
    plus: Plus,
    minus: Minus,
    repost: Repeat2,
    link: Link,
    external: ArrowUpRight,
    user: User,
    userPlus: UserPlus,
    userCheck: UserCheck,
    disc: Disc3,
    listMusic: ListMusic,
    comment: MessageSquare,
    clock: Clock,
    wave: AudioLines,
    panel: PanelRight,
    logout: LogOut,
    login: LogIn,
    station: Radio,
    radio: RadioTower,
    verified: BadgeCheck,
    sparkle: Sparkles,
    trash: Trash2,
    micOff: MicOff,
    folder: Folder,
    download: Download,
    reset: RotateCcw,
    keyboard: Keyboard,
    info: Info,
    globe: Globe,
    webhook: Webhook,
    palette: Palette,
    alert: CircleAlert,
    command: Command,
    enter: CornerDownLeft,
};

/** Filled glyphs drawn on a 24px grid: the SoundCloud mark and Discord's. */
const CUSTOM: Record<string, string> = {
    logo: 'M1.2 13.4c-.1 0-.2.1-.2.2l-.4 2.6.4 2.6c0 .1.1.2.2.2s.2-.1.2-.2l.5-2.6-.5-2.6c0-.1-.1-.2-.2-.2Zm1.9-1.1c0-.1-.1-.2-.2-.2s-.2.1-.2.2l-.6 3.9.6 3.8c0 .1.1.2.2.2s.2-.1.2-.2l.7-3.8-.7-3.9Zm2.4-.9c-.1 0-.3.1-.3.3l-.5 4.5.5 4.4c0 .2.1.3.3.3.1 0 .3-.1.3-.3l.6-4.4-.6-4.5c0-.2-.1-.3-.3-.3Zm2.3-.4c-.2 0-.3.1-.3.3l-.5 4.9.5 4.6c0 .2.2.3.3.3.2 0 .3-.1.3-.3l.6-4.6-.6-4.9c0-.2-.1-.3-.3-.3Zm2.4-.3c-.2 0-.4.2-.4.4l-.4 5.2.4 4.6c0 .2.2.4.4.4s.4-.2.4-.4l.5-4.6-.5-5.2c0-.2-.2-.4-.4-.4Zm2.4-1.7c-.2 0-.4.2-.4.4l-.4 6.9.4 4.5c0 .2.2.4.4.4s.4-.2.4-.4l.4-4.5-.4-6.9c0-.2-.2-.4-.4-.4Zm9.4 3.4c-.4 0-.8.1-1.2.2-.2-2.7-2.5-4.8-5.3-4.8-.7 0-1.3.1-1.9.4-.2.1-.3.2-.3.4v9.6c0 .2.2.4.4.4h8.3c1.6 0 2.9-1.3 2.9-2.9s-1.3-3.3-2.9-3.3Z',
    discord:
        'M19.3 5.3A17.4 17.4 0 0 0 15 4l-.5 1.1a16 16 0 0 0-4.9 0L9 4a17.4 17.4 0 0 0-4.3 1.3C2 9.4 1.2 13.4 1.6 17.3a17.6 17.6 0 0 0 5.3 2.7l1.1-1.8a11.4 11.4 0 0 1-1.8-.9l.4-.3a12.5 12.5 0 0 0 10.8 0l.4.3c-.6.4-1.2.7-1.8.9l1.1 1.8a17.5 17.5 0 0 0 5.3-2.7c.5-4.5-.8-8.5-3.1-12ZM8.7 14.9c-1 0-1.9-1-1.9-2.1s.8-2.1 1.9-2.1 1.9 1 1.9 2.1-.8 2.1-1.9 2.1Zm6.6 0c-1 0-1.9-1-1.9-2.1s.8-2.1 1.9-2.1 1.9 1 1.9 2.1-.8 2.1-1.9 2.1Z',
};

export function Icon({ name, class: cls = '', filled = false }: { name: string; class?: string; filled?: boolean }) {
    if (name === 'heartFill') return <Heart class={`shrink-0 ${cls}`} fill="currentColor" size="1em" />;
    const custom = CUSTOM[name];
    if (custom) {
        return (
            <svg
                viewBox="0 0 24 24"
                class={`shrink-0 ${cls}`}
                width="1em"
                height="1em"
                fill="currentColor"
                aria-hidden="true"
            >
                <path d={custom} />
            </svg>
        );
    }
    const L = LUCIDE[name] ?? LUCIDE.wave;
    return <L class={`shrink-0 ${cls}`} size="1em" strokeWidth={2} fill={filled ? 'currentColor' : 'none'} />;
}

/** Material Outlined glyphs for the sidebar, the way Polar's navigation draws them. */
export function NavIcon({ name, class: cls = '' }: { name: string; class?: string }) {
    const paths = NAV_ICONS[name] ?? NAV_ICONS.home;
    return (
        <svg
            viewBox="0 0 24 24"
            class={`shrink-0 ${cls}`}
            width="1em"
            height="1em"
            fill="currentColor"
            aria-hidden="true"
        >
            {paths.map((d, i) => (
                <path key={i} d={d} />
            ))}
        </svg>
    );
}
