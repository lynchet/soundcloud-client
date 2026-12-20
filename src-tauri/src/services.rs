//! The optional extras around playback: Discord presence, Last.fm, webhooks and the vocal
//! remover. Each lives in its own crate; this is where they meet the app.

use crate::ipc::emit;
use crate::Core;
use sc_integrations::{validate_track_info, LastFm, Presence, Settings, Webhook, WebhookInput};
use sc_separator::{sanitize_meta, JobMeta, ModelId, Separator};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// The window showing Last.fm's "allow access" page.
const LASTFM_LABEL: &str = "lastfm";

pub struct Services {
    app: AppHandle,
    presence: Arc<Presence>,
    lastfm: Arc<LastFm>,
    webhook: Arc<Webhook>,
    separator: Arc<Separator>,
    /// One Last.fm sign-in at a time, so the window always belongs to the call that opened it.
    lastfm_auth: tokio::sync::Mutex<()>,
}

impl Services {
    pub fn new(app: &AppHandle, store: &Arc<crate::store::Store>, data_root: &Path) -> Self {
        let settings: Arc<dyn Settings> = store.clone();

        let for_status = app.clone();
        let presence = Presence::new(settings.clone(), move |status| emit(&for_status, "presence:status", json!([status])));

        // the service asks for its authorize page to be shown, and needs to hear about that page's navigations
        let slot: Arc<OnceLock<Weak<LastFm>>> = Arc::default();
        let (for_auth, me) = (app.clone(), slot.clone());
        let lastfm = LastFm::new(settings.clone(), move |url| {
            let Some(lastfm) = me.get().and_then(Weak::upgrade) else { return };
            if let Err(e) = open_lastfm_window(&for_auth, &lastfm, url) {
                eprintln!("lastfm: {e}");
                lastfm.cancel_auth();
            }
        });
        let _ = slot.set(Arc::downgrade(&lastfm));

        // models and unclaimed results stay where the Electron app kept them
        let for_events = app.clone();
        let separator = Separator::new(data_root.join("models"), data_root.join("local-temp"), move |event| {
            emit(&for_events, event.channel(), json!([event.payload()]))
        });

        Self {
            app: app.clone(),
            presence,
            lastfm,
            webhook: Webhook::new(settings),
            separator: Arc::new(separator),
            lastfm_auth: tokio::sync::Mutex::new(()),
        }
    }

    /// At launch: Discord learns what the effects are doing, then connects if it's enabled.
    pub fn start(&self, core: &Arc<Core>) {
        self.fx_changed(core);
        self.presence.start();
    }

    /// A setting the interface changed (already stored) that a service has to act on.
    pub async fn setting_changed(&self, core: &Arc<Core>, key: &str, value: &Value) {
        match key {
            "discordRichPresence" | "discordClientId" => self.presence.refresh_connection().await,
            "displayWhenIdling" | "displaySCSmallIcon" | "displayButtons" | "statusDisplayType" | "trackParserEnabled" => {
                self.presence.refresh()
            }
            "discordShowEffects" => self.presence.set_effects_label(core.fx.label()),
            "webhookEnabled" => self.webhook.set_enabled(value.as_bool().unwrap_or(false)),
            "webhookUrl" => self.webhook.set_webhook_url(value.as_str().unwrap_or("")),
            "webhookTriggerPercentage" => self.webhook.set_trigger_percentage(value.as_f64().unwrap_or(f64::NAN)),
            _ => {}
        }
    }

    pub fn presence_status(&self) -> Value {
        self.presence.status()
    }

    pub async fn presence_reconnect(&self) {
        self.presence.reconnect().await;
    }

    /// Playback changed: update Discord, Last.fm and webhooks. `info` is the track as a
    /// `TrackInfo` object, or null when nothing is playing; heartbeats only move Discord's clock.
    pub async fn player_state(&self, core: &Arc<Core>, info: &Value, heartbeat: bool) {
        if info.is_null() {
            self.presence.clear_activity();
            return;
        }
        let Some(track) = validate_track_info(info) else { return };
        self.presence.update_presence(track.clone());
        if heartbeat {
            return;
        }
        let lastfm = async {
            if core.store.bool("lastFmEnabled") {
                self.lastfm.update_track_info(&track.title, &track.author, &track.duration, &track.elapsed, track.is_playing).await;
            }
        };
        let webhook = self.webhook.update_track_info(
            WebhookInput {
                title: track.title.clone(),
                author: track.author.clone(),
                duration: track.duration.clone(),
                elapsed: track.elapsed.clone(),
                url: track.url.clone(),
                artwork: track.artwork.clone(),
            },
            track.is_playing,
        );
        tokio::join!(lastfm, webhook);
    }

    /// The effects changed: Discord stretches its timestamps by the speed and names the effects.
    pub fn fx_changed(&self, core: &Core) {
        self.presence.set_playback_rate(core.fx.effective_rate());
        self.presence.set_effects_label(core.fx.label());
    }

    /// Shows Last.fm's "allow access" page and waits for the answer. True once a session key is stored.
    pub async fn lastfm_connect(&self) -> bool {
        let Ok(_attempt) = self.lastfm_auth.try_lock() else {
            // the attempt already under way reports the outcome
            if let Some(win) = self.app.get_webview_window(LASTFM_LABEL) {
                let _ = win.set_focus();
            }
            return false;
        };
        let ok = self.lastfm.authenticate().await;
        if let Some(win) = self.app.get_webview_window(LASTFM_LABEL) {
            let _ = win.close();
        }
        ok
    }

    pub fn sep_model_status(&self, model: &str) -> Result<Value, String> {
        Ok(self.separator.model_status(model_id(model)?))
    }

