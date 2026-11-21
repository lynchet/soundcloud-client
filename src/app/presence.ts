import { signal } from '@preact/signals';
import { native } from './native';

export interface PresenceActivity {
    details: string;
    state: string;
    largeImage: string | null;
    smallImage: boolean;
    startTimestamp: number | null;
    endTimestamp: number | null;
    paused: boolean;
    buttons: string[];
    effects: string | null;
}

export interface PresenceStatus {
    state: 'disabled' | 'connecting' | 'connected' | 'disconnected';
    user: { username: string; avatarUrl: string | null } | null;
    lastError: string | null;
    activity: PresenceActivity | null;
}

export const presence = signal<PresenceStatus>({ state: 'connecting', user: null, lastError: null, activity: null });

export async function loadPresence(): Promise<void> {
    presence.value = await native.invoke<PresenceStatus>('presence:status');
}

native.on('presence:status', (status: PresenceStatus) => {
    presence.value = status;
});
