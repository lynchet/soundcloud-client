//! Last.fm: authorisation, "now playing" and scrobbling (port of `lastFmService.ts`).

use md5::{Digest, Md5};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio::task::AbortHandle;
use url::form_urlencoded;

use crate::js::{clock_to_seconds, encode_uri_component, get_or, get_string, js_trim, now_ms, truthy};
use crate::track_parser::normalize_track_info;
use crate::{http, spawn, Settings};

const API_URL: &str = "https://ws.audioscrobbler.com/2.0/";

/// Where Last.fm sends the browser after the user approves access, with `?token=...`
/// appended. Navigations to it belong to [`LastFm::handle_auth_redirect`].
pub const LASTFM_AUTH_CALLBACK: &str = "https://soundcloud.com/discover";

/// How often and for how long [`LastFm::authenticate_in_browser`] asks whether the user
/// has approved the token yet.
const TOKEN_POLL_INTERVAL: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 3000 });
const TOKEN_POLL_ATTEMPTS: u32 = 200;
/// "This token has not been authorized": the user has not clicked "allow" yet.
const ERROR_TOKEN_NOT_AUTHORIZED: i64 = 14;

/// Last.fm's request signature: md5 over the parameters sorted by name, each as
/// name + value, followed by the shared secret.
pub fn generate_api_signature(params: &[(&str, &str)], secret: &str) -> String {
    let mut sorted = params.to_vec();
    sorted.sort_by(|a, b| a.0.cmp(b.0));
    let mut text = String::new();
    for (key, value) in sorted {
        text.push_str(key);
        text.push_str(value);
    }
    text.push_str(secret);
    Md5::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Body of a signed API call, in the order the original sent the fields.
fn signed_form(method: &str, api_key: &str, session_key: &str, params: &[(&str, &str)], secret: &str) -> String {
    let mut payload = vec![("method", method), ("api_key", api_key), ("sk", session_key)];
    payload.extend_from_slice(params);
    let signature = generate_api_signature(&payload, secret);

    let mut form = form_urlencoded::Serializer::new(String::new());
    for (key, value) in &payload {
        form.append_pair(key, value);
    }
    form.append_pair("api_sig", &signature);
    form.append_pair("format", "json");
    form.finish()
}

fn auth_url(api_key: &str) -> String {
    format!("https://www.last.fm/api/auth/?api_key={}&cb={LASTFM_AUTH_CALLBACK}", encode_uri_component(api_key))
}

fn session_url(api_url: &str, api_key: &str, token: &str, secret: &str) -> String {
    let signature =
        generate_api_signature(&[("method", "auth.getSession"), ("api_key", api_key), ("token", token)], secret);
    format!("{api_url}?method=auth.getSession&api_key={api_key}&token={token}&api_sig={signature}&format=json")
}

fn token_url(api_url: &str, api_key: &str, secret: &str) -> String {
    let signature = generate_api_signature(&[("method", "auth.getToken"), ("api_key", api_key)], secret);
    format!("{api_url}?method=auth.getToken&api_key={}&api_sig={signature}&format=json", encode_uri_component(api_key))
}

/// The `token` query parameter of a callback URL.
fn token_from_redirect(redirect: &str) -> Option<String> {
    let url = url::Url::parse(redirect).ok()?;
    let token = url.query_pairs().find(|(key, _)| key == "token")?.1.into_owned();
    (!token.is_empty()).then_some(token)
}

fn time_string_to_seconds(time: &str) -> f64 {
    if time.is_empty() {
        return 0.0;
    }
    let clean = js_trim(time);
    clock_to_seconds(clean.strip_prefix('-').unwrap_or(clean)).abs()
}

#[derive(Debug, Clone, PartialEq)]
struct ScrobbleState {
    artist: String,
    title: String,
    /// Unix milliseconds
    start_time: i64,
    /// seconds; 0 while unknown
    duration: f64,
    scrobbled: bool,
    is_paused: bool,
    /// seconds spent paused since `start_time`, not counting a pause still running
    paused_time: f64,
    last_elapsed_seconds: f64,
}

fn played_seconds(state: &ScrobbleState, now: i64) -> f64 {
    (now - state.start_time) as f64 / 1000.0 - state.paused_time
}

/// Half the track or four minutes, whichever comes first.
fn should_scrobble(state: &ScrobbleState, now: i64) -> bool {
    !state.scrobbled && played_seconds(state, now) >= (state.duration / 2.0).min(240.0)
}

/// A request the scrobble bookkeeping wants sent.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Call {
    Scrobble { artist: String, track: String, timestamp: i64 },
    NowPlaying { artist: String, track: String },
}

#[derive(Debug, Default, PartialEq)]
struct Update {
    calls: Vec<Call>,
    /// `Some(true)`: restart the once-a-second watchdog; `Some(false)`: just stop it.
    watchdog: Option<bool>,
}

/// What is playing and how long it has really played. No I/O, no clock of its own.
#[derive(Debug, Default)]
struct ScrobbleTracker {
    current: Option<ScrobbleState>,
    pause_start_time: i64,
}

