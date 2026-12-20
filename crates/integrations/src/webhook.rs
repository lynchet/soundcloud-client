//! Posts the current track to a user-supplied URL once it has played for a set share of
//! its length (port of `webhookService.ts`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;
use tokio::task::AbortHandle;

use crate::js::{clock_to_seconds, get_or, get_string, iso_timestamp, js_trim, json_number, now_ms, to_number, truthy};
use crate::track_parser::normalize_track_info;
use crate::{http, spawn, Settings};

/// What the player reports about the current track.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WebhookInput {
    pub title: String,
    pub author: String,
    /// "M:SS" or "H:MM:SS"
    pub duration: String,
    /// "M:SS" or "H:MM:SS"
    pub elapsed: String,
    /// SoundCloud URL of the track
    pub url: String,
    /// URL of the artwork image
    pub artwork: String,
}

/// The track as the webhook receives it (plus a `timestamp`).
#[derive(Debug, Clone, PartialEq)]
pub struct WebhookTrackData {
    pub artist: String,
    pub track: String,
    /// seconds
    pub duration: f64,
    pub track_art: String,
    pub origin_url: String,
}

impl WebhookTrackData {
    /// The request body: `{"timestamp","artist","track","duration","originUrl","trackArt"}`,
    /// in that order, with `timestamp` in ISO 8601 (UTC, milliseconds).
    pub fn to_json(&self, now_ms: i64) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            timestamp: String,
            artist: &'a str,
            track: &'a str,
            duration: Value,
            origin_url: &'a str,
            track_art: &'a str,
        }
        serde_json::to_string(&Body {
            timestamp: iso_timestamp(now_ms),
            artist: &self.artist,
            track: &self.track,
            duration: json_number(self.duration),
            origin_url: &self.origin_url,
            track_art: &self.track_art,
        })
        .unwrap_or_default()
    }
}

/// Seconds of a time readout; never less than 1 unless the string is empty.
fn time_string_to_seconds(time: &str) -> f64 {
    if time.is_empty() {
        return 0.0;
    }
    let trimmed = js_trim(time);
    clock_to_seconds(trimmed.strip_prefix('-').unwrap_or(trimmed)).abs().max(1.0)
}

/// `Math.max(0, Math.min(100, percentage))`, with NaN becoming 50.
fn clamp_percentage(percentage: f64) -> f64 {
    if percentage.is_nan() {
        50.0
    } else {
        percentage.clamp(0.0, 100.0)
    }
}

#[derive(Debug, Clone, PartialEq)]
struct WebhookState {
    artist: String,
    track: String,
    /// Unix milliseconds
    start_time: i64,
    /// seconds
    duration: f64,
    webhook_sent: bool,
    origin_url: String,
    track_art: String,
    is_paused: bool,
    /// seconds spent paused since `start_time`, not counting a pause still running
    paused_time: f64,
}

impl WebhookState {
    fn played_seconds(&self, now: i64) -> f64 {
        (now - self.start_time) as f64 / 1000.0 - self.paused_time
    }

    fn target_seconds(&self, trigger_percentage: f64) -> f64 {
        self.duration * trigger_percentage / 100.0
    }

    fn track_data(&self) -> WebhookTrackData {
        WebhookTrackData {
            artist: self.artist.clone(),
            track: self.track.clone(),
            duration: self.duration,
            origin_url: self.origin_url.clone(),
            track_art: self.track_art.clone(),
        }
    }
}

