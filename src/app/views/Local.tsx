import { useEffect } from 'preact/hooks';
import { jobs, LOCAL_CONTEXT, loadLocal, localItems, localTracks } from '../local';
import { player } from '../player/player';
import { timeAgo } from '../util';
import { TrackList } from '../ui/TrackList';
import { Icon } from '../ui/Icon';
import { JobCard } from '../ui/Instrumental';
import { Button, EmptyState, List, Page, Section } from '../ui/orbit';

function size(bytes: number): string {
    if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
    return `${Math.round(bytes / 1e6)} MB`;
}

export function LocalFiles() {
    useEffect(() => {
        loadLocal();
    }, []);
    const items = localItems.value;
    const tracks = localTracks.value;
    const working = jobs.value;
    const total = items.reduce((n, i) => n + i.sizeBytes, 0);
    const sub = items.length
        ? `${items.length} ${items.length === 1 ? 'instrumental' : 'instrumentals'} · ${size(total)} on this PC`
        : 'Instrumentals you made, saved on this PC.';
    return (
        <Page
            title="Local files"
            description={sub}
            titleActions={
                tracks.length > 0 && (
                    <>
                        <Button
                            variant="secondary"
                            onClick={() => {
                                if (!player.shuffle.value) player.shuffle.value = true;
                                player.play(tracks, Math.floor(Math.random() * tracks.length), LOCAL_CONTEXT);
                            }}
                        >
                            <Icon name="shuffle" class="size-4" /> Shuffle
                        </Button>
                        <Button onClick={() => player.play(tracks, 0, LOCAL_CONTEXT)}>
                            <Icon name="play" filled class="size-3.5" /> Play
                        </Button>
                    </>
                )
            }
        >
            {working.length > 0 && (
                <Section title="Making instrumentals" description="Vocals are removed on your PC; nothing is uploaded.">
                    <List>
                        {working.map((j) => (
                            <JobCard key={j.id} job={j} flat />
                        ))}
                    </List>
                </Section>
            )}
            {!tracks.length && !working.length && (
                <EmptyState icon="micOff" title="No local files yet">
                    Right-click any track and choose Make instrumental. The vocals are removed on your PC, and you can
                    keep the result here to play any time, even offline.
                </EmptyState>
            )}
            {tracks.length > 0 && (
                <Section title={working.length ? 'Saved' : undefined}>
                    <TrackList
                        tracks={tracks}
                        context={LOCAL_CONTEXT}
                        meta={(_t, i) => ({ detail: timeAgo(items[i]?.createdAt) })}
                    />
                </Section>
            )}
        </Page>
    );
}
