import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { navigate, route } from '../router';
import { saveSetting, session, setting, settings, signIn, signOut, toast } from '../state';
import { presence } from '../presence';
import { native } from '../native';
import { useAsync } from '../hooks';
import { avatar, clamp } from '../util';
import { Artwork, Clickable } from '../ui/common';
import { Icon } from '../ui/Icon';

type Section = 'general' | 'playback' | 'discord' | 'lastfm' | 'webhooks' | 'proxy' | 'account' | 'shortcuts' | 'about';

const SECTIONS: { id: Section; title: string; icon: string }[] = [
    { id: 'general', title: 'General', icon: 'settings' },
    { id: 'playback', title: 'Playback', icon: 'wave' },
    { id: 'discord', title: 'Discord', icon: 'discord' },
    { id: 'lastfm', title: 'Last.fm', icon: 'radio' },
    { id: 'webhooks', title: 'Webhooks', icon: 'webhook' },
    { id: 'proxy', title: 'Proxy', icon: 'globe' },
    { id: 'account', title: 'Account', icon: 'user' },
    { id: 'shortcuts', title: 'Shortcuts', icon: 'keyboard' },
    { id: 'about', title: 'About', icon: 'info' },
];

const REPO_URL = 'https://github.com/lynchet/soundcloud-client';
const openExternal = (url: string) => native.invoke('app:open-external', url);

// ---------------------------------------------------------------- controls

function Row({
    title,
    desc,
    children,
    disabled,
}: {
    title: string;
    desc?: ComponentChildren;
    children?: ComponentChildren;
    disabled?: boolean;
}) {
    return (
        <div class={`row ${disabled ? 'disabled' : ''}`}>
            <div class="row-text">
                <div class="row-title">{title}</div>
                {desc && <div class="row-desc">{desc}</div>}
            </div>
            {children && <div class="row-control">{children}</div>}
        </div>
    );
}

function Group({ title, children }: { title?: string; children: ComponentChildren }) {
    return (
        <div class="group">
            {title && <h3>{title}</h3>}
            <div class="card-box">{children}</div>
        </div>
    );
}

function Switch({ k, onChange }: { k: string; onChange?: (v: boolean) => void }) {
    const on = !!settings.value[k];
    return (
        <label class="switch">
            <input
                type="checkbox"
                checked={on}
                onChange={async (e) => {
                    const v = (e.target as HTMLInputElement).checked;
                    await saveSetting(k, v);
                    onChange?.(v);
                }}
            />
            <span />
        </label>
    );
}

