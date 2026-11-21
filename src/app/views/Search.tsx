import { usePaged } from '../hooks';
import * as api from '../sc/api';
import type { SCItem, SCPlaylist, SCTrack, SCUser } from '../sc/types';
import { route, to } from '../router';
import { player } from '../player/player';
import { ctx, playPlaylist, playUser } from '../actions';
import { avatar, compact, playlistArt, trackArt, artistName } from '../util';
import { TrackList } from '../ui/TrackList';
import { CardGrid, PlaylistCard, Shelf, UserCard } from '../ui/Cards';
import { Artwork, Empty, ErrorState, PlayButton, Section, SkeletonCards, SkeletonRows, Tabs } from '../ui/common';
import { Icon } from '../ui/Icon';

type Kind = api.SearchKind;

function TopResult({ item, tracks, q }: { item: SCItem; tracks: SCTrack[]; q: string }) {
    const playing = player.playing.value;
    if (item.kind === 'track') {
        const active = player.current.value?.id === item.id;
        return (
            <div class="top-result" onClick={() => to.track(item.id)}>
                <Artwork src={trackArt(item, 't300x300')} />
                <div class="tr-name">{item.title}</div>
                <div class="tr-kind">
                    <span class="badge">Track</span> {artistName(item)}
                </div>
                <div class="top-play">
                    <PlayButton
                        playing={active && playing}
                        onClick={() => player.playTrack(item, ctx.search(q), tracks)}
                        size="lg"
                    />
                </div>
            </div>
        );
    }
    if (item.kind === 'user') {
        const u = item as SCUser;
        return (
            <div class="top-result" onClick={() => to.user(u.id)}>
                <Artwork src={avatar(u, 't300x300')} round />
                <div class="tr-name">
                    {u.username} {u.verified && <Icon name="verified" class="verified" />}
                </div>
                <div class="tr-kind">
                    <span class="badge">Artist</span> {compact(u.followers_count)} followers
                </div>
                <div class="top-play">
                    <PlayButton playing={false} onClick={() => playUser(u)} size="lg" />
                </div>
            </div>
        );
    }
    const p = item as SCPlaylist;
    return (
        <div class="top-result" onClick={() => to.playlist(p.id)}>
            <Artwork src={playlistArt(p)} />
            <div class="tr-name">{p.title}</div>
            <div class="tr-kind">
                <span class="badge">{p.is_album ? 'Album' : 'Playlist'}</span> {p.user?.username}
            </div>
            <div class="top-play">
                <PlayButton playing={false} onClick={() => playPlaylist(p)} size="lg" />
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
        <div class="page">
            <div class="page-title">
                <h1>
                    <span class="dim">Results for</span> {q}
                </h1>
            </div>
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
            {results.error && !results.items.length ? (
                <ErrorState error={results.error} retry={results.reload} />
            ) : null}
            {!results.loading && !results.items.length && !results.error && (
                <Empty icon="search" title="No results">
                    Try different words, or paste a soundcloud.com link.
                </Empty>
            )}
            {results.loading &&
                !results.items.length &&
                (kind === 'tracks' || kind === 'all' ? <SkeletonRows /> : <SkeletonCards />)}

            {kind === 'all' && results.items.length > 0 && (
                <>
                    <div class="search-top">
                        <Section title="Top result">
                            <TopResult item={results.items[0]} tracks={tracks} q={q} />
                        </Section>
                        {tracks.length > 0 && (
                            <Section title="Tracks" action={{ label: 'Show all', run: () => setKind('tracks') }}>
                                <TrackList tracks={tracks.slice(0, 5)} context={ctx.search(q)} showIndex={false} />
                            </Section>
                        )}
                    </div>
                    {users.length > 0 && (
                        <Section title="Artists" action={{ label: 'Show all', run: () => setKind('users') }}>
                            <Shelf>
                                {users.map((u) => (
                                    <UserCard key={u.id} user={u} />
                                ))}
                            </Shelf>
                        </Section>
                    )}
                    {playlists.length > 0 && (
                        <Section
                            title="Playlists and albums"
                            action={{ label: 'Show all', run: () => setKind('playlists') }}
                        >
                            <Shelf>
                                {playlists.map((p) => (
                                    <PlaylistCard key={p.id} playlist={p} />
                                ))}
                            </Shelf>
                        </Section>
                    )}
                    {tracks.length > 5 && (
                        <Section title="More tracks">
                            <TrackList tracks={tracks.slice(5)} context={ctx.search(q)} showIndex={false} />
                        </Section>
                    )}
                </>
            )}

            {kind === 'tracks' && (
                <>
                    <TrackList
                        tracks={tracks}
                        context={ctx.search(q)}
                        onEnd={results.hasMore ? results.more : undefined}
                    />
                    {results.loading && tracks.length > 0 && <SkeletonRows count={3} />}
                </>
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
                <button type="button" class="btn load-more" onClick={results.more}>
                    Show more
                </button>
            )}
        </div>
    );
}
