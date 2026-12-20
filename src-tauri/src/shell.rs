//! Window chrome, tray and lifetime.

use crate::ipc::emit;
use crate::Core;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

const TRAY_ID: &str = "main";

pub fn show_window(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else { return };
    set_resting(app, false);
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let _ = win.show();
    let _ = win.set_focus();
}

static RESTING: AtomicBool = AtomicBool::new(false);

/// Minimized or in the tray, the interface only has to keep playing. WebView2 is then asked to
/// hold as little memory as it can (it drops caches and trims what its processes keep), and the
/// interface's page is told it's out of sight: hiding the window alone leaves it "visible", so
/// its animations kept drawing for nobody. Both are undone when the window returns. Playback
/// carries on either way.
pub fn set_resting(app: &AppHandle, resting: bool) {
    if RESTING.swap(resting, Ordering::SeqCst) == resting {
        return;
    }
    #[cfg(windows)]
    for (label, webview) in app.webview_windows() {
        let _ = webview.with_webview(move |wv| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;
            let level = if resting { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
            // SAFETY: COM calls on the webview's own controller, on the thread `with_webview` runs them on
            unsafe {
                let controller = wv.controller();
                // only the interface: the other windows' pages keep the visibility they were made with
                if label == "main" {
                    let _ = controller.SetIsVisible(!resting);
                }
                if let Ok(core) = controller.CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_19>()) {
                    let _ = core.SetMemoryUsageTargetLevel(level);
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = app;
}

pub fn background(dark: bool) -> tauri::window::Color {
    // the page colours (polar-950 in dark, white in light), so the window never flashes another shade
    if dark { tauri::window::Color(0, 0, 0, 255) } else { tauri::window::Color(255, 255, 255, 255) }
}

pub fn apply_theme(app: &AppHandle, dark: bool) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_background_color(Some(background(dark)));
    }
}

pub fn apply_zoom(core: &Core) {
    if let Some(win) = core.app.get_webview_window("main") {
        let _ = win.set_zoom(core.store.number("uiScale", 1.0).clamp(0.7, 1.6));
    }
}

fn command(app: &AppHandle, name: &str) {
    emit(app, "player:command", json!([name]));
}

pub fn ensure_tray(core: &Arc<Core>) {
    let app = &core.app;
    if app.tray_by_id(TRAY_ID).is_some() {
        return;
    }
    let build = || -> tauri::Result<()> {
        let menu = Menu::with_items(
            app,
            &[
                &MenuItem::with_id(app, "show", "Show SoundCloud Client", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &MenuItem::with_id(app, "toggle", "Play / Pause", true, None::<&str>)?,
                &MenuItem::with_id(app, "next", "Next", true, None::<&str>)?,
                &MenuItem::with_id(app, "prev", "Previous", true, None::<&str>)?,
                &PredefinedMenuItem::separator(app)?,
                &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
            ],
        )?;
        let mut tray = TrayIconBuilder::with_id(TRAY_ID).tooltip("SoundCloud Client").menu(&menu).show_menu_on_left_click(false);
        if let Some(icon) = app.default_window_icon() {
            tray = tray.icon(icon.clone());
        }
        let for_menu = core.clone();
        tray.on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_window(app),
            "quit" => quit(&for_menu),
            other => command(app, other),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;
        Ok(())
    };
    if let Err(e) = build() {
        eprintln!("tray: {e}");
    }
}

pub fn sync_tray(core: &Arc<Core>) {
    if core.store.bool("minimizeToTray") || core.store.string("closeAction") == "tray" {
        ensure_tray(core);
    } else {
        let _ = core.app.remove_tray_by_id(TRAY_ID);
    }
}

pub fn set_tooltip(app: &AppHandle, text: &str) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(text));
    }
}

/// Runs a future to its end, from any thread. Quitting can start inside an async task, where
/// blocking on the runtime itself panics, so the waiting happens on a thread of its own.
fn wait_for<F>(future: F) -> Option<F::Output>
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    std::thread::spawn(move || tauri::async_runtime::block_on(future)).join().ok()
}

fn shutdown(core: &Arc<Core>) {
    core.quitting.store(true, Ordering::SeqCst);
    core.fx.flush();
    core.bridge.destroy();
    let services = core.clone();
    wait_for(async move {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), services.services.shutdown()).await;
    });
}

pub fn quit(core: &Arc<Core>) {
    shutdown(core);
    core.app.exit(0);
}

pub fn restart(core: &Arc<Core>) {
    shutdown(core);
    core.app.restart();
}

