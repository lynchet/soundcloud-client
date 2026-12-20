/*
 * Settings, laid out like Polar's: each section is a page of titled groups, every group a
 * bordered box of rows with the control on the right. The sidebar lists the sections.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { route } from '../router';
import { saveSetting, session, settings, signIn, signOut, toast } from '../state';
import { presence } from '../presence';
import { native, SHORTCUTS } from '../native';
import { useAsync } from '../hooks';
import { avatar, clamp } from '../util';
import { Icon } from '../ui/Icon';
import {
    Avatar,
    Button,
    cn,
    INPUT_CLASS,
    Kbd,
    Page,
    SegmentedControl,
    Select,
    SettingsGroup,
    SettingsItem,
    Status,
    Switch,
} from '../ui/orbit';

export type SettingsSectionId =
    | 'general'
    | 'playback'
    | 'discord'
    | 'lastfm'
    | 'webhooks'
    | 'proxy'
    | 'account'
    | 'shortcuts'
    | 'about';

export const SETTINGS_GROUPS: { title: string; items: { id: SettingsSectionId; title: string; icon: string }[] }[] = [
    {
        title: 'App',
        items: [
            { id: 'general', title: 'General', icon: 'general' },
            { id: 'playback', title: 'Playback', icon: 'playback' },
        ],
    },
    {
        title: 'Integrations',
        items: [
            { id: 'discord', title: 'Discord', icon: 'discord' },
            { id: 'lastfm', title: 'Last.fm', icon: 'lastfm' },
            { id: 'webhooks', title: 'Webhooks', icon: 'webhooks' },
        ],
    },
    {
        title: 'Connection',
        items: [
            { id: 'account', title: 'Account', icon: 'account' },
            { id: 'proxy', title: 'Proxy', icon: 'proxy' },
        ],
    },
    {
        title: 'Help',
        items: [
            { id: 'shortcuts', title: 'Shortcuts', icon: 'keyboard' },
            { id: 'about', title: 'About', icon: 'about' },
        ],
    },
];

const DESCRIPTIONS: Record<SettingsSectionId, string> = {
    general: 'How the app looks and behaves.',
    playback: 'Quality, loudness and the vocal remover.',
    discord: 'Show what you’re listening to on your Discord profile.',
    lastfm: 'Scrobble what you play to your Last.fm profile.',
    webhooks: 'Post each track you play to a URL.',
    proxy: 'Route SoundCloud traffic through a proxy.',
    account: 'Your SoundCloud account and other logins on this PC.',
    shortcuts: 'Keys that work anywhere in the app.',
    about: 'Version and source.',
};

const REPO_URL = 'https://github.com/lynchet/soundcloud-client';
const openExternal = (url: string) => native.invoke('app:open-external', url);

function Link({ href, children }: { href: string; children: ComponentChildren }) {
    return (
        <a class="cursor-pointer text-blue-500 hover:text-blue-400 hover:underline" onClick={() => openExternal(href)}>
            {children}
        </a>
    );
}

// ---------------------------------------------------------------- controls bound to a setting

function Toggle({ k, onChange }: { k: string; onChange?: (v: boolean) => void }) {
    return (
        <Switch
            checked={!!settings.value[k]}
            onChange={async (v) => {
                await saveSetting(k, v);
                onChange?.(v);
            }}
        />
    );
}

function Choice<T extends string | number>({ k, options }: { k: string; options: [T, string][] }) {
    return (
        <SegmentedControl<T>
            value={settings.value[k] as T}
            onChange={(v) => saveSetting(k, v)}
            options={options.map(([value, label]) => ({ value, label }))}
        />
    );
}

function Text({
    k,
    placeholder,
    secret,
    class: cls,
}: {
    k: string;
    placeholder?: string;
    secret?: boolean;
    class?: string;
}) {
    const [value, setValue] = useState(String(settings.value[k] ?? ''));
    useEffect(() => setValue(String(settings.value[k] ?? '')), [settings.value[k]]);
    return (
        <input
            class={cn(INPUT_CLASS, 'w-60', cls)}
            type={(secret ? 'password' : 'text') as 'text'}
            placeholder={placeholder}
            spellcheck={false}
            value={value}
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
            onChange={(e) => saveSetting(k, (e.target as HTMLInputElement).value.trim())}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
    );
}

function Range({
    k,
    min,
    max,
    step,
    format,
}: {
    k: string;
    min: number;
    max: number;
    step: number;
    format: (v: number) => string;
}) {
    const [value, setValue] = useState(Number(settings.value[k] ?? min));
    useEffect(() => setValue(Number(settings.value[k] ?? min)), [settings.value[k]]);
    const pct = ((value - min) / (max - min)) * 100;
    return (
        <div class="flex w-60 items-center gap-x-3">
            <input
                type="range"
                class="range knob flex-1"
                min={min}
                max={max}
                step={step}
                value={value}
                style={{ '--from': '0%', '--to': `${pct}%` }}
                onInput={(e) => setValue(Number((e.target as HTMLInputElement).value))}
                onChange={(e) => saveSetting(k, clamp(Number((e.target as HTMLInputElement).value), min, max))}
            />
            <output class="w-12 text-right text-sm text-black tabular-nums dark:text-white">{format(value)}</output>
        </div>
    );
}

// ---------------------------------------------------------------- sections

function General() {
    return (
        <>
            <SettingsGroup title="Appearance" description="The theme, the size of everything, and the glow.">
                <SettingsItem title="Theme">
                    <Choice<string>
                        k="theme"
                        options={[
                            ['dark', 'Dark'],
                            ['light', 'Light'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem title="Interface size" description="Ctrl + and Ctrl − also work.">
                    <Range k="uiScale" min={0.7} max={1.6} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
                </SettingsItem>
                <SettingsItem
                    title="Sound-reactive glow"
                    description="The light behind the player that moves with the music."
                >
                    <Toggle k="glow" />
                </SettingsItem>
            </SettingsGroup>
            <SettingsGroup title="Startup">
                <SettingsItem title="Open on" description="The page you see when the app starts.">
                    <Select<string>
                        value={String(settings.value.startPage ?? 'home')}
                        onChange={(v) => saveSetting('startPage', v)}
                        options={[
                            ['home', 'Home'],
                            ['feed', 'Feed'],
                            ['library', 'Library'],
                            ['likes', 'Likes'],
                            ['history', 'History'],
                        ]}
                    />
                </SettingsItem>
            </SettingsGroup>
            <SettingsGroup title="Window">
                <SettingsItem title="When I close the window">
                    <Choice<string>
                        k="closeAction"
                        options={[
                            ['ask', 'Ask'],
                            ['tray', 'Go to tray'],
                            ['quit', 'Quit'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem
                    title="Minimize to tray"
                    description="The minimize button hides the window into the tray."
                >
                    <Toggle k="minimizeToTray" />
                </SettingsItem>
            </SettingsGroup>
        </>
    );
}

function Playback() {
    return (
        <>
            <SettingsGroup title="Streaming">
                <SettingsItem title="Audio quality" description="High streams AAC at 160 kbps when SoundCloud has it.">
                    <Choice<string>
                        k="audioQuality"
                        options={[
                            ['high', 'High'],
                            ['low', 'Data saver'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem
                    title="Normalize volume"
                    description="Brings every track to the same loudness, so quiet uploads aren't drowned out by loud ones."
                >
                    <Choice<string>
                        k="normalize"
                        options={[
                            ['off', 'Off'],
                            ['quiet', 'Quiet'],
                            ['normal', 'Normal'],
                            ['loud', 'Loud'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem title="Autoplay" description="When the queue runs out, keep going with similar tracks.">
                    <Toggle k="autoplay" />
                </SettingsItem>
            </SettingsGroup>
            <SettingsGroup title="Effects">
                <SettingsItem title="Remember effects" description="Keep speed, pitch, reverb and EQ between sessions.">
                    <Toggle k="fxRemember" />
                </SettingsItem>
                <SettingsItem title="Spectrum" description="Live frequency bars behind the EQ curve.">
                    <Toggle k="fxSpectrum" />
                </SettingsItem>
            </SettingsGroup>
            <SettingsGroup title="Instrumentals" description="The vocal remover runs on your PC; nothing is uploaded.">
                <SettingsItem
                    title="Vocal remover"
                    description="Best quality (Mel-Band RoFormer) leaves the least voice behind: a 464 MB download, about a minute per song on a graphics card. Fast (MDX-Net) is a 59 MB download and takes seconds."
                >
                    <Choice<string>
                        k="instrumentalModel"
                        options={[
                            ['best', 'Best quality'],
                            ['fast', 'Fast'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem
                    title="Save without asking"
                    description="Add finished instrumentals straight to Local files."
                >
                    <Toggle k="instrumentalAutoAdd" />
                </SettingsItem>
            </SettingsGroup>
        </>
    );
}

const dcTime = (sec: number) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${m}:${s}` : `${m}:${s}`;
};

/** What friends see on your Discord profile, drawn with the app's own tokens. */
function DiscordPreview() {
    const a = presence.value.activity;
    const [, tick] = useState(0);
    useEffect(() => {
        const t = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, []);
    const head = <div class="text-xs text-gray-500 dark:text-polar-400">Listening to SoundCloud</div>;
    if (!a) {
        return (
            <div class="flex flex-col gap-y-3 rounded-lg bg-gray-50 p-4 dark:bg-polar-800">
                {head}
                <div class="text-sm text-gray-500 dark:text-polar-400">
                    {settings.value.discordRichPresence ? 'Nothing showing. Play a track.' : 'Rich Presence is off.'}
                </div>
            </div>
        );
    }
    const total = a.startTimestamp && a.endTimestamp ? a.endTimestamp - a.startTimestamp : 0;
    const done = total ? clamp(Date.now() - a.startTimestamp!, 0, total) : 0;
    return (
        <div class="flex flex-col gap-y-3 rounded-lg bg-gray-50 p-4 dark:bg-polar-800">
            {head}
            <div class="flex items-center gap-x-4">
                <div
                    class="relative size-20 shrink-0 rounded-md bg-gray-200 bg-cover bg-center dark:bg-polar-700"
                    style={a.largeImage ? { backgroundImage: `url("${a.largeImage}")` } : undefined}
                >
                    {a.smallImage && (
                        <div class="absolute -right-1.5 -bottom-1.5 flex size-7 items-center justify-center rounded-full bg-black text-white ring-4 ring-gray-50 dark:bg-white dark:text-black dark:ring-polar-800 [&_svg]:size-3.5">
                            <Icon name={a.paused ? 'pause' : 'logo'} />
                        </div>
                    )}
                </div>
                <div class="flex min-w-0 flex-1 flex-col gap-y-0.5">
                    <div class="truncate text-sm text-black dark:text-white">{a.details}</div>
                    <div class="truncate text-sm text-gray-600 dark:text-polar-300">{a.state}</div>
                    {a.effects && <div class="truncate text-xs text-gray-500 dark:text-polar-400">{a.effects}</div>}
                    {total > 0 && (
                        <div class="mt-1.5 flex items-center gap-x-2 text-[10px] text-gray-500 tabular-nums dark:text-polar-500">
                            <span>{dcTime(done / 1000)}</span>
                            <div class="h-1 flex-1 overflow-hidden rounded-full bg-gray-200 dark:bg-polar-700">
                                <div
                                    class="h-full rounded-full bg-black dark:bg-white"
                                    style={{ width: `${(done / total) * 100}%` }}
                                />
                            </div>
                            <span>{dcTime(total / 1000)}</span>
                        </div>
                    )}
                </div>
            </div>
            {a.buttons.length > 0 && (
                <div class="flex flex-col gap-y-1.5">
                    {a.buttons.map((b) => (
                        <div
                            key={b}
                            class="rounded-lg bg-gray-200 py-1.5 text-center text-xs text-black dark:bg-polar-700 dark:text-white"
                        >
                            {b}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function Discord() {
    const p = presence.value;
    const on = !!settings.value.discordRichPresence;
    const status = {
        connected: { label: 'Connected', color: 'green' as const },
        connecting: { label: 'Connecting', color: 'yellow' as const },
        disconnected: { label: 'Not connected', color: 'red' as const },
        disabled: { label: 'Off', color: 'gray' as const },
    }[p.state];
    const sub =
        p.state === 'connected'
            ? 'Rich Presence is live.'
            : p.state === 'disabled'
              ? 'Turn it on below.'
              : (p.lastError ?? 'Retrying in the background.');
    return (
        <>
            <SettingsGroup title="Status">
                <div class="flex items-center gap-x-4 px-5 py-4">
                    <div
                        class="flex size-10 shrink-0 items-center justify-center rounded-full bg-gray-100 bg-cover bg-center text-gray-500 dark:bg-polar-800 dark:text-polar-400 [&_svg]:size-5"
                        style={p.user?.avatarUrl ? { backgroundImage: `url("${p.user.avatarUrl}")` } : undefined}
                    >
                        {!p.user?.avatarUrl && <Icon name="discord" />}
                    </div>
                    <div class="flex min-w-0 flex-1 flex-col gap-y-1">
                        <div class="flex items-center gap-x-2">
                            <span class="truncate text-sm text-black dark:text-white">
                                {p.user?.username ?? 'Discord'}
                            </span>
                            <Status status={status.label} color={status.color} size="small" />
                        </div>
                        <div class="truncate text-sm text-gray-500 dark:text-polar-400">{sub}</div>
                    </div>
                    {p.state !== 'disabled' && (
                        <Button variant="secondary" size="sm" onClick={() => native.send('presence:reconnect')}>
                            Reconnect
                        </Button>
                    )}
                </div>
                <div class="px-5 py-4">
                    <DiscordPreview />
                </div>
            </SettingsGroup>
            <SettingsGroup title="Rich Presence">
                <SettingsItem title="Show what I’m listening to" description="Needs the Discord desktop app running.">
                    <Toggle k="discordRichPresence" />
                </SettingsItem>
                <SettingsItem title="Member list shows" description="The text after “Listening to”." disabled={!on}>
                    <Choice<number>
                        k="statusDisplayType"
                        options={[
                            [0, 'SoundCloud'],
                            [1, 'Artist'],
                            [2, 'Track'],
                        ]}
                    />
                </SettingsItem>
                <SettingsItem
                    title="Show active effects"
                    description="Adds a line like “Slowed + Reverb · 0.82×”."
                    disabled={!on}
                >
                    <Toggle k="discordShowEffects" />
                </SettingsItem>
                <SettingsItem title="Keep it up while paused" disabled={!on}>
                    <Toggle k="displayWhenIdling" />
                </SettingsItem>
                <SettingsItem title="SoundCloud icon on the artwork" disabled={!on}>
                    <Toggle k="displaySCSmallIcon" />
                </SettingsItem>
                <SettingsItem
                    title="“Listen on SoundCloud” button"
                    description="Friends see it. Discord hides your own buttons from you."
                    disabled={!on}
                >
                    <Toggle k="displayButtons" />
                </SettingsItem>
                <SettingsItem
                    title="Split “Artist - Title” uploads"
                    description="For reposts that put the artist in the title."
                    disabled={!on}
                >
                    <Toggle k="trackParserEnabled" />
                </SettingsItem>
            </SettingsGroup>
            <SettingsGroup title="Advanced">
                <SettingsItem
                    title="Application ID"
                    description={
                        <>
                            Use your own app from the{' '}
                            <Link href="https://discord.com/developers/applications">developer portal</Link>. Leave
                            empty for the default.
                        </>
                    }
                    disabled={!on}
                >
                    <Text k="discordClientId" placeholder="Default" />
                </SettingsItem>
            </SettingsGroup>
        </>
    );
}

function LastFm() {
    const on = !!settings.value.lastFmEnabled;
    const connected = !!settings.value.lastFmConnected;
    return (
        <SettingsGroup title="Scrobbling">
            <SettingsItem title="Scrobble to Last.fm">
                <Toggle k="lastFmEnabled" />
            </SettingsItem>
            <SettingsItem
                title="API key"
                description={
                    <>
                        Make one at{' '}
                        <Link href="https://www.last.fm/api/account/create">last.fm/api/account/create</Link>. No
                        callback URL needed.
                    </>
                }
                disabled={!on}
            >
                <Text k="lastFmApiKey" placeholder="API key" />
            </SettingsItem>
            <SettingsItem title="Shared secret" disabled={!on}>
                <Text k="lastFmSecret" placeholder="Shared secret" secret />
            </SettingsItem>
            <SettingsItem
                title="Account"
                description={
                    <Status
                        status={connected ? 'Connected' : 'Not connected'}
                        color={connected ? 'green' : 'gray'}
                        size="small"
                    />
                }
                disabled={!on}
            >
                {connected ? (
                    <Button variant="destructive" size="sm" onClick={() => native.invoke('lastfm:disconnect')}>
                        Disconnect
                    </Button>
                ) : (
                    <Button
                        size="sm"
                        onClick={async () => {
                            const res = await native.invoke<{ ok: boolean; error?: string }>('lastfm:connect');
                            if (!res.ok) toast(res.error ?? 'Last.fm connection was cancelled', 'error');
                            else toast('Last.fm connected', 'success');
                        }}
                    >
                        Connect
                    </Button>
                )}
            </SettingsItem>
        </SettingsGroup>
    );
}

function Webhooks() {
    const on = !!settings.value.webhookEnabled;
    return (
        <SettingsGroup title="Webhook">
            <SettingsItem
                title="Send tracks to a webhook"
                description="Posts the track as JSON once playback passes the threshold."
            >
                <Toggle k="webhookEnabled" />
            </SettingsItem>
            <SettingsItem title="URL" description="Discord webhooks work." disabled={!on}>
                <Text k="webhookUrl" placeholder="https://" class="w-72" />
            </SettingsItem>
            <SettingsItem title="Send after" description="How much of the track has to play first." disabled={!on}>
                <Range k="webhookTriggerPercentage" min={1} max={100} step={1} format={(v) => `${v}%`} />
            </SettingsItem>
        </SettingsGroup>
    );
}

function Proxy() {
    const on = !!settings.value.proxyEnabled;
    return (
        <SettingsGroup title="HTTP proxy">
            <SettingsItem title="Use an HTTP proxy" description="Covers the SoundCloud API, streams and artwork.">
                <Toggle k="proxyEnabled" />
            </SettingsItem>
            <SettingsItem title="Host" disabled={!on}>
                <Text k="proxyHost" placeholder="127.0.0.1" />
            </SettingsItem>
            <SettingsItem title="Port" disabled={!on}>
                <Text k="proxyPort" placeholder="8080" class="w-28" />
            </SettingsItem>
            <SettingsItem title="Username" disabled={!on}>
                <Text k="proxyUser" placeholder="Optional" />
            </SettingsItem>
            <SettingsItem title="Password" disabled={!on}>
                <Text k="proxyPassword" placeholder="Optional" secret />
            </SettingsItem>
        </SettingsGroup>
    );
}

function Account() {
    const s = session.value;
    const accounts = useAsync(
        () => native.invoke<{ accounts: { id: string; name: string }[]; currentAccountId: string }>('accounts:get'),
        [s.me?.id],
    );
    return (
        <>
            <SettingsGroup title="SoundCloud">
                {s.me ? (
                    <div class="flex items-center gap-x-4 px-5 py-4">
                        <Avatar name={s.me.username} src={avatar(s.me, 't120x120')} class="size-10" />
                        <div class="flex min-w-0 flex-1 flex-col gap-y-0.5">
                            <span class="truncate text-sm text-black dark:text-white">{s.me.username}</span>
                            <a
                                class="w-fit cursor-pointer truncate text-sm text-gray-500 hover:text-black hover:underline dark:text-polar-500 dark:hover:text-white"
                                onClick={() => openExternal(s.me!.permalink_url)}
                            >
                                {s.me.permalink_url.replace('https://', '')}
                            </a>
                        </div>
                        <Button variant="secondary" size="sm" onClick={() => signOut()}>
                            Sign out
                        </Button>
                    </div>
                ) : (
                    <SettingsItem
                        title="Not signed in"
                        description="Browse and play anything; sign in for your feed, likes and library."
                    >
                        <Button size="sm" onClick={() => signIn()}>
                            Sign in
                        </Button>
                    </SettingsItem>
                )}
            </SettingsGroup>
            <SettingsGroup
                title="Accounts on this PC"
                description="Each account keeps its own login; switching restarts the app."
            >
                {accounts.data?.accounts.map((a) => (
                    <SettingsItem
                        key={a.id}
                        title={a.name}
                        description={a.id === 'default' ? 'Main profile' : 'Separate login'}
                    >
                        {a.id === accounts.data!.currentAccountId ? (
                            <Status status="Current" color="green" size="small" />
                        ) : (
                            <Button variant="secondary" size="sm" onClick={() => native.send('accounts:switch', a.id)}>
                                Switch
                            </Button>
                        )}
                    </SettingsItem>
                ))}
                <SettingsItem
                    title="Add another account"
                    description="Restarts with a fresh login; switch back any time."
                >
                    <Button variant="secondary" size="sm" onClick={() => native.send('accounts:add')}>
                        <Icon name="plus" class="size-3.5" /> Add
                    </Button>
                </SettingsItem>
            </SettingsGroup>
        </>
    );
}

function Shortcuts() {
    const rows = [
        { description: 'Play / pause', keys: ['Space'] },
        { description: 'Seek back / forward 5 s', keys: ['Shift', '←', '→'] },
        ...SHORTCUTS.map(({ description, keys }) => ({ description, keys })),
    ];
    return (
        <SettingsGroup title="Keyboard">
            {rows.map((r) => (
                <div key={r.description} class="flex items-center justify-between gap-x-6 px-5 py-3">
                    <span class="text-sm text-black dark:text-white">{r.description}</span>
                    <span class="flex items-center gap-x-1">
                        {r.keys.map((k) => (
                            <Kbd key={k}>{k}</Kbd>
                        ))}
                    </span>
                </div>
            ))}
        </SettingsGroup>
    );
}

function About() {
    const info = useAsync(() => native.invoke<{ version: string; engine: string; webview: string }>('app:info'), []);
    return (
        <SettingsGroup title="SoundCloud Client">
            <div class="flex items-center gap-x-4 px-5 py-5">
                <div class="flex size-12 items-center justify-center rounded-xl bg-black text-white dark:bg-white dark:text-black [&_svg]:size-7">
                    <Icon name="logo" />
                </div>
                <div class="flex flex-col gap-y-1">
                    <span class="text-sm text-black dark:text-white">Version {info.data?.version ?? '…'}</span>
                    <span class="text-sm text-gray-500 dark:text-polar-400">
                        Rust core on {info.data?.engine ?? 'Tauri'} · WebView {info.data?.webview ?? '…'}
                    </span>
                </div>
            </div>
            <SettingsItem title="Source code" description="Built on Polar’s Orbit design system (Apache-2.0).">
                <Button variant="secondary" size="sm" onClick={() => openExternal(REPO_URL)}>
                    <Icon name="external" class="size-3.5" /> GitHub
                </Button>
            </SettingsItem>
        </SettingsGroup>
    );
}

const SECTIONS: Record<SettingsSectionId, () => preact.JSX.Element> = {
    general: General,
    playback: Playback,
    discord: Discord,
    lastfm: LastFm,
    webhooks: Webhooks,
    proxy: Proxy,
    account: Account,
    shortcuts: Shortcuts,
    about: About,
};

export function Settings() {
    const id = (route.value.params?.section ?? 'general') as SettingsSectionId;
    const Section = SECTIONS[id] ?? General;
    const title = SETTINGS_GROUPS.flatMap((g) => g.items).find((s) => s.id === id)?.title ?? 'Settings';
    return (
        <Page title={title} description={DESCRIPTIONS[id]}>
            <div class="flex max-w-3xl flex-col gap-y-10">
                <Section />
            </div>
        </Page>
    );
}
