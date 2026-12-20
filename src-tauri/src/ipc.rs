//! The interface talks to the core over named channels: `invoke` expects an answer,
//! `send` doesn't, and the core pushes events back on `native:<channel>`.

use crate::bridge::{self, BridgeError, ScRequest};
use crate::{shell, Core};
use serde::Serialize;
use serde_json::{json, value::RawValue, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

#[derive(Serialize)]
#[serde(untagged)]
pub enum Out {
    Raw(Box<RawValue>),
    Val(Value),
}

impl From<Value> for Out {
    fn from(v: Value) -> Self {
        Out::Val(v)
    }
}

/// Pushes an event to the interface. `args` is the listener's argument list.
pub fn emit(app: &AppHandle, channel: &str, args: Value) {
    let _ = app.emit_to("main", &format!("native:{channel}"), args);
}

pub fn toast(app: &AppHandle, message: &str, kind: &str) {
    emit(app, "toast", json!([{ "message": message, "kind": kind }]));
}

fn only_main(webview: &Webview) -> Result<(), String> {
    // SoundCloud's pages share the IPC plumbing; they must never reach the app's own channels
    let local = webview.url().is_ok_and(|u| crate::is_app_url(&u));
    if webview.label() == "main" && local {
        Ok(())
    } else {
        Err("Blocked IPC sender".into())
    }
}

fn str_arg(args: &[Value], i: usize) -> String {
    args.get(i).and_then(Value::as_str).unwrap_or("").to_owned()
}

/// Ids the interface hands back (jobs, library items): short, plain, never a path.
fn id_arg(args: &[Value], i: usize) -> Result<String, String> {
    let id = str_arg(args, i);
    let ok = (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if ok { Ok(id) } else { Err("Bad id".into()) }
}

/// Opens SoundCloud's bot check in its own window. It opens by itself when a request gets
/// blocked, unless it was just closed unsolved; the interface's "Show the check" always opens it.
pub async fn show_challenge(core: &Arc<Core>, user_asked: bool) -> bool {
    let recently_dismissed = core.challenge_dismissed.lock().is_some_and(|t| t.elapsed() < Duration::from_secs(60));
    if !user_asked && !core.challenge.is_open() && recently_dismissed {
        return false;
    }
    let url = core.bridge.last_challenge.lock().clone();
    let solved = core.challenge.open(url).await;
    core.bridge.reset().await;
    if solved {
        emit(&core.app, "sc:verified", json!([]));
    } else {
        *core.challenge_dismissed.lock() = Some(Instant::now());
    }
    solved
}

async fn sc_request(core: &Arc<Core>, args: &[Value]) -> Out {
    let bad = || Out::Val(json!({ "status": 400, "data": null }));
    let Some(req) = args.first().cloned().and_then(|v| serde_json::from_value::<ScRequest>(v).ok()) else { return bad() };
    if req.path.len() > 4096 {
        return bad();
    }
    let method = req.method.as_deref().unwrap_or("GET").to_uppercase();
    if !["GET", "POST", "PUT", "DELETE"].contains(&method.as_str()) {
        return bad();
    }
    let req = ScRequest { method: Some(method), content_type: None, no_auth: false, ..req };
    match core.bridge.request(req).await {
        Ok(response) => Out::Raw(response.into_json()),
        Err(BridgeError { status: 403, .. }) => Out::Val(json!({ "status": 403, "data": { "blocked": true } })),
        Err(BridgeError { status, message }) => Out::Val(json!({ "status": status, "data": message })),
    }
}

async fn set_setting(core: &Arc<Core>, key: &str, value: &Value) -> Value {
    if !core.store.set_from_ui(key, value) {
        return json!({ "ok": false });
    }
    match key {
        "theme" => shell::apply_theme(&core.app, value.as_str() != Some("light")),
        "minimizeToTray" | "closeAction" => shell::sync_tray(core),
        "uiScale" => shell::apply_zoom(core),
        "proxyEnabled" | "proxyHost" | "proxyPort" | "proxyUser" | "proxyPassword" => {
            toast(&core.app, "Proxy changes apply the next time the app starts", "info")
        }
        _ => {}
    }
    core.services.setting_changed(core, key, value).await;
    emit(&core.app, "settings:changed", json!([{ "key": key, "value": value }]));
    json!({ "ok": true })
}

#[tauri::command]
pub async fn native_invoke(webview: Webview, core: State<'_, Arc<Core>>, channel: String, args: Vec<Value>) -> Result<Out, String> {
    only_main(&webview)?;
    let core: &Arc<Core> = &core;
    let app = &core.app;
    let out: Value = match channel.as_str() {
        // SoundCloud API, always through the bridge page
        "sc:request" => return Ok(sc_request(core, &args).await),
        "sc:session" => json!({ "loggedIn": core.bridge.is_logged_in().await }),
        "auth:login" => json!(core.auth.login().await?),
        "auth:logout" => {
            core.auth.logout().await;
            Value::Null
        }
        "auth:verify" => json!(core.bridge.reopen_challenge().await || show_challenge(core, true).await),

        "settings:get-all" => core.store.all_for_ui(),
        "settings:set" => set_setting(core, &str_arg(&args, 0), args.get(1).unwrap_or(&Value::Null)).await,

        "presence:status" => core.services.presence_status(),

        // effects state (the audio itself runs in the page)
        "fx:get" => json!({ "state": core.fx.state(), "presets": core.fx.preset_list(), "activePreset": core.fx.match_preset() }),
        "fx:update" => core.fx.update(args.first().unwrap_or(&Value::Null)),
        "fx:preset" => core.fx.apply_preset(&str_arg(&args, 0)),
        "fx:reset" => core.fx.reset(),

        "lastfm:connect" => {
            if core.store.string("lastFmApiKey").is_empty() || core.store.string("lastFmSecret").is_empty() {
                json!({ "ok": false, "error": "Enter your API key and secret first" })
            } else {
                core.store.set("lastFmEnabled", json!(true));
                let ok = core.services.lastfm_connect().await;
                emit(app, "settings:changed", json!([{ "key": "lastFmConnected", "value": ok }]));
                json!({ "ok": ok })
            }
        }
        "lastfm:disconnect" => {
            core.store.set("lastFmSessionKey", json!(""));
            emit(app, "settings:changed", json!([{ "key": "lastFmConnected", "value": false }]));
            json!({ "ok": true })
        }

        "accounts:get" => json!({ "accounts": core.accounts(), "currentAccountId": core.current_account() }),

        // instrumentals + local files
        "sep:model-status" => core.services.sep_model_status(&str_arg(&args, 0))?,
        "sep:download-model" => {
            core.services.sep_download_model(&str_arg(&args, 0)).await?;
            json!(true)
        }
        "sep:cancel" => {
            core.services.sep_cancel(&id_arg(&args, 0)?);
            Value::Null
        }
        "sep:discard" => {
            core.services.sep_discard(&id_arg(&args, 0)?);
            Value::Null
        }
        "sep:keep" => core.services.sep_keep(core, &id_arg(&args, 0)?)?,
        "local:list" => core.library.list(),
        "local:remove" => {
            core.library.remove(&id_arg(&args, 0)?);
            Value::Null
        }
        "local:reveal" => {
            if let Some(path) = core.library.path_of(&id_arg(&args, 0)?) {
                let _ = app.opener().reveal_item_in_dir(path);
            }
            Value::Null
        }
        "local:export" => {
            let id = id_arg(&args, 0)?;
            let (Some(source), Some(name)) = (core.library.path_of(&id), core.library.export_name(&id)) else { return Ok(json!(false).into()) };
            let mut dialog = app.dialog().file().set_title("Save instrumental").set_file_name(name).add_filter("WAV audio", &["wav"]);
            if let Some(music) = dirs::audio_dir() {
                dialog = dialog.set_directory(music);
            }
            if let Some(main) = app.get_webview_window("main") {
                dialog = dialog.set_parent(&main);
            }
            let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file()).await.map_err(|e| e.to_string())?;
            match picked.and_then(|p| p.into_path().ok()) {
                Some(dest) => json!(tokio::task::spawn_blocking(move || std::fs::copy(source, dest).is_ok()).await.unwrap_or(false)),
                None => json!(false),
            }
        }

        "app:info" => json!({
            "version": app.package_info().version.to_string(),
            "engine": format!("Tauri {}", tauri::VERSION),
            "webview": tauri::webview_version().unwrap_or_default(),
            "devMode": core.dev,
        }),
        "app:open-external" => {
            let url = str_arg(&args, 0);
            let https = url::Url::parse(&url).is_ok_and(|u| u.scheme() == "https");
            json!(https && app.opener().open_url(url, None::<&str>).is_ok())
        }
        "app:close-choice" => {
            let choice = args.first().cloned().unwrap_or(Value::Null);
            let action = match choice.get("action").and_then(Value::as_str) {
                Some("tray") => "tray",
                Some("quit") => "quit",
                _ => return Ok(json!(false).into()),
            };
            if choice.get("remember").and_then(Value::as_bool).unwrap_or(false) {
                core.store.set("closeAction", json!(action));
                emit(app, "settings:changed", json!([{ "key": "closeAction", "value": action }]));
            }
            if action == "tray" {
                shell::ensure_tray(core);
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.hide();
                }
                shell::set_resting(app, true);
            } else {
                shell::quit(core);
            }
            json!(true)
        }
        _ => return Err(format!("Blocked channel {channel}")),
    };
    Ok(out.into())
}

