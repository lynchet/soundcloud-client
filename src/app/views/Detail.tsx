import { useState } from 'preact/hooks';
import { useAsync, usePaged } from '../hooks';
import * as api from '../sc/api';
import type { SCPlaylist, SCStreamItem, SCTrack } from '../sc/types';
import { route, to } from '../router';
import { player } from '../player/player';
import {
    following,
    likedPlaylists,
    likedTracks,
    reposted,
    session,
    toggleFollow,
    togglePlaylistLike,
    toggleRepost,
    toggleTrackLike,
} from '../state';
import { copyLink, ctx, loadPlaylist, openMenu, playlistMenu, playUser, startStation, trackMenu } from '../actions';
import { native } from '../native';
import { art, artistName, avatar, compact, duration, longDuration, playlistArt, timeAgo, trackArt } from '../util';
import { TrackList } from '../ui/TrackList';
import { CardGrid, PlaylistCard, Shelf, UserCard } from '../ui/Cards';
import {
    Artwork,
    Clickable,
    Empty,
    ErrorState,
    IconButton,
    PlayButton,
    Section,
    SkeletonCards,
    SkeletonRows,
    Spinner,
    Tabs,
} from '../ui/common';
import { Icon } from '../ui/Icon';
import { Hero, RichText } from './shared';

const openExternal = (url: string) => native.invoke('app:open-external', url);

// ---------------------------------------------------------------- track