impl ScrobbleTracker {
    fn scrobble_call(state: &ScrobbleState) -> Call {
        Call::Scrobble {
            artist: state.artist.clone(),
            track: state.title.clone(),
            timestamp: state.start_time.div_euclid(1000),
        }
    }

    fn update(&mut self, artist: &str, track: &str, elapsed: &str, duration: &str, is_playing: bool, now: i64) -> Update {
        let mut update = Update::default();
        let mut should_ping_presence = false;

        if let Some(state) = &mut self.current {
            if !is_playing && !state.is_paused {
                state.is_paused = true;
                self.pause_start_time = now;
            } else if is_playing && state.is_paused {
                state.is_paused = false;
                state.paused_time += (now - self.pause_start_time) as f64 / 1000.0;
                self.pause_start_time = 0;
                should_ping_presence = true;
            }
        }

        let elapsed_seconds = time_string_to_seconds(elapsed);
        let is_new = match &self.current {
            None => true,
            Some(state) => {
                state.artist != artist
                    || state.title != track
                    // the same track jumped back by 3s or more: it looped (or was restarted)
                    || elapsed_seconds <= state.last_elapsed_seconds - 3.0
            }
        };

        if is_new {
            if let Some(state) = self.current.as_ref().filter(|s| should_scrobble(s, now)) {
                update.calls.push(Self::scrobble_call(state));
            }

            let track_duration = time_string_to_seconds(duration);
            self.current = Some(ScrobbleState {
                artist: artist.to_owned(),
                title: track.to_owned(),
                start_time: now,
                duration: track_duration,
                scrobbled: false,
                is_paused: !is_playing,
                paused_time: 0.0,
                last_elapsed_seconds: elapsed_seconds,
            });

            if !is_playing {
                self.pause_start_time = now;
            }
            should_ping_presence = true;
            // pacemaker (pause-drift immunity)
            update.watchdog = Some(track_duration > 0.0);
        } else if let Some(state) = self.current.as_mut().filter(|s| s.duration == 0.0) {
            let updated = time_string_to_seconds(duration);
            if updated > 0.0 {
                state.duration = updated;
            }
        }

        if is_playing && should_ping_presence {
            update.calls.push(Call::NowPlaying { artist: artist.to_owned(), track: track.to_owned() });
        }

        if let Some(state) = &mut self.current {
            state.last_elapsed_seconds = elapsed_seconds;
        }
        update
    }

    /// The once-a-second check while a track with a known duration is current.
    fn tick(&mut self, now: i64) -> Vec<Call> {
        let mut calls = Vec::new();
        let Some(state) = self.current.as_mut().filter(|s| !s.is_paused) else {
            return calls;
        };

        let effective_playtime = played_seconds(state, now);

        if should_scrobble(state, now) {
            calls.push(Self::scrobble_call(state));
            state.scrobbled = true;
        }

        // played through without a track change: it is on repeat, start a new listen
        if effective_playtime >= state.duration {
            state.start_time = now;
            state.paused_time = 0.0;
            state.scrobbled = false;
            state.last_elapsed_seconds = 0.0;
            calls.push(Call::NowPlaying { artist: state.artist.clone(), track: state.title.clone() });
        }
        calls
    }
}

enum AuthSignal {
    Redirect(String),
    Cancelled,
}

struct Inner {
    tracker: ScrobbleTracker,
    watchdog: Option<AbortHandle>,
    is_authenticating: bool,
    /// identifies the authentication attempt that owns `is_authenticating`
    auth_id: u64,
    auth: Option<oneshot::Sender<AuthSignal>>,
    /// The API endpoint; only tests point it somewhere else.
    api_url: String,
}

enum SessionError {
    /// Last.fm answered with an error code.
    Api(i64),
    /// No usable answer at all.
    Failed,
}

/// Resets the "authentication in progress" flag when an attempt ends, however it ends.
struct AuthAttempt<'a> {
    owner: &'a LastFm,
    id: u64,
}

impl Drop for AuthAttempt<'_> {
    fn drop(&mut self) {
        let mut st = self.owner.lock();
        if st.auth_id == self.id {
            st.is_authenticating = false;
            st.auth = None;
        }
    }
}

pub struct LastFm {
    me: Weak<LastFm>,
    settings: Arc<dyn Settings>,
    open_url: Box<dyn Fn(&str) + Send + Sync>,
    state: Mutex<Inner>,
}

