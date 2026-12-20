//! Every API call goes out from a real soundcloud.com document in the user's session, so
//! the request is indistinguishable from the web app's own: same origin and referrer, same
//! cookies and browser, and the same client_id / app_version / app_locale query params. A
//! tiny same-origin page (robots.txt) is used instead of the full site so nothing else runs
//! in the background.
//!
//! The page also runs the website's own bot-protection tag with the website's own config,
//! so SoundCloud sees one consistent browser that keeps its protection session fresh. When
//! the tag puts up a challenge, this window is shown so it can be solved right where the
//! blocked request came from.

use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{oneshot, watch, Semaphore};
use url::Url;

pub const API_BASE: &str = "https://api-v2.soundcloud.com/";
pub const BRIDGE_URL: &str = "https://soundcloud.com/robots.txt";
pub const HOME_URL: &str = "https://soundcloud.com/";
/// SoundCloud's numeric app id, sent inside event-gateway payloads by the web app.
pub const WEB_APP_ID: u32 = 46941;
pub const LABEL: &str = "bridge";

const CONFIG_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// requests in flight at once, like a browser's per-host connection limit
const MAX_IN_FLIGHT: usize = 6;
const EXEC_TIMEOUT: Duration = Duration::from_secs(40);

#[derive(Clone)]
pub struct Tag {
    pub inline: String,
    pub src: String,
}

#[derive(Clone)]
pub struct ScConfig {
    pub client_id: String,
    pub app_version: String,
    fetched_at: Option<Instant>,
    /// the website's own protection tag: its inline config script and the tag's URL
    tag: Option<Tag>,
}

#[derive(Default, Deserialize)]
pub struct ScRequest {
    #[serde(default)]
    pub method: Option<String>,
    pub path: String,
    #[serde(default)]
    pub query: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    pub body: Option<Value>,
    #[serde(default, rename = "contentType")]
    pub content_type: Option<String>,
    #[serde(default)]
    pub raw: bool,
    #[serde(default, rename = "noAuth")]
    pub no_auth: bool,
}

/// What a request resolved to. `body` is the response text exactly as SoundCloud sent it.
pub struct ScResponse {
    pub status: u16,
    pub body: Option<String>,
    pub blocked: bool,
    pub hard: bool,
}

impl ScResponse {
    fn blocked(hard: bool) -> Self {
        Self { status: 403, body: None, blocked: true, hard }
    }