export function TrackPage() {
    const id = route.value.params?.id ?? '';
    const t = useAsync(() => api.track(id), [id]);
    const related = useAsync(() => api.relatedTracks(Number(id)).then((p) => p.collection), [id]);
    const comments = useAsync(() => api.trackComments(Number(id)).then((p) => p.collection), [id]);
    const inPlaylists = useAsync(() => api.trackInPlaylists(Number(id)).then((p) => p.collection), [id]);

    if (t.error)
        return (
            <div class="page">
                <ErrorState error={t.error} retry={t.reload} />
            </div>
        );
    if (!t.data)
        return (
            <div class="page center">
                <Spinner />
            </div>
        );
    const track = t.data;
    const active = player.current.value?.id === track.id;
    const liked = likedTracks.value.has(track.id);
    const isMine = session.value.me?.id === track.user_id;
    const tags = (track.tag_list ?? '').match(/"[^"]+"|\S+/g)?.map((x) => x.replace(/"/g, '')) ?? [];

    return (
        <div class="page detail">
            <Hero
                art={trackArt(track, 't500x500')}
                kind={track.genre ? <span class="badge">{track.genre}</span> : 'Track'}
                title={track.title}
                actions={
                    <>
                        <PlayButton
                            size="xl"
                            playing={active && player.playing.value}
                            onClick={() =>
                                active
                                    ? player.toggle()
                                    : player.playTrack(track, ctx.track(track), [track, ...(related.data ?? [])])
                            }
                        />
                        <IconButton
                            icon={liked ? 'heartFill' : 'heart'}
                            label={liked ? 'Remove from likes' : 'Like'}
                            class={liked ? 'liked' : ''}
                            onClick={() => toggleTrackLike(track.id)}
                            size="lg"
                        />
                        {!isMine && session.value.me && (
                            <IconButton
                                icon="repost"
                                label="Repost"
                                active={reposted.value.has(track.id)}
                                onClick={() => toggleRepost(track.id)}
                                size="lg"
                            />
                        )}
                        <IconButton
                            icon="station"
                            label="Start station"
                            onClick={() => startStation(track)}
                            size="lg"
                        />
                        <IconButton icon="more" label="More" onClick={(e) => openMenu(e, trackMenu(track))} size="lg" />
                    </>
                }
            >
                <Clickable class="hero-user" onClick={() => to.user(track.user_id)}>
                    <Artwork src={avatar(track.user, 't67x67')} round />
                    {artistName(track)}
                </Clickable>
                <span>{timeAgo(track.display_date || track.created_at)}</span>
                <span>{duration(track.full_duration ?? track.duration)}</span>
                <span>
                    <Icon name="play" /> {compact(track.playback_count)}
                </span>
                <span>
                    <Icon name="heart" /> {compact(track.likes_count)}
                </span>
                {track.policy === 'SNIP' && <span class="badge">Preview</span>}
            </Hero>

            <div class="detail-grid">
                <div class="detail-main">
                    {track.description?.trim() && (
                        <Section title="About">
                            <RichText text={track.description} onLink={openExternal} />
                        </Section>
                    )}
                    {tags.length > 0 && (
                        <div class="tags">
                            {tags.slice(0, 12).map((tag) => (
                                <button type="button" key={tag} class="chip" onClick={() => to.search(tag)}>
                                    #{tag}
                                </button>
                            ))}
                        </div>
                    )}
                    <Section title="Related tracks">
                        {related.loading ? (
                            <SkeletonRows count={5} />
                        ) : related.data?.length ? (
                            <TrackList tracks={related.data} context={ctx.related(track)} showIndex={false} />
                        ) : (
                            <p class="muted">No related tracks.</p>
                        )}
                    </Section>
                </div>
                <aside class="detail-side">
                    <Section title={`Comments${track.comment_count ? ` · ${compact(track.comment_count)}` : ''}`}>
                        {comments.loading && <SkeletonRows count={4} />}
                        {comments.data && !comments.data.length && <p class="muted">No comments yet.</p>}
                        <div class="comments">
                            {comments.data?.map((c) => (
                                <div class="comment" key={c.id}>
                                    <button type="button" class="comment-avatar" onClick={() => to.user(c.user.id)}>
                                        <Artwork src={avatar(c.user, 't67x67')} round />
                                    </button>
                                    <div>
                                        <div class="comment-head">
                                            <Clickable onClick={() => to.user(c.user.id)}>{c.user.username}</Clickable>
                                            {c.timestamp !== null && (
                                                <button
                                                    type="button"
                                                    class="comment-at"
                                                    onClick={() =>
                                                        active
                                                            ? player.seek(c.timestamp!)
                                                            : player.playTrack(track, ctx.track(track))
                                                    }
                                                >
                                                    {duration(c.timestamp)}
                                                </button>
                                            )}
                                            <span class="muted">{timeAgo(c.created_at)}</span>
                                        </div>
                                        <div class="comment-body">{c.body}</div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </Section>
                    {inPlaylists.data && inPlaylists.data.length > 0 && (
                        <Section title="In playlists">
                            <div class="mini-list">
                                {inPlaylists.data.slice(0, 5).map((p) => (
                                    <button
                                        type="button"
                                        key={p.id}
                                        class="mini-item"
                                        onClick={() => to.playlist(p.id)}
                                    >
                                        <Artwork src={playlistArt(p, 't67x67')} />
                                        <span>
                                            <strong>{p.title}</strong>
                                            <small>{p.user?.username}</small>
                                        </span>
                                    </button>
                                ))}
                            </div>
                        </Section>
                    )}
                </aside>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------- playlist

export function PlaylistPage() {
    const id = route.value.params?.id ?? '';
    const data = useAsync(() => loadPlaylist(id), [id]);
    if (data.error)
        return (
            <div class="page">
                <ErrorState error={data.error} retry={data.reload} />
            </div>
        );
    if (!data.data)
        return (
            <div class="page center">
                <Spinner />
            </div>
        );
    const { playlist, tracks } = data.data;
    const context = ctx.playlist(playlist);
    const isSystem = playlist.kind === 'system-playlist';
    const liked = likedPlaylists.value.has(playlist.id);
    const kind = isSystem ? 'Made for you' : playlist.is_album || playlist.set_type === 'album' ? 'Album' : 'Playlist';
    const total = tracks.reduce((sum, t) => sum + (t.full_duration ?? t.duration ?? 0), 0);
    const active = player.context.value?.label === playlist.title && player.playing.value;

    return (
        <div class="page detail">
            <Hero
                art={playlistArt(playlist, 't500x500')}
                kind={kind}
                title={playlist.title}
                actions={
                    <>
                        <PlayButton
                            size="xl"
                            playing={active}
                            onClick={() => (active ? player.toggle() : player.play(tracks, 0, context))}
                        />
                        <IconButton
                            icon="shuffle"
                            label="Shuffle play"
                            size="lg"
                            onClick={() => {
                                player.shuffle.value = true;
                                player.play(tracks, Math.floor(Math.random() * tracks.length), context);
                            }}
                        />
                        {!isSystem && (
                            <IconButton
                                icon={liked ? 'heartFill' : 'heart'}
                                label={liked ? 'Remove from library' : 'Save to library'}
                                class={liked ? 'liked' : ''}
                                onClick={() => togglePlaylistLike(playlist.id)}
                                size="lg"
                            />
                        )}
                        <IconButton
                            icon="more"
                            label="More"
                            onClick={(e) => openMenu(e, playlistMenu(playlist))}
                            size="lg"
                        />
                    </>
                }
            >
                {playlist.user && (
                    <Clickable class="hero-user" onClick={() => to.user(playlist.user!.id)}>
                        <Artwork src={avatar(playlist.user, 't67x67')} round />
                        {playlist.user.username}
                    </Clickable>
                )}
                {(playlist.short_description || (isSystem && playlist.description)) && (
                    <span>{playlist.short_description || playlist.description}</span>
                )}
                <span>{tracks.length} tracks</span>
                {total > 0 && <span>{longDuration(total)}</span>}
                {playlist.release_date && <span>{new Date(playlist.release_date).getFullYear()}</span>}
            </Hero>
            {!isSystem && playlist.description?.trim() && (
                <div class="detail-desc">
                    <RichText text={playlist.description} onLink={openExternal} />
                </div>
            )}
            {tracks.length ? (
                <TrackList tracks={tracks} context={context} />
            ) : (
                <Empty icon="listMusic" title="This playlist is empty" />
            )}
        </div>
    );
}

// ---------------------------------------------------------------- user

type UserTab = 'popular' | 'tracks' | 'albums' | 'playlists' | 'reposts' | 'likes';

function UserTracks({
    load,
    depKey,
    context,
}: {
    load: () => Promise<{ collection: SCTrack[]; next_href: string | null }>;
    depKey: string;
    context: ReturnType<typeof ctx.user>;
}) {
    const list = usePaged<SCTrack>(load, [depKey]);
    if (list.error && !list.items.length) return <ErrorState error={list.error} retry={list.reload} />;
    if (!list.loading && !list.items.length) return <p class="muted">Nothing here yet.</p>;
    return (
        <>
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </>
    );
}

export function UserPage() {
    const id = route.value.params?.id ?? '';
    const tab = (route.value.params?.tab ?? 'popular') as UserTab;
    const u = useAsync(() => api.user(id), [id]);
    const [descOpen, setDescOpen] = useState(false);
    const related = useAsync(() => api.relatedArtists(Number(id)).then((p) => p.collection), [id]);

    if (u.error)
        return (
            <div class="page">
                <ErrorState error={u.error} retry={u.reload} />
            </div>
        );
    if (!u.data)
        return (
            <div class="page center">
                <Spinner />
            </div>
        );
    const user = u.data;
    const isMe = session.value.me?.id === user.id;
    const followed = following.value.has(user.id);
    const banner = user.visuals?.visuals?.[0]?.visual_url;
    const context = ctx.user(user);
    const setTab = (t: UserTab) => to.user(user.id, t);

    return (
        <div class="page detail user">
            <Hero
                art={avatar(user, 't500x500')}
                round
                banner={banner ? art(banner, 'original') : undefined}
                kind={
                    <>
                        {user.verified && (
                            <span class="verified-label">
                                <Icon name="verified" class="verified" /> Verified artist
                            </span>
                        )}
                        {!user.verified && 'Profile'}
                    </>
                }
                title={user.username}
                actions={
                    <>
                        <PlayButton
                            size="xl"
                            playing={false}
                            onClick={() => playUser(user)}
                            label="Play popular tracks"
                        />
                        {!isMe && (
                            <button
                                type="button"
                                class={`btn ${followed ? '' : 'primary'}`}
                                onClick={() => toggleFollow(user.id)}
                            >
                                <Icon name={followed ? 'userCheck' : 'userPlus'} />
                                {followed ? 'Following' : 'Follow'}
                            </button>
                        )}
                        <IconButton
                            icon="link"
                            label="Copy link"
                            onClick={() => copyLink(user.permalink_url)}
                            size="lg"
                        />
                        <IconButton
                            icon="external"
                            label="Open on soundcloud.com"
                            onClick={() => openExternal(user.permalink_url)}
                            size="lg"
                        />
                    </>
                }
            >
                {user.full_name && <span>{user.full_name}</span>}
                {(user.city || user.country_code) && (
                    <span>{[user.city, user.country_code].filter(Boolean).join(', ')}</span>
                )}
                <span>
                    <strong>{compact(user.followers_count)}</strong> followers
                </span>
                <span>
                    <strong>{compact(user.followings_count)}</strong> following
                </span>
                <span>
                    <strong>{compact(user.track_count)}</strong> tracks
                </span>
            </Hero>

            {user.description?.trim() && (
                <div class={`detail-desc ${descOpen ? 'open' : ''}`}>
                    <RichText text={user.description} onLink={openExternal} />
                    {user.description.length > 240 && (
                        <button type="button" class="link-btn" onClick={() => setDescOpen(!descOpen)}>
                            {descOpen ? 'Show less' : 'Show more'}
                        </button>
                    )}
                </div>
            )}

            <Tabs<UserTab>
                value={tab}
                onChange={setTab}
                options={[
                    ['popular', 'Popular'],
                    ['tracks', 'Tracks'],
                    ['albums', 'Albums'],
                    ['playlists', 'Playlists'],
                    ['reposts', 'Reposts'],
                    ['likes', 'Likes'],
                ]}
            />

            {tab === 'popular' && (
                <UserTracks
                    depKey={`${user.id}:popular`}
                    load={() => api.userTopTracks(user.id)}
                    context={{ ...context, label: `${user.username}: popular` }}
                />
            )}
            {tab === 'tracks' && (
                <UserTracks depKey={`${user.id}:tracks`} load={() => api.userTracks(user.id)} context={context} />
            )}
            {(tab === 'albums' || tab === 'playlists') && <UserSets userId={user.id} albums={tab === 'albums'} />}
            {tab === 'reposts' && (
                <UserReposts userId={user.id} context={{ ...context, label: `${user.username}: reposts` }} />
            )}
            {tab === 'likes' && (
                <UserLikes userId={user.id} context={{ ...context, label: `${user.username}: likes` }} />
            )}

            {related.data && related.data.length > 0 && (
                <Section title="Fans also like">
                    <Shelf>
                        {related.data.map((r) => (
                            <UserCard key={r.id} user={r} />
                        ))}
                    </Shelf>
                </Section>
            )}
        </div>
    );
}

function UserSets({ userId, albums }: { userId: number; albums: boolean }) {
    const list = usePaged<SCPlaylist>(
        () => (albums ? api.userAlbums(userId) : api.userPlaylists(userId)),
        [userId, albums],
    );
    if (list.error && !list.items.length) return <ErrorState error={list.error} retry={list.reload} />;
    if (!list.loading && !list.items.length) return <p class="muted">Nothing here yet.</p>;
    return (
        <>
            <CardGrid>
                {list.items.map((p) => (
                    <PlaylistCard key={p.id} playlist={p} />
                ))}
            </CardGrid>
            {list.loading && <SkeletonCards />}
            {list.hasMore && !list.loading && (
                <button type="button" class="btn load-more" onClick={list.more}>
                    Show more
                </button>
            )}
        </>
    );
}

function UserReposts({ userId, context }: { userId: number; context: ReturnType<typeof ctx.user> }) {
    const list = usePaged<SCStreamItem, SCTrack>(
        () => api.userReposts(userId),
        [userId],
        (x) => x.track ?? null,
    );
    if (!list.loading && !list.items.length) return <p class="muted">No reposts yet.</p>;
    return (
        <>
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </>
    );
}

function UserLikes({ userId, context }: { userId: number; context: ReturnType<typeof ctx.user> }) {
    const list = usePaged<{ track?: SCTrack }, SCTrack>(
        () => api.userLikes(userId),
        [userId],
        (x) => x.track ?? null,
    );
    if (!list.loading && !list.items.length) return <p class="muted">No likes to show.</p>;
    return (
        <>
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </>
    );
}
