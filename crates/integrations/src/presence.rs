//! Discord Rich Presence with a self-healing connection (port of `presenceService.ts`).
//!
//! The desired activity is kept as state and re-flushed whenever the IPC connection
//! (re)opens, so a track that started before Discord was reachable still shows up.

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use crate::ipc::Client;
use crate::js::{clock_to_seconds, get_or, js_round, js_trim, now_ms, to_fixed, to_js_string, to_number, truthy};
use crate::js::{utf16_len, utf16_prefix};
use crate::track_parser::normalize_track_info;
use crate::validation::TrackInfo;
use crate::{spawn, Settings};

pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1090770350251458592";

// Discord accepts 5 SET_ACTIVITY calls per 20s; keep well under that.
const MIN_SEND_INTERVAL_MS: i64 = 2000;
// A resend only happens when the projected start time drifts more than this.
const TIMESTAMP_DRIFT_MS: i64 = 2500;
const RECONNECT_BASE_MS: u64 = 3000;
const RECONNECT_MAX_MS: u64 = 30000;
const LOGIN_TIMEOUT_MS: u64 = 12000;
/// Clearing the activity on the way out must not hold up a reconnect or app exit.
const CLEAR_ON_CLOSE_TIMEOUT: Duration = Duration::from_secs(3);

const ACTIVITY_TYPE_LISTENING: u8 = 2;

/// "3:45", "1:02:03" or a remaining-time readout like "-2:31" (which stays negative),
/// in milliseconds. Junk counts as zero.
pub fn parse_time_to_ms(time: &str) -> f64 {
    if time.is_empty() {
        return 0.0;
    }
    let trimmed = js_trim(time);
    let (negative, digits) = match trimmed.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, trimmed),
    };
    let seconds = clock_to_seconds(digits);
    (if negative { -seconds } else { seconds }) * 1000.0
}

/// Milliseconds as "M:SS" or "H:MM:SS", the format [`TrackInfo`] carries its times in.
pub fn format_time_ms(ms: f64) -> String {
    let s = if ms.is_finite() { (ms / 1000.0).floor().max(0.0) as u64 } else { 0 };
    let (h, m, sec) = (s / 3600, s % 3600 / 60, s % 60);
    if h > 0 {
        format!("{h}:{m:02}:{sec:02}")
    } else {
        format!("{m}:{sec:02}")
    }
}

fn fit_field(value: &str, fallback: &str) -> String {
    let trimmed = js_trim(value);
    let mut text = if trimmed.is_empty() { fallback } else { trimmed }.to_owned();
    if utf16_len(&text) > 128 {
        text = format!("{}...", utf16_prefix(&text, 125));
    }
    // Discord rejects details/state shorter than 2 chars
    if utf16_len(&text) < 2 {
        text.push_str("\u{2800}\u{2800}");
    }
    text
}

fn upscale_artwork(url: &str) -> Option<String> {
    static SIZE: OnceLock<Regex> = OnceLock::new();
    if !url.starts_with("https://") {
        return None;
    }
    let size = SIZE.get_or_init(|| {
        Regex::new(r"-(?:t[0-9]+x[0-9]+|large|small|badge|tiny|mini|crop)\.(jpg|png|webp)").expect("artwork regex")
    });
    Some(size.replace(url, "-t500x500.$1").into_owned())
}

fn button_label(language: &str) -> &'static str {
    match language {
        "pt-BR" => "Ouvir no SoundCloud",
        "es" => "Escuchar en SoundCloud",
        _ => "Listen on SoundCloud",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ActivityButton {
    pub label: String,
    pub url: String,
}

/// The activity as the service wants Discord to show it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Activity {
    /// Discord's activity type; always 2 (Listening).
    pub activity_type: u8,
    pub name: String,
    pub details: String,
    pub state: String,
    pub large_image_key: String,
    pub instance: bool,
    /// 0 = app name, 1 = state (artist), 2 = details (track) in the member list.
    pub status_display_type: u8,
    pub large_image_text: Option<String>,
    pub details_url: Option<String>,
    pub state_url: Option<String>,
    pub small_image_key: Option<String>,
    pub small_image_text: Option<String>,
    /// Unix milliseconds
    pub start_timestamp: Option<i64>,
    pub end_timestamp: Option<i64>,
    pub buttons: Vec<ActivityButton>,
}

impl Activity {
    /// The `activity` object of a `SET_ACTIVITY` command, built the way
    /// `@xhayper/discord-rpc` builds it: empty fields are left out.
    pub fn to_rpc(&self, created_at: i64) -> Value {
        fn put(map: &mut Map<String, Value>, key: &str, value: Option<&String>) {
            if let Some(value) = value.filter(|v| !v.is_empty()) {
                map.insert(key.to_owned(), json!(value));
            }
        }

        let mut activity = Map::new();
        activity.insert("name".into(), json!(self.name));
        activity.insert("type".into(), json!(self.activity_type));
        activity.insert("created_at".into(), json!(created_at));
        activity.insert("instance".into(), json!(self.instance));
        put(&mut activity, "details", Some(&self.details));
        put(&mut activity, "state", Some(&self.state));
        put(&mut activity, "details_url", self.details_url.as_ref());
        put(&mut activity, "state_url", self.state_url.as_ref());

        let set = |t: Option<i64>| t.is_some_and(|t| t != 0);
        if set(self.start_timestamp) || set(self.end_timestamp) {
            let mut timestamps = Map::new();
            if let Some(start) = self.start_timestamp {
                timestamps.insert("start".into(), json!(start));
            }
            if let Some(end) = self.end_timestamp {
                timestamps.insert("end".into(), json!(end));
            }
            activity.insert("timestamps".into(), Value::Object(timestamps));
        }

        let mut assets = Map::new();
        put(&mut assets, "large_image", Some(&self.large_image_key));
        put(&mut assets, "small_image", self.small_image_key.as_ref());
        put(&mut assets, "large_text", self.large_image_text.as_ref());
        put(&mut assets, "small_text", self.small_image_text.as_ref());
        if !assets.is_empty() {
            activity.insert("assets".into(), Value::Object(assets));
        }

        activity.insert("status_display_type".into(), json!(self.status_display_type));
        if !self.buttons.is_empty() {
            activity.insert("buttons".into(), json!(self.buttons));
        }
        Value::Object(activity)
    }
}

/// What the shell renders in the live preview card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshot {
    pub details: String,
    pub state: String,
    pub large_image: Option<String>,
    pub small_image: bool,
    pub start_timestamp: Option<i64>,
    pub end_timestamp: Option<i64>,
    pub paused: bool,
    pub buttons: Vec<String>,
    /// Third line on the card; `None` keeps it off.
    pub effects: Option<String>,
}

/// Everything besides the track that shapes an activity.
#[derive(Debug, Clone, PartialEq)]
pub struct ActivityOptions {
    /// `displayWhenIdling`: keep a "Paused" card up while paused
    pub show_paused: bool,
    /// `trackParserEnabled`
    pub track_parser: bool,
    /// `displaySCSmallIcon`
    pub show_small_icon: bool,
    /// `displayButtons`
    pub show_buttons: bool,
    /// `statusDisplayType`; anything but 0, 1 or 2 becomes 1
    pub status_display_type: f64,
    /// Slowed or sped-up playback stretches wall-clock time
    pub playback_rate: f64,
    pub effects_label: Option<String>,
    /// Text of the "listen" button
    pub button_label: String,
}