    /// `{ status, data }` for the interface. JSON bodies are passed through as they are
    /// instead of being rebuilt value by value.
    pub fn into_json(self) -> Box<RawValue> {
        let data = if self.blocked {
            if self.hard { r#"{"blocked":true,"hard":true}"#.to_owned() } else { r#"{"blocked":true}"#.to_owned() }
        } else {
            match self.body {
                Some(text) if !text.trim().is_empty() => {
                    if serde_json::from_str::<&RawValue>(&text).is_ok() {
                        text
                    } else {
                        // not JSON: hand the text over as a string
                        serde_json::to_string(&text).unwrap_or_else(|_| "null".to_owned())
                    }
                }
                _ => "null".to_owned(),
            }
        };
        RawValue::from_string(format!(r#"{{"status":{},"data":{}}}"#, self.status, data))
            .unwrap_or_else(|_| RawValue::from_string(format!(r#"{{"status":{},"data":null}}"#, self.status)).unwrap())
    }

    pub fn json(&self) -> Option<Value> {
        self.body.as_deref().and_then(|t| serde_json::from_str(t).ok())
    }
}

#[derive(Debug)]
pub struct BridgeError {
    pub message: String,
    /// the HTTP status the interface should react to (403 = bot check, 0 = network)
    pub status: u16,
}

impl BridgeError {
    fn new(message: &str, status: u16) -> Self {
        Self { message: message.to_owned(), status }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Event {
    /// the tag's challenge is on screen in the bridge window
    Challenge,
    Verified,
    HardBlock,
    /// blocked and the tag couldn't show a challenge: the app opens its own window
    Blocked,
    Unauthorized,
}

struct Challenge {
    done: watch::Sender<bool>,
}

#[derive(Deserialize)]
struct PageResponse {
    status: u16,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    blocked: bool,
    /// the protection's status header: low byte 1 = challenge, 2 = hard block, 3 = device check
    #[serde(default)]
    ddb: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

pub struct Bridge {
    app: AppHandle,
    on_event: Box<dyn Fn(Event) + Send + Sync>,
    data_directory: Option<std::path::PathBuf>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    slots: Semaphore,
    config: tokio::sync::Mutex<Option<ScConfig>>,
    window_lock: tokio::sync::Mutex<()>,
    refreshing: tokio::sync::Mutex<()>,
    /// (count of finished loads, url of the last one)
    loaded: watch::Sender<(u64, String)>,
    /// whether the protection tag is running in the current page
    tag_ready: AtomicBool,
    tag_booting: AtomicBool,
    tag_waiters: Mutex<Vec<(String, oneshot::Sender<String>)>>,
    /// while the tag's challenge is on screen, new requests wait instead of piling on
    challenge: Mutex<Option<Challenge>>,
    last_blocked_emit: Mutex<Option<Instant>>,
    /// The bot check's own page for the last block, when SoundCloud handed one out.
    pub last_challenge: Mutex<Option<String>>,
    destroying: AtomicBool,
}

impl Bridge {
    pub fn new(
        app: AppHandle,
        data_directory: Option<std::path::PathBuf>,
        on_event: impl Fn(Event) + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            app,
            on_event: Box::new(on_event),
            data_directory,
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            slots: Semaphore::new(MAX_IN_FLIGHT),
            config: tokio::sync::Mutex::new(None),
            window_lock: tokio::sync::Mutex::new(()),
            refreshing: tokio::sync::Mutex::new(()),
            loaded: watch::channel((0, String::new())).0,
            tag_ready: AtomicBool::new(false),
            tag_booting: AtomicBool::new(false),
            tag_waiters: Mutex::new(Vec::new()),
            challenge: Mutex::new(None),
            last_blocked_emit: Mutex::new(None),
            last_challenge: Mutex::new(None),
            destroying: AtomicBool::new(false),
        })
    }

    pub fn data_directory(&self) -> Option<std::path::PathBuf> {
        self.data_directory.clone()
    }

    fn window(&self) -> Option<WebviewWindow> {
        self.app.get_webview_window(LABEL)
    }

    // ------------------------------------------------------------------ page plumbing

    /// A script's answer coming back from the bridge page.
    pub fn on_reply(&self, id: u64, ok: bool, value: Value) {
        if let Some(tx) = self.pending.lock().remove(&id) {
            let _ = tx.send(if ok { Ok(value) } else { Err(value.as_str().unwrap_or("script failed").to_owned()) });
        }
    }

    fn on_page_load(self: &Arc<Self>, event: PageLoadEvent, url: &Url) {
        match event {
            PageLoadEvent::Started => {
                self.tag_ready.store(false, Ordering::SeqCst);
                self.end_challenge(false);
            }
            PageLoadEvent::Finished => {
                self.loaded.send_modify(|(count, last)| {
                    *count += 1;
                    *last = url.to_string();
                });
            }
        }
    }

    async fn ensure_window(self: &Arc<Self>) -> Result<WebviewWindow, String> {
        let _guard = self.window_lock.lock().await;
        if let Some(win) = self.window() {
            return Ok(win);
        }
        let seen = self.loaded.borrow().0;
        let me = self.clone();
        let mut builder = WebviewWindowBuilder::new(&self.app, LABEL, WebviewUrl::External(BRIDGE_URL.parse().unwrap()))
            .title("Quick check")
            .inner_size(460.0, 640.0)
            .min_inner_size(360.0, 480.0)
            .visible(false)
            .skip_taskbar(true)
            .additional_browser_args(&crate::browser_args(&self.app))
            .on_page_load(move |_win, payload| me.on_page_load(payload.event(), payload.url()));
        if let Some(dir) = &self.data_directory {
            builder = builder.data_directory(dir.clone());
        }
        let win = builder.build().map_err(|e| e.to_string())?;
        let me = self.clone();
        win.on_window_event(move |event| {
            // closing the challenge only hides it; the page keeps serving requests
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !me.destroying.load(Ordering::SeqCst) {
                    api.prevent_close();
                    me.end_challenge(false);
                    if let Some(w) = me.window() {
                        let _ = w.hide();
                    }
                }
            }
        });
        self.wait_loaded(seen, Duration::from_secs(20)).await?;
        self.after_bridge_load();
        Ok(win)
    }

    /// Waits for the next finished load after `seen` that landed on a soundcloud.com page.
    async fn wait_loaded(&self, seen: u64, limit: Duration) -> Result<(), String> {
        let mut rx = self.loaded.subscribe();
        let wait = async {
            loop {
                {
                    let (count, url) = &*rx.borrow_and_update();
                    if *count > seen && url.starts_with(HOME_URL) {
                        return Ok(());
                    }
                }
                if rx.changed().await.is_err() {
                    return Err("bridge closed".to_owned());
                }
            }
        };
        tokio::time::timeout(limit, wait).await.map_err(|_| "SoundCloud took too long to load".to_owned())?
    }

    fn after_bridge_load(self: &Arc<Self>) {
        // the tag starts in the background; requests don't wait for it
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let tag = me.config.lock().await.as_ref().and_then(|c| c.tag.clone());
            if let Some(tag) = tag {
                me.boot_tag(tag).await;
            }
        });
    }

    /// Points the hidden window back at the bridge page. A load can be aborted when
    /// SoundCloud's own page navigates at the same moment, so it retries.
    async fn load_bridge(self: &Arc<Self>) -> Result<(), String> {
        let win = self.window().ok_or("no bridge window")?;
        let mut last = String::new();
        for attempt in 0..3u64 {
            let seen = self.loaded.borrow().0;
            if let Err(e) = win.navigate(BRIDGE_URL.parse().unwrap()) {
                last = e.to_string();
            } else {
                match self.wait_loaded(seen, Duration::from_secs(15)).await {
                    Ok(()) => {
                        self.after_bridge_load();
                        return Ok(());
                    }
                    Err(e) => last = e,
                }
            }
            tokio::time::sleep(Duration::from_millis(250 * (attempt + 1))).await;
        }
        Err(last)
    }

    async fn exec_once(self: &Arc<Self>, script: &str) -> Result<Value, String> {
        let win = self.ensure_window().await?;
        let on_site = win.url().map(|u| u.as_str().starts_with(HOME_URL)).unwrap_or(false);
        if !on_site {
            self.load_bridge().await?;
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().insert(id, tx);
        // self-contained: the answer goes back through the app's IPC whatever else the page has loaded
        let wrapped = format!(
            "(function(){{var send=function(ok,v){{try{{window.__TAURI_INTERNALS__.invoke('bridge_reply',{{id:{id},ok:ok,value:v===undefined?null:v}})}}catch(e){{}}}};\
             try{{Promise.resolve(({script})).then(function(v){{send(true,v)}},function(e){{send(false,String(e&&e.message||e))}})}}catch(e){{send(false,String(e&&e.message||e))}}}})()"
        );
        if let Err(e) = win.eval(wrapped) {
            self.pending.lock().remove(&id);
            return Err(e.to_string());
        }
        match tokio::time::timeout(EXEC_TIMEOUT, rx).await {
            Ok(Ok(result)) => result,
            _ => {
                self.pending.lock().remove(&id);
                Err("the bridge page did not answer".to_owned())
            }
        }
    }

    /// Runs an expression in the bridge page and returns what it resolves to.
    async fn exec(self: &Arc<Self>, script: &str) -> Result<Value, String> {
        // requests wait out a protection refresh instead of running on a page mid-navigation
        drop(self.refreshing.lock().await);
        match self.exec_once(script).await {
            Ok(v) => Ok(v),
            Err(_) => {
                // the page went away under the script (navigation, crash): reload once and retry
                if self.window().is_some() {
                    let _ = self.load_bridge().await;
                }
                self.exec_once(script).await
            }
        }
    }

    // ------------------------------------------------------------------ protection tag

    /// Starts the website's protection tag in the bridge page, configured exactly as
    /// soundcloud.com configures it, and forwards the tag's events to the app.
    async fn boot_tag(self: &Arc<Self>, tag: Tag) {
        if self.tag_ready.load(Ordering::SeqCst) || self.tag_booting.swap(true, Ordering::SeqCst) {
            return;
        }
        let events = json!([
            ["dd_ready", "ready"],
            ["dd_response_displayed", "displayed"],
            ["dd_captcha_displayed", "displayed"],
            ["dd_blocked", "blocked"],
            ["dd_response_passed", "passed"],
            ["dd_captcha_passed", "passed"],
            ["dd_response_error", "error"],
            ["dd_response_unload", "unload"]
        ]);
        let ready = self.wait_for_tag("ready", Duration::from_secs(5));
        let script = format!(
            "(() => {{
                if (window.__scTag) return true;
                window.__scTag = true;
                for (const [name, kind] of {events}) {{
                    window.addEventListener(name, (e) => {{
                        let detail = '';
                        try {{ detail = JSON.stringify((e && e.detail) || {{}}).slice(0, 300); }} catch {{}}
                        try {{ window.__TAURI_INTERNALS__.invoke('bridge_event', {{ kind, detail }}); }} catch {{}}
                    }});
                }}
                const config = document.createElement('script');
                config.textContent = {inline};
                document.head.appendChild(config);
                const script = document.createElement('script');
                script.src = {src};
                script.async = true;
                document.head.appendChild(script);
                return true;
            }})()",
            inline = Value::String(tag.inline),
            src = Value::String(tag.src),
        );
        let started = self.exec_once(&script).await.is_ok();
        // if the tag doesn't report in, requests still work; challenges fall back to the app's window
        let ok = started && ready.await.is_ok();
        self.tag_ready.store(ok, Ordering::SeqCst);
        self.tag_booting.store(false, Ordering::SeqCst);
    }

    fn wait_for_tag(self: &Arc<Self>, mark: &str, limit: Duration) -> impl std::future::Future<Output = Result<String, ()>> {
        let (tx, rx) = oneshot::channel();
        self.tag_waiters.lock().push((mark.to_owned(), tx));
        async move { tokio::time::timeout(limit, rx).await.map_err(|_| ())?.map_err(|_| ()) }
    }

    /// An event from the protection tag in the bridge page.
    pub fn on_tag_event(self: &Arc<Self>, kind: &str, detail: &str) {
        let waiting: Vec<_> = {
            let mut waiters = self.tag_waiters.lock();
            waiters.retain(|(_, tx)| !tx.is_closed());
            let (hit, rest): (Vec<_>, Vec<_>) = waiters.drain(..).partition(|(mark, _)| mark == kind);
            *waiters = rest;
            hit
        };
        for (_, tx) in waiting {
            let _ = tx.send(detail.to_owned());
        }
        match kind {
            "displayed" => {
                let challenge_type = serde_json::from_str::<Value>(detail)
                    .ok()
                    .and_then(|v| v.get("challengeType").and_then(Value::as_str).map(str::to_owned))
                    .unwrap_or_default();
                // the invisible device check runs by itself; requests just wait for it
                self.start_challenge(challenge_type != "device_check_invisible_mode");
            }
            "passed" => self.end_challenge(true),
            // the challenge went away without a pass (closed by the tag, device check finished)
            "unload" => self.end_challenge(false),
            _ => {}
        }
    }

    /// Shows the bridge window over the app while the tag's challenge is up.
    fn start_challenge(self: &Arc<Self>, visible: bool) {
        let Some(win) = self.window() else { return };
        {
            let mut challenge = self.challenge.lock();
            if challenge.is_none() {
                let (done, _) = watch::channel(false);
                *challenge = Some(Challenge { done });
                if visible {
                    (self.on_event)(Event::Challenge);
                } else {
                    // an invisible check should take seconds; never hold requests longer than that
                    let me = self.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(15)).await;
                        me.end_challenge(false);
                    });
                }
            }
        }
        if !visible {
            return;
        }
        let _ = win.eval(
            "document.title = 'Quick check';
             const s = document.createElement('style');
             s.textContent = 'html,body{background:#0c0c0e;margin:0} body > pre{display:none}';
             document.head.appendChild(s);",
        );
        center_over_main(&self.app, &win);
        let _ = win.show();
        let _ = win.set_focus();
    }

    /// Puts a challenge the tag already showed back on screen (after it was closed unsolved).
    pub async fn reopen_challenge(self: &Arc<Self>) -> bool {
        if self.window().is_none() || !self.tag_ready.load(Ordering::SeqCst) {
            return false;
        }
        let pending = self
            .exec_once(r#"!!document.querySelector('[id^="ddChallengeContainer"] iframe')"#)
            .await
            .ok()
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if pending {
            self.start_challenge(true);
        }
        pending
    }

    /// Hides the challenge; requests that were waiting go ahead either way.
    fn end_challenge(self: &Arc<Self>, passed: bool) {
        let Some(challenge) = self.challenge.lock().take() else { return };
        if let Some(win) = self.window() {
            if passed {
                // leave the tick on screen for a moment after a pass
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(700)).await;
                    let _ = win.hide();
                });
            } else {
                let _ = win.hide();
            }
        }
        let _ = challenge.done.send(true);
        if passed {
            (self.on_event)(Event::Verified);
        }
    }

    fn emit_blocked(&self, challenge_url: Option<String>) {
        if let Some(url) = challenge_url {
            *self.last_challenge.lock() = Some(url);
        }
        // a page fires many requests at once; one prompt is enough
        let mut last = self.last_blocked_emit.lock();
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(20)) {
            return;
        }
        *last = Some(Instant::now());
        (self.on_event)(Event::Blocked);
    }

    // ------------------------------------------------------------------ config + cookies

    async fn read_home(self: &Arc<Self>) -> (u16, String) {
        let script = format!(
            "fetch({home}, {{ credentials: 'include' }})
                .then(async (r) => ({{ status: r.status, html: await r.text() }}))
                .catch(() => ({{ status: 0, html: '' }}))",
            home = Value::String(HOME_URL.into())
        );
        match self.exec(&script).await {
            Ok(v) => (
                v.get("status").and_then(Value::as_u64).unwrap_or(0) as u16,
                v.get("html").and_then(Value::as_str).unwrap_or("").to_owned(),
            ),
            Err(_) => (0, String::new()),
        }
    }

    /// Reads the API client id and app version the live web app is using.
    pub async fn get_config(self: &Arc<Self>, force: bool) -> Result<ScConfig, BridgeError> {
        // concurrent callers queue on the lock and share the first one's answer
        let mut slot = self.config.lock().await;
        if !force {
            if let Some(cfg) = slot.as_ref() {
                if cfg.fetched_at.is_some_and(|t| t.elapsed() < CONFIG_TTL) {
                    return Ok(cfg.clone());
                }
            }
        }
        let (mut status, mut html) = self.read_home().await;
        let mut found = parse_home(&html);
        if found.0.is_none() && status == 403 {
            // the homepage itself is behind the bot check: let its tag run, then try again
            self.refresh_protection().await;
            (status, html) = self.read_home().await;
            found = parse_home(&html);
        }
        let Some(client_id) = found.0 else {
            if status == 403 {
                self.emit_blocked(None);
                return Err(BridgeError::new("SoundCloud wants to check you’re human", 403));
            }
            return Err(BridgeError::new("Could not reach SoundCloud", if status == 0 { 0 } else { 502 }));
        };
        let tag = parse_tag(&html).or_else(|| slot.as_ref().and_then(|c| c.tag.clone()));
        let cfg = ScConfig { client_id, app_version: found.1, fetched_at: Some(Instant::now()), tag };
        *slot = Some(cfg.clone());
        drop(slot);
        if let Some(tag) = cfg.tag.clone() {
            let me = self.clone();
            tauri::async_runtime::spawn(async move { me.boot_tag(tag).await });
        }
        Ok(cfg)
    }

    /// A cookie the page can read (the session, anonymous id and protection cookies all are).
    pub async fn get_cookie(self: &Arc<Self>, name: &str) -> Option<String> {
        let script = format!(
            "(() => {{ const m = document.cookie.match(new RegExp('(?:^|; )' + {name} + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : null; }})()",
            name = Value::String(name.into())
        );
        self.exec(&script).await.ok().and_then(|v| v.as_str().map(str::to_owned))
    }

    pub async fn is_logged_in(self: &Arc<Self>) -> bool {
        self.get_cookie("oauth_token").await.is_some()
    }

    /// Signs out: drops the session cookies the page can reach, and the rest through the browser.
    pub async fn clear_session(self: &Arc<Self>) {
        let names = ["oauth_token", "connect_session", "soundcloud_session_hint"];
        let _ = self
            .exec(&format!(
                "(() => {{ for (const n of {names}) for (const d of ['', '; domain=.soundcloud.com', '; domain=soundcloud.com'])
                    document.cookie = n + '=; Max-Age=0; path=/' + d; return true; }})()",
                names = json!(names)
            ))
            .await;
        if let Some(win) = self.window() {
            // cookie access must not run on the UI thread on Windows
            let _ = tauri::async_runtime::spawn_blocking(move || {
                for cookie in win.cookies().unwrap_or_default() {
                    let on_site = cookie.domain().is_some_and(|d| d.trim_start_matches('.').ends_with("soundcloud.com"));
                    if on_site && names.iter().any(|n| cookie.name().contains(n)) {
                        let _ = win.delete_cookie(cookie);
                    }
                }
            })
            .await;
        }
    }

    // ------------------------------------------------------------------ requests

    fn build_url(req: &ScRequest, cfg: &ScConfig) -> Result<String, BridgeError> {
        let base = Url::parse(API_BASE).unwrap();
        let mut url = base.join(&req.path).map_err(|_| BridgeError::new("Bad request path", 400))?;
        if url.host_str() != Some("api-v2.soundcloud.com") || url.scheme() != "https" {
            return Err(BridgeError::new("Only api-v2 requests are allowed", 400));
        }
        // the web app appends these to every call, in this order
        let mut pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        let mut set = |key: &str, value: String| match pairs.iter_mut().find(|(k, _)| k == key) {
            Some(pair) => pair.1 = value,
            None => pairs.push((key.to_owned(), value)),
        };
        for (k, v) in req.query.iter().flatten() {
            match v {
                Value::Null => {}
                Value::String(s) => set(k, s.clone()),
                other => set(k, other.to_string()),
            }
        }
        set("client_id", cfg.client_id.clone());
        if !req.raw {
            if !cfg.app_version.is_empty() {
                set("app_version", cfg.app_version.clone());
            }
            set("app_locale", "en".to_owned());
        }
        url.query_pairs_mut().clear().extend_pairs(pairs);
        Ok(url.into())
    }

    pub async fn request(self: &Arc<Self>, req: ScRequest) -> Result<ScResponse, BridgeError> {
        let mut attempt = 0;
        loop {
            match self.request_once(&req, attempt).await? {
                Some(response) => return Ok(response),
                None => attempt += 1,
            }
        }
    }

    /// One try. `None` means "go again" (after a protection refresh or a new client id).
    async fn request_once(self: &Arc<Self>, req: &ScRequest, attempt: u32) -> Result<Option<ScResponse>, BridgeError> {
        // while a challenge is on screen nothing else goes out, like a tab waiting on the check
        let waiting = self.challenge.lock().as_ref().map(|c| c.done.subscribe());
        if let Some(mut done) = waiting {
            let _ = tokio::time::timeout(Duration::from_secs(180), done.wait_for(|d| *d)).await;
        }

        let cfg = self.get_config(false).await?;
        let url = Self::build_url(req, &cfg)?;
        let body = match &req.body {
            None | Some(Value::Null) => Value::Null,
            Some(Value::String(s)) => Value::String(s.clone()),
            Some(other) => Value::String(other.to_string()),
        };
        let payload = json!({
            "url": url,
            "method": req.method.as_deref().unwrap_or("GET"),
            "body": body,
            "contentType": if body.is_null() { Value::Null } else { json!(req.content_type.as_deref().unwrap_or("application/json")) },
            "noAuth": req.no_auth,
        });
        let script = format!(
            "(async (req) => {{
                const cookie = (name) => {{
                    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
                    return m ? decodeURIComponent(m[1]) : null;
                }};
                const headers = {{ Accept: 'application/json, text/javascript, */*; q=0.01' }};
                const token = cookie('oauth_token');
                if (token && !req.noAuth) headers.Authorization = 'OAuth ' + token;
                // with the protection tag running, it owns the client id header, as on the website
                const dd = cookie('datadome');
                if (dd && !window.dataDomeOptions) headers['x-datadome-clientid'] = dd;
                if (req.contentType) headers['Content-Type'] = req.contentType;
                try {{
                    const r = await fetch(req.url, {{ method: req.method, headers, body: req.body === null ? undefined : req.body, credentials: 'omit' }});
                    const text = await r.text();
                    const ddb = r.headers.get('x-dd-b');
                    let url = null;
                    if (r.status === 403) {{ try {{ const d = JSON.parse(text); if (d && typeof d.url === 'string') url = d.url; }} catch {{}} }}
                    const blocked = r.status === 403 && (!!ddb || (!!url && /captcha|datadome/i.test(url)));
                    return {{ status: r.status, text, blocked, ddb, url }};
                }} catch (e) {{
                    // fetch() rejects both when offline and when the bot check answers (its 403 carries
                    // no CORS headers). The site answering same-origin tells the two apart.
                    const up = await fetch('/robots.txt', {{ cache: 'no-store' }}).then((r) => r.status > 0, () => false);
                    return up ? {{ status: 403, text: null, blocked: true }} : {{ status: 0, text: String((e && e.message) || e) }};
                }}
            }})({payload})"
        );
        let result = {
            let _slot = self.slots.acquire().await.map_err(|_| BridgeError::new("closed", 0))?;
            self.exec(&script).await
        };
        let res: PageResponse = match result.and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string())) {
            Ok(res) => res,
            Err(message) => return Err(BridgeError { message, status: 0 }),
        };

        if res.blocked {
            let kind = res.ddb.as_deref().and_then(|s| s.trim().parse::<i64>().ok()).unwrap_or(0) & 255;
            if kind == 2 || challenge_type(res.url.as_deref()).as_deref() == Some("bv") {
                // a hard block: there's nothing to solve, so no window, just tell the user
                let mut last = self.last_blocked_emit.lock();
                if !last.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) {
                    *last = Some(Instant::now());
                    (self.on_event)(Event::HardBlock);
                }
                return Ok(Some(ScResponse::blocked(true)));
            }
            if self.tag_ready.load(Ordering::SeqCst) {
                // the website's tag puts up its own challenge for this response; give it a moment
                if self.challenge.lock().is_some() {
                    return Ok(Some(ScResponse::blocked(false)));
                }
                if self.wait_for_tag("displayed", Duration::from_millis(2500)).await.is_ok() {
                    return Ok(Some(ScResponse::blocked(false)));
                }
            } else if attempt == 0 {
                // no tag in this page: run the real homepage once so its tag refreshes the cookie
                self.refresh_protection().await;
                return Ok(None);
            }
            self.emit_blocked(res.url);
            return Ok(Some(ScResponse::blocked(false)));
        }

        if res.status == 401 && !req.raw {
            if attempt == 0 {
                // an expired client id also answers 401: refetch it once before giving up
                let _ = self.get_config(true).await;
                return Ok(None);
            }
            (self.on_event)(Event::Unauthorized);
        }
        if res.status == 0 {
            return Err(BridgeError { message: res.text.unwrap_or_else(|| "Network error".into()), status: 0 });
        }
        Ok(Some(ScResponse { status: res.status, body: res.text, blocked: false, hard: false }))
    }

    /// Loads the real homepage in the hidden bridge so SoundCloud's protection tag runs.
    async fn refresh_protection(self: &Arc<Self>) {
        if self.challenge.lock().is_some() {
            return;
        }
        let Ok(_guard) = self.refreshing.try_lock() else {
            // someone else is already refreshing: wait for them
            drop(self.refreshing.lock().await);
            return;
        };
        let Ok(win) = self.ensure_window().await else { return };
        let read = "(() => { const m = document.cookie.match(/(?:^|; )datadome=([^;]*)/); return m ? m[1] : null; })()";
        let before = self.exec_once(read).await.ok();
        let seen = self.loaded.borrow().0;
        if win.navigate(HOME_URL.parse().unwrap()).is_ok() {
            let _ = self.wait_loaded(seen, Duration::from_secs(12)).await;
            // the tag usually renews the cookie within a second or two
            let mut waited = 0;
            while waited < 6000 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                waited += 250;
                let now = self.exec_once(read).await.ok();
                if waited >= 750 && now.as_ref().is_some_and(|v| !v.is_null()) && now != before {
                    break;
                }
            }
        }
        let _ = self.load_bridge().await;
    }

    /// After login/logout the bridge reloads so it sees the new cookies.
    pub async fn reset(self: &Arc<Self>) {
        if let Some(cfg) = self.config.lock().await.as_mut() {
            cfg.fetched_at = None;
        }
        *self.last_challenge.lock() = None;
        self.end_challenge(false);
        if self.window().is_some() {
            let _ = self.load_bridge().await;
        }
    }

    pub fn destroy(&self) {
        self.destroying.store(true, Ordering::SeqCst);
        if let Some(win) = self.window() {
            let _ = win.destroy();
        }
    }
}

