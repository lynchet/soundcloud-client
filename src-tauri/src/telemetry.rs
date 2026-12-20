//! Plays are reported through SoundCloud's event gateway exactly as the web player does
//! (play, a checkpoint every 30 s, pause), which is what feeds play counts and the
//! account's listening history.

use crate::bridge::{Bridge, ScRequest, WEB_APP_ID};
use serde_json::{json, Map, Value};
use std::sync::Arc;

/// version the web app currently stamps on these events
const AUDIO_EVENT_VERSION: &str = "v1.27.47";

pub struct Telemetry {
    bridge: Arc<Bridge>,
    session_id: String,
}

fn text(v: Option<&Value>, max: usize) -> String {
    v.and_then(Value::as_str).map(|s| s.chars().take(max).collect()).unwrap_or_default()
}

fn count(v: Option<&Value>) -> u64 {
    v.and_then(Value::as_f64).filter(|n| n.is_finite()).map(|n| n.max(0.0).round() as u64).unwrap_or(0)
}

fn is_urn(value: &str, kind: &str) -> bool {
    value.strip_prefix(kind).is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_digit()))
}

impl Telemetry {
    pub fn new(bridge: Arc<Bridge>) -> Arc<Self> {
        Arc::new(Self { bridge, session_id: uuid::Uuid::new_v4().to_string().to_uppercase() })
    }

    /// Builds the gateway event; `None` when the input isn't a reportable play.
    fn payload(&self, input: &Value, foreground: bool, anonymous_id: Option<String>, signed_in: bool, app_version: &str) -> Option<Map<String, Value>> {
        let action = input.get("action")?.as_str()?;
        if !["play", "checkpoint", "pause"].contains(&action) {
            return None;
        }
        let track = input.get("track")?.as_object()?;
        let urn = text(track.get("urn"), 80);
        if !is_urn(&urn, "soundcloud:tracks:") {
            return None;
        }
        let or = |v: String, fallback: &str| if v.is_empty() { fallback.to_owned() } else { v };
        let mut p = Map::new();
        p.insert("page_name".into(), json!(or(text(input.get("pageName"), 60), "stream:main")));
        p.insert("source".into(), json!(or(text(input.get("source"), 60), "stream")));
        p.insert("track_length".into(), json!(count(track.get("durationMs"))));
        let authorization = text(track.get("trackAuthorization"), 2000);
        if action == "play" && !authorization.is_empty() {
            p.insert("track_authorization".into(), json!(authorization));
        }
        p.insert("player_type".into(), json!("MaestroHLSMSE"));
        p.insert("preset".into(), json!(or(text(input.get("preset"), 30), "aac_160k")));
        p.insert("quality".into(), json!(or(text(input.get("quality"), 10), "sq")));
        p.insert("audio_quality_mode".into(), json!("standard"));
        p.insert("app_state".into(), json!(if foreground { "foreground" } else { "background" }));
        p.insert("action".into(), json!(action));
        let auto = input.get("trigger").and_then(Value::as_str) == Some("auto");
        p.insert("trigger".into(), json!(if auto { "auto" } else { "manual" }));
        p.insert("policy".into(), json!(or(text(track.get("policy"), 30), "ALLOW")));
        p.insert("monetization_model".into(), json!(or(text(track.get("monetizationModel"), 30), "NOT_APPLICABLE")));
        p.insert("query_position".into(), json!(count(input.get("queuePosition"))));
        p.insert("queue_id".into(), json!(text(input.get("queueId"), 60)));
        p.insert("queue_source_id".into(), json!(text(input.get("queueSourceId"), 60)));
        p.insert("track".into(), json!(urn));
        p.insert("track_owner".into(), json!(text(track.get("ownerUrn"), 80)));
        p.insert("playhead_position".into(), json!(count(input.get("positionMs"))));
        if let Some(id) = anonymous_id {
            p.insert("anonymous_id".into(), json!(id));
        }
        p.insert("client_id".into(), json!(WEB_APP_ID));
        p.insert("ts".into(), json!(chrono::Utc::now().timestamp_millis()));
        let page = text(input.get("pageUrl"), 2000);
        let page = if page.starts_with("https://soundcloud.com/") { page } else { "https://soundcloud.com/discover".into() };
        p.insert("url".into(), json!(page));
        p.insert("session_id".into(), json!(self.session_id));
        p.insert("app_version".into(), json!(app_version));
        let user = text(input.get("userUrn"), 80);
        if signed_in && is_urn(&user, "soundcloud:users:") {
            p.insert("user".into(), json!(user));
        }
        Some(p)
    }

    pub async fn audio(&self, input: Value, foreground: bool) {
        let Ok(cfg) = self.bridge.get_config(false).await else { return };
        let anonymous_id = self.bridge.get_cookie("sc_anonymous_id").await;
        let token = self.bridge.get_cookie("oauth_token").await;
        let Some(payload) = self.payload(&input, foreground, anonymous_id, token.is_some(), &cfg.app_version) else { return };
        let mut body = Map::new();
        body.insert("events".into(), json!([{ "event": "audio", "version": AUDIO_EVENT_VERSION, "payload": payload }]));
        body.insert("sent_at".into(), json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
        if let Some(token) = token {
            body.insert("auth_token".into(), json!(token));
        }
        let _ = self
            .bridge
            .request(ScRequest {
                method: Some("POST".into()),
                path: "me".into(),
                body: Some(Value::String(Value::Object(body).to_string())),
                content_type: Some("text/plain;charset=UTF-8".into()),
                raw: true,
                no_auth: true,
                ..Default::default()
            })
            .await;
    }
}