function Segmented<T extends string | number>({ k, options }: { k: string; options: [T, string][] }) {
    const value = settings.value[k];
    return (
        <div class="segmented">
            {options.map(([v, label]) => (
                <button
                    type="button"
                    key={String(v)}
                    class={value === v ? 'active' : ''}
                    onClick={() => saveSetting(k, v)}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}

function Text({
    k,
    placeholder,
    secret,
    width,
}: {
    k: string;
    placeholder?: string;
    secret?: boolean;
    width?: string;
}) {
    const [value, setValue] = useState(String(settings.value[k] ?? ''));
    useEffect(() => setValue(String(settings.value[k] ?? '')), [settings.value[k]]);
    return (
        <input
            class="field"
            type={(secret ? 'password' : 'text') as 'text'}
            placeholder={placeholder}
            spellcheck={false}
            value={value}
            style={width ? { width } : undefined}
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
        <div class="range-wrap">
            <input
                type="range"
                class="slider"
                min={min}
                max={max}
                step={step}
                value={value}
                style={{ '--fill': `${pct}%` }}
                onInput={(e) => setValue(Number((e.target as HTMLInputElement).value))}
                onChange={(e) => saveSetting(k, clamp(Number((e.target as HTMLInputElement).value), min, max))}
            />
            <output>{format(value)}</output>
        </div>
    );
}

// ---------------------------------------------------------------- pages

function General() {
    return (
        <>
            <Group title="Appearance">
                <Row title="Theme">
                    <Segmented<string>
                        k="theme"
                        options={[
                            ['dark', 'Dark'],
                            ['light', 'Light'],
                        ]}
                    />
                </Row>
                <Row title="Interface size" desc="Ctrl + and Ctrl − also work.">
                    <Range k="uiScale" min={0.7} max={1.6} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
                </Row>
                <Row title="Sound-reactive glow" desc="The light along the bottom that moves with the music.">
                    <Switch k="glow" />
                </Row>
            </Group>
            <Group title="Startup">
                <Row title="Open on">
                    <select
                        class="field"
                        value={String(settings.value.startPage ?? 'home')}
                        onChange={(e) => saveSetting('startPage', (e.target as HTMLSelectElement).value)}
                    >
                        <option value="home">Home</option>
                        <option value="feed">Feed</option>
                        <option value="library">Library</option>
                        <option value="likes">Likes</option>
                        <option value="history">History</option>
                    </select>
                </Row>
            </Group>
            <Group title="Window">
                <Row title="When I close the window">
                    <Segmented<string>
                        k="closeAction"
                        options={[
                            ['ask', 'Ask'],
                            ['tray', 'Go to tray'],
                            ['quit', 'Quit'],
                        ]}
                    />
                </Row>
                <Row title="Minimize to tray" desc="The minimize button hides the window into the tray.">
                    <Switch k="minimizeToTray" />
                </Row>
                <Row title="Install updates automatically">
                    <Switch k="autoUpdaterEnabled" />
                </Row>
            </Group>
        </>
    );
}

function Playback() {
    return (
        <>
            <Group>
                <Row title="Audio quality" desc="High streams AAC at 160 kbps when SoundCloud has it.">
                    <Segmented<string>
                        k="audioQuality"
                        options={[
                            ['high', 'High'],
                            ['low', 'Data saver'],
                        ]}
                    />
                </Row>
                <Row title="Autoplay" desc="When the queue runs out, keep going with similar tracks.">
                    <Switch k="autoplay" />
                </Row>
            </Group>
            <Group title="Effects">
                <Row title="Remember effects" desc="Keep speed, pitch, reverb and EQ between sessions.">
                    <Switch k="fxRemember" />
                </Row>
                <Row title="Spectrum" desc="Live frequency bars behind the EQ curve.">
                    <Switch k="fxSpectrum" />
                </Row>
            </Group>
            <Group title="Instrumentals">
                <Row
                    title="Vocal remover"
                    desc="Best quality (Mel-Band RoFormer) leaves the least voice behind: a 464 MB download, about a minute per song on a graphics card. Fast (MDX-Net) is a 59 MB download and takes seconds."
                >
                    <Segmented<string>
                        k="instrumentalModel"
                        options={[
                            ['best', 'Best quality'],
                            ['fast', 'Fast'],
                        ]}
                    />
                </Row>
                <Row title="Save without asking" desc="Add finished instrumentals straight to Local files.">
                    <Switch k="instrumentalAutoAdd" />
                </Row>
            </Group>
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

function DiscordPreview() {
    const a = presence.value.activity;
    const [, tick] = useState(0);
    useEffect(() => {
        const t = setInterval(() => tick((n) => n + 1), 1000);
        return () => clearInterval(t);
    }, []);
    if (!a) {
        return (
            <div class="dc-preview">
                <div class="dc-head">Listening to SoundCloud</div>
                <div class="dc-empty">
                    {settings.value.discordRichPresence ? 'Nothing showing. Play a track.' : 'Rich Presence is off.'}
                </div>
            </div>
        );
    }
    const total = a.startTimestamp && a.endTimestamp ? a.endTimestamp - a.startTimestamp : 0;
    const done = total ? clamp(Date.now() - a.startTimestamp!, 0, total) : 0;
    return (
        <div class="dc-preview">
            <div class="dc-head">Listening to SoundCloud</div>
            <div class="dc-body">
                <div class="dc-art" style={a.largeImage ? { backgroundImage: `url("${a.largeImage}")` } : undefined}>
                    {a.smallImage && (
                        <div class="badge">
                            <Icon name={a.paused ? 'pause' : 'logo'} />
                        </div>
                    )}
                </div>
                <div class="dc-text">
                    <div class="l1">{a.details}</div>
                    <div class="l2">{a.state}</div>
                    {a.effects && <div class="l3">{a.effects}</div>}
                    {total > 0 && (
                        <div class="dc-bar">
                            <span>{dcTime(done / 1000)}</span>
                            <div class="track">
                                <div class="fill" style={{ width: `${(done / total) * 100}%` }} />
                            </div>
                            <span>{dcTime(total / 1000)}</span>
                        </div>
                    )}
                </div>
            </div>
            {a.buttons.length > 0 && (
                <div class="dc-buttons">
                    {a.buttons.map((b) => (
                        <div key={b}>{b}</div>
                    ))}
                </div>
            )}
        </div>
    );
}

function Discord() {
    const p = presence.value;
    const on = !!settings.value.discordRichPresence;
    const headline = {
        connected: p.user?.username ?? 'Connected',
        connecting: 'Connecting…',
        disconnected: 'Not connected',
        disabled: 'Off',
    }[p.state];
    const sub =
        p.state === 'connected'
            ? 'Rich Presence is live.'
            : p.state === 'disabled'
              ? 'Turn it on below.'
              : (p.lastError ?? 'Retrying in the background.');
    return (
        <>
            <div class="group">
                <div class="card-box">
                    <div class={`dc-status ${p.state}`}>
                        <div
                            class="dc-avatar"
                            style={p.user?.avatarUrl ? { backgroundImage: `url("${p.user.avatarUrl}")` } : undefined}
                        >
                            {!p.user?.avatarUrl && <Icon name="discord" />}
                        </div>
                        <div class="row-text">
                            <div class="row-title">{headline}</div>
                            <div class="row-desc">{sub}</div>
                        </div>
                        {p.state !== 'disabled' && (
                            <button type="button" class="btn ghost" onClick={() => native.send('presence:reconnect')}>
                                Reconnect
                            </button>
                        )}
                    </div>
                    <DiscordPreview />
                </div>
            </div>
            <Group title="Rich Presence">
                <Row title="Show what I’m listening to" desc="Needs the Discord desktop app running.">
                    <Switch k="discordRichPresence" />
                </Row>
                <Row title="Member list shows" desc="The text after “Listening to”." disabled={!on}>
                    <Segmented<number>
                        k="statusDisplayType"
                        options={[
                            [0, 'SoundCloud'],
                            [1, 'Artist'],
                            [2, 'Track'],
                        ]}
                    />
                </Row>
                <Row title="Show active effects" desc="Adds a line like “Slowed + Reverb · 0.82×”." disabled={!on}>
                    <Switch k="discordShowEffects" />
                </Row>
                <Row title="Keep it up while paused" disabled={!on}>
                    <Switch k="displayWhenIdling" />
                </Row>
                <Row title="SoundCloud icon on the artwork" disabled={!on}>
                    <Switch k="displaySCSmallIcon" />
                </Row>
                <Row
                    title="“Listen on SoundCloud” button"
                    desc="Friends see it. Discord hides your own buttons from you."
                    disabled={!on}
                >
                    <Switch k="displayButtons" />
                </Row>
                <Row
                    title="Split “Artist - Title” uploads"
                    desc="For reposts that put the artist in the title."
                    disabled={!on}
                >
                    <Switch k="trackParserEnabled" />
                </Row>
            </Group>
            <Group title="Advanced">
                <Row
                    title="Application ID"
                    desc={
                        <>
                            Use your own app from the{' '}
                            <a onClick={() => openExternal('https://discord.com/developers/applications')}>
                                developer portal
                            </a>
                            . Leave empty for the default.
                        </>
                    }
                    disabled={!on}
                >
                    <Text k="discordClientId" placeholder="Default" width="200px" />
                </Row>
            </Group>
        </>
    );
}

function LastFm() {
    const on = !!settings.value.lastFmEnabled;
    const connected = !!settings.value.lastFmConnected;
    return (
        <Group>
            <Row title="Scrobble to Last.fm">
                <Switch k="lastFmEnabled" />
            </Row>
            <Row
                title="API key"
                desc={
                    <>
                        Make one at{' '}
                        <a onClick={() => openExternal('https://www.last.fm/api/account/create')}>
                            last.fm/api/account/create
                        </a>
                        . No callback URL needed.
                    </>
                }
                disabled={!on}
            >
                <Text k="lastFmApiKey" placeholder="API key" />
            </Row>
            <Row title="Shared secret" disabled={!on}>
                <Text k="lastFmSecret" placeholder="Shared secret" secret />
            </Row>
            <Row title="Account" desc={connected ? 'Connected.' : 'Not connected yet.'} disabled={!on}>
                {connected ? (
                    <button type="button" class="btn danger" onClick={() => native.invoke('lastfm:disconnect')}>
                        Disconnect
                    </button>
                ) : (
                    <button
                        type="button"
                        class="btn"
                        onClick={async () => {
                            const res = await native.invoke<{ ok: boolean; error?: string }>('lastfm:connect');
                            if (!res.ok) toast(res.error ?? 'Last.fm connection was cancelled', 'error');
                            else toast('Last.fm connected', 'success');
                        }}
                    >
                        Connect
                    </button>
                )}
            </Row>
        </Group>
    );
}

function Webhooks() {
    const on = !!settings.value.webhookEnabled;
    return (
        <Group>
            <Row title="Send tracks to a webhook" desc="Posts the track as JSON once playback passes the threshold.">
                <Switch k="webhookEnabled" />
            </Row>
            <Row title="URL" desc="Discord webhooks work." disabled={!on}>
                <Text k="webhookUrl" placeholder="https://" />
            </Row>
            <Row title="Send after" disabled={!on}>
                <Range k="webhookTriggerPercentage" min={1} max={100} step={1} format={(v) => `${v}%`} />
            </Row>
        </Group>
    );
}

function Proxy() {
    const on = !!settings.value.proxyEnabled;
    return (
        <Group>
            <Row title="Use an HTTP proxy" desc="Covers the SoundCloud API, streams and artwork.">
                <Switch k="proxyEnabled" />
            </Row>
            <Row title="Host" disabled={!on}>
                <Text k="proxyHost" placeholder="127.0.0.1" />
            </Row>
            <Row title="Port" disabled={!on}>
                <Text k="proxyPort" placeholder="8080" width="110px" />
            </Row>
            <Row title="Username" disabled={!on}>
                <Text k="proxyUser" placeholder="Optional" />
            </Row>
            <Row title="Password" disabled={!on}>
                <Text k="proxyPassword" placeholder="Optional" secret />
            </Row>
        </Group>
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
            <Group title="SoundCloud">
                {s.me ? (
                    <div class="account-row">
                        <Artwork src={avatar(s.me, 't120x120')} round />
                        <div class="row-text">
                            <div class="row-title">{s.me.username}</div>
                            <div class="row-desc">
                                <Clickable onClick={() => openExternal(s.me!.permalink_url)}>
                                    {s.me.permalink_url.replace('https://', '')}
                                </Clickable>
                            </div>
                        </div>
                        <button type="button" class="btn danger" onClick={() => signOut()}>
                            Sign out
                        </button>
                    </div>
                ) : (
                    <Row
                        title="Not signed in"
                        desc="Browse and play anything; sign in for your feed, likes and library."
                    >
                        <button type="button" class="btn primary" onClick={() => signIn()}>
                            Sign in
                        </button>
                    </Row>
                )}
            </Group>
            <Group title="Accounts on this PC">
                {accounts.data?.accounts.map((a) => (
                    <div class="row" key={a.id}>
                        <div class="row-text">
                            <div class="row-title">{a.name}</div>
                            <div class="row-desc">{a.id === 'default' ? 'Main profile' : 'Separate login'}</div>
                        </div>
                        {a.id === accounts.data!.currentAccountId ? (
                            <span class="tag on">Current</span>
                        ) : (
                            <button type="button" class="btn" onClick={() => native.send('accounts:switch', a.id)}>
                                Switch
                            </button>
                        )}
                    </div>
                ))}
                <Row title="Add another account" desc="Restarts with a fresh login; switch back any time.">
                    <button type="button" class="btn" onClick={() => native.send('accounts:add')}>
                        <Icon name="plus" /> Add
                    </button>
                </Row>
            </Group>
        </>
    );
}

function Shortcuts() {
    const info = useAsync(
        () => native.invoke<{ shortcuts: { description: string; accelerator: string }[] }>('app:info'),
        [],
    );
    const pretty = (acc: string) =>
        acc.replace('CommandOrControl', 'Ctrl').replace('ArrowLeft', '←').replace('ArrowRight', '→').split('+');
    const rows = [
        { description: 'Play / pause', accelerator: 'Space' },
        { description: 'Seek back / forward 5 s', accelerator: 'Shift+←' },
        ...(info.data?.shortcuts ?? []).filter(
            (s, i, all) => all.findIndex((x) => x.description === s.description) === i,
        ),
    ];
    return (
        <Group>
            <table class="kbd-table">
                <tbody>
                    {rows.map((s) => (
                        <tr key={s.description}>
                            <td>{s.description}</td>
                            <td>
                                {pretty(s.accelerator).map((k) => (
                                    <kbd key={k}>{k}</kbd>
                                ))}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </Group>
    );
}

function About() {
    const info = useAsync(() => native.invoke<{ version: string; electron: string; chrome: string }>('app:info'), []);
    return (
        <Group>
            <div class="about-hero">
                <Icon name="logo" />
                <div>
                    <h3>SoundCloud Client</h3>
                    <p>
                        v{info.data?.version ?? '?'} · Electron {info.data?.electron ?? '?'} · Chromium{' '}
                        {info.data?.chrome ?? '?'}
                    </p>
                </div>
            </div>
            <Row title="Source code">
                <button type="button" class="btn" onClick={() => openExternal(REPO_URL)}>
                    <Icon name="external" /> GitHub
                </button>
            </Row>
        </Group>
    );
}

export function Settings() {
    const section = (route.value.params?.section ?? 'general') as Section;
    const go = (id: Section) => navigate({ name: 'settings', params: { section: id } });
    const Page =
        {
            general: General,
            playback: Playback,
            discord: Discord,
            lastfm: LastFm,
            webhooks: Webhooks,
            proxy: Proxy,
            account: Account,
            shortcuts: Shortcuts,
            about: About,
        }[section] ?? General;
    const title = SECTIONS.find((s) => s.id === section)?.title ?? 'Settings';
    return (
        <div class="page settings-page">
            <nav class="settings-nav">
                <h1>Settings</h1>
                {SECTIONS.map((s) => (
                    <button type="button" key={s.id} class={s.id === section ? 'active' : ''} onClick={() => go(s.id)}>
                        <Icon name={s.icon} />
                        {s.title}
                    </button>
                ))}
            </nav>
            <div class="settings-body">
                <h2>{title}</h2>
                <Page />
            </div>
        </div>
    );
}

export const settingFallback = setting;