impl LastFm {
    /// `open_url` is asked to show Last.fm's "allow access" page to the user.
    pub fn new(settings: Arc<dyn Settings>, open_url: impl Fn(&str) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            me: me.clone(),
            settings,
            open_url: Box::new(open_url),
            state: Mutex::new(Inner {
                tracker: ScrobbleTracker::default(),
                watchdog: None,
                is_authenticating: false,
                auth_id: 0,
                auth: None,
                api_url: API_URL.to_owned(),
            }),
        })
    }

    /// Gets a session key if there is none yet: opens Last.fm's authorize page through
    /// `open_url` and waits until the page redirects to [`LASTFM_AUTH_CALLBACK`].
    ///
    /// The page must be shown somewhere its navigations can be watched (an app window,
    /// not the system browser): pass every navigation or redirect to
    /// [`LastFm::handle_auth_redirect`], and call [`LastFm::cancel_auth`] if the user
    /// closes the window. Close the window when this returns.
    ///
    /// Returns whether a session key is stored afterwards. `false` right away when an
    /// authentication is already running or the API key or secret is missing; `true`
    /// right away when a session key already exists.
    pub async fn authenticate(&self) -> bool {
        let (api_key, signal, _attempt) = match self.begin_auth() {
            Ok(attempt) => attempt,
            Err(answer) => return answer,
        };

        (self.open_url)(&auth_url(&api_key));

        match signal.await {
            Ok(AuthSignal::Redirect(url)) => match token_from_redirect(&url) {
                Some(token) => {
                    let _ = self.fetch_session(api_key, token).await;
                    truthy(&self.settings.get("lastFmSessionKey"))
                }
                None => false,
            },
            Ok(AuthSignal::Cancelled) | Err(_) => false,
        }
    }

    /// Feed navigations of the window showing the authorize page in here. Returns `true`
    /// when the URL was the callback of a running [`LastFm::authenticate`]: that
    /// navigation must then be cancelled (the callback page itself is never loaded).
    pub fn handle_auth_redirect(&self, url: &str) -> bool {
        if !url.starts_with(LASTFM_AUTH_CALLBACK) {
            return false;
        }
        match self.lock().auth.take() {
            Some(signal) => {
                let _ = signal.send(AuthSignal::Redirect(url.to_owned()));
                true
            }
            None => false,
        }
    }

    /// The user closed the authorize page: a running authentication ends with `false`.
    pub fn cancel_auth(&self) {
        if let Some(signal) = self.lock().auth.take() {
            let _ = signal.send(AuthSignal::Cancelled);
        }
    }

    /// An alternative to [`LastFm::authenticate`] that needs no watching of navigations,
    /// so `open_url` may hand the page to the system browser. Not part of the Electron
    /// app: it uses Last.fm's desktop flow (`auth.getToken`, the user approves the token,
    /// `auth.getSession` is polled until that happened, for up to ten minutes).
    /// [`LastFm::cancel_auth`] stops the wait. Same return values as `authenticate`.
    pub async fn authenticate_in_browser(&self) -> bool {
        let (api_key, mut signal, _attempt) = match self.begin_auth() {
            Ok(attempt) => attempt,
            Err(answer) => return answer,
        };
        let Some(me) = self.me.upgrade() else { return false };

        let url = token_url(&self.api_url(), &api_key, &get_string(&*self.settings, "lastFmSecret"));
        let answer = on_runtime(async move { get_json(&url).await }).await.flatten();
        let Some(token) = answer.and_then(|data| data["token"].as_str().map(str::to_owned)) else {
            return false;
        };

        (self.open_url)(&format!(
            "https://www.last.fm/api/auth/?api_key={}&token={}",
            encode_uri_component(&api_key),
            encode_uri_component(&token)
        ));

        let poll = async move {
            for _ in 0..TOKEN_POLL_ATTEMPTS {
                tokio::select! {
                    _ = &mut signal => return false,
                    _ = tokio::time::sleep(TOKEN_POLL_INTERVAL) => {}
                }
                match me.fetch_session_now(&api_key, &token).await {
                    Ok(()) => return true,
                    Err(SessionError::Api(ERROR_TOKEN_NOT_AUTHORIZED)) => {}
                    Err(_) => return false,
                }
            }
            false
        };
        on_runtime(poll).await.unwrap_or(false) && truthy(&self.settings.get("lastFmSessionKey"))
    }

    /// Feeds the scrobbler with what the player is doing. `duration` and `elapsed` are
    /// "M:SS" / "H:MM:SS" strings. Does nothing unless `lastFmEnabled` is on.
    pub async fn update_track_info(&self, title: &str, author: &str, duration: &str, elapsed: &str, is_playing: bool) {
        if !truthy(&self.settings.get("lastFmEnabled")) || title.is_empty() || author.is_empty() {
            return;
        }

        let parser = truthy(&get_or(&*self.settings, "trackParserEnabled", json!(true)));
        let parsed = normalize_track_info(title, author, parser);

        let calls = {
            let mut st = self.lock();
            let update = st.tracker.update(&parsed.artist, &parsed.track, elapsed, duration, is_playing, now_ms());
            if let Some(restart) = update.watchdog {
                if let Some(watchdog) = st.watchdog.take() {
                    watchdog.abort();
                }
                if restart {
                    st.watchdog = Some(self.start_watchdog());
                }
            }
            update.calls
        };
        self.perform(calls).await;
    }

    /// Stops scrobbling and forgets the Last.fm credentials.
    pub fn disconnect(&self) {
        {
            let mut st = self.lock();
            if let Some(watchdog) = st.watchdog.take() {
                watchdog.abort();
            }
            st.is_authenticating = false;
            st.auth = None;
        }
        self.settings.set("lastFmEnabled", json!(false));
        self.settings.set("lastFmApiKey", Value::Null);
        self.settings.set("lastFmSecret", Value::Null);
        self.settings.set("lastFmSessionKey", Value::Null);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn api_key(&self) -> String {
        get_string(&*self.settings, "lastFmApiKey")
    }

    fn api_url(&self) -> String {
        self.lock().api_url.clone()
    }

    /// The checks every authentication starts with. `Err` carries the answer to give
    /// without starting one.
    fn begin_auth(&self) -> Result<(String, oneshot::Receiver<AuthSignal>, AuthAttempt<'_>), bool> {
        let api_key = self.api_key();
        let secret = get_string(&*self.settings, "lastFmSecret");
        let has_session = truthy(&self.settings.get("lastFmSessionKey"));

        let mut st = self.lock();
        if st.is_authenticating || api_key.is_empty() || secret.is_empty() {
            return Err(false);
        }
        if has_session {
            return Err(true);
        }
        st.is_authenticating = true;
        st.auth_id += 1;
        let (signal, receiver) = oneshot::channel();
        st.auth = Some(signal);
        Ok((api_key, receiver, AuthAttempt { owner: self, id: st.auth_id }))
    }

    /// Trades an approved token for a session key and stores it.
    async fn fetch_session(&self, api_key: String, token: String) -> Result<(), SessionError> {
        let me = self.me.upgrade().ok_or(SessionError::Failed)?;
        on_runtime(async move { me.fetch_session_now(&api_key, &token).await })
            .await
            .unwrap_or(Err(SessionError::Failed))
    }

    async fn fetch_session_now(&self, api_key: &str, token: &str) -> Result<(), SessionError> {
        let secret = get_string(&*self.settings, "lastFmSecret");
        let url = session_url(&self.api_url(), api_key, token, &secret);
        let data = get_json(&url).await.ok_or(SessionError::Failed)?;

        if truthy(&data["error"]) {
            log::error!("Last.fm session error: {}", data["message"]);
            return Err(SessionError::Api(data["error"].as_i64().unwrap_or(0)));
        }
        match data["session"]["key"].as_str() {
            Some(key) if !key.is_empty() => {
                self.settings.set("lastFmSessionKey", json!(key));
                Ok(())
            }
            _ => Err(SessionError::Failed),
        }
    }

    fn start_watchdog(&self) -> AbortHandle {
        let me = self.me.clone();
        spawn(async move {
            let period = Duration::from_secs(1);
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                let Some(me) = me.upgrade() else { break };
                let calls = me.lock().tracker.tick(now_ms());
                if !calls.is_empty() {
                    // its own task: stopping the watchdog must not cancel a request in flight
                    spawn(async move { me.perform_now(calls).await });
                }
            }
        })
        .abort_handle()
    }

    async fn perform(&self, calls: Vec<Call>) {
        if calls.is_empty() {
            return;
        }
        let Some(me) = self.me.upgrade() else { return };
        let _ = on_runtime(async move { me.perform_now(calls).await }).await;
    }

    async fn perform_now(&self, calls: Vec<Call>) {
        for call in calls {
            match call {
                Call::Scrobble { artist, track, timestamp } => {
                    let timestamp = timestamp.to_string();
                    let params = [("artist", artist.as_str()), ("track", track.as_str()), ("timestamp", timestamp.as_str())];
                    match self.send_request("track.scrobble", &params).await {
                        Some(data) if truthy(&data["error"]) => {
                            log::error!("Last.fm scrobble rejection: {}", data["message"]);
                        }
                        Some(_) => log::info!("[Last.fm] Scrobbled: {artist} - {track}"),
                        None => {}
                    }
                }
                Call::NowPlaying { artist, track } => {
                    let params = [("artist", artist.as_str()), ("track", track.as_str())];
                    if let Some(data) = self.send_request("track.updateNowPlaying", &params).await {
                        if truthy(&data["error"]) {
                            log::error!("Last.fm presence error: {}", data["message"]);
                        }
                    }
                }
            }
        }
    }

    /// A signed POST to the API. `None` without credentials or when the request failed.
    async fn send_request(&self, method: &str, params: &[(&str, &str)]) -> Option<Value> {
        let session_key = get_string(&*self.settings, "lastFmSessionKey");
        let api_key = self.api_key();
        let secret = get_string(&*self.settings, "lastFmSecret");
        if session_key.is_empty() || api_key.is_empty() || secret.is_empty() {
            return None;
        }

        let body = signed_form(method, &api_key, &session_key, params, &secret);
        let api_url = self.api_url();
        let response = async {
            let response = http()
                .ok_or("no HTTP client")?
                .post(api_url)
                .header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(body)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let text = response.text().await.map_err(|e| e.to_string())?;
            serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
        };
        response.await.map_err(|e| log::error!("Last.fm API [{method}] error: {e}")).ok()
    }
}

