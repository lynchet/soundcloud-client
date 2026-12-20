import type { ComponentChildren } from 'preact';
import { usePaged } from '../hooks';
import * as api from '../sc/api';
import type { SCItem, SCPlaylist, SCTrack, SCUser } from '../sc/types';
import { route, to } from '../router';
import { searchOpen } from '../state';
import { player } from '../player/player';
import { ctx, playPlaylist, playUser } from '../actions';
import { artistName, avatar, compact, playlistArt, trackArt } from '../util';
import { TrackList } from '../ui/TrackList';
import { CardGrid, PlaylistCard, ShelfSection, UserCard } from '../ui/Cards';
import { Artwork, ErrorState, PlayButton, SkeletonCards, SkeletonRows } from '../ui/common';
import { Icon } from '../ui/Icon';
import { Button, EmptyState, Headline, Page, Pill, Section, Tabs } from '../ui/orbit';

type Kind = api.SearchKind;

/** The best match, as a large Polar card with its play button. */
function TopResult({ item, tracks, q }: { item: SCItem; tracks: SCTrack[]; q: string }) {
    const playing = player.playing.value;
    let art: string;
    let title: ComponentChildren;
    let kind: string;
    let sub: ComponentChildren;
    let open: () => void;
    let play: () => void;
    let live = false;
    let round = false;
    if (item.kind === 'track') {
        live = player.current.value?.id === item.id && playing;
        art = trackArt(item, 't300x300');
        title = item.title;
        kind = 'Track';
        sub = artistName(item);
        open = () => to.track(item.id);
        play = () => (live ? player.toggle() : player.playTrack(item, ctx.search(q), tracks));
    } else if (item.kind === 'user') {
        const u = item as SCUser;
        art = avatar(u, 't300x300');
        round = true;
        title = (
            <>
                {u.username}
                {u.verified && <Icon name="verified" class="size-5 text-blue-500" />}
            </>
        );
        kind = 'Artist';
        sub = `${compact(u.followers_count)} followers`;
        open = () => to.user(u.id);
        play = () => playUser(u);
    } else {
        const p = item as SCPlaylist;
        art = playlistArt(p);
        title = p.title;
        kind = p.is_album ? 'Album' : 'Playlist';
        sub = p.user?.username;
        open = () => to.playlist(p.id);
        play = () => playPlaylist(p);
    }
    return (
        <div
            role="link"
            tabIndex={0}
            class="group relative flex h-full cursor-pointer flex-col gap-y-6 rounded-xl bg-gray-50 p-6 transition-colors hover:bg-gray-100 dark:bg-polar-800 dark:hover:bg-polar-700"
            onClick={open}
            onKeyDown={(e) => e.key === 'Enter' && open()}
        >
            <Artwork src={art} round={round} class={round ? 'size-24' : 'size-24 rounded-lg'} />
            <div class="flex min-w-0 flex-col gap-y-2">
                <div class="flex min-w-0 items-center gap-x-2 truncate text-2xl font-normal text-black dark:text-white">
                    {title}
                </div>
                <div class="flex min-w-0 items-center gap-x-2 text-sm text-gray-500 dark:text-polar-400">
                    <Pill class="dark:bg-polar-700">{kind}</Pill>
                    <span class="truncate">{sub}</span>
                </div>
            </div>
            <div
                class={
                    live
                        ? 'absolute right-5 bottom-5'
                        : 'absolute right-5 bottom-5 translate-y-1 opacity-0 transition-[opacity,translate] group-hover:translate-y-0 group-hover:opacity-100'
                }
            >
                <PlayButton playing={live} onClick={play} size="lg" />
            </div>
        </div>
    );
}

export function Search() {
    const q = route.value.params?.q ?? '';
    const kind = (route.value.params?.kind ?? 'all') as Kind;
    const results = usePaged<SCItem>(() => api.search(q, kind), [q, kind]);
    const setKind = (k: Kind) => to.search(q, k);

    const tracks = results.items.filter((i): i is SCTrack => i.kind === 'track');
    const users = results.items.filter((i): i is SCUser => i.kind === 'user');
    const playlists = results.items.filter(
        (i): i is SCPlaylist => i.kind === 'playlist' || i.kind === 'system-playlist',
    );

    return (
        <Page
            title={<Headline class="truncate">{q}</Headline>}
            description="Results from SoundCloud"
            titleActions={
                <Button variant="secondary" onClick={() => (searchOpen.value = true)}>
                    <Icon name="search" class="size-4" /> New search
                </Button>
            }
            header={
                <Tabs<Kind>
                    value={kind}
                    onChange={setKind}
                    options={[
                        ['all', 'All'],
                        ['tracks', 'Tracks'],
                        ['users', 'Artists'],
                        ['playlists', 'Playlists'],
                        ['albums', 'Albums'],
                    ]}
                />
            }
        >
            {results.error && !results.items.length ? (
                <ErrorState error={results.error} retry={results.reload} />
            ) : null}
            {!results.loading && !results.items.length && !results.error && (
                <EmptyState icon="search" title="No results">
                    Try different words, or paste a soundcloud.com link.
                </EmptyState>
            )}
            {results.loading &&
                !results.items.length &&
                (kind === 'tracks' || kind === 'all' ? <SkeletonRows /> : <SkeletonCards />)}

            {kind === 'all' && results.items.length > 0 && (
                <>
                    <div class="grid grid-cols-1 gap-8 @4xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                        <Section title="Top result">
                            <TopResult item={results.items[0]} tracks={tracks} q={q} />
                        </Section>
                        {tracks.length > 0 && (
                            <Section title="Tracks" action={{ label: 'Show all', run: () => setKind('tracks') }}>
                                <TrackList tracks={tracks.slice(0, 4)} context={ctx.search(q)} showIndex={false} />
                            </Section>
                        )}
                    </div>
                    {users.length > 0 && (
                        <ShelfSection title="Artists" action={{ label: 'Show all', run: () => setKind('users') }}>
                            {users.map((u) => (
                                <UserCard key={u.id} user={u} />
                            ))}
                        </ShelfSection>
                    )}
                    {playlists.length > 0 && (
                        <ShelfSection
                            title="Playlists and albums"
                            action={{ label: 'Show all', run: () => setKind('playlists') }}
                        >
                            {playlists.map((p) => (
                                <PlaylistCard key={p.id} playlist={p} />
                            ))}
                        </ShelfSection>
                    )}
                    {tracks.length > 4 && (
                        <Section title="More tracks">
                            <TrackList tracks={tracks.slice(4)} context={ctx.search(q)} showIndex={false} />
                        </Section>
                    )}
                </>
            )}

            {kind === 'tracks' && (
                <div class="flex flex-col gap-y-3">
                    <TrackList
                        tracks={tracks}
                        context={ctx.search(q)}
                        onEnd={results.hasMore ? results.more : undefined}
                    />
                    {results.loading && tracks.length > 0 && <SkeletonRows count={3} />}
                </div>
            )}
            {kind === 'users' && (
                <CardGrid>
                    {users.map((u) => (
                        <UserCard key={u.id} user={u} />
                    ))}
                </CardGrid>
            )}
            {(kind === 'playlists' || kind === 'albums') && (
                <CardGrid>
                    {playlists.map((p) => (
                        <PlaylistCard key={p.id} playlist={p} />
                    ))}
                </CardGrid>
            )}
            {kind !== 'tracks' && kind !== 'all' && results.hasMore && !results.loading && (
                <div class="flex justify-center">
                    <Button variant="secondary" onClick={results.more}>
                        Show more
                    </Button>
                </div>
            )}
        </Page>
    );
}