fn should_send_webhook(state: &WebhookState, trigger_percentage: f64, now: i64) -> bool {
    !state.webhook_sent && state.played_seconds(now) >= state.target_seconds(trigger_percentage)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Timer {
    Keep,
    Cancel,
    /// Cancel, then schedule for the current track.
    Schedule,
}

#[derive(Debug, PartialEq)]
struct Update {
    /// The previous track had reached its threshold but was not sent yet.
    send_previous: Option<WebhookTrackData>,
    timer: Timer,
}

/// Which track is current and how long it has really played. No I/O, no clock of its own.
#[derive(Debug, Default)]
struct Tracker {
    current: Option<WebhookState>,
    pause_start_time: i64,
}

impl Tracker {
    fn update(
        &mut self,
        artist: &str,
        track: &str,
        input: &WebhookInput,
        is_playing: bool,
        trigger_percentage: f64,
        now: i64,
    ) -> Update {
        let mut update = Update { send_previous: None, timer: Timer::Keep };

        if let Some(state) = &mut self.current {
            if !is_playing && !state.is_paused {
                state.is_paused = true;
                self.pause_start_time = now;
                update.timer = Timer::Cancel;
            } else if is_playing && state.is_paused {
                state.is_paused = false;
                state.paused_time += (now - self.pause_start_time) as f64 / 1000.0;
                self.pause_start_time = 0;
                update.timer = Timer::Schedule;
            }
        }

        // Check for loop (elapsed time <= 3 seconds on same track)
        let elapsed_seconds = time_string_to_seconds(&input.elapsed);
        let is_new = match &self.current {
            None => true,
            Some(state) => state.artist != artist || state.track != track || elapsed_seconds <= 3.0,
        };

        if is_new {
            update.send_previous = self
                .current
                .as_ref()
                .filter(|state| !state.is_paused && should_send_webhook(state, trigger_percentage, now))
                .map(WebhookState::track_data);

            self.current = Some(WebhookState {
                artist: artist.to_owned(),
                track: track.to_owned(),
                start_time: now,
                duration: time_string_to_seconds(&input.duration),
                webhook_sent: false,
                origin_url: input.url.clone(),
                track_art: input.artwork.clone(),
                is_paused: !is_playing,
                paused_time: 0.0,
            });

            if is_playing {
                update.timer = Timer::Schedule;
            } else {
                self.pause_start_time = now;
            }
        }
        update
    }

    /// Seconds of playback left until the webhook is due; `None` when there is nothing
    /// (left) to send.
    fn remaining_seconds(&self, trigger_percentage: f64, now: i64) -> Option<f64> {
        let state = self.current.as_ref().filter(|state| !state.webhook_sent)?;
        Some((state.target_seconds(trigger_percentage) - state.played_seconds(now)).max(0.0))
    }

    /// The current track, marked as sent; `None` if it already was.
    fn take_due(&mut self) -> Option<WebhookTrackData> {
        let state = self.current.as_mut().filter(|state| !state.webhook_sent)?;
        state.webhook_sent = true;
        Some(state.track_data())
    }
}

struct Inner {
    tracker: Tracker,
    timer: Option<(u64, AbortHandle)>,
    timer_ids: u64,
}

pub struct Webhook {
    me: Weak<Webhook>,
    settings: Arc<dyn Settings>,
    state: Mutex<Inner>,
}

impl Webhook {
    pub fn new(settings: Arc<dyn Settings>) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            settings,
            state: Mutex::new(Inner { tracker: Tracker::default(), timer: None, timer_ids: 0 }),
        })
    }

    /// Feeds the service with what the player is doing. Does nothing unless
    /// `webhookEnabled` is on.
    pub async fn update_track_info(&self, data: WebhookInput, is_playing: bool) {
        if !self.is_enabled() || data.title.is_empty() || data.author.is_empty() {
            return;
        }

        let parser = truthy(&get_or(&*self.settings, "trackParserEnabled", json!(true)));
        let normalized = normalize_track_info(&data.title, &data.author, parser);
        let trigger_percentage = self.trigger_percentage();
        let now = now_ms();

        let mut due = Vec::new();
        {
            let mut st = self.lock();
            let update =
                st.tracker.update(&normalized.artist, &normalized.track, &data, is_playing, trigger_percentage, now);
            due.extend(update.send_previous);
            if update.timer != Timer::Keep {
                if let Some((_, timer)) = st.timer.take() {
                    timer.abort();
                }
            }
            if update.timer == Timer::Schedule {
                due.extend(self.schedule(&mut st, trigger_percentage, now));
            }
        }

        if due.is_empty() {
            return;
        }
        let Some(me) = self.me.upgrade() else { return };
        let _ = spawn(async move {
            for track in due {
                me.send_webhook(track).await;
            }
        })
        .await;
    }

    /// Stores `webhookTriggerPercentage`, clamped to 0..=100 (NaN becomes 50).
    pub fn set_trigger_percentage(&self, percentage: f64) {
        self.settings.set("webhookTriggerPercentage", json_number(clamp_percentage(percentage)));
    }

    pub fn set_webhook_url(&self, url: &str) {
        self.settings.set("webhookUrl", json!(url));
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.settings.set("webhookEnabled", json!(enabled));
    }

    /// Stops the pending webhook, turns the feature off and forgets its settings.
    pub fn disconnect(&self) {
        if let Some((_, timer)) = self.lock().timer.take() {
            timer.abort();
        }
        self.settings.set("webhookEnabled", json!(false));
        self.settings.set("webhookUrl", Value::Null);
        self.settings.set("webhookTriggerPercentage", Value::Null);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_enabled(&self) -> bool {
        truthy(&self.settings.get("webhookEnabled"))
    }

    /// `webhookTriggerPercentage`, where unset or 0 means 50.
    fn trigger_percentage(&self) -> f64 {
        let value = self.settings.get("webhookTriggerPercentage");
        if truthy(&value) {
            to_number(&value)
        } else {
            50.0
        }
    }

    /// Arms the timer for the current track. Returns the track instead when it is due now.
    fn schedule(&self, st: &mut Inner, trigger_percentage: f64, now: i64) -> Option<WebhookTrackData> {
        let remaining = st.tracker.remaining_seconds(trigger_percentage, now)?;
        if remaining <= 0.0 {
            return st.tracker.take_due();
        }

        let me = self.me.upgrade()?;
        st.timer_ids += 1;
        let id = st.timer_ids;
        let wait = Duration::try_from_secs_f64(remaining).unwrap_or(Duration::ZERO);
        let timer = spawn(async move {
            tokio::time::sleep(wait).await;
            let due = {
                let mut st = me.lock();
                if st.timer.as_ref().map(|(timer_id, _)| *timer_id) != Some(id) {
                    return;
                }
                st.timer = None;
                st.tracker.take_due()
            };
            if let Some(track) = due {
                // its own task: cancelling the timer must not cancel a request in flight
                spawn(async move { me.send_webhook(track).await });
            }
        });
        st.timer = Some((id, timer.abort_handle()));
        None
    }

    async fn send_webhook(&self, track: WebhookTrackData) {
        let webhook_url = get_string(&*self.settings, "webhookUrl");
        if !self.is_enabled() || webhook_url.is_empty() {
            return;
        }

        let request = async {
            http()
                .ok_or("no HTTP client")?
                .post(&webhook_url)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(track.to_json(now_ms()))
                .send()
                .await
                .map_err(|e| e.to_string())
        };
        let result: Result<reqwest::Response, String> = request.await;
        match result {
            Ok(response) if response.status().is_success() => {
                log::info!("Webhook sent for {} - {}", track.artist, track.track);
            }
            Ok(response) => log::error!("Webhook failed: {}", response.status()),
            Err(error) => log::error!("Failed to send webhook: {error}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::MemorySettings;

    const T0: i64 = 1_700_000_000_000;

    fn input(elapsed: &str, duration: &str) -> WebhookInput {
        WebhookInput {
            title: "Artist - Song".into(),
            author: "uploader".into(),
            duration: duration.into(),
            elapsed: elapsed.into(),
            url: "https://soundcloud.com/artist/song".into(),
            artwork: "https://i1.sndcdn.com/artworks-1-t500x500.jpg".into(),
        }
    }

    fn song(duration: f64) -> WebhookTrackData {
        WebhookTrackData {
            artist: "Artist".into(),
            track: "Song".into(),
            duration,
            origin_url: "https://soundcloud.com/artist/song".into(),
            track_art: "https://i1.sndcdn.com/artworks-1-t500x500.jpg".into(),
        }
    }

    #[test]
    fn payload_has_the_original_shape() {
        // JSON.stringify({ timestamp: new Date(1709210096789).toISOString(), ...trackData })
        let data = WebhookTrackData {
            artist: "A \"q\"".into(),
            track: "Tëst 🎵".into(),
            duration: 213.0,
            origin_url: "https://soundcloud.com/a/b".into(),
            track_art: String::new(),
        };
        assert_eq!(
            data.to_json(1_709_210_096_789),
            r#"{"timestamp":"2024-02-29T12:34:56.789Z","artist":"A \"q\"","track":"Tëst 🎵","duration":213,"originUrl":"https://soundcloud.com/a/b","trackArt":""}"#
        );
    }

    #[test]
    fn fractional_durations_stay_fractional() {
        let body: Value = serde_json::from_str(&song(12.5).to_json(0)).unwrap();
        assert_eq!(body["duration"], json!(12.5));
        assert_eq!(body["timestamp"], json!("1970-01-01T00:00:00.000Z"));
    }

    #[test]
    fn parses_times_with_a_floor_of_one_second() {
        assert_eq!(time_string_to_seconds("3:45"), 225.0);
        assert_eq!(time_string_to_seconds("1:02:03"), 3723.0);
        assert_eq!(time_string_to_seconds("-2:31"), 151.0);
        assert_eq!(time_string_to_seconds("0:00"), 1.0);
        assert_eq!(time_string_to_seconds("abc"), 1.0);
        assert_eq!(time_string_to_seconds(""), 0.0);
    }

    #[test]
    fn clamps_the_trigger_percentage() {
        assert_eq!(clamp_percentage(30.0), 30.0);
        assert_eq!(clamp_percentage(-5.0), 0.0);
        assert_eq!(clamp_percentage(250.0), 100.0);
        assert_eq!(clamp_percentage(f64::NAN), 50.0);
        assert_eq!(clamp_percentage(f64::INFINITY), 100.0);
    }

    #[test]
    fn stores_settings_through_the_setters() {
        let settings = MemorySettings::with(&[]);
        let webhook = Webhook::new(settings.clone());
        assert_eq!(webhook.trigger_percentage(), 50.0);

        webhook.set_trigger_percentage(130.0);
        webhook.set_webhook_url("https://example.com/hook");
        webhook.set_enabled(true);
        assert_eq!(settings.get("webhookTriggerPercentage").to_string(), "100");
        assert_eq!(settings.get("webhookUrl"), json!("https://example.com/hook"));
        assert_eq!(settings.get("webhookEnabled"), json!(true));
        assert_eq!(webhook.trigger_percentage(), 100.0);

        // 0 is stored as 0 but read back as "unset"
        webhook.set_trigger_percentage(0.0);
        assert_eq!(settings.get("webhookTriggerPercentage"), json!(0));
        assert_eq!(webhook.trigger_percentage(), 50.0);

        webhook.disconnect();
        assert_eq!(settings.get("webhookEnabled"), json!(false));
        assert_eq!(settings.get("webhookUrl"), Value::Null);
        assert_eq!(settings.get("webhookTriggerPercentage"), Value::Null);
    }

    #[test]
    fn a_new_track_is_due_at_the_trigger_percentage() {
        let mut t = Tracker::default();
        let update = t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Schedule });
        assert_eq!(t.remaining_seconds(50.0, T0), Some(100.0));
        assert_eq!(t.remaining_seconds(50.0, T0 + 40_000), Some(60.0));
        assert_eq!(t.remaining_seconds(25.0, T0 + 40_000), Some(10.0));
        assert_eq!(t.remaining_seconds(50.0, T0 + 500_000), Some(0.0));

        // further updates of the same track leave the timer alone
        let update = t.update("Artist", "Song", &input("0:11", "3:20"), true, 50.0, T0 + 1000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Keep });

        assert_eq!(t.take_due(), Some(song(200.0)));
        assert_eq!(t.take_due(), None);
        assert_eq!(t.remaining_seconds(50.0, T0 + 2000), None);
    }

    #[test]
    fn pausing_stops_the_clock() {
        let mut t = Tracker::default();
        t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0);

        let update = t.update("Artist", "Song", &input("0:40", "3:20"), false, 50.0, T0 + 30_000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Cancel });
        // still paused: nothing changes
        let update = t.update("Artist", "Song", &input("0:40", "3:20"), false, 50.0, T0 + 45_000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Keep });

        let update = t.update("Artist", "Song", &input("0:40", "3:20"), true, 50.0, T0 + 90_000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Schedule });
        // 30s played before the pause, 70s to go
        assert_eq!(t.remaining_seconds(50.0, T0 + 90_000), Some(70.0));
    }

    #[test]
    fn a_track_change_sends_the_previous_track_if_it_was_due() {
        let mut t = Tracker::default();
        t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0);

        // changed after 120s (threshold 100s) while its timer had not delivered yet
        let update = t.update("Other", "Tune", &input("0:10", "2:00"), true, 50.0, T0 + 120_000);
        assert_eq!(update, Update { send_previous: Some(song(200.0)), timer: Timer::Schedule });
        assert_eq!(t.remaining_seconds(50.0, T0 + 120_000), Some(60.0));

        // changed early: nothing to send for "Tune"
        let update = t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0 + 130_000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Schedule });
    }

    #[test]
    fn a_track_that_was_already_sent_or_is_paused_is_not_sent_on_change() {
        let mut t = Tracker::default();
        t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0);
        assert!(t.take_due().is_some());
        let update = t.update("Other", "Tune", &input("0:10", "2:00"), true, 50.0, T0 + 120_000);
        assert_eq!(update.send_previous, None);

        // "Tune" is paused past its threshold when the track changes
        t.update("Other", "Tune", &input("1:30", "2:00"), false, 50.0, T0 + 200_000);
        let update = t.update("Artist", "Song", &input("0:10", "3:20"), false, 50.0, T0 + 210_000);
        assert_eq!(update, Update { send_previous: None, timer: Timer::Keep });
        assert!(t.current.as_ref().unwrap().is_paused);
    }

    #[test]
    fn the_first_three_seconds_restart_the_same_track() {
        let mut t = Tracker::default();
        t.update("Artist", "Song", &input("0:10", "3:20"), true, 50.0, T0);
        // looped back to the start after playing through
        let update = t.update("Artist", "Song", &input("0:02", "3:20"), true, 50.0, T0 + 190_000);
        assert_eq!(update, Update { send_previous: Some(song(200.0)), timer: Timer::Schedule });
        assert_eq!(t.current.as_ref().unwrap().start_time, T0 + 190_000);
        // 0:04 is past the window
        let update = t.update("Artist", "Song", &input("0:04", "3:20"), true, 50.0, T0 + 192_000);
        assert_eq!(update.timer, Timer::Keep);
    }

    #[test]
    fn an_unknown_duration_is_due_immediately() {
        let mut t = Tracker::default();
        t.update("Artist", "Song", &input("0:10", ""), true, 50.0, T0);
        assert_eq!(t.remaining_seconds(50.0, T0), Some(0.0));
    }

    #[tokio::test]
    async fn does_nothing_while_disabled_or_without_a_track() {
        let settings = MemorySettings::with(&[]);
        let webhook = Webhook::new(settings.clone());
        webhook.update_track_info(input("0:10", "3:20"), true).await;
        assert!(webhook.lock().tracker.current.is_none());

        settings.set("webhookEnabled", json!(true));
        webhook.update_track_info(WebhookInput { title: String::new(), ..input("0:10", "3:20") }, true).await;
        assert!(webhook.lock().tracker.current.is_none());

        // enabled and a real track: tracked, timer armed (no URL is set, nothing is posted)
        webhook.update_track_info(input("0:10", "3:20"), true).await;
        let st = webhook.lock();
        let current = st.tracker.current.as_ref().unwrap();
        assert_eq!((current.artist.as_str(), current.track.as_str(), current.duration), ("Artist", "Song", 200.0));
        assert!(st.timer.is_some());
    }
}