#[tauri::command]
pub async fn native_send(webview: Webview, core: State<'_, Arc<Core>>, channel: String, args: Vec<Value>) -> Result<(), String> {
    only_main(&webview)?;
    let core: &Arc<Core> = &core;
    let app = &core.app;
    let main = app.get_webview_window("main");
    match channel.as_str() {
        "telemetry:audio" => {
            let Some(input) = args.into_iter().next().filter(Value::is_object) else { return Ok(()) };
            let foreground = main.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
            let telemetry = core.telemetry.clone();
            tauri::async_runtime::spawn(async move { telemetry.audio(input, foreground).await });
        }
        "player:state" => {
            if let Some(state) = args.into_iter().next() {
                shell::on_player_state(core, state).await;
            }
        }
        "presence:reconnect" => core.services.presence_reconnect().await,
        "accounts:rename-current" => core.rename_current_account(&str_arg(&args, 0)),
        "accounts:switch" => {
            if core.switch_account(&str_arg(&args, 0)) {
                shell::restart(core);
            }
        }
        "accounts:add" => {
            core.add_account();
            shell::restart(core);
        }
        "app:restart" => shell::restart(core),
        "app:zoom" => {
            let delta = args.first().and_then(Value::as_f64).unwrap_or(0.0);
            let next = if delta == 0.0 { 1.0 } else { ((core.store.number("uiScale", 1.0) + delta).clamp(0.7, 1.6) * 100.0).round() / 100.0 };
            set_setting(core, "uiScale", &json!(next)).await;
        }
        "app:devtools" => {
            #[cfg(any(debug_assertions, feature = "devtools"))]
            if let (true, Some(w)) = (core.dev, &main) {
                w.open_devtools();
            }
        }
        "window:minimize" => {
            if let Some(w) = &main {
                let _ = w.minimize();
            }
        }
        "window:maximize" => {
            if let Some(w) = &main {
                let _ = if w.is_maximized().unwrap_or(false) { w.unmaximize() } else { w.maximize() };
            }
        }
        "window:close" => {
            if let Some(w) = &main {
                let _ = w.close();
            }
        }
        _ => {}
    }
    Ok(())
}

