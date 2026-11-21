import { useState } from 'preact/hooks';
import { usePaged } from '../hooks';
import * as api from '../sc/api';
import type { SCPlaylist, SCStreamItem, SCTrack, SCUser } from '../sc/types';
import { likedTracks, session, signIn } from '../state';
import { player } from '../player/player';
import { ctx } from '../actions';
import { timeAgo } from '../util';
import { TrackList } from '../ui/TrackList';
import { CardGrid, PlaylistCard, Shelf, UserCard } from '../ui/Cards';
import { Empty, ErrorState, Section, SkeletonCards, SkeletonRows, Tabs } from '../ui/common';
import { Icon } from '../ui/Icon';
import { PageTitle } from './shared';

function SignInGate({ what }: { what: string }) {
    return (
        <div class="page">
            <Empty
                icon="user"
                title={`Sign in to see ${what}`}
                action={{ label: 'Sign in with SoundCloud', run: () => signIn() }}
            >
                Your feed, likes, playlists and history come straight from your SoundCloud account.
            </Empty>
        </div>
    );
}

function PlayAllButtons({ tracks, context }: { tracks: SCTrack[]; context: ReturnType<typeof ctx.likes> }) {
    if (!tracks.length) return null;
    return (
        <div class="page-actions">
            <button type="button" class="btn primary" onClick={() => player.play(tracks, 0, context)}>
                <Icon name="play" /> Play
            </button>
            <button
                type="button"
                class="btn"
                onClick={() => {
                    if (!player.shuffle.value) player.shuffle.value = true;
                    player.play(tracks, Math.floor(Math.random() * tracks.length), context);
                }}
            >
                <Icon name="shuffle" /> Shuffle
            </button>
        </div>
    );
}

// ---------------------------------------------------------------- feed

export function Feed() {
    const loggedIn = session.value.loggedIn;
    const feed = usePaged<SCStreamItem>(() => api.stream(), [loggedIn]);
    if (!loggedIn) return <SignInGate what="your feed" />;

    const trackItems = feed.items.filter((i) => i.track);
    const tracks = trackItems.map((i) => i.track!);
    const playlists = feed.items.filter((i) => i.playlist).map((i) => i.playlist!) as SCPlaylist[];

    return (
        <div class="page">
            <PageTitle sub="New uploads and reposts from people you follow.">Feed</PageTitle>
            {playlists.length > 0 && (
                <Section title="New playlists">
                    <Shelf>
                        {playlists.map((p) => (
                            <PlaylistCard key={p.id} playlist={p} />
                        ))}
                    </Shelf>
                </Section>
            )}
            <Section title={playlists.length ? 'Tracks' : undefined}>
                {feed.error && !tracks.length ? <ErrorState error={feed.error} retry={feed.reload} /> : null}
                <TrackList
                    tracks={tracks}
                    context={ctx.feed()}
                    showIndex={false}
                    meta={(_t, i) => {
                        const item = trackItems[i];
                        const repost = item?.type === 'track-repost';
                        return {
                            note: repost ? `reposted by ${item.user.username}` : undefined,
                            detail: timeAgo(item?.created_at),
                        };
                    }}
                    onEnd={feed.hasMore ? feed.more : undefined}
                />
                {feed.loading && <SkeletonRows count={tracks.length ? 3 : 10} />}
            </Section>
        </div>
    );
}

// ---------------------------------------------------------------- likes

export function Likes() {
    const me = session.value.me;
    const likes = usePaged<{ created_at: string; track: SCTrack }, { at: string; track: SCTrack }>(
        () => (me ? api.trackLikes(me.id) : Promise.resolve({ collection: [], next_href: null })),
        [me?.id],
        (x) => (x.track ? { at: x.created_at, track: x.track } : null),
    );
    if (!me) return <SignInGate what="your likes" />;
    const tracks = likes.items.map((x) => x.track);
    return (
        <div class="page">
            <PageTitle sub={`${likedTracks.value.size.toLocaleString()} tracks`}>Liked tracks</PageTitle>
            <PlayAllButtons tracks={tracks} context={ctx.likes()} />
            {likes.error && !tracks.length ? <ErrorState error={likes.error} retry={likes.reload} /> : null}
            {!likes.loading && !tracks.length && !likes.error && (
                <Empty icon="heart" title="No likes yet">
                    Tap the heart on any track and it shows up here.
                </Empty>
            )}
            <TrackList
                tracks={tracks}
                context={ctx.likes()}
                meta={(_t, i) => ({ detail: timeAgo(likes.items[i]?.at) })}
                onEnd={likes.hasMore ? likes.more : undefined}
            />
            {likes.loading && <SkeletonRows count={tracks.length ? 3 : 12} />}
        </div>
    );
}

