import { useAsync } from '../hooks';
import * as api from '../sc/api';
import type { SCItem, SCTrack } from '../sc/types';
import { session } from '../state';
import { player } from '../player/player';
import { ctx } from '../actions';
import { trackArt } from '../util';
import { navigate } from '../router';
import { ItemCard, ShelfSection } from '../ui/Cards';
import { Artwork, ErrorState, PlayButton, Skeleton, SkeletonCards } from '../ui/common';
import { cn, Headline, Page, Section } from '../ui/orbit';

function greeting(): string {
    const h = new Date().getHours();
    if (h < 5) return 'Up late';
    if (h < 12) return 'Good morning';
    if (h < 18) return 'Good afternoon';
    return 'Good evening';
}

/** What you played last, six at a time, one click to resume. */
function QuickPicks({ tracks }: { tracks: SCTrack[] }) {
    const current = player.current.value;
    const playing = player.playing.value;
    const context = ctx.history();
    return (
        <div class="grid grid-cols-2 gap-2 @3xl:grid-cols-3">
            {tracks.slice(0, 6).map((t) => {
                const active = current?.id === t.id;
                return (
                    <div
                        key={t.id}
                        role="button"
                        tabIndex={0}
                        class={cn(
                            'group flex min-w-0 cursor-pointer items-center gap-x-3 rounded-lg p-1.5 pr-3 transition-colors',
                            active ? 'bg-gray-50 dark:bg-polar-800' : 'hover:bg-gray-50 dark:hover:bg-polar-800',
                        )}
                        onClick={() => player.playTrack(t, context, tracks)}
                        onKeyDown={(e) => e.key === 'Enter' && player.playTrack(t, context, tracks)}
                    >
                        <Artwork src={trackArt(t, 't120x120')} class="size-11" />
                        <span class="min-w-0 flex-1 truncate text-sm text-black dark:text-white">{t.title}</span>
                        <span
                            class={cn(
                                'transition-opacity',
                                active && playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                            )}
                        >
                            <PlayButton
                                size="sm"
                                playing={active && playing}
                                onClick={() => (active ? player.toggle() : player.playTrack(t, context, tracks))}
                            />
                        </span>
                    </div>
                );
            })}
        </div>
    );
}

export function Home() {
    const loggedIn = session.value.loggedIn;
    const name = session.value.me?.full_name?.split(' ')[0] || session.value.me?.username;
    const selections = useAsync(() => api.mixedSelections(), [loggedIn]);
    const history = useAsync(
        () =>
            loggedIn
                ? api.playHistory().then((p) => dedupe(p.collection.map((h) => h.track)))
                : Promise.resolve([] as SCTrack[]),
        [loggedIn],
    );

    return (
        <Page
            title={
                <Headline>
                    {greeting()}
                    {name ? <span class="text-gray-400 dark:text-polar-400">, {name}</span> : null}
                </Headline>
            }
            description={loggedIn ? 'From what you play and follow.' : 'Fresh picks from SoundCloud.'}
        >
            {history.data && history.data.length > 0 && <QuickPicks tracks={history.data} />}

            {history.data && history.data.length > 6 && (
                <ShelfSection
                    title="Recently played"
                    action={{ label: 'History', run: () => navigate({ name: 'history' }) }}
                >
                    {history.data.slice(6, 26).map((t) => (
                        <ItemCard key={t.id} item={t} context={ctx.history()} list={history.data!} />
                    ))}
                </ShelfSection>
            )}

            {selections.loading && !selections.data && (
                <>
                    {[0, 1].map((i) => (
                        <Section key={i} title={<Skeleton class="h-5 w-48" />}>
                            <SkeletonCards />
                        </Section>
                    ))}
                </>
            )}
            {selections.error ? <ErrorState error={selections.error} retry={selections.reload} /> : null}
            {selections.data?.collection
                .filter((s) => s.items?.collection?.length)
                .map((s) => {
                    const items = s.items.collection as SCItem[];
                    const tracks = items.filter((i): i is SCTrack => i.kind === 'track');
                    return (
                        <ShelfSection key={s.urn ?? s.title} title={s.title} description={s.description || undefined}>
                            {items.map((item) => (
                                <ItemCard
                                    key={`${item.kind}-${item.id}`}
                                    item={item}
                                    context={ctx.home(s.title)}
                                    list={tracks}
                                />
                            ))}
                        </ShelfSection>
                    );
                })}
        </Page>
    );
}

function dedupe(tracks: SCTrack[]): SCTrack[] {
    const seen = new Set<number>();
    return tracks.filter((t) => t && !seen.has(t.id) && seen.add(t.id));
}
