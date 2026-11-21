import { useAsync } from '../hooks';
import * as api from '../sc/api';
import type { SCItem, SCTrack } from '../sc/types';
import { session } from '../state';
import { player } from '../player/player';
import { ctx } from '../actions';
import { trackArt } from '../util';
import { ItemCard, Shelf } from '../ui/Cards';
import { Artwork, ErrorState, Section, SkeletonCards } from '../ui/common';
import { Icon } from '../ui/Icon';
import { navigate } from '../router';

function greeting(): string {
    const h = new Date().getHours();
    if (h < 5) return 'Up late';
    if (h < 12) return 'Good morning';
    if (h < 18) return 'Good afternoon';
    return 'Good evening';
}

/** Six big tiles of what you played last, one click to resume. */
function QuickPicks({ tracks }: { tracks: SCTrack[] }) {
    const current = player.current.value;
    const playing = player.playing.value;
    const context = ctx.history();
    return (
        <div class="quick-picks">
            {tracks.slice(0, 6).map((t) => {
                const active = current?.id === t.id;
                return (
                    <button
                        type="button"
                        key={t.id}
                        class={`quick ${active ? 'active' : ''}`}
                        onClick={() => player.playTrack(t, context, tracks)}
                    >
                        <Artwork src={trackArt(t, 't120x120')} />
                        <span class="quick-title">{t.title}</span>
                        <span class="quick-play">
                            <Icon name={active && playing ? 'pause' : 'play'} />
                        </span>
                    </button>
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
        <div class="page home">
            <div class="page-title">
                <h1>
                    {greeting()}
                    {name ? <span class="dim">, {name}</span> : null}
                </h1>
            </div>

            {history.data && history.data.length > 0 && <QuickPicks tracks={history.data} />}

            {history.data && history.data.length > 6 && (
                <Section
                    title="Recently played"
                    action={{ label: 'History', run: () => navigate({ name: 'history' }) }}
                >
                    <Shelf>
                        {history.data.slice(6, 26).map((t) => (
                            <ItemCard key={t.id} item={t} context={ctx.history()} list={history.data!} />
                        ))}
                    </Shelf>
                </Section>
            )}

            {selections.loading && !selections.data && (
                <>
                    <Section title=" ">
                        <SkeletonCards />
                    </Section>
                    <Section title=" ">
                        <SkeletonCards />
                    </Section>
                </>
            )}
            {selections.error ? <ErrorState error={selections.error} retry={selections.reload} /> : null}
            {selections.data?.collection
                .filter((s) => s.items?.collection?.length)
                .map((s) => {
                    const items = s.items.collection as SCItem[];
                    const tracks = items.filter((i): i is SCTrack => i.kind === 'track');
                    return (
                        <Section key={s.urn ?? s.title} title={s.title}>
                            {s.description && <p class="section-desc">{s.description}</p>}
                            <Shelf>
                                {items.map((item) => (
                                    <ItemCard
                                        key={`${item.kind}-${item.id}`}
                                        item={item}
                                        context={ctx.home(s.title)}
                                        list={tracks}
                                    />
                                ))}
                            </Shelf>
                        </Section>
                    );
                })}
        </div>
    );
}

function dedupe(tracks: SCTrack[]): SCTrack[] {
    const seen = new Set<number>();
    return tracks.filter((t) => t && !seen.has(t.id) && seen.add(t.id));
}