impl Default for ActivityOptions {
    fn default() -> Self {
        Self {
            show_paused: false,
            track_parser: true,
            show_small_icon: false,
            show_buttons: false,
            status_display_type: 1.0,
            playback_rate: 1.0,
            effects_label: None,
            button_label: button_label("en").to_owned(),
        }
    }
}

/// The activity for a track, or `None` when nothing should be shown.
/// `now` is the current time in Unix milliseconds.
pub fn build_activity(track: &TrackInfo, options: &ActivityOptions, now: i64) -> Option<(Activity, ActivitySnapshot)> {
    if track.title.is_empty() || track.author.is_empty() {
        return None;
    }
    if !track.is_playing && !options.show_paused {
        return None;
    }

    let normalized = normalize_track_info(&track.title, &track.author, options.track_parser);
    let artwork = upscale_artwork(&track.artwork);

    let details = fit_field(&normalized.track, "Unknown track");
    let state = if track.is_playing {
        fit_field(&normalized.artist, "SoundCloud")
    } else {
        fit_field(&format!("Paused · {}", normalized.artist), "SoundCloud")
    };

    let display = options.status_display_type;
    let mut activity = Activity {
        activity_type: ACTIVITY_TYPE_LISTENING,
        name: "SoundCloud".to_owned(),
        details: details.clone(),
        state: state.clone(),
        large_image_key: artwork.clone().unwrap_or_else(|| "soundcloud-logo".to_owned()),
        instance: false,
        status_display_type: if display == 0.0 || display == 1.0 || display == 2.0 { display as u8 } else { 1 },
        large_image_text: None,
        details_url: None,
        state_url: None,
        small_image_key: None,
        small_image_text: None,
        start_timestamp: None,
        end_timestamp: None,
        buttons: Vec::new(),
    };

    // Discord renders large_text as a third line under the artist. Repeating the title
    // there looked broken, so it only carries the active effect (e.g. "Slowed + Reverb").
    if let Some(label) = options.effects_label.as_deref().filter(|l| !l.is_empty()) {
        activity.large_image_text = Some(fit_field(label, "SoundCloud"));
    }

    if !track.url.is_empty() {
        activity.details_url = Some(track.url.clone());
    }
    if !track.author_url.is_empty() {
        activity.state_url = Some(track.author_url.clone());
    }

    if !track.is_playing {
        activity.small_image_key = Some("idling".to_owned());
        activity.small_image_text = Some("Paused".to_owned());
    } else if options.show_small_icon {
        activity.small_image_key = Some("soundcloud-logo".to_owned());
        activity.small_image_text = Some("SoundCloud".to_owned());
    }

    if track.is_playing {
        let elapsed = parse_time_to_ms(&track.elapsed).max(0.0);
        let parsed_total = parse_time_to_ms(&track.duration);
        // SoundCloud can show remaining time ("-2:31") instead of the total
        let total = if parsed_total < 0.0 { elapsed + parsed_total.abs() } else { parsed_total };
        if total > 0.0 {
            // Slowed/sped-up playback stretches wall-clock time
            let rate = options.playback_rate;
            let start = js_round(now as f64 - elapsed / rate);
            let end = js_round(now as f64 + (total - elapsed).max(0.0) / rate);
            if start.is_finite() && end.is_finite() {
                activity.start_timestamp = Some(start as i64);
                activity.end_timestamp = Some(end as i64);
            }
        }
    }

    let mut buttons = Vec::new();
    if options.show_buttons && !track.url.is_empty() {
        let label = utf16_prefix(&options.button_label, 32).to_owned();
        activity.buttons.push(ActivityButton { label: label.clone(), url: track.url.clone() });
        buttons.push(label);
    }

    let snapshot = ActivitySnapshot {
        details,
        state,
        large_image: artwork,
        small_image: activity.small_image_key.is_some(),
        start_timestamp: activity.start_timestamp,
        end_timestamp: activity.end_timestamp,
        paused: !track.is_playing,
        buttons,
        effects: options.effects_label.clone(),
    };
    Some((activity, snapshot))
}

/// Identity of an activity apart from where its timestamps sit.
fn activity_key(activity: Option<&Activity>) -> String {
    let Some(activity) = activity else {
        return "clear".to_owned();
    };
    // end - start encodes the rate, so a speed change forces a resend
    let span = match (activity.start_timestamp, activity.end_timestamp) {
        (Some(start), Some(end)) => end - start,
        _ => 0,
    };
    let rest = Activity { start_timestamp: None, end_timestamp: None, ..activity.clone() };
    serde_json::to_string(&(rest, js_round(span as f64 / 1000.0) as i64)).unwrap_or_default()
}

fn set_activity_args(activity: Option<&Activity>) -> Value {
    let pid = std::process::id();
    match activity {
        Some(activity) => json!({ "pid": pid, "activity": activity.to_rpc(now_ms()) }),
        None => json!({ "pid": pid }),
    }
}

/// `{ username, avatarUrl }` from the READY event's user.
fn user_summary(user: &Value) -> Value {
    let text = |key: &str| user[key].as_str().filter(|s| !s.is_empty());
    let username = text("global_name").or_else(|| text("username")).unwrap_or("Discord");
    let id = user["id"].as_str().unwrap_or_default();
    let avatar_url = match text("avatar") {
        Some(hash) => {
            let extension = if hash.starts_with("a_") { "gif" } else { "webp" };
            format!("https://cdn.discordapp.com/avatars/{id}/{hash}.{extension}")
        }
        None => {
            // accounts on the current username system have discriminator "0"
            let index = match user["discriminator"].as_str().and_then(|d| d.parse::<u64>().ok()) {
                Some(discriminator) if discriminator != 0 => discriminator % 5,
                _ => (id.parse::<u64>().unwrap_or(0) >> 22) % 6,
            };
            format!("https://cdn.discordapp.com/embed/avatars/{index}.png")
        }
    };
    json!({ "username": username, "avatarUrl": avatar_url })
}

fn login_error(message: &str) -> String {
    let lower = message.to_ascii_lowercase();
    if lower.contains("enoent") || lower.contains("connect") {
        "Discord is not running (or not reachable over IPC)".to_owned()
    } else {
        message.to_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConnectionState {
    Disabled,
    Connecting,
    Connected,
    Disconnected,
}

impl ConnectionState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Connecting => "connecting",
            Self::Connected => "connected",
            Self::Disconnected => "disconnected",
        }
    }
}

struct State {
    client: Option<Arc<Client>>,
    connection: ConnectionState,
    user: Option<Value>,
    last_error: Option<String>,

    desired: Option<Activity>,
    snapshot: Option<ActivitySnapshot>,
    sent_key: Option<String>,
    sent_start: i64,
    last_send_at: i64,
    flush_timer: Option<(u64, AbortHandle)>,
    reconnect_timer: Option<(u64, AbortHandle)>,
    connect_task: Option<AbortHandle>,
    reconnect_attempts: u32,
    connect_generation: u64,
    timer_ids: u64,
    sending: bool,

    last_track: Option<TrackInfo>,
    /// when last_track arrived and the rate it was playing at, to extrapolate its position
    last_track_at: i64,
    last_track_rate: f64,
    playback_rate: f64,
    effects_label: Option<String>,
    language: String,
    /// Where to look for Discord's pipe; `None` is the real place. Only tests set it.
    pipe_prefix: Option<String>,
}

impl State {
    fn status(&self) -> Value {
        json!({
            "state": self.connection.as_str(),
            "user": self.user,
            "lastError": self.last_error,
            "activity": self.snapshot,
        })
    }