    pub async fn sep_download_model(&self, model: &str) -> Result<(), String> {
        let model = model_id(model)?;
        let separator = self.separator.clone();
        // hundreds of MB: the download blocks a thread of its own, not the runtime
        tauri::async_runtime::spawn_blocking(move || separator.download_model(model)).await.map_err(|e| e.to_string())?
    }

    pub fn sep_start(&self, job: String, left: Vec<f32>, right: Vec<f32>, meta: &Value, model: &str) -> Result<(), String> {
        let model = model_id(model)?;
        self.separator.start(job, left, right, sanitize_meta(meta), model)
    }

    pub fn sep_cancel(&self, job: &str) {
        self.separator.cancel(job);
    }

    pub fn sep_discard(&self, job: &str) {
        self.separator.discard(job);
    }

    /// Moves a finished instrumental into the library and returns its entry.
    pub fn sep_keep(&self, core: &Arc<Core>, job: &str) -> Result<Value, String> {
        let job = self.separator.take(job).ok_or("That instrumental is no longer available")?;
        core.library.add(&job.file, library_fields(&job.meta), job.duration_ms as f64, json!(job.peaks))
    }

    /// A finished result nobody has kept yet, for the `local://` protocol.
    pub fn temp_file(&self, name: &str) -> Option<PathBuf> {
        self.separator.temp_file(name)
    }

    /// On quit: drop unfinished and unclaimed instrumentals, clear the Discord card.
    pub async fn shutdown(&self) {
        self.separator.shutdown();
        self.presence.destroy().await;
    }
}

fn model_id(name: &str) -> Result<ModelId, String> {
    ModelId::parse(name).ok_or_else(|| "Bad model".to_owned())
}

/// A kept instrumental's entry starts out as the track it was made from.
fn library_fields(meta: &JobMeta) -> Map<String, Value> {
    match serde_json::to_value(meta) {
        Ok(Value::Object(fields)) => fields,
        _ => Map::new(),
    }
}

/// Opens Last.fm's authorize page in a window of the app's own, where its redirect back to
/// the callback (which carries the token) can be caught before it loads.
fn open_lastfm_window(app: &AppHandle, lastfm: &Arc<LastFm>, url: &str) -> Result<(), String> {
    let url = url.parse().map_err(|e: url::ParseError| e.to_string())?;
    let redirects = Arc::downgrade(lastfm);
    let mut builder = WebviewWindowBuilder::new(app, LASTFM_LABEL, WebviewUrl::External(url))
        .title("Connect Last.fm")
        .inner_size(520.0, 720.0)
        .visible(false)
        // a throwaway session, like the separate partition the Electron app used
        .incognito(true)
        .additional_browser_args(&crate::browser_args(app))
        .on_navigation(move |url| !redirects.upgrade().is_some_and(|lastfm| lastfm.handle_auth_redirect(url.as_str())))
        .on_new_window(|_url, _features| NewWindowResponse::Allow);
    if let Some(main) = app.get_webview_window("main") {
        builder = builder.parent(&main).map_err(|e| e.to_string())?;
    }
    let win = builder.build().map_err(|e| e.to_string())?;
    let closed = Arc::downgrade(lastfm);
    win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            if let Some(lastfm) = closed.upgrade() {
                lastfm.cancel_auth();
            }
        }
    });
    crate::bridge::center_over_main(app, &win);
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn model_names_are_the_two_the_interface_knows() {
        assert_eq!(model_id("best"), Ok(ModelId::Best));
        assert_eq!(model_id("fast"), Ok(ModelId::Fast));
        assert_eq!(model_id("Best"), Err("Bad model".to_owned()));
        assert_eq!(model_id(""), Err("Bad model".to_owned()));
    }

    #[test]
    fn kept_instrumentals_start_from_the_track_they_came_from() {
        // the Electron library spread `job.meta` into the entry, nulls included
        let meta = sanitize_meta(&json!({
            "title": "Song",
            "artist": "Someone",
            "sourceTrackId": 2430030894u64,
            "sourceUrl": "https://soundcloud.com/a/b",
            "artworkUrl": "http://not-https/a.jpg",
        }));
        assert_eq!(
            Value::Object(library_fields(&meta)),
            json!({
                "title": "Song",
                "artist": "Someone",
                "artworkUrl": null,
                "sourceTrackId": 2430030894u64,
                "sourceUrl": "https://soundcloud.com/a/b",
                "sourceUserId": null,
            })
        );
    }

    #[test]
    fn the_integrations_use_the_app_settings() {
        let path = std::env::temp_dir().join(format!("sc-services-{}.json", uuid::Uuid::new_v4()));
        let store = Arc::new(Store::open(path.clone()));
        let settings: Arc<dyn Settings> = store.clone();

        // Discord stays off while its toggle is off
        store.set("discordRichPresence", json!(false));
        let presence = Presence::new(settings.clone(), |_| {});
        presence.start();
        assert_eq!(presence.status()["state"], "disabled");

        // the webhook keeps its percentage in range
        let webhook = Webhook::new(settings.clone());
        webhook.set_trigger_percentage(150.0);
        assert_eq!(store.number("webhookTriggerPercentage", 0.0), 100.0);

        // Last.fm: without a key there is nothing to authorise; with a session it is connected
        let lastfm = LastFm::new(settings, |url| panic!("nothing should open, got {url}"));
        assert!(!tauri::async_runtime::block_on(lastfm.authenticate()));
        store.set("lastFmApiKey", json!("key"));
        store.set("lastFmSecret", json!("secret"));
        store.set("lastFmSessionKey", json!("session"));
        assert!(tauri::async_runtime::block_on(lastfm.authenticate()));
        let _ = std::fs::remove_file(path);
    }
}