// ---------------------------------------------------------------- history

export function History() {
    const loggedIn = session.value.loggedIn;
    const history = usePaged<{ played_at: number; track: SCTrack }, { at: number; track: SCTrack }>(
        () => api.playHistory(),
        [loggedIn],
        (x) => (x.track ? { at: x.played_at, track: x.track } : null),
    );
    if (!loggedIn) return <SignInGate what="your history" />;
    const tracks = history.items.map((x) => x.track);
    return (
        <div class="page">
            <PageTitle sub="Everything you played, newest first.">History</PageTitle>
            <PlayAllButtons tracks={tracks} context={ctx.history()} />
            {history.error && !tracks.length ? <ErrorState error={history.error} retry={history.reload} /> : null}
            <TrackList
                tracks={tracks}
                context={ctx.history()}
                showIndex={false}
                meta={(_t, i) => ({ detail: timeAgo(history.items[i]?.at) })}
                onEnd={history.hasMore ? history.more : undefined}
            />
            {history.loading && <SkeletonRows count={tracks.length ? 3 : 12} />}
        </div>
    );
}

// ---------------------------------------------------------------- library

type LibTab = 'playlists' | 'albums' | 'following';

export function Library() {
    const me = session.value.me;
    const [tab, setTab] = useState<LibTab>('playlists');
    const lib = usePaged(
        () => api.library(),
        [me?.id],
        (x: { type: string; playlist?: SCPlaylist; system_playlist?: SCPlaylist }) =>
            x.playlist ?? x.system_playlist ?? null,
    );
    const follows = usePaged<SCUser>(
        () =>
            me && tab === 'following' ? api.followings(me.id) : Promise.resolve({ collection: [], next_href: null }),
        [me?.id, tab === 'following'],
    );
    if (!me) return <SignInGate what="your library" />;

    const albums = lib.items.filter((p) => p.is_album || p.set_type === 'album');
    const playlists = lib.items.filter((p) => !(p.is_album || p.set_type === 'album'));
    const shown = tab === 'albums' ? albums : playlists;

    return (
        <div class="page">
            <PageTitle>Library</PageTitle>
            <Tabs<LibTab>
                value={tab}
                onChange={setTab}
                options={[
                    ['playlists', 'Playlists'],
                    ['albums', 'Albums'],
                    ['following', 'Following'],
                ]}
            />
            {tab === 'following' ? (
                <>
                    <CardGrid>
                        {follows.items.map((u) => (
                            <UserCard key={u.id} user={u} />
                        ))}
                    </CardGrid>
                    {follows.loading && <SkeletonCards />}
                    {follows.hasMore && !follows.loading && (
                        <button type="button" class="btn load-more" onClick={follows.more}>
                            Show more
                        </button>
                    )}
                </>
            ) : (
                <>
                    {lib.error && !lib.items.length ? <ErrorState error={lib.error} retry={lib.reload} /> : null}
                    {!lib.loading && !shown.length && !lib.error && (
                        <Empty
                            icon={tab === 'albums' ? 'disc' : 'listMusic'}
                            title={tab === 'albums' ? 'No albums saved' : 'No playlists yet'}
                        >
                            Playlists you make or like on SoundCloud appear here.
                        </Empty>
                    )}
                    <CardGrid>
                        {shown.map((p) => (
                            <PlaylistCard key={`${p.kind}-${p.id}`} playlist={p} />
                        ))}
                    </CardGrid>
                    {lib.loading && <SkeletonCards />}
                    {lib.hasMore && !lib.loading && (
                        <button type="button" class="btn load-more" onClick={lib.more}>
                            Show more
                        </button>
                    )}
                </>
            )}
        </div>
    );
}