/// What the main window does when its close button is pressed.
pub fn on_close_requested(core: &Arc<Core>, api: &tauri::CloseRequestApi) {
    if core.quitting.load(Ordering::SeqCst) {
        return;
    }
    api.prevent_close();
    match core.store.string("closeAction").as_str() {
        "quit" => {
            let core = core.clone();
            // quitting tears windows down; do it off the event that is closing one
            tauri::async_runtime::spawn(async move { quit(&core) });
        }
        "tray" => {
            ensure_tray(core);
            if let Some(win) = core.app.get_webview_window("main") {
                let _ = win.hide();
            }
            set_resting(&core.app, true);
        }
        _ => {
            show_window(&core.app);
            emit(&core.app, "ui", json!(["close-prompt"]));
        }
    }
}

fn clock(ms: f64) -> String {
    let s = (ms.max(0.0) / 1000.0).floor() as u64;
    let (h, m, sec) = (s / 3600, (s % 3600) / 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{sec:02}") } else { format!("{m}:{sec:02}") }
}

/// The track as the services take it (the integrations' `TrackInfo`), or `None` when nothing plays.
fn track_info(state: &Value) -> Option<Value> {
    let track = state.get("track").filter(|t| t.is_object())?;
    let text = |k: &str| track.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    Some(json!({
        "title": text("title"),
        "author": text("artist"),
        "artwork": text("artwork"),
        "elapsed": clock(state.get("positionMs").and_then(Value::as_f64).unwrap_or(0.0)),
        "duration": clock(track.get("durationMs").and_then(Value::as_f64).unwrap_or(0.0)),
        "isPlaying": state.get("isPlaying").and_then(Value::as_bool).unwrap_or(false),
        "isLiked": state.get("liked").and_then(Value::as_bool).unwrap_or(false),
        "url": text("url"),
        "authorUrl": text("authorUrl"),
    }))
}

/// Playback changed in the page: tray tooltip here, everything else in the services.
pub async fn on_player_state(core: &Arc<Core>, state: Value) {
    if !state.is_object() {
        return;
    }
    let Some(info) = track_info(&state) else {
        set_tooltip(&core.app, "SoundCloud Client");
        core.services.player_state(core, &Value::Null, false).await;
        return;
    };
    let text = |k: &str| info[k].as_str().unwrap_or("").to_owned();
    let tip: String = format!("{} — {}", text("title"), text("author")).chars().take(120).collect();
    set_tooltip(&core.app, &tip);
    let heartbeat = state.get("heartbeat").and_then(Value::as_bool).unwrap_or(false);
    core.services.player_state(core, &info, heartbeat).await;
}

#[cfg(test)]
mod tests {
    #[test]
    fn formats_clock_times() {
        assert_eq!(super::clock(0.0), "0:00");
        assert_eq!(super::clock(61_500.0), "1:01");
        assert_eq!(super::clock(3_725_000.0), "1:02:05");
        assert_eq!(super::clock(-5.0), "0:00");
    }

    #[test]
    fn player_state_becomes_a_valid_track_info() {
        use serde_json::json;
        let state = json!({
            "track": {
                "title": "Song",
                "artist": "Someone",
                "artwork": "https://i1.sndcdn.com/artworks-000-large.jpg",
                "url": "https://soundcloud.com/someone/song",
                "authorUrl": "https://soundcloud.com/someone",
                "durationMs": 225_000,
            },
            "isPlaying": true,
            "positionMs": 61_500,
            "liked": true,
            "heartbeat": false,
        });
        let info = super::track_info(&state).unwrap();
        let track = sc_integrations::validate_track_info(&info).unwrap();
        assert_eq!(
            track,
            sc_integrations::TrackInfo {
                title: "Song".into(),
                author: "Someone".into(),
                artwork: "https://i1.sndcdn.com/artworks-000-large.jpg".into(),
                elapsed: "1:01".into(),
                duration: "3:45".into(),
                is_playing: true,
                is_liked: true,
                url: "https://soundcloud.com/someone/song".into(),
                author_url: "https://soundcloud.com/someone".into(),
            }
        );
        // Discord and Last.fm read the times back
        assert_eq!(sc_integrations::parse_time_to_ms(&track.duration), 225_000.0);
        assert_eq!(super::clock(3_725_000.0), sc_integrations::format_time_ms(3_725_000.0));
        // nothing playing
        assert_eq!(super::track_info(&json!({ "track": null, "isPlaying": false })), None);
    }

    #[test]
    fn waits_from_inside_the_runtime_too() {
        assert_eq!(super::wait_for(async { 1 }), Some(1));
        // quitting from an async command: blocking on the runtime right there would panic
        let inside = tauri::async_runtime::block_on(async { super::wait_for(async { 2 }) });
        assert_eq!(inside, Some(2));
    }
}
