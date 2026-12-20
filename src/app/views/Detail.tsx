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
import { CardGrid, PlaylistCard, ShelfSection, UserCard } from '../ui/Cards';
import { Artwork, Clickable, ErrorState, MetaLine, PageLoader, SkeletonCards, SkeletonRows } from '../ui/common';
import { Icon } from '../ui/Icon';
import { Avatar, Button, cn, EmptyState, IconButton, List, Page, Pill, Section, Tabs } from '../ui/orbit';
import { Hero, RichText } from './shared';

const openExternal = (url: string) => native.invoke('app:open-external', url);

/** A bare round icon under a hero; it turns white when it is on. */
function HeroIcon({
    icon,
    label,
    onClick,
    on,
}: {
    icon: string;
    label: string;
    onClick: (e: MouseEvent) => void;
    on?: boolean;
}) {
    return <IconButton icon={icon} label={label} onClick={onClick} active={on} size="lg" />;
}

function Quiet({ children }: { children: string }) {
    return <p class="text-sm text-gray-500 dark:text-polar-400">{children}</p>;
}

// ---------------------------------------------------------------- track

export function TrackPage() {
    const id = route.value.params?.id ?? '';
    const t = useAsync(() => api.track(id), [id]);
    const related = useAsync(() => api.relatedTracks(Number(id)).then((p) => p.collection), [id]);
    const comments = useAsync(() => api.trackComments(Number(id)).then((p) => p.collection), [id]);
    const inPlaylists = useAsync(() => api.trackInPlaylists(Number(id)).then((p) => p.collection), [id]);

    if (t.error)
        return (
            <Page>
                <ErrorState error={t.error} retry={t.reload} />
            </Page>
        );
    if (!t.data) return <PageLoader />;
    const track = t.data;
    const active = player.current.value?.id === track.id;
    const playing = active && player.playing.value;
    const liked = likedTracks.value.has(track.id);
    const isMine = session.value.me?.id === track.user_id;
    const tags = (track.tag_list ?? '').match(/"[^"]+"|\S+/g)?.map((x) => x.replace(/"/g, '')) ?? [];

    return (
        <Page>
            <Hero
                art={trackArt(track, 't500x500')}
                kind={
                    <>
                        <Pill>Track</Pill>
                        {track.genre && <Pill>{track.genre}</Pill>}
                        {track.policy === 'SNIP' && <Pill color="yellow">Preview</Pill>}
                    </>
                }
                title={track.title}
                subtitle={
                    <Clickable class="hover:text-black dark:hover:text-white" onClick={() => to.user(track.user_id)}>
                        {artistName(track)}
                    </Clickable>
                }
                meta={
                    <MetaLine
                        items={[
                            timeAgo(track.display_date || track.created_at),
                            duration(track.full_duration ?? track.duration),
                            <>
                                <Icon name="play" /> {compact(track.playback_count)} plays
                            </>,
                            <>
                                <Icon name="heart" /> {compact(track.likes_count)}
                            </>,
                        ]}
                    />
                }
                actions={
                    <>
                        <Button
                            onClick={() =>
                                active
                                    ? player.toggle()
                                    : player.playTrack(track, ctx.track(track), [track, ...(related.data ?? [])])
                            }
                        >
                            <Icon name={playing ? 'pause' : 'play'} filled class="size-3.5" />
                            {playing ? 'Pause' : 'Play'}
                        </Button>
                        <Button variant="secondary" onClick={() => startStation(track)}>
                            <Icon name="station" class="size-4" /> Start station
                        </Button>
                        <HeroIcon
                            icon={liked ? 'heartFill' : 'heart'}
                            label={liked ? 'Remove from likes' : 'Like'}
                            on={liked}
                            onClick={() => toggleTrackLike(track.id)}
                        />
                        {!isMine && session.value.me && (
                            <HeroIcon
                                icon="repost"
                                label={reposted.value.has(track.id) ? 'Remove repost' : 'Repost'}
                                on={reposted.value.has(track.id)}
                                onClick={() => toggleRepost(track.id)}
                            />
                        )}
                        <HeroIcon icon="more" label="More" onClick={(e) => openMenu(e, trackMenu(track))} />
                    </>
                }
            />

            <div class="grid grid-cols-1 gap-10 @5xl:grid-cols-[minmax(0,1fr)_340px]">
                <div class="flex min-w-0 flex-col gap-10">
                    {(track.description?.trim() || tags.length > 0) && (
                        <Section title="About">
                            {track.description?.trim() && <RichText text={track.description} onLink={openExternal} />}
                            {tags.length > 0 && (
                                <div class="flex flex-wrap gap-2">
                                    {tags.slice(0, 12).map((tag) => (
                                        <button
                                            type="button"
                                            key={tag}
                                            class="cursor-pointer rounded-full bg-gray-100 px-3 py-1 text-xs text-gray-600 transition-colors hover:bg-gray-200 hover:text-black dark:bg-polar-800 dark:text-polar-300 dark:hover:bg-polar-700 dark:hover:text-white"
                                            onClick={() => to.search(tag)}
                                        >
                                            #{tag}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </Section>
                    )}
                    <Section title="Related tracks" description="Picked by SoundCloud from listeners of this one.">
                        {related.loading ? (
                            <SkeletonRows count={5} />
                        ) : related.data?.length ? (
                            <TrackList tracks={related.data} context={ctx.related(track)} showIndex={false} />
                        ) : (
                            <Quiet>No related tracks.</Quiet>
                        )}
                    </Section>
                </div>
                <aside class="flex min-w-0 flex-col gap-10">
                    <Section title={`Comments${track.comment_count ? ` · ${compact(track.comment_count)}` : ''}`}>
                        {comments.loading && <SkeletonRows count={4} />}
                        {comments.data && !comments.data.length && <Quiet>No comments yet.</Quiet>}
                        {comments.data && comments.data.length > 0 && (
                            <List>
                                {comments.data.map((c) => (
                                    <div class="flex gap-x-3 py-3" key={c.id}>
                                        <button
                                            type="button"
                                            class="shrink-0 cursor-pointer"
                                            onClick={() => to.user(c.user.id)}
                                        >
                                            <Avatar
                                                name={c.user.username}
                                                src={avatar(c.user, 't67x67')}
                                                class="size-7"
                                            />
                                        </button>
                                        <div class="flex min-w-0 flex-1 flex-col gap-y-1">
                                            <div class="flex min-w-0 items-center gap-x-2 text-xs">
                                                <Clickable
                                                    class="truncate text-black dark:text-white"
                                                    onClick={() => to.user(c.user.id)}
                                                >
                                                    {c.user.username}
                                                </Clickable>
                                                {c.timestamp !== null && (
                                                    <button
                                                        type="button"
                                                        class="shrink-0 cursor-pointer rounded-full bg-gray-100 px-1.5 py-px text-[10px] text-gray-600 tabular-nums transition-colors hover:bg-gray-200 dark:bg-polar-700 dark:text-polar-300 dark:hover:bg-polar-600"
                                                        onClick={() =>
                                                            active
                                                                ? player.seek(c.timestamp!)
                                                                : player.playTrack(track, ctx.track(track))
                                                        }
                                                    >
                                                        {duration(c.timestamp)}
                                                    </button>
                                                )}
                                                <span class="ml-auto shrink-0 text-gray-400 dark:text-polar-600">
                                                    {timeAgo(c.created_at)}
                                                </span>
                                            </div>
                                            <div class="text-sm break-words text-gray-600 select-text dark:text-polar-300">
                                                {c.body}
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </List>
                        )}
                    </Section>
                    {inPlaylists.data && inPlaylists.data.length > 0 && (
                        <Section title="In playlists">
                            <div class="-mx-2 flex flex-col">
                                {inPlaylists.data.slice(0, 5).map((p) => (
                                    <button
                                        type="button"
                                        key={p.id}
                                        class="flex w-full cursor-pointer items-center gap-x-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-gray-50 dark:hover:bg-polar-800"
                                        onClick={() => to.playlist(p.id)}
                                    >
                                        <Artwork src={playlistArt(p, 't67x67')} class="size-9" />
                                        <span class="flex min-w-0 flex-col">
                                            <span class="truncate text-sm text-black dark:text-white">{p.title}</span>
                                            <span class="truncate text-xs text-gray-500 dark:text-polar-500">
                                                {p.user?.username}
                                            </span>
                                        </span>
                                    </button>
                                ))}
                            </div>
                        </Section>
                    )}
                </aside>
            </div>
        </Page>
    );
}

// ---------------------------------------------------------------- playlist

export function PlaylistPage() {
    const id = route.value.params?.id ?? '';
    const data = useAsync(() => loadPlaylist(id), [id]);
    if (data.error)
        return (
            <Page>
                <ErrorState error={data.error} retry={data.reload} />
            </Page>
        );
    if (!data.data) return <PageLoader />;
    const { playlist, tracks } = data.data;
    const context = ctx.playlist(playlist);
    const isSystem = playlist.kind === 'system-playlist';
    const liked = likedPlaylists.value.has(playlist.id);
    const kind = isSystem ? 'Made for you' : playlist.is_album || playlist.set_type === 'album' ? 'Album' : 'Playlist';
    const total = tracks.reduce((sum, t) => sum + (t.full_duration ?? t.duration ?? 0), 0);
    const active = player.context.value?.label === playlist.title && player.playing.value;

    return (
        <Page>
            <Hero
                art={playlistArt(playlist, 't500x500')}
                kind={<Pill>{kind}</Pill>}
                title={playlist.title}
                subtitle={
                    playlist.user && (
                        <Clickable
                            class="hover:text-black dark:hover:text-white"
                            onClick={() => to.user(playlist.user!.id)}
                        >
                            {playlist.user.username}
                        </Clickable>
                    )
                }
                meta={
                    <MetaLine
                        items={[
                            playlist.short_description || (isSystem && playlist.description) || null,
                            `${tracks.length} tracks`,
                            total > 0 ? longDuration(total) : null,
                            playlist.release_date ? String(new Date(playlist.release_date).getFullYear()) : null,
                        ]}
                    />
                }
                actions={
                    <>
                        <Button
                            disabled={!tracks.length}
                            onClick={() => (active ? player.toggle() : player.play(tracks, 0, context))}
                        >
                            <Icon name={active ? 'pause' : 'play'} filled class="size-3.5" />
                            {active ? 'Pause' : 'Play'}
                        </Button>
                        <Button
                            variant="secondary"
                            disabled={!tracks.length}
                            onClick={() => {
                                player.shuffle.value = true;
                                player.play(tracks, Math.floor(Math.random() * tracks.length), context);
                            }}
                        >
                            <Icon name="shuffle" class="size-4" /> Shuffle
                        </Button>
                        {!isSystem && (
                            <HeroIcon
                                icon={liked ? 'heartFill' : 'heart'}
                                label={liked ? 'Remove from library' : 'Save to library'}
                                on={liked}
                                onClick={() => togglePlaylistLike(playlist.id)}
                            />
                        )}
                        <HeroIcon icon="more" label="More" onClick={(e) => openMenu(e, playlistMenu(playlist))} />
                    </>
                }
            />
            {!isSystem && playlist.description?.trim() && (
                <RichText text={playlist.description} onLink={openExternal} class="max-w-3xl" />
            )}
            {tracks.length ? (
                <TrackList tracks={tracks} context={context} />
            ) : (
                <EmptyState icon="listMusic" title="This playlist is empty" />
            )}
        </Page>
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
    if (!list.loading && !list.items.length) return <Quiet>Nothing here yet.</Quiet>;
    return (
        <div class="flex flex-col gap-y-3">
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </div>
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
            <Page>
                <ErrorState error={u.error} retry={u.reload} />
            </Page>
        );
    if (!u.data) return <PageLoader />;
    const user = u.data;
    const isMe = session.value.me?.id === user.id;
    const followed = following.value.has(user.id);
    const banner = user.visuals?.visuals?.[0]?.visual_url;
    const context = ctx.user(user);
    const setTab = (t: UserTab) => to.user(user.id, t);
    const long = (user.description?.length ?? 0) > 240;

    return (
        <Page>
            <Hero
                art={avatar(user, 't500x500')}
                round
                banner={banner ? art(banner, 'original') : undefined}
                kind={
                    user.verified ? (
                        <Pill color="blue">
                            <Icon name="verified" class="size-3.5" /> Verified artist
                        </Pill>
                    ) : (
                        <Pill>Profile</Pill>
                    )
                }
                title={user.username}
                subtitle={
                    [user.full_name, [user.city, user.country_code].filter(Boolean).join(', ')]
                        .filter(Boolean)
                        .join(' · ') || undefined
                }
                meta={
                    <MetaLine
                        items={[
                            <>
                                <span class="text-black dark:text-white">{compact(user.followers_count)}</span>{' '}
                                followers
                            </>,
                            <>
                                <span class="text-black dark:text-white">{compact(user.followings_count)}</span>{' '}
                                following
                            </>,
                            <>
                                <span class="text-black dark:text-white">{compact(user.track_count)}</span> tracks
                            </>,
                        ]}
                    />
                }
                actions={
                    <>
                        <Button onClick={() => playUser(user)}>
                            <Icon name="play" filled class="size-3.5" /> Play popular
                        </Button>
                        {!isMe && (
                            <Button variant="secondary" onClick={() => toggleFollow(user.id)}>
                                <Icon name={followed ? 'userCheck' : 'userPlus'} class="size-4" />
                                {followed ? 'Following' : 'Follow'}
                            </Button>
                        )}
                        <HeroIcon icon="link" label="Copy link" onClick={() => copyLink(user.permalink_url)} />
                        <HeroIcon
                            icon="external"
                            label="Open on soundcloud.com"
                            onClick={() => openExternal(user.permalink_url)}
                        />
                    </>
                }
            />

            {user.description?.trim() && (
                <div class="flex max-w-3xl flex-col items-start gap-y-2">
                    <RichText
                        text={user.description}
                        onLink={openExternal}
                        class={cn(long && !descOpen && 'line-clamp-4')}
                    />
                    {long && (
                        <Button variant="ghost" size="sm" class="-ml-3" onClick={() => setDescOpen(!descOpen)}>
                            {descOpen ? 'Show less' : 'Show more'}
                        </Button>
                    )}
                </div>
            )}

            <div class="flex flex-col gap-y-6">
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
            </div>

            {related.data && related.data.length > 0 && (
                <ShelfSection title="Fans also like">
                    {related.data.map((r) => (
                        <UserCard key={r.id} user={r} />
                    ))}
                </ShelfSection>
            )}
        </Page>
    );
}

function UserSets({ userId, albums }: { userId: number; albums: boolean }) {
    const list = usePaged<SCPlaylist>(
        () => (albums ? api.userAlbums(userId) : api.userPlaylists(userId)),
        [userId, albums],
    );
    if (list.error && !list.items.length) return <ErrorState error={list.error} retry={list.reload} />;
    if (!list.loading && !list.items.length) return <Quiet>Nothing here yet.</Quiet>;
    return (
        <div class="flex flex-col gap-y-6">
            <CardGrid>
                {list.items.map((p) => (
                    <PlaylistCard key={p.id} playlist={p} />
                ))}
            </CardGrid>
            {list.loading && <SkeletonCards />}
            {list.hasMore && !list.loading && (
                <div class="flex justify-center">
                    <Button variant="secondary" onClick={list.more}>
                        Show more
                    </Button>
                </div>
            )}
        </div>
    );
}

function UserReposts({ userId, context }: { userId: number; context: ReturnType<typeof ctx.user> }) {
    const list = usePaged<SCStreamItem, SCTrack>(
        () => api.userReposts(userId),
        [userId],
        (x) => x.track ?? null,
    );
    if (!list.loading && !list.items.length) return <Quiet>No reposts yet.</Quiet>;
    return (
        <div class="flex flex-col gap-y-3">
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </div>
    );
}

function UserLikes({ userId, context }: { userId: number; context: ReturnType<typeof ctx.user> }) {
    const list = usePaged<{ track?: SCTrack }, SCTrack>(
        () => api.userLikes(userId),
        [userId],
        (x) => x.track ?? null,
    );
    if (!list.loading && !list.items.length) return <Quiet>No likes to show.</Quiet>;
    return (
        <div class="flex flex-col gap-y-3">
            <TrackList tracks={list.items} context={context} onEnd={list.hasMore ? list.more : undefined} />
            {list.loading && <SkeletonRows count={list.items.length ? 3 : 8} />}
        </div>
    );
}