/// Runs a future on this crate's runtime and waits for it from wherever the caller is.
async fn on_runtime<T: Send + 'static>(future: impl std::future::Future<Output = T> + Send + 'static) -> Option<T> {
    spawn(future).await.ok()
}

async fn get_json(url: &str) -> Option<Value> {
    let response = async {
        let response = http().ok_or("no HTTP client")?.get(url).send().await.map_err(|e| e.to_string())?;
        let text = response.text().await.map_err(|e| e.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())
    };
    response.await.map_err(|e: String| log::error!("Last.fm request failed: {e}")).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::MemorySettings;

    #[test]
    fn signature_is_md5_of_sorted_params_and_secret() {
        // md5("api_keyKEYmethodauth.getSessiontokenTOKSECRET")
        let params = [("method", "auth.getSession"), ("api_key", "KEY"), ("token", "TOK")];
        assert_eq!(generate_api_signature(&params, "SECRET"), EXPECTED_SESSION_SIG);
        // order of the input does not matter
        let shuffled = [("token", "TOK"), ("method", "auth.getSession"), ("api_key", "KEY")];
        assert_eq!(generate_api_signature(&shuffled, "SECRET"), EXPECTED_SESSION_SIG);
    }

    // Reference values from the TypeScript generateApiSignature (Node's crypto md5).
    const EXPECTED_SESSION_SIG: &str = "0bf279e021f3a81b4553dd7e76cf72ad";
    const EXPECTED_UTF8_SIG: &str = "e1b29295cbb576beefe8fb7a7c6f5a9f";
    const EXPECTED_SCROBBLE_SIG: &str = "0e000b689a260f88b721ca8a44053bb2";

    #[test]
    fn signature_hashes_utf8() {
        let params = [("track", "Tëst 🎵"), ("artist", "Björk")];
        assert_eq!(generate_api_signature(&params, "s3cret"), EXPECTED_UTF8_SIG);
    }

    #[test]
    fn signed_form_keeps_field_order_and_form_encodes() {
        let body = signed_form(
            "track.scrobble",
            "KEY",
            "SESSION",
            &[("artist", "AC/DC & Friends"), ("track", "Tëst + one"), ("timestamp", "1700000000")],
            "SECRET",
        );
        assert_eq!(
            body,
            format!(
                "method=track.scrobble&api_key=KEY&sk=SESSION&artist=AC%2FDC+%26+Friends\
                 &track=T%C3%ABst+%2B+one&timestamp=1700000000&api_sig={EXPECTED_SCROBBLE_SIG}&format=json"
            )
        );
    }

    #[test]
    fn auth_urls() {
        assert_eq!(auth_url("abc 123"), "https://www.last.fm/api/auth/?api_key=abc%20123&cb=https://soundcloud.com/discover");
        assert_eq!(
            session_url(API_URL, "KEY", "TOK", "SECRET"),
            format!("https://ws.audioscrobbler.com/2.0/?method=auth.getSession&api_key=KEY&token=TOK&api_sig={EXPECTED_SESSION_SIG}&format=json")
        );
    }

    #[test]
    fn reads_the_token_from_the_callback() {
        assert_eq!(token_from_redirect("https://soundcloud.com/discover?token=abc123").as_deref(), Some("abc123"));
        assert_eq!(token_from_redirect("https://soundcloud.com/discover?x=1&token=a%2Bb").as_deref(), Some("a+b"));
        assert_eq!(token_from_redirect("https://soundcloud.com/discover"), None);
        assert_eq!(token_from_redirect("https://soundcloud.com/discover?token="), None);
        assert_eq!(token_from_redirect("not a url"), None);
    }

    #[test]
    fn parses_times_as_positive_seconds() {
        assert_eq!(time_string_to_seconds("3:45"), 225.0);
        assert_eq!(time_string_to_seconds("1:02:03"), 3723.0);
        assert_eq!(time_string_to_seconds("-2:31"), 151.0);
        assert_eq!(time_string_to_seconds(" 0:07 "), 7.0);
        assert_eq!(time_string_to_seconds(""), 0.0);
        assert_eq!(time_string_to_seconds("abc"), 0.0);
    }

    const T0: i64 = 1_700_000_000_000;

    fn now_playing(artist: &str, track: &str) -> Call {
        Call::NowPlaying { artist: artist.into(), track: track.into() }
    }

    fn scrobble(artist: &str, track: &str, timestamp: i64) -> Call {
        Call::Scrobble { artist: artist.into(), track: track.into(), timestamp }
    }

    #[test]
    fn a_new_track_announces_itself_and_starts_the_watchdog() {
        let mut t = ScrobbleTracker::default();
        let update = t.update("A", "Song", "0:00", "3:00", true, T0);
        assert_eq!(update.calls, vec![now_playing("A", "Song")]);
        assert_eq!(update.watchdog, Some(true));

        // same track a second later: nothing to do
        let update = t.update("A", "Song", "0:01", "3:00", true, T0 + 1000);
        assert_eq!(update, Update::default());
    }

    #[test]
    fn no_watchdog_while_the_duration_is_unknown() {
        let mut t = ScrobbleTracker::default();
        assert_eq!(t.update("A", "Song", "0:00", "", true, T0).watchdog, Some(false));
        // the duration is filled in later, without restarting anything
        let update = t.update("A", "Song", "0:01", "3:00", true, T0 + 1000);
        assert_eq!(update, Update::default());
        assert_eq!(t.current.as_ref().unwrap().duration, 180.0);
    }

    #[test]
    fn scrobbles_once_at_half_the_track() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "3:00", true, T0);
        assert_eq!(t.tick(T0 + 89_000), vec![]);
        assert_eq!(t.tick(T0 + 90_000), vec![scrobble("A", "Song", T0 / 1000)]);
        assert_eq!(t.tick(T0 + 91_000), vec![]);
    }

    #[test]
    fn scrobbles_long_tracks_after_four_minutes() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Mix", "0:00", "1:00:00", true, T0);
        assert_eq!(t.tick(T0 + 239_000), vec![]);
        assert_eq!(t.tick(T0 + 240_000), vec![scrobble("A", "Mix", T0 / 1000)]);
    }

    #[test]
    fn paused_time_does_not_count() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "3:00", true, T0);
        // pause at 0:30 for a minute
        assert_eq!(t.update("A", "Song", "0:30", "3:00", false, T0 + 30_000), Update::default());
        assert_eq!(t.tick(T0 + 60_000), vec![]);
        let resumed = t.update("A", "Song", "0:30", "3:00", true, T0 + 90_000);
        assert_eq!(resumed.calls, vec![now_playing("A", "Song")]);
        assert_eq!(resumed.watchdog, None);
        // 90s of wall clock since the resume would be 2:00 played; the threshold is 1:30 played
        assert_eq!(t.tick(T0 + 149_000), vec![]);
        assert_eq!(t.tick(T0 + 150_000), vec![scrobble("A", "Song", T0 / 1000)]);
    }

    #[test]
    fn a_track_change_scrobbles_the_previous_track_if_it_played_long_enough() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "3:00", true, T0);
        let update = t.update("B", "Other", "0:00", "4:00", true, T0 + 100_000);
        assert_eq!(update.calls, vec![scrobble("A", "Song", T0 / 1000), now_playing("B", "Other")]);
        assert_eq!(update.watchdog, Some(true));

        // skipped early: no scrobble for B
        let update = t.update("C", "Third", "0:00", "4:00", true, T0 + 110_000);
        assert_eq!(update.calls, vec![now_playing("C", "Third")]);
    }

    #[test]
    fn a_track_already_scrobbled_by_the_watchdog_is_not_scrobbled_again() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "3:00", true, T0);
        assert_eq!(t.tick(T0 + 90_000).len(), 1);
        let update = t.update("B", "Other", "0:00", "4:00", true, T0 + 100_000);
        assert_eq!(update.calls, vec![now_playing("B", "Other")]);
    }

    #[test]
    fn jumping_back_three_seconds_counts_as_a_new_listen() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "3:00", true, T0);
        t.update("A", "Song", "2:00", "3:00", true, T0 + 120_000);
        // a small seek back is not a loop
        assert_eq!(t.update("A", "Song", "1:58", "3:00", true, T0 + 121_000), Update::default());
        let update = t.update("A", "Song", "0:01", "3:00", true, T0 + 122_000);
        assert_eq!(update.calls, vec![scrobble("A", "Song", T0 / 1000), now_playing("A", "Song")]);
        assert_eq!(update.watchdog, Some(true));
        assert_eq!(t.current.as_ref().unwrap().start_time, T0 + 122_000);
    }

    #[test]
    fn a_track_on_repeat_starts_a_new_listen_when_it_has_played_through() {
        let mut t = ScrobbleTracker::default();
        t.update("A", "Song", "0:00", "1:00", true, T0);
        assert_eq!(t.tick(T0 + 30_000), vec![scrobble("A", "Song", T0 / 1000)]);
        assert_eq!(t.tick(T0 + 59_000), vec![]);
        assert_eq!(t.tick(T0 + 60_000), vec![now_playing("A", "Song")]);
        // the second listen scrobbles with its own start time
        assert_eq!(t.tick(T0 + 90_000), vec![scrobble("A", "Song", (T0 + 60_000) / 1000)]);
    }

    #[test]
    fn a_paused_track_does_not_tick() {
        let mut t = ScrobbleTracker::default();
        let update = t.update("A", "Song", "0:00", "3:00", false, T0);
        assert_eq!(update.calls, vec![]);
        assert_eq!(t.tick(T0 + 200_000), vec![]);
    }

    #[tokio::test]
    async fn authenticate_refuses_without_credentials_and_short_circuits_with_a_session() {
        let opened = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = opened.clone();
        let settings = MemorySettings::with(&[]);
        let lastfm = LastFm::new(settings.clone(), move |url| log.lock().unwrap().push(url.to_owned()));

        assert!(!lastfm.authenticate().await);

        settings.set("lastFmApiKey", json!("KEY"));
        settings.set("lastFmSecret", json!("SECRET"));
        settings.set("lastFmSessionKey", json!("SESSION"));
        assert!(lastfm.authenticate().await);
        assert!(opened.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn authenticate_opens_the_page_and_ends_on_cancel_or_a_tokenless_callback() {
        let opened = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = opened.clone();
        let settings = MemorySettings::with(&[("lastFmApiKey", json!("KEY")), ("lastFmSecret", json!("SECRET"))]);
        let lastfm = LastFm::new(settings, move |url| log.lock().unwrap().push(url.to_owned()));

        // nothing is waiting yet: the callback URL is not ours to handle
        assert!(!lastfm.handle_auth_redirect("https://soundcloud.com/discover?token=abc"));

        let (first, second, ()) = tokio::join!(lastfm.authenticate(), lastfm.authenticate(), async {
            tokio::task::yield_now().await;
            assert!(!lastfm.handle_auth_redirect("https://www.last.fm/api/auth/?api_key=KEY"));
            lastfm.cancel_auth();
        });
        // the first call waited for the window, the second found one already running
        assert_eq!((first, second), (false, false));
        assert_eq!(
            *opened.lock().unwrap(),
            vec!["https://www.last.fm/api/auth/?api_key=KEY&cb=https://soundcloud.com/discover".to_owned()]
        );

        // the flag is released again; a callback without a token ends the next attempt
        let (result, ()) = tokio::join!(lastfm.authenticate(), async {
            tokio::task::yield_now().await;
            assert!(lastfm.handle_auth_redirect("https://soundcloud.com/discover"));
        });
        assert!(!result);
        assert_eq!(opened.lock().unwrap().len(), 2);
    }

    #[test]
    fn disconnect_forgets_the_credentials() {
        let settings = MemorySettings::with(&[
            ("lastFmEnabled", json!(true)),
            ("lastFmApiKey", json!("KEY")),
            ("lastFmSecret", json!("SECRET")),
            ("lastFmSessionKey", json!("SESSION")),
        ]);
        let lastfm = LastFm::new(settings.clone(), |_| {});
        lastfm.disconnect();
        assert_eq!(settings.get("lastFmEnabled"), json!(false));
        assert_eq!(settings.get("lastFmApiKey"), Value::Null);
        assert_eq!(settings.get("lastFmSecret"), Value::Null);
        assert_eq!(settings.get("lastFmSessionKey"), Value::Null);
    }
}

/// The network paths against a local stand-in for ws.audioscrobbler.com.
#[cfg(test)]
mod http_tests {
    use super::*;
    use crate::test_http::serve;
    use crate::test_support::MemorySettings;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fields(body: &str) -> Vec<(String, String)> {
        form_urlencoded::parse(body.as_bytes()).into_owned().collect()
    }

    fn field<'a>(fields: &'a [(String, String)], name: &str) -> &'a str {
        fields.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str()).unwrap_or_default()
    }

    fn credentials(extra: &[(&str, Value)]) -> Arc<MemorySettings> {
        let settings = MemorySettings::with(&[("lastFmApiKey", json!("KEY")), ("lastFmSecret", json!("SECRET"))]);
        for (key, value) in extra {
            settings.set(key, value.clone());
        }
        settings
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn announces_scrobbles_and_repeats_over_http() {
        let mut server = serve(|_| r#"{"ok":1}"#.to_owned()).await;
        let settings = credentials(&[("lastFmEnabled", json!(true)), ("lastFmSessionKey", json!("SESSION"))]);
        let lastfm = LastFm::new(settings, |_| {});
        lastfm.lock().api_url = server.url.clone();

        let started = now_ms() / 1000;
        lastfm.update_track_info("Artist - Song", "uploader", "0:04", "0:00", true).await;

        let request = server.next().await;
        assert_eq!((request.method.as_str(), request.target.as_str()), ("POST", "/"));
        assert_eq!(request.headers["content-type"], "application/x-www-form-urlencoded");
        assert_eq!(
            request.body,
            signed_form("track.updateNowPlaying", "KEY", "SESSION", &[("artist", "Artist"), ("track", "Song")], "SECRET")
        );

        // the watchdog scrobbles at half of the four seconds
        let request = server.next().await;
        let sent = fields(&request.body);
        let names: Vec<&str> = sent.iter().map(|(key, _)| key.as_str()).collect();
        assert_eq!(names, ["method", "api_key", "sk", "artist", "track", "timestamp", "api_sig", "format"]);
        assert_eq!(field(&sent, "method"), "track.scrobble");
        assert_eq!((field(&sent, "artist"), field(&sent, "track")), ("Artist", "Song"));
        let timestamp: i64 = field(&sent, "timestamp").parse().unwrap();
        assert!((started..=started + 1).contains(&timestamp), "timestamp {timestamp}, started {started}");
        assert!(now_ms() / 1000 - started >= 2, "scrobbled before half the track had played");
        let signed: Vec<(&str, &str)> = sent[..6].iter().map(|(key, value)| (key.as_str(), value.as_str())).collect();
        assert_eq!(field(&sent, "api_sig"), generate_api_signature(&signed, "SECRET"));
        assert_eq!(field(&sent, "format"), "json");

        // played through without a track change: a new listen is announced
        let request = server.next().await;
        assert_eq!(field(&fields(&request.body), "method"), "track.updateNowPlaying");
        assert!(now_ms() / 1000 - started >= 4);

        lastfm.disconnect();
        assert!(lastfm.lock().watchdog.is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn sends_nothing_without_a_session_or_while_disabled() {
        let mut server = serve(|_| "{}".to_owned()).await;
        let settings = credentials(&[("lastFmEnabled", json!(true))]);
        let lastfm = LastFm::new(settings.clone(), |_| {});
        lastfm.lock().api_url = server.url.clone();

        // enabled but not connected: tracked, nothing sent
        lastfm.update_track_info("Artist - Song", "uploader", "3:00", "0:00", true).await;
        assert!(lastfm.lock().tracker.current.is_some());

        // connected but disabled: not even tracked
        settings.set("lastFmSessionKey", json!("SESSION"));
        settings.set("lastFmEnabled", json!(false));
        lastfm.update_track_info("Other - Tune", "uploader", "3:00", "0:00", true).await;
        assert_eq!(lastfm.lock().tracker.current.as_ref().unwrap().title, "Song");

        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(server.requests.try_recv().is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn authenticate_trades_the_callback_token_for_a_session_key() {
        let mut server = serve(|request| {
            if request.target.contains("token=good") {
                r#"{"session":{"name":"someone","key":"SESSIONKEY","subscriber":0}}"#.to_owned()
            } else {
                r#"{"error":4,"message":"Invalid authentication token supplied"}"#.to_owned()
            }
        })
        .await;
        let opened = Arc::new(AtomicUsize::new(0));
        let count = opened.clone();
        let settings = credentials(&[]);
        let lastfm = LastFm::new(settings.clone(), move |_| {
            count.fetch_add(1, Ordering::SeqCst);
        });
        lastfm.lock().api_url = server.url.clone();

        // Last.fm refuses the token: no session key
        let (ok, ()) = tokio::join!(lastfm.authenticate(), async {
            tokio::task::yield_now().await;
            assert!(lastfm.handle_auth_redirect("https://soundcloud.com/discover?token=bad"));
        });
        assert!(!ok);
        assert_eq!(settings.get("lastFmSessionKey"), Value::Null);
        let request = server.next().await;
        assert_eq!(request.method, "GET");
        let signature = generate_api_signature(&[("method", "auth.getSession"), ("api_key", "KEY"), ("token", "bad")], "SECRET");
        assert_eq!(request.target, format!("/?method=auth.getSession&api_key=KEY&token=bad&api_sig={signature}&format=json"));

        // a token Last.fm accepts
        let (ok, ()) = tokio::join!(lastfm.authenticate(), async {
            tokio::task::yield_now().await;
            assert!(lastfm.handle_auth_redirect("https://soundcloud.com/discover?token=good"));
        });
        assert!(ok);
        assert_eq!(settings.get("lastFmSessionKey"), json!("SESSIONKEY"));

        // connected now: no window is needed any more
        assert!(lastfm.authenticate().await);
        assert_eq!(opened.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn authenticate_in_browser_polls_until_the_token_is_approved() {
        let polls = Arc::new(AtomicUsize::new(0));
        let counter = polls.clone();
        let server = serve(move |request| {
            if request.target.contains("method=auth.getToken") {
                r#"{"token":"TOKEN123"}"#.to_owned()
            } else if counter.fetch_add(1, Ordering::SeqCst) < 2 {
                r#"{"error":14,"message":"This token has not been authorized"}"#.to_owned()
            } else {
                assert!(request.target.contains("token=TOKEN123"));
                r#"{"session":{"name":"someone","key":"SESSIONKEY","subscriber":0}}"#.to_owned()
            }
        })
        .await;
        let opened = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = opened.clone();
        let settings = credentials(&[]);
        let lastfm = LastFm::new(settings.clone(), move |url| log.lock().unwrap().push(url.to_owned()));
        lastfm.lock().api_url = server.url.clone();

        assert!(lastfm.authenticate_in_browser().await);
        assert_eq!(settings.get("lastFmSessionKey"), json!("SESSIONKEY"));
        assert_eq!(polls.load(Ordering::SeqCst), 3);
        assert_eq!(*opened.lock().unwrap(), vec!["https://www.last.fm/api/auth/?api_key=KEY&token=TOKEN123".to_owned()]);
        assert!(!lastfm.lock().is_authenticating);
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// One real HTTPS request (no credentials involved): Last.fm must answer a bogus API
    /// key with its "invalid API key" error. Run with `cargo test -- --ignored live_`.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "needs network access"]
    async fn live_lastfm_rejects_an_invalid_api_key_over_https() {
        let url = token_url(API_URL, "00000000000000000000000000000000", "not-a-secret");
        let answer = on_runtime(async move { get_json(&url).await }).await.flatten().expect("a JSON answer");
        assert_eq!(answer["error"], json!(10), "answer: {answer}");
    }
}