/// The network path against a local HTTP server.
#[cfg(test)]
mod http_tests {
    use super::*;
    use crate::test_http::serve;
    use crate::test_support::MemorySettings;
    use std::time::Instant;

    #[tokio::test(flavor = "multi_thread")]
    async fn posts_the_track_once_when_the_trigger_point_is_reached() {
        let mut server = serve(|_| "{}".to_owned()).await;
        let settings = MemorySettings::with(&[
            ("webhookEnabled", json!(true)),
            ("webhookUrl", json!(format!("{}hook", server.url))),
            ("webhookTriggerPercentage", json!(50)),
        ]);
        let webhook = Webhook::new(settings);
        let track = WebhookInput {
            title: "Artist - Song".into(),
            author: "uploader".into(),
            duration: "0:02".into(),
            elapsed: "0:10".into(),
            url: "https://soundcloud.com/artist/song".into(),
            artwork: "https://i1.sndcdn.com/artworks-1-t500x500.jpg".into(),
        };

        let started = Instant::now();
        let before = now_ms();
        webhook.update_track_info(track.clone(), true).await;

        // half of two seconds
        let request = server.next().await;
        assert!(started.elapsed() >= Duration::from_millis(950), "posted after {:?}", started.elapsed());
        assert_eq!((request.method.as_str(), request.target.as_str()), ("POST", "/hook"));
        assert_eq!(request.headers["content-type"], "application/json");

        let (timestamp, rest) = request.body.strip_prefix(r#"{"timestamp":""#).unwrap().split_at(24);
        assert!(timestamp.ends_with('Z') && timestamp.as_bytes()[10] == b'T', "timestamp {timestamp}");
        assert!(timestamp >= iso_timestamp(before).as_str() && timestamp <= iso_timestamp(now_ms()).as_str());
        assert_eq!(
            rest,
            r#"","artist":"Artist","track":"Song","duration":2,"originUrl":"https://soundcloud.com/artist/song","trackArt":"https://i1.sndcdn.com/artworks-1-t500x500.jpg"}"#
        );

        // later updates of the same track do not post again
        webhook.update_track_info(WebhookInput { elapsed: "0:11".into(), ..track.clone() }, true).await;
        webhook.update_track_info(WebhookInput { elapsed: "0:12".into(), ..track }, false).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(server.requests.try_recv().is_err());
        assert!(webhook.lock().tracker.current.as_ref().unwrap().webhook_sent);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_pause_holds_the_post_back() {
        let mut server = serve(|_| "{}".to_owned()).await;
        let settings = MemorySettings::with(&[
            ("webhookEnabled", json!(true)),
            ("webhookUrl", json!(server.url.clone())),
            ("webhookTriggerPercentage", json!(25)),
        ]);
        let webhook = Webhook::new(settings);
        let track = |elapsed: &str| WebhookInput {
            title: "Song".into(),
            author: "Artist".into(),
            duration: "0:04".into(),
            elapsed: elapsed.into(),
            ..Default::default()
        };

        // due after one second of playback; paused right away for 1.5s
        webhook.update_track_info(track("0:10"), true).await;
        webhook.update_track_info(track("0:10"), false).await;
        assert!(webhook.lock().timer.is_none());
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(server.requests.try_recv().is_err());

        let resumed = Instant::now();
        webhook.update_track_info(track("0:10"), true).await;
        let request = server.next().await;
        assert!(resumed.elapsed() >= Duration::from_millis(900), "posted {:?} after resuming", resumed.elapsed());
        let body: Value = serde_json::from_str(&request.body).unwrap();
        assert_eq!(body["artist"], json!("Artist"));
        assert_eq!(body["track"], json!("Song"));
        assert_eq!(body["duration"], json!(4));
        assert_eq!(body["originUrl"], json!(""));
    }
}