    fn needs_send(&self) -> bool {
        if Some(activity_key(self.desired.as_ref())) != self.sent_key {
            return true;
        }
        match self.desired.as_ref().and_then(|a| a.start_timestamp) {
            Some(start) => (start - self.sent_start).abs() > TIMESTAMP_DRIFT_MS,
            None => false,
        }
    }

    fn next_timer_id(&mut self) -> u64 {
        self.timer_ids += 1;
        self.timer_ids
    }
}

/// Discord Rich Presence. Create it with [`Presence::new`], then call [`Presence::start`].
pub struct Presence {
    me: Weak<Presence>,
    settings: Arc<dyn Settings>,
    status: mpsc::UnboundedSender<Value>,
    state: Mutex<State>,
}

impl Presence {
    /// `on_status` receives the same JSON as [`Presence::status`] on every change, in
    /// order, on a background thread.
    pub fn new(settings: Arc<dyn Settings>, on_status: impl Fn(Value) + Send + Sync + 'static) -> Arc<Self> {
        let (status, mut statuses) = mpsc::unbounded_channel::<Value>();
        spawn(async move {
            while let Some(status) = statuses.recv().await {
                on_status(status);
            }
        });
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            settings,
            status,
            state: Mutex::new(State {
                client: None,
                connection: ConnectionState::Disconnected,
                user: None,
                last_error: None,
                desired: None,
                snapshot: None,
                sent_key: None,
                sent_start: 0,
                last_send_at: 0,
                flush_timer: None,
                reconnect_timer: None,
                connect_task: None,
                reconnect_attempts: 0,
                connect_generation: 0,
                timer_ids: 0,
                sending: false,
                last_track: None,
                last_track_at: 0,
                last_track_rate: 1.0,
                playback_rate: 1.0,
                effects_label: None,
                language: "en".to_owned(),
                pipe_prefix: None,
            }),
        })
    }

    /// Connects if `discordRichPresence` is on.
    pub fn start(self: &Arc<Self>) {
        let enabled = self.is_enabled();
        let client_id = self.client_id();
        let mut st = self.lock();
        if enabled {
            self.connect(&mut st, client_id);
        } else {
            self.set_state(&mut st, ConnectionState::Disabled);
        }
    }

    /// `{ state, user, lastError, activity }`, where `state` is "disabled", "connecting",
    /// "connected" or "disconnected", `user` is `{ username, avatarUrl }` or null, and
    /// `activity` is an [`ActivitySnapshot`] or null.
    pub fn status(&self) -> Value {
        self.lock().status()
    }

    pub fn is_connected(&self) -> bool {
        self.lock().connection == ConnectionState::Connected
    }

    /// Call when the enable toggle (`discordRichPresence`) or `discordClientId` changed.
    pub async fn refresh_connection(&self) {
        let Some(me) = self.me.upgrade() else { return };
        let _ = spawn(async move { me.refresh_connection_now().await }).await;
    }

    pub async fn reconnect(&self) {
        self.lock().reconnect_attempts = 0;
        self.refresh_connection().await;
    }

    pub fn set_playback_rate(&self, rate: f64) {
        let rate = if rate.is_finite() && rate > 0.0 { rate } else { 1.0 };
        {
            let mut st = self.lock();
            if (rate - st.playback_rate).abs() < 0.001 {
                return;
            }
            st.playback_rate = rate;
        }
        self.rebuild();
    }

    /// The third line of the card (e.g. "Slowed + Reverb"); `None` removes it.
    pub fn set_effects_label(&self, label: Option<String>) {
        {
            let mut st = self.lock();
            if label == st.effects_label {
                return;
            }
            st.effects_label = label;
        }
        self.rebuild();
    }

    /// Language of the button label: "en" (default), "pt-BR" or "es".
    pub fn set_language(&self, language: &str) {
        let language = if matches!(language, "pt-BR" | "es") { language } else { "en" };
        self.lock().language = language.to_owned();
    }

    /// Re-derives the activity from the last track (e.g. after a display setting changed).
    pub fn refresh(&self) {
        let track = {
            let mut st = self.lock();
            st.sent_key = None;
            if st.last_track.is_none() {
                self.schedule_flush(&mut st);
            }
            st.last_track.clone()
        };
        if let Some(track) = track {
            self.update_presence(track);
        }
    }

    pub fn update_presence(&self, track: TrackInfo) {
        let now = now_ms();
        // settings are read before the lock so a store that calls back into us cannot deadlock
        let options = self.is_enabled().then(|| self.read_options());
        let enabled = options.is_some();

        let mut st = self.lock();
        st.last_track_at = now;
        st.last_track_rate = st.playback_rate;

        let built = options.and_then(|mut options| {
            options.playback_rate = st.playback_rate;
            options.effects_label = st.effects_label.clone();
            options.button_label = button_label(&st.language).to_owned();
            build_activity(&track, &options, now)
        });
        st.last_track = Some(track);
        (st.desired, st.snapshot) = match built {
            Some((activity, snapshot)) => (Some(activity), Some(snapshot)),
            None => (None, None),
        };
        self.emit(&st);
        if enabled {
            self.schedule_flush(&mut st);
        }
    }

    pub fn clear_activity(&self) {
        let mut st = self.lock();
        st.desired = None;
        st.snapshot = None;
        self.emit(&st);
        self.schedule_flush(&mut st);
    }

    /// Clears the activity and closes the connection. Await it before the app exits.
    pub async fn destroy(&self) {
        let Some(me) = self.me.upgrade() else { return };
        let _ = spawn(async move {
            if let Some((_, timer)) = me.lock().flush_timer.take() {
                timer.abort();
            }
            me.teardown().await;
        })
        .await;
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_enabled(&self) -> bool {
        truthy(&get_or(&*self.settings, "discordRichPresence", json!(true)))
    }

    fn client_id(&self) -> String {
        let custom = self.settings.get("discordClientId");
        let custom = if truthy(&custom) { to_js_string(&custom) } else { String::new() };
        let custom = js_trim(&custom);
        if (17..=21).contains(&custom.len()) && custom.bytes().all(|b| b.is_ascii_digit()) {
            custom.to_owned()
        } else {
            DEFAULT_DISCORD_CLIENT_ID.to_owned()
        }
    }

    fn read_options(&self) -> ActivityOptions {
        let flag = |key: &str, fallback: bool| truthy(&get_or(&*self.settings, key, json!(fallback)));
        ActivityOptions {
            show_paused: flag("displayWhenIdling", false),
            track_parser: flag("trackParserEnabled", true),
            show_small_icon: flag("displaySCSmallIcon", false),
            show_buttons: flag("displayButtons", false),
            status_display_type: to_number(&get_or(&*self.settings, "statusDisplayType", json!(1))),
            ..ActivityOptions::default()
        }
    }

    fn emit(&self, st: &State) {
        let _ = self.status.send(st.status());
    }

    fn set_state(&self, st: &mut State, connection: ConnectionState) {
        st.connection = connection;
        self.emit(st);
    }

    /// Re-derives the activity from the last track, moving its position forward to now.
    fn rebuild(&self) {
        let track = {
            let st = self.lock();
            let Some(track) = st.last_track.clone() else { return };
            if track.is_playing {
                let elapsed = parse_time_to_ms(&track.elapsed).max(0.0)
                    + (now_ms() - st.last_track_at) as f64 * st.last_track_rate;
                TrackInfo { elapsed: to_fixed(elapsed / 1000.0, 3), ..track }
            } else {
                track
            }
        };
        self.update_presence(track);
    }

    fn schedule_flush(&self, st: &mut State) {
        if st.flush_timer.is_some() {
            return;
        }
        let Some(me) = self.me.upgrade() else { return };
        let wait = (st.last_send_at + MIN_SEND_INTERVAL_MS - now_ms()).max(0) as u64;
        let id = st.next_timer_id();
        let timer = spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            {
                let mut st = me.lock();
                if st.flush_timer.as_ref().map(|(timer_id, _)| *timer_id) != Some(id) {
                    return;
                }
                st.flush_timer = None;
            }
            // its own task: cancelling the timer must not cancel a send in flight
            spawn(async move { me.flush().await });
        });
        st.flush_timer = Some((id, timer.abort_handle()));
    }

    async fn flush(&self) {
        let (client, activity, key) = {
            let mut st = self.lock();
            if st.connection != ConnectionState::Connected || st.sending {
                return;
            }
            let Some(client) = st.client.clone().filter(|c| c.user().is_some()) else { return };
            if !st.needs_send() {
                return;
            }
            st.sending = true;
            st.last_send_at = now_ms();
            (client, st.desired.clone(), activity_key(st.desired.as_ref()))
        };

        let result = client.request("SET_ACTIVITY", set_activity_args(activity.as_ref())).await;

        let mut st = self.lock();
        match result {
            Ok(_) => {
                st.sent_start = activity.and_then(|a| a.start_timestamp).unwrap_or(0);
                st.sent_key = Some(key);
                st.last_error = None;
            }
            Err(message) => {
                log::error!("[Discord] SET_ACTIVITY failed: {message}");
                st.last_error = Some(message);
                self.emit(&st);
            }
        }
        st.sending = false;

        // A newer activity may have arrived while the request was in flight
        if st.needs_send() {
            self.schedule_flush(&mut st);
        }
    }

    fn connect(&self, st: &mut State, client_id: String) {
        if matches!(st.connection, ConnectionState::Connecting | ConnectionState::Connected) {
            return;
        }
        if let Some((_, timer)) = st.reconnect_timer.take() {
            timer.abort();
        }
        let Some(me) = self.me.upgrade() else { return };

        st.connect_generation += 1;
        let generation = st.connect_generation;
        self.set_state(st, ConnectionState::Connecting);

        // a fresh client per attempt: a failed transport can't be reused reliably
        let pipe_prefix = st.pipe_prefix.clone();
        let task = spawn(async move { me.run_connection(generation, client_id, pipe_prefix).await });
        st.connect_task = Some(task.abort_handle());
    }

    /// One connection, from login until it closes.
    async fn run_connection(&self, generation: u64, client_id: String, pipe_prefix: Option<String>) {
        let login = Client::connect(&client_id, pipe_prefix.as_deref());
        let login = tokio::time::timeout(Duration::from_millis(LOGIN_TIMEOUT_MS), login).await;
        let login = login.unwrap_or_else(|_| Err("Timed out waiting for Discord".to_owned()));

        let closed = match login {
            Ok((client, closed)) => {
                let client = Arc::new(client);
                let current = {
                    let mut st = self.lock();
                    let current = st.connect_generation == generation;
                    if current {
                        st.reconnect_attempts = 0;
                        st.last_error = None;
                        st.user = client.user().map(user_summary);
                        st.sent_key = None;
                        st.client = Some(client.clone());
                        self.set_state(&mut st, ConnectionState::Connected);
                        self.schedule_flush(&mut st);
                    }
                    current
                };
                if !current {
                    // torn down while logging in
                    client.destroy().await;
                    return;
                }
                closed
            }
            Err(message) => {
                let enabled = self.is_enabled();
                let mut st = self.lock();
                if st.connect_generation != generation {
                    return;
                }
                log::warn!("[Discord] Login failed: {message}");
                st.last_error = Some(login_error(&message));
                st.client = None;
                self.set_state(&mut st, ConnectionState::Disconnected);
                self.schedule_reconnect(&mut st, enabled);
                return;
            }
        };

        let _ = closed.await;

        let enabled = self.is_enabled();
        let mut st = self.lock();
        if st.connect_generation != generation {
            return;
        }
        log::warn!("[Discord] IPC connection closed");
        st.client = None;
        st.user = None;
        self.set_state(&mut st, ConnectionState::Disconnected);
        self.schedule_reconnect(&mut st, enabled);
    }

    fn schedule_reconnect(&self, st: &mut State, enabled: bool) {
        if !enabled || st.reconnect_timer.is_some() {
            return;
        }
        let Some(me) = self.me.upgrade() else { return };
        let delay = RECONNECT_MAX_MS.min(RECONNECT_BASE_MS << st.reconnect_attempts.min(6));
        st.reconnect_attempts = (st.reconnect_attempts + 1).min(6);
        let id = st.next_timer_id();
        let timer = spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            let client_id = me.client_id();
            let mut st = me.lock();
            if st.reconnect_timer.as_ref().map(|(timer_id, _)| *timer_id) != Some(id) {
                return;
            }
            st.reconnect_timer = None;
            me.connect(&mut st, client_id);
        });
        st.reconnect_timer = Some((id, timer.abort_handle()));
    }

    async fn refresh_connection_now(&self) {
        self.teardown().await;

        let enabled = self.is_enabled();
        let client_id = self.client_id();
        let track = {
            let mut st = self.lock();
            st.sent_key = None;
            if enabled {
                st.reconnect_attempts = 0;
                self.connect(&mut st, client_id);
                st.last_track.clone()
            } else {
                self.set_state(&mut st, ConnectionState::Disabled);
                None
            }
        };
        if let Some(track) = track {
            self.update_presence(track);
        }
    }

    async fn teardown(&self) {
        let client = {
            let mut st = self.lock();
            st.connect_generation += 1;
            if let Some((_, timer)) = st.reconnect_timer.take() {
                timer.abort();
            }
            if let Some(task) = st.connect_task.take() {
                task.abort();
            }
            st.user = None;
            st.connection = ConnectionState::Disconnected;
            st.client.take()
        };
        if let Some(client) = client {
            if client.user().is_some() {
                let clear = client.request("SET_ACTIVITY", set_activity_args(None));
                let _ = tokio::time::timeout(CLEAR_ON_CLOSE_TIMEOUT, clear).await;
            }
            client.destroy().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_700_000_000_000;

    fn track() -> TrackInfo {
        TrackInfo {
            title: "Artist - Song".into(),
            author: "uploader".into(),
            artwork: "https://i1.sndcdn.com/artworks-abc-large.jpg".into(),
            elapsed: "1:23".into(),
            duration: "3:45".into(),
            is_playing: true,
            is_liked: false,
            url: "https://soundcloud.com/artist/song".into(),
            author_url: "https://soundcloud.com/artist".into(),
        }
    }

    fn build(track: &TrackInfo, options: &ActivityOptions) -> (Activity, ActivitySnapshot) {
        build_activity(track, options, NOW).expect("an activity")
    }

    // ---- src/services/presenceService.test.ts

    #[test]
    fn parses_m_ss_and_h_mm_ss() {
        assert_eq!(parse_time_to_ms("3:45"), 225_000.0);
        assert_eq!(parse_time_to_ms("1:02:03"), 3_723_000.0);
    }

    #[test]
    fn keeps_the_sign_of_remaining_time_readouts() {
        assert_eq!(parse_time_to_ms("-2:31"), -151_000.0);
    }

    #[test]
    fn treats_junk_as_zero() {
        assert_eq!(parse_time_to_ms(""), 0.0);
        assert_eq!(parse_time_to_ms("abc"), 0.0);
    }

    // ---- everything below has no TypeScript counterpart; expected values that are not
    // obvious were produced by running the TypeScript functions.

    #[test]
    fn parses_other_time_shapes_like_javascript() {
        assert_eq!(parse_time_to_ms(" 1:30 "), 90_000.0);
        assert_eq!(parse_time_to_ms("12.5"), 12_500.0);
        assert_eq!(parse_time_to_ms("1:xx:05"), 3_605_000.0);
    }

    #[test]
    fn formats_milliseconds_as_clock_strings() {
        assert_eq!(format_time_ms(0.0), "0:00");
        assert_eq!(format_time_ms(59_999.0), "0:59");
        assert_eq!(format_time_ms(225_000.0), "3:45");
        assert_eq!(format_time_ms(3_723_000.0), "1:02:03");
        assert_eq!(format_time_ms(36_000_000.0), "10:00:00");
        assert_eq!(format_time_ms(-5.0), "0:00");
        assert_eq!(format_time_ms(f64::NAN), "0:00");
    }

    #[test]
    fn fits_fields_into_discords_limits() {
        assert_eq!(fit_field("  ", "Unknown track"), "Unknown track");
        assert_eq!(fit_field("a", "f"), "a\u{2800}\u{2800}");
        assert_eq!(fit_field("", "f"), "f\u{2800}\u{2800}");
        assert_eq!(fit_field(&"x".repeat(128), "f"), "x".repeat(128));
        assert_eq!(fit_field(&"x".repeat(129), "f"), format!("{}...", "x".repeat(125)));
        assert_eq!(fit_field(&"x".repeat(200), "f"), format!("{}...", "x".repeat(125)));
        // lengths are UTF-16 units: 1 + 70 * 2 = 141 units, cut to 125 without splitting a pair
        let emoji = format!("a{}", "🎵".repeat(70));
        assert_eq!(fit_field(&emoji, "f"), format!("a{}...", "🎵".repeat(62)));
        // where JavaScript would leave half a pair behind, the half is dropped
        let emoji = format!("ab{}", "🎵".repeat(70));
        assert_eq!(fit_field(&emoji, "f"), format!("ab{}...", "🎵".repeat(61)));
    }

    #[test]
    fn upscales_soundcloud_artwork() {
        let up = |url: &str| upscale_artwork(url);
        assert_eq!(up("https://i1.sndcdn.com/artworks-abc-large.jpg").unwrap(), "https://i1.sndcdn.com/artworks-abc-t500x500.jpg");
        assert_eq!(up("https://i1.sndcdn.com/artworks-abc-t67x67.png").unwrap(), "https://i1.sndcdn.com/artworks-abc-t500x500.png");
        assert_eq!(
            up("https://i1.sndcdn.com/avatars-000-xyz-t200x200.webp").unwrap(),
            "https://i1.sndcdn.com/avatars-000-xyz-t500x500.webp"
        );
        assert_eq!(up("https://i1.sndcdn.com/artworks-abc-original.jpg").unwrap(), "https://i1.sndcdn.com/artworks-abc-original.jpg");
        assert_eq!(up("https://x/a-large.jpg-small.png").unwrap(), "https://x/a-t500x500.jpg-small.png");
        assert_eq!(up("https://x/a-crop.gif").unwrap(), "https://x/a-crop.gif");
        assert_eq!(up("http://i1.sndcdn.com/artworks-abc-large.jpg"), None);
        assert_eq!(up(""), None);
    }

    #[test]
    fn builds_a_playing_activity() {
        let (activity, snapshot) = build(&track(), &ActivityOptions::default());
        assert_eq!(
            activity,
            Activity {
                activity_type: 2,
                name: "SoundCloud".into(),
                details: "Song".into(),
                state: "Artist".into(),
                large_image_key: "https://i1.sndcdn.com/artworks-abc-t500x500.jpg".into(),
                instance: false,
                status_display_type: 1,
                large_image_text: None,
                details_url: Some("https://soundcloud.com/artist/song".into()),
                state_url: Some("https://soundcloud.com/artist".into()),
                small_image_key: None,
                small_image_text: None,
                start_timestamp: Some(NOW - 83_000),
                end_timestamp: Some(NOW + 142_000),
                buttons: vec![],
            }
        );
        assert_eq!(
            serde_json::to_value(&snapshot).unwrap(),
            json!({
                "details": "Song",
                "state": "Artist",
                "largeImage": "https://i1.sndcdn.com/artworks-abc-t500x500.jpg",
                "smallImage": false,
                "startTimestamp": NOW - 83_000,
                "endTimestamp": NOW + 142_000,
                "paused": false,
                "buttons": [],
                "effects": null,
            })
        );
    }

    #[test]
    fn stretches_timestamps_by_the_playback_rate() {
        let stamps = |elapsed: &str, duration: &str, rate: f64| {
            let track = TrackInfo { elapsed: elapsed.into(), duration: duration.into(), ..track() };
            let (activity, _) = build(&track, &ActivityOptions { playback_rate: rate, ..Default::default() });
            (activity.start_timestamp.unwrap(), activity.end_timestamp.unwrap())
        };
        assert_eq!(stamps("1:23", "3:45", 1.0), (1_699_999_917_000, 1_700_000_142_000));
        assert_eq!(stamps("1:23", "3:45", 0.8), (1_699_999_896_250, 1_700_000_177_500));
        assert_eq!(stamps("1:23", "3:45", 1.25), (1_699_999_933_600, 1_700_000_113_600));
        // fractional seconds, as rebuild() produces them
        assert_eq!(stamps("83.456", "3:45", 0.85), (1_699_999_901_816, 1_700_000_166_522));
        assert_eq!(stamps("0:10", "3:45", 0.7), (1_699_999_985_714, 1_700_000_307_143));
        // a remaining-time readout instead of the total
        assert_eq!(stamps("1:00", "-2:31", 1.0), (1_699_999_940_000, 1_700_000_151_000));
        // elapsed past the end: the end is "now"
        assert_eq!(stamps("4:00", "3:45", 1.0), (1_699_999_760_000, 1_700_000_000_000));
    }

    #[test]
    fn leaves_timestamps_out_without_a_duration() {
        let track = TrackInfo { duration: String::new(), ..track() };
        let (activity, snapshot) = build(&track, &ActivityOptions::default());
        assert_eq!((activity.start_timestamp, activity.end_timestamp), (None, None));
        assert_eq!((snapshot.start_timestamp, snapshot.end_timestamp), (None, None));
    }

    #[test]
    fn shows_nothing_without_title_or_author_or_while_paused() {
        let options = ActivityOptions::default();
        assert!(build_activity(&TrackInfo { title: String::new(), ..track() }, &options, NOW).is_none());
        assert!(build_activity(&TrackInfo { author: String::new(), ..track() }, &options, NOW).is_none());
        assert!(build_activity(&TrackInfo { is_playing: false, ..track() }, &options, NOW).is_none());
    }

    #[test]
    fn builds_a_paused_activity_when_asked_to() {
        let paused = TrackInfo { is_playing: false, ..track() };
        let options = ActivityOptions { show_paused: true, show_small_icon: true, ..Default::default() };
        let (activity, snapshot) = build(&paused, &options);
        assert_eq!(activity.state, "Paused · Artist");
        assert_eq!(activity.small_image_key.as_deref(), Some("idling"));
        assert_eq!(activity.small_image_text.as_deref(), Some("Paused"));
        assert_eq!((activity.start_timestamp, activity.end_timestamp), (None, None));
        assert!(snapshot.paused && snapshot.small_image);
    }

    #[test]
    fn applies_the_display_options() {
        let options = ActivityOptions {
            track_parser: false,
            show_small_icon: true,
            show_buttons: true,
            status_display_type: 2.0,
            effects_label: Some("Slowed + Reverb".into()),
            button_label: "A label that is far longer than Discord allows".into(),
            ..Default::default()
        };
        let (activity, snapshot) = build(&track(), &options);
        assert_eq!((activity.details.as_str(), activity.state.as_str()), ("Artist - Song", "uploader"));
        assert_eq!(activity.small_image_key.as_deref(), Some("soundcloud-logo"));
        assert_eq!(activity.small_image_text.as_deref(), Some("SoundCloud"));
        assert_eq!(activity.status_display_type, 2);
        assert_eq!(activity.large_image_text.as_deref(), Some("Slowed + Reverb"));
        assert_eq!(
            activity.buttons,
            vec![ActivityButton {
                label: "A label that is far longer than ".into(),
                url: "https://soundcloud.com/artist/song".into()
            }]
        );
        assert_eq!(snapshot.buttons, vec!["A label that is far longer than ".to_owned()]);
        assert_eq!(snapshot.effects.as_deref(), Some("Slowed + Reverb"));
        assert!(snapshot.small_image);
    }

    #[test]
    fn falls_back_for_missing_pieces() {
        let bare = TrackInfo { artwork: String::new(), url: String::new(), author_url: String::new(), ..track() };
        let options = ActivityOptions { show_buttons: true, status_display_type: 7.0, ..Default::default() };
        let (activity, snapshot) = build(&bare, &options);
        assert_eq!(activity.large_image_key, "soundcloud-logo");
        assert_eq!(snapshot.large_image, None);
        assert_eq!((activity.details_url, activity.state_url), (None, None));
        assert!(activity.buttons.is_empty() && snapshot.buttons.is_empty());
        assert_eq!(activity.status_display_type, 1);

        for odd in [f64::NAN, 1.5, -1.0, 3.0] {
            let options = ActivityOptions { status_display_type: odd, ..Default::default() };
            assert_eq!(build(&track(), &options).0.status_display_type, 1);
        }
        assert_eq!(build(&track(), &ActivityOptions { status_display_type: 0.0, ..Default::default() }).0.status_display_type, 0);

        // an empty label keeps the third line off but still reaches the snapshot
        let options = ActivityOptions { effects_label: Some(String::new()), ..Default::default() };
        let (activity, snapshot) = build(&track(), &options);
        assert_eq!(activity.large_image_text, None);
        assert_eq!(snapshot.effects.as_deref(), Some(""));
    }
}

#[cfg(test)]
mod wire_and_state_tests {
    use super::*;
    use crate::test_support::MemorySettings;
    use std::sync::mpsc as std_mpsc;

    const NOW: i64 = 1_700_000_000_000;

    fn track() -> TrackInfo {
        TrackInfo {
            title: "Artist - Song".into(),
            author: "uploader".into(),
            artwork: "https://i1.sndcdn.com/artworks-abc-large.jpg".into(),
            elapsed: "1:23".into(),
            duration: "3:45".into(),
            is_playing: true,
            is_liked: false,
            url: "https://soundcloud.com/artist/song".into(),
            author_url: "https://soundcloud.com/artist".into(),
        }
    }

    #[test]
    fn rpc_payload_matches_the_original_client() {
        let options = ActivityOptions {
            show_small_icon: true,
            show_buttons: true,
            effects_label: Some("Nightcore".into()),
            ..Default::default()
        };
        let (activity, _) = build_activity(&track(), &options, NOW).unwrap();
        assert_eq!(
            activity.to_rpc(NOW + 5),
            json!({
                "name": "SoundCloud",
                "type": 2,
                "created_at": NOW + 5,
                "instance": false,
                "details": "Song",
                "state": "Artist",
                "details_url": "https://soundcloud.com/artist/song",
                "state_url": "https://soundcloud.com/artist",
                "timestamps": { "start": NOW - 83_000, "end": NOW + 142_000 },
                "assets": {
                    "large_image": "https://i1.sndcdn.com/artworks-abc-t500x500.jpg",
                    "small_image": "soundcloud-logo",
                    "large_text": "Nightcore",
                    "small_text": "SoundCloud",
                },
                "status_display_type": 1,
                "buttons": [{ "label": "Listen on SoundCloud", "url": "https://soundcloud.com/artist/song" }],
            })
        );
    }

    #[test]
    fn rpc_payload_leaves_out_what_is_not_set() {
        let bare = TrackInfo {
            artwork: String::new(),
            url: String::new(),
            author_url: String::new(),
            duration: String::new(),
            ..track()
        };
        let (activity, _) = build_activity(&bare, &ActivityOptions::default(), NOW).unwrap();
        assert_eq!(
            activity.to_rpc(NOW),
            json!({
                "name": "SoundCloud",
                "type": 2,
                "created_at": NOW,
                "instance": false,
                "details": "Song",
                "state": "Artist",
                "assets": { "large_image": "soundcloud-logo" },
                "status_display_type": 1,
            })
        );
    }

    #[test]
    fn set_activity_args_carry_the_pid() {
        let (activity, _) = build_activity(&track(), &ActivityOptions::default(), NOW).unwrap();
        let args = set_activity_args(Some(&activity));
        assert_eq!(args["pid"], json!(std::process::id()));
        assert_eq!(args["activity"]["details"], json!("Song"));
        // clearing is SET_ACTIVITY without an activity
        assert_eq!(set_activity_args(None), json!({ "pid": std::process::id() }));
    }

    #[test]
    fn activity_key_ignores_position_but_not_rate_or_content() {
        let at = |now: i64, elapsed: &str, rate: f64, title: &str| {
            let track = TrackInfo { elapsed: elapsed.into(), title: title.into(), ..track() };
            let options = ActivityOptions { playback_rate: rate, ..Default::default() };
            activity_key(build_activity(&track, &options, now).map(|built| built.0).as_ref())
        };
        let base = at(NOW, "1:23", 1.0, "Artist - Song");
        // the same track a little later, or seeked: same key
        assert_eq!(base, at(NOW + 5000, "1:28", 1.0, "Artist - Song"));
        assert_eq!(base, at(NOW, "0:10", 1.0, "Artist - Song"));
        // a different speed changes end - start
        assert_ne!(base, at(NOW, "1:23", 0.8, "Artist - Song"));
        assert_ne!(base, at(NOW, "1:23", 1.0, "Artist - Other"));
        assert_eq!(activity_key(None), "clear");
    }

    #[test]
    fn summarises_the_discord_user() {
        let user = json!({ "id": "80351110224678912", "username": "nelly", "global_name": "Nelly", "avatar": "8342729096ea3675442027381ff50dfe", "discriminator": "0" });
        assert_eq!(
            user_summary(&user),
            json!({ "username": "Nelly", "avatarUrl": "https://cdn.discordapp.com/avatars/80351110224678912/8342729096ea3675442027381ff50dfe.webp" })
        );
        let animated = json!({ "id": "1", "username": "nelly", "global_name": null, "avatar": "a_abc" });
        assert_eq!(
            user_summary(&animated),
            json!({ "username": "nelly", "avatarUrl": "https://cdn.discordapp.com/avatars/1/a_abc.gif" })
        );
        // no avatar: the default one, by discriminator for legacy accounts, by id otherwise
        let legacy = json!({ "id": "80351110224678912", "username": "nelly", "avatar": null, "discriminator": "1337" });
        assert_eq!(user_summary(&legacy)["avatarUrl"], json!("https://cdn.discordapp.com/embed/avatars/2.png"));
        let modern = json!({ "id": "80351110224678912", "avatar": null, "discriminator": "0" });
        assert_eq!(
            user_summary(&modern),
            json!({ "username": "Discord", "avatarUrl": "https://cdn.discordapp.com/embed/avatars/5.png" })
        );
    }

    #[test]
    fn maps_login_errors() {
        let unreachable = "Discord is not running (or not reachable over IPC)";
        assert_eq!(login_error("Could not connect to Discord client"), unreachable);
        assert_eq!(login_error("Connection timed out"), unreachable);
        assert_eq!(login_error("connect ENOENT \\\\?\\pipe\\discord-ipc-0"), unreachable);
        assert_eq!(login_error("Timed out waiting for Discord"), "Timed out waiting for Discord");
    }

    fn presence(pairs: &[(&str, Value)]) -> (Arc<Presence>, std_mpsc::Receiver<Value>) {
        let (tx, rx) = std_mpsc::channel();
        let tx = Mutex::new(tx);
        let presence = Presence::new(MemorySettings::with(pairs), move |status| {
            let _ = tx.lock().unwrap().send(status);
        });
        (presence, rx)
    }

    fn next(rx: &std_mpsc::Receiver<Value>) -> Value {
        rx.recv_timeout(Duration::from_secs(5)).expect("a status update")
    }

    #[test]
    fn reports_disabled_and_keeps_no_activity_while_switched_off() {
        let (presence, rx) = presence(&[("discordRichPresence", json!(false))]);
        assert_eq!(
            presence.status(),
            json!({ "state": "disconnected", "user": null, "lastError": null, "activity": null })
        );

        presence.start();
        assert_eq!(next(&rx), json!({ "state": "disabled", "user": null, "lastError": null, "activity": null }));
        assert!(!presence.is_connected());

        presence.update_presence(track());
        assert_eq!(next(&rx)["activity"], Value::Null);
        assert!(presence.lock().flush_timer.is_none());
        assert_eq!(presence.lock().last_track, Some(track()));
    }

    #[test]
    fn publishes_the_activity_snapshot_and_follows_settings_and_effects() {
        // not started, so nothing tries to reach Discord
        let (presence, rx) = presence(&[("displayButtons", json!(true)), ("statusDisplayType", json!("2"))]);

        presence.update_presence(track());
        let status = next(&rx);
        assert_eq!(status, presence.status());
        assert_eq!(status["state"], json!("disconnected"));
        let activity = &status["activity"];
        assert_eq!(activity["details"], json!("Song"));
        assert_eq!(activity["state"], json!("Artist"));
        assert_eq!(activity["largeImage"], json!("https://i1.sndcdn.com/artworks-abc-t500x500.jpg"));
        assert_eq!(activity["buttons"], json!(["Listen on SoundCloud"]));
        assert_eq!(activity["effects"], Value::Null);
        assert_eq!(activity["paused"], json!(false));
        let span = activity["endTimestamp"].as_i64().unwrap() - activity["startTimestamp"].as_i64().unwrap();
        assert_eq!(span, 225_000);
        assert_eq!(presence.lock().desired.as_ref().unwrap().status_display_type, 2);
        assert!(presence.lock().flush_timer.is_some());

        // slowing down stretches the remaining time and re-derives the position
        presence.set_playback_rate(0.5);
        let status = next(&rx);
        let activity = &status["activity"];
        let span = activity["endTimestamp"].as_i64().unwrap() - activity["startTimestamp"].as_i64().unwrap();
        assert!((449_990..=450_010).contains(&span), "span {span}");
        // an unchanged or invalid rate is ignored
        presence.set_playback_rate(0.5);
        presence.set_playback_rate(0.5004);
        presence.set_effects_label(None);

        presence.set_effects_label(Some("Slowed".into()));
        assert_eq!(next(&rx)["activity"]["effects"], json!("Slowed"));
        assert_eq!(presence.lock().desired.as_ref().unwrap().large_image_text.as_deref(), Some("Slowed"));

        presence.set_language("es");
        presence.refresh();
        assert_eq!(next(&rx)["activity"]["buttons"], json!(["Escuchar en SoundCloud"]));

        // pausing hides the card unless displayWhenIdling is on
        presence.update_presence(TrackInfo { is_playing: false, ..track() });
        assert_eq!(next(&rx)["activity"], Value::Null);
        presence.settings.set("displayWhenIdling", json!(true));
        presence.refresh();
        let status = next(&rx);
        assert_eq!(status["activity"]["state"], json!("Paused · Artist"));
        assert_eq!(status["activity"]["paused"], json!(true));

        presence.clear_activity();
        assert_eq!(next(&rx)["activity"], Value::Null);
        assert!(rx.try_recv().is_err(), "no further status updates were expected");
    }

    #[test]
    fn resends_only_for_new_content_or_drifted_timestamps() {
        let (presence, _rx) = presence(&[]);
        presence.update_presence(track());
        let mut st = presence.lock();
        assert!(st.needs_send());

        // pretend the activity went out
        let start = st.desired.as_ref().unwrap().start_timestamp.unwrap();
        st.sent_key = Some(activity_key(st.desired.as_ref()));
        st.sent_start = start;
        assert!(!st.needs_send());

        st.sent_start = start - TIMESTAMP_DRIFT_MS;
        assert!(!st.needs_send());
        st.sent_start = start - TIMESTAMP_DRIFT_MS - 1;
        assert!(st.needs_send());
        st.sent_start = start;

        st.desired = None;
        assert!(st.needs_send());
        st.sent_key = Some("clear".into());
        assert!(!st.needs_send());
    }

    #[test]
    fn picks_the_client_id() {
        let id = |value: Value| presence(&[("discordClientId", value)]).0.client_id();
        assert_eq!(id(json!("")), DEFAULT_DISCORD_CLIENT_ID);
        assert_eq!(id(Value::Null), DEFAULT_DISCORD_CLIENT_ID);
        assert_eq!(id(json!(" 12345678901234567 ")), "12345678901234567");
        assert_eq!(id(json!("123456789012345678901")), "123456789012345678901");
        assert_eq!(id(json!("1234567890123456")), DEFAULT_DISCORD_CLIENT_ID);
        assert_eq!(id(json!("1234567890123456789012")), DEFAULT_DISCORD_CLIENT_ID);
        assert_eq!(id(json!("12345678901234567a")), DEFAULT_DISCORD_CLIENT_ID);
    }

    #[test]
    fn reconnect_backoff_doubles_up_to_thirty_seconds() {
        let delays: Vec<u64> = (0..8u32).map(|attempts| RECONNECT_MAX_MS.min(RECONNECT_BASE_MS << attempts.min(6))).collect();
        assert_eq!(delays, vec![3000, 6000, 12_000, 24_000, 30_000, 30_000, 30_000, 30_000]);
    }
}

/// The whole service against a stand-in for Discord on a private named pipe: handshake,
/// SET_ACTIVITY, rate limiting, error answers, ping, disconnect, reconnect and shutdown.
#[cfg(all(test, windows))]
mod fake_discord_tests {
    use super::*;
    use crate::ipc::{decode_frame, encode_frame};
    use crate::test_support::MemorySettings;
    use std::time::Instant;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use tokio::sync::mpsc::UnboundedReceiver;

    struct Peer {
        pipe: NamedPipeServer,
        buf: Vec<u8>,
    }

    impl Peer {
        /// The next frame, or `None` when the client closed the pipe.
        async fn read(&mut self) -> Option<(u32, Value)> {
            loop {
                if let Some((op, body)) = decode_frame(&mut self.buf).unwrap() {
                    return Some((op, serde_json::from_slice(&body).unwrap()));
                }
                let mut chunk = [0u8; 4096];
                match self.pipe.read(&mut chunk).await {
                    Ok(0) | Err(_) => return None,
                    Ok(n) => self.buf.extend_from_slice(&chunk[..n]),
                }
            }
        }

        async fn write(&mut self, op: u32, payload: Value) {
            self.pipe.write_all(&encode_frame(op, &payload)).await.unwrap();
        }

        /// Waits for a client, checks its handshake and answers READY.
        async fn accept(pipe: NamedPipeServer) -> Peer {
            pipe.connect().await.unwrap();
            let mut peer = Peer { pipe, buf: Vec::new() };
            let (op, handshake) = peer.read().await.unwrap();
            assert_eq!(op, 0);
            assert_eq!(handshake, json!({ "v": 1, "client_id": DEFAULT_DISCORD_CLIENT_ID }));
            let user = json!({ "id": "42", "username": "tester", "global_name": "Tester", "avatar": "abc", "discriminator": "0" });
            peer.write(1, json!({ "cmd": "DISPATCH", "evt": "READY", "data": { "v": 1, "user": user }, "nonce": null })).await;
            peer
        }

        /// The next SET_ACTIVITY command: (nonce, args).
        async fn set_activity(&mut self) -> (Value, Value) {
            let (op, message) = self.read().await.expect("a command");
            assert_eq!(op, 1);
            assert_eq!(message["cmd"], json!("SET_ACTIVITY"));
            assert!(message["nonce"].as_str().is_some_and(|nonce| !nonce.is_empty()));
            assert_eq!(message["args"]["pid"], json!(std::process::id()));
            (message["nonce"].clone(), message["args"].clone())
        }

        async fn ok(&mut self, nonce: Value) {
            self.write(1, json!({ "cmd": "SET_ACTIVITY", "data": {}, "evt": null, "nonce": nonce })).await;
        }
    }

    async fn status_where(rx: &mut UnboundedReceiver<Value>, what: &str, test: impl Fn(&Value) -> bool) -> Value {
        let wait = async {
            loop {
                let status = rx.recv().await.expect("status channel");
                if test(&status) {
                    return status;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(15), wait).await.unwrap_or_else(|_| panic!("no status with {what}"))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn full_session_against_a_fake_discord() {
        let prefix = format!(r"\\.\pipe\sc-integrations-test-{}-", std::process::id());
        let pipe_name = format!("{prefix}0");
        let first = ServerOptions::new().first_pipe_instance(true).create(&pipe_name).unwrap();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let presence = Presence::new(MemorySettings::with(&[]), move |status| {
            let _ = tx.send(status);
        });
        presence.lock().pipe_prefix = Some(prefix);

        let track = TrackInfo {
            title: "Artist - Song".into(),
            author: "uploader".into(),
            elapsed: "0:10".into(),
            duration: "3:00".into(),
            is_playing: true,
            url: "https://soundcloud.com/artist/song".into(),
            ..Default::default()
        };
        // the track is there before Discord is: it has to be flushed once connected
        presence.update_presence(track);
        presence.start();

        let mut peer = Peer::accept(first).await;
        let connected = status_where(&mut rx, "state connected", |s| s["state"] == "connected").await;
        assert_eq!(
            connected["user"],
            json!({ "username": "Tester", "avatarUrl": "https://cdn.discordapp.com/avatars/42/abc.webp" })
        );
        assert_eq!(connected["activity"]["details"], json!("Song"));
        assert!(presence.is_connected());

        let (nonce, args) = peer.set_activity().await;
        let first_send = Instant::now();
        let activity = &args["activity"];
        assert_eq!(activity["details"], json!("Song"));
        assert_eq!(activity["state"], json!("Artist"));
        assert_eq!(activity["type"], json!(2));
        assert_eq!(activity["assets"], json!({ "large_image": "soundcloud-logo" }));
        assert_eq!(activity["details_url"], json!("https://soundcloud.com/artist/song"));
        let span = activity["timestamps"]["end"].as_i64().unwrap() - activity["timestamps"]["start"].as_i64().unwrap();
        assert_eq!(span, 180_000);
        peer.ok(nonce).await;

        // a ping is answered with the same payload
        peer.write(3, json!("are you there")).await;
        assert_eq!(peer.read().await, Some((4, json!("are you there"))));

        // the next change waits out the 2s send interval; Discord refuses it once
        presence.clear_activity();
        let (nonce, args) = peer.set_activity().await;
        let waited = first_send.elapsed();
        assert!(waited >= Duration::from_millis(1900), "second send after only {waited:?}");
        assert_eq!(args.get("activity"), None);
        let refused = Instant::now();
        peer.write(1, json!({ "cmd": "SET_ACTIVITY", "evt": "ERROR", "data": { "code": 4000, "message": "boom" }, "nonce": nonce }))
            .await;
        let failed = status_where(&mut rx, "an error", |s| !s["lastError"].is_null()).await;
        assert_eq!(failed["lastError"], json!("boom"));
        assert_eq!(failed["state"], json!("connected"));

        // ... so it is sent again, one interval later
        let (nonce, args) = peer.set_activity().await;
        assert!(refused.elapsed() >= Duration::from_millis(1900));
        assert_eq!(args.get("activity"), None);
        peer.ok(nonce).await;

        // Discord goes away: disconnected, then a new connection after the 3s backoff
        let second = ServerOptions::new().create(&pipe_name).unwrap();
        let dropped = Instant::now();
        drop(peer);
        let status = status_where(&mut rx, "state disconnected", |s| s["state"] == "disconnected").await;
        assert_eq!(status["user"], Value::Null);
        let mut peer = Peer::accept(second).await;
        let waited = dropped.elapsed();
        assert!(waited >= Duration::from_millis(2900) && waited < Duration::from_millis(6000), "reconnect after {waited:?}");
        status_where(&mut rx, "state connected", |s| s["state"] == "connected").await;

        // what was shown before the drop (nothing) is established again
        let (nonce, args) = peer.set_activity().await;
        assert_eq!(args.get("activity"), None);
        peer.ok(nonce).await;

        // shutting down clears the activity and closes the pipe
        let server = tokio::spawn(async move {
            let (nonce, args) = peer.set_activity().await;
            assert_eq!(args.get("activity"), None);
            peer.ok(nonce).await;
            assert_eq!(peer.read().await, None);
        });
        presence.destroy().await;
        server.await.unwrap();
        assert_eq!(presence.status()["state"], json!("disconnected"));
        assert!(!presence.is_connected());
    }

    /// Talks to the real Discord client if one is running: handshake and READY only, no
    /// activity is set. Run with `cargo test -- --ignored real_discord`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs a running Discord client"]
    async fn real_discord_handshake() {
        let login = crate::spawn(async {
            let (client, _closed) = Client::connect(DEFAULT_DISCORD_CLIENT_ID, None).await?;
            let user = client.user().cloned();
            client.destroy().await;
            Ok::<_, String>(user)
        });
        let user = login.await.unwrap().expect("handshake").expect("a user in READY");
        let summary = user_summary(&user);
        assert!(summary["username"].as_str().is_some_and(|name| !name.is_empty()));
        assert!(summary["avatarUrl"].as_str().unwrap().starts_with("https://cdn.discordapp.com/"));
    }
}
