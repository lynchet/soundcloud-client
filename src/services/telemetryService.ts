import { randomUUID } from 'crypto';
import { WEB_APP_ID, type ScBridge } from './scBridge';

// versions the web app currently stamps on these events
const AUDIO_EVENT_VERSION = 'v1.27.47';

export interface AudioEventInput {
    action: 'play' | 'checkpoint' | 'pause';
    trigger?: 'manual' | 'auto';
    positionMs: number;
    track: {
        urn: string;
        ownerUrn?: string;
        durationMs: number;
        policy?: string;
        monetizationModel?: string;
        trackAuthorization?: string;
    };
    source?: string;
    pageName?: string;
    pageUrl: string;
    queueId?: string;
    queueSourceId?: string;
    queuePosition?: number;
    preset?: string;
    quality?: string;
    userUrn?: string;
    foreground: boolean;
}

const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown): number => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.round(v)) : 0);

/**
 * Plays are reported through SoundCloud's event gateway exactly as the web player does
 * (play, a checkpoint every 30 s, pause), which is what feeds play counts and the
 * account's listening history.
 */
export class TelemetryService {
    private readonly sessionId = randomUUID().toUpperCase();

    constructor(private readonly bridge: ScBridge) {}

    public async audio(input: AudioEventInput): Promise<void> {
        if (!input || !['play', 'checkpoint', 'pause'].includes(input.action) || !input.track) return;
        const urn = str(input.track.urn, 80);
        if (!/^soundcloud:tracks:\d+$/.test(urn)) return;

        const [cfg, anonymousId, token] = await Promise.all([
            this.bridge.getConfig(),
            this.bridge.getCookie('sc_anonymous_id'),
            this.bridge.getCookie('oauth_token'),
        ]);

        const payload: Record<string, unknown> = {
            page_name: str(input.pageName, 60) || 'stream:main',
            source: str(input.source, 60) || 'stream',
            track_length: num(input.track.durationMs),
        };
        if (input.action === 'play' && input.track.trackAuthorization) {
            payload.track_authorization = str(input.track.trackAuthorization, 2000);
        }
        Object.assign(payload, {
            player_type: 'MaestroHLSMSE',
            preset: str(input.preset, 30) || 'aac_160k',
            quality: str(input.quality, 10) || 'sq',
            audio_quality_mode: 'standard',
            app_state: input.foreground ? 'foreground' : 'background',
            action: input.action,
            trigger: input.trigger === 'auto' ? 'auto' : 'manual',
            policy: str(input.track.policy, 30) || 'ALLOW',
            monetization_model: str(input.track.monetizationModel, 30) || 'NOT_APPLICABLE',
            query_position: num(input.queuePosition),
            queue_id: str(input.queueId, 60),
            queue_source_id: str(input.queueSourceId, 60),
            track: urn,
            track_owner: str(input.track.ownerUrn, 80),
            playhead_position: num(input.positionMs),
            anonymous_id: anonymousId ?? undefined,
            client_id: WEB_APP_ID,
            ts: Date.now(),
            url: /^https:\/\/soundcloud\.com\//.test(input.pageUrl) ? input.pageUrl : 'https://soundcloud.com/discover',
            session_id: this.sessionId,
            app_version: cfg.appVersion,
        });
        const user = str(input.userUrn, 80);
        if (token && /^soundcloud:users:\d+$/.test(user)) payload.user = user;

        const body: { events: unknown[]; sent_at: string; auth_token?: string } = {
            events: [{ event: 'audio', version: AUDIO_EVENT_VERSION, payload }],
            sent_at: new Date().toISOString(),
        };
        if (token) body.auth_token = token;

        await this.bridge
            .request({
                method: 'POST',
                path: 'me',
                body: JSON.stringify(body),
                contentType: 'text/plain;charset=UTF-8',
                raw: true,
                noAuth: true,
            })
            .catch(() => {});
    }
}