/// Audio for "make instrumental": the body is the left channel then the right, 32-bit
/// floats, so a whole song crosses over as one buffer instead of JSON numbers.
#[tauri::command]
pub async fn sep_start(webview: Webview, core: State<'_, Arc<Core>>, request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    only_main(&webview)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("Expected audio data".into()) };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    let meta: Value = serde_json::from_str(&percent_decode(&header("x-meta"))).unwrap_or(Value::Null);
    let job = header("x-job");
    let ok = (8..=64).contains(&job.len()) && job.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if !ok {
        return Err("Bad id".into());
    }
    if bytes.len() % 8 != 0 || bytes.is_empty() {
        return Err("Bad audio data".into());
    }
    let half = bytes.len() / 2;
    let floats = |part: &[u8]| part.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect::<Vec<f32>>();
    let (left, right) = (floats(&bytes[..half]), floats(&bytes[half..]));
    core.services.sep_start(job, left, right, &meta, &header("x-model"))?;
    Ok(true)
}

fn percent_decode(s: &str) -> String {
    url::form_urlencoded::parse(format!("v={s}").replace('+', "%2B").as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default()
}

/// A script's answer from the bridge page.
#[tauri::command]
pub fn bridge_reply(webview: Webview, core: State<'_, Arc<Core>>, id: u64, ok: bool, value: Value) {
    if webview.label() == bridge::LABEL {
        core.bridge.on_reply(id, ok, value);
    }
}

/// An event from SoundCloud's protection tag in the bridge page.
#[tauri::command]
pub fn bridge_event(webview: Webview, core: State<'_, Arc<Core>>, kind: String, detail: String) {
    if webview.label() == bridge::LABEL && kind.len() <= 32 {
        core.bridge.on_tag_event(&kind, &detail.chars().take(400).collect::<String>());
    }
}