/// Centers a helper window over the main one.
pub fn center_over_main(app: &AppHandle, win: &WebviewWindow) {
    let Some(main) = app.get_webview_window("main") else { return };
    let (Ok(pos), Ok(size), Ok(own)) = (main.outer_position(), main.outer_size(), win.outer_size()) else { return };
    let x = pos.x + (size.width as i32 - own.width as i32) / 2;
    let y = pos.y + (size.height as i32 - own.height as i32) / 2;
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
}

/// The protection's response type from its challenge URL: "fe"/"i" can be solved, "bv" is a hard block.
fn challenge_type(url: Option<&str>) -> Option<String> {
    let url = Url::parse(url?).ok()?;
    url.query_pairs().find(|(k, _)| k == "t").map(|(_, v)| v.into_owned())
}

fn between<'a>(text: &'a str, start: &str, end: char) -> Option<&'a str> {
    let from = text.find(start)? + start.len();
    let len = text[from..].find(end)?;
    Some(&text[from..from + len])
}

/// (client id, app version) out of the homepage.
fn parse_home(html: &str) -> (Option<String>, String) {
    let client_id = between(html, r#""hydratable":"apiClient","data":{"id":""#, '"')
        .filter(|id| id.len() >= 20 && id.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(str::to_owned);
    let version = html
        .find("__sc_version")
        .and_then(|at| between(&html[at..], "\"", '"'))
        .filter(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or("")
        .to_owned();
    (client_id, version)
}

/// Pulls the website's protection tag (inline config + script URL) out of its homepage.
fn parse_tag(html: &str) -> Option<Tag> {
    let at = html.find("window.ddjskey")?;
    let open = html[..at].rfind("<script")?;
    let start = open + html[open..].find('>')? + 1;
    let end = at + html[at..].find("</script>")?;
    // <script ... src="https://<sub>.soundcloud.com/tags.js">
    let mut src = None;
    let mut from = 0;
    while let Some(i) = html[from..].find("/tags.js\"") {
        let close = from + i + "/tags.js".len();
        let begin = html[..close].rfind('"')? + 1;
        let candidate = &html[begin..close];
        let host_ok = Url::parse(candidate)
            .ok()
            .is_some_and(|u| u.scheme() == "https" && u.host_str().is_some_and(|h| h.ends_with(".soundcloud.com")) && u.path() == "/tags.js");
        if host_ok && html[..begin].trim_end_matches('"').ends_with("src=") {
            src = Some(candidate.to_owned());
            break;
        }
        from = close;
    }
    Some(Tag { inline: html[start..end].to_owned(), src: src? })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ScConfig {
        ScConfig { client_id: "abc".into(), app_version: "1700000000".into(), fetched_at: None, tag: None }
    }

    #[test]
    fn builds_urls_the_way_the_web_app_does() {
        let req = ScRequest {
            path: "tracks/1/related".into(),
            query: Some(serde_json::from_str(r#"{"limit":10,"offset":null,"q":"a b"}"#).unwrap()),
            ..Default::default()
        };
        let url = Bridge::build_url(&req, &cfg()).unwrap();
        assert_eq!(
            url,
            "https://api-v2.soundcloud.com/tracks/1/related?limit=10&q=a+b&client_id=abc&app_version=1700000000&app_locale=en"
        );
    }

    #[test]
    fn raw_requests_skip_the_app_params_and_other_hosts_are_refused() {
        let raw = ScRequest { path: "me".into(), raw: true, ..Default::default() };
        assert_eq!(Bridge::build_url(&raw, &cfg()).unwrap(), "https://api-v2.soundcloud.com/me?client_id=abc");
        let evil = ScRequest { path: "https://example.com/x".into(), ..Default::default() };
        assert!(Bridge::build_url(&evil, &cfg()).is_err());
        let media = ScRequest { path: "https://api-v2.soundcloud.com/media/x/stream/hls?track_authorization=t".into(), ..Default::default() };
        assert!(Bridge::build_url(&media, &cfg()).unwrap().contains("track_authorization=t&client_id=abc"));
    }

    #[test]
    fn reads_client_id_version_and_tag_from_the_homepage() {
        let html = r#"<html><script>window.__sc_version="1765432100"</script>
            <script>window.ddjskey = 'K'; window.ddoptions = {};</script>
            <script src="https://dwt.soundcloud.com/tags.js" async></script>
            <script>window.__sc_hydration = [{"hydratable":"apiClient","data":{"id":"AbCdEfGhIjKlMnOpQrStUvWx","isExpiring":false}}];</script>"#;
        let (id, version) = parse_home(html);
        assert_eq!(id.as_deref(), Some("AbCdEfGhIjKlMnOpQrStUvWx"));
        assert_eq!(version, "1765432100");
        let tag = parse_tag(html).unwrap();
        assert_eq!(tag.src, "https://dwt.soundcloud.com/tags.js");
        assert!(tag.inline.contains("window.ddjskey = 'K'"));
        assert!(parse_tag("<html></html>").is_none());
        assert_eq!(parse_home("<html></html>").0, None);
    }

    #[test]
    fn wraps_responses_for_the_interface() {
        let ok = ScResponse { status: 200, body: Some(r#"{"a":[1,2]}"#.into()), blocked: false, hard: false };
        assert_eq!(ok.into_json().get(), r#"{"status":200,"data":{"a":[1,2]}}"#);
        let empty = ScResponse { status: 204, body: Some(String::new()), blocked: false, hard: false };
        assert_eq!(empty.into_json().get(), r#"{"status":204,"data":null}"#);
        assert_eq!(ScResponse::blocked(true).into_json().get(), r#"{"status":403,"data":{"blocked":true,"hard":true}}"#);
        assert_eq!(challenge_type(Some("https://geo.captcha-delivery.com/captcha/?t=bv&x=1")).as_deref(), Some("bv"));
    }
}
