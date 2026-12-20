#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod bridge;
mod challenge;
mod fx;
mod ipc;
mod library;
mod protocol;
mod services;
mod shell;
mod store;
mod telemetry;

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use store::Store;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// Everything the app is made of, shared by the IPC handlers.
pub struct Core {
    pub app: AppHandle,
    pub store: Arc<Store>,
    pub fx: Arc<fx::Fx>,
    pub bridge: Arc<bridge::Bridge>,
    pub auth: Arc<auth::Auth>,
    pub challenge: Arc<challenge::ChallengeWindow>,
    pub telemetry: Arc<telemetry::Telemetry>,
    pub library: Arc<library::Library>,
    pub services: services::Services,
    pub quitting: AtomicBool,
    pub challenge_dismissed: Mutex<Option<Instant>>,
    pub dev: bool,
}

impl Core {
    pub fn accounts(&self) -> Value {
        match self.store.get("accounts") {
            Value::Array(list) if !list.is_empty() => Value::Array(list),
            _ => json!([{ "id": "default", "name": "Main Account" }]),
        }
    }

    pub fn current_account(&self) -> String {
        let id = self.store.string("currentAccountId");
        if id.is_empty() { "default".into() } else { id }
    }

    pub fn rename_current_account(&self, name: &str) {
        let name: String = name.trim().chars().take(80).collect();
        if name.is_empty() {
            return;
        }
        let current = self.current_account();
        let mut accounts = self.accounts();
        for account in accounts.as_array_mut().into_iter().flatten() {
            if account.get("id").and_then(Value::as_str) == Some(&current) {
                account["name"] = json!(name);
            }
        }
        self.store.set("accounts", accounts);
    }

    pub fn switch_account(&self, id: &str) -> bool {
        let known = self.accounts().as_array().is_some_and(|l| l.iter().any(|a| a.get("id").and_then(Value::as_str) == Some(id)));
        if known {
            self.store.set("currentAccountId", json!(id));
        }
        known
    }

    pub fn add_account(&self) {
        let id = format!("acc_{}", chrono::Utc::now().timestamp_millis());
        let mut accounts = self.accounts();
        if let Some(list) = accounts.as_array_mut() {
            list.push(json!({ "id": id, "name": "New Account" }));
        }
        self.store.set("accounts", accounts);
        self.store.set("currentAccountId", json!(id));
    }
}

/// Switches every window of a browser profile must agree on, so they are fixed at startup.
pub fn browser_args(app: &AppHandle) -> String {
    static ARGS: OnceLock<String> = OnceLock::new();
    ARGS.get_or_init(|| {
        let mut args = String::from(
            "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
             --autoplay-policy=no-user-gesture-required \
             --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
        );
        if let Some(store) = app.try_state::<Arc<Store>>() {
            let (host, port) = (store.string("proxyHost"), store.string("proxyPort"));
            let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c));
            if store.bool("proxyEnabled") && plain(&host) && port.parse::<u16>().is_ok() {
                args.push_str(&format!(" --proxy-server={host}:{port}"));
            }
        }
        // development only: lets a script inspect the running interface
        if let Ok(port) = std::env::var("SC_DEVTOOLS_PORT") {
            if cfg!(debug_assertions) && port.parse::<u16>().is_ok() {
                args.push_str(&format!(" --remote-debugging-port={port}"));
            }
        }
        args
    })
    .clone()
}

/// The interface's own pages: the bundled app, or the dev server in a development build.
pub fn is_app_url(url: &url::Url) -> bool {
    url.scheme() == "tauri"
        || url.host_str() == Some("tauri.localhost")
        || (cfg!(dev) && url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(1420))
}

/// Settings, kept instrumentals and downloaded models live where the app always kept them. A
/// development build can be pointed at another folder with `SC_DATA_DIR`, so a test run leaves
/// the real settings, library and Discord status alone.
fn data_root() -> PathBuf {
    let dev = std::env::var_os("SC_DATA_DIR").filter(|_| cfg!(debug_assertions)).map(PathBuf::from);
    let root = dev.unwrap_or_else(|| dirs::config_dir().unwrap_or_else(std::env::temp_dir).join("SoundCloud Client"));
    let _ = std::fs::create_dir_all(&root);
    root
}

fn create_main_window(app: &AppHandle, core: &Arc<Core>) -> tauri::Result<()> {
    let dark = core.store.string("theme") != "light";
    let opener = app.clone();
    let on_load = core.clone();
    let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("SoundCloud Client")
        .inner_size(1400.0, 900.0)
        .min_inner_size(980.0, 640.0)
        .decorations(false)
        .shadow(true)
        .visible(false)
        .background_color(shell::background(dark))
        .additional_browser_args(&browser_args(app))
        // the interface never leaves its own page; links open in the browser
        .on_navigation(is_app_url)
        .on_new_window(move |url, _features| {
            if url.scheme() == "https" {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |win, payload| {
            if payload.event() == PageLoadEvent::Finished {
                shell::apply_zoom(&on_load);
                shell::set_resting(win.app_handle(), false);
                let _ = win.show();
            }
        })
        .build()?;

    let for_events = core.clone();
    win.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => shell::on_close_requested(&for_events, api),
        tauri::WindowEvent::Resized(_) => {
            let Some(win) = for_events.app.get_webview_window("main") else { return };
            let minimized = win.is_minimized().unwrap_or(false);
            if for_events.store.bool("minimizeToTray") && minimized {
                shell::ensure_tray(&for_events);
                let _ = win.hide();
            }
            shell::set_resting(&for_events.app, minimized || !win.is_visible().unwrap_or(true));
            ipc::emit(&for_events.app, "window:state", json!([{ "maximized": win.is_maximized().unwrap_or(false) }]));
        }
        _ => {}
    });
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let root = data_root();
    let store = Arc::new(Store::open(root.join("settings.json")));
    app.manage(store.clone());

    let dev = cfg!(debug_assertions) || std::env::args().any(|a| a == "--dev");
    let account = {
        let id = store.string("currentAccountId");
        if id.is_empty() || id == "default" { None } else { Some(id) }
    };
    // other accounts get their own browser profile, so their SoundCloud sessions never mix
    let profile = account.filter(|id| id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).map(|id| root.join("accounts").join(id));

    let for_bridge = handle.clone();
    let bridge = bridge::Bridge::new(handle.clone(), profile, move |event| {
        use bridge::Event::*;
        let app = for_bridge.clone();
        match event {
            Challenge => ipc::emit(&app, "sc:blocked", json!([])),
            Verified => ipc::emit(&app, "sc:verified", json!([])),
            HardBlock => ipc::emit(&app, "sc:hardblock", json!([])),
            Unauthorized => ipc::emit(&app, "session:changed", json!([{ "loggedIn": false, "expired": true }])),
            // fallback when the tag couldn't: the app's own challenge window
            Blocked => {
                ipc::emit(&app, "sc:blocked", json!([]));
                tauri::async_runtime::spawn(async move {
                    let core = app.state::<Arc<Core>>().inner().clone();
                    ipc::show_challenge(&core, false).await;
                });
            }
        }
    });

    let for_fx = handle.clone();
    let fx = fx::Fx::new(store.clone(), move |fx| {
        ipc::emit(&for_fx, "fx:state", json!([{ "state": fx.state(), "activePreset": fx.match_preset() }]));
        if let Some(core) = for_fx.try_state::<Arc<Core>>() {
            core.services.fx_changed(&core);
        }
    });

    let for_auth = handle.clone();
    let auth = auth::Auth::new(handle.clone(), bridge.clone(), move |logged_in| {
        ipc::emit(&for_auth, "session:changed", json!([{ "loggedIn": logged_in }]));
    });
    let for_library = handle.clone();
    let library = Arc::new(library::Library::open(root.join("local-files"), move || ipc::emit(&for_library, "local:changed", json!([]))));

    let core = Arc::new(Core {
        app: handle.clone(),
        services: services::Services::new(&handle, &store, &root),
        challenge: challenge::ChallengeWindow::new(handle.clone(), bridge.clone()),
        telemetry: telemetry::Telemetry::new(bridge.clone()),
        store,
        fx,
        bridge,
        auth,
        library,
        quitting: AtomicBool::new(false),
        challenge_dismissed: Mutex::new(None),
        dev,
    });
    app.manage(core.clone());
    core.services.start(&core);

    create_main_window(&handle, &core)?;
    shell::sync_tray(&core);

    // warm the bridge and client config while the interface boots
    let warm = core.clone();
    tauri::async_runtime::spawn(async move {
        let _ = warm.bridge.get_config(false).await;
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| shell::show_window(app)))
        .plugin(tauri_plugin_window_state::Builder::default().with_denylist(&["bridge", "signin", "challenge", "lastfm"]).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .register_asynchronous_uri_scheme_protocol("local", |ctx, request, responder| {
            let core = ctx.app_handle().state::<Arc<Core>>().inner().clone();
            // file reads stay off the UI thread
            std::thread::spawn(move || {
                let path = request.uri().path().trim_start_matches('/').to_owned();
                let file = match path.split_once('/') {
                    Some(("local", name)) => core.library.file_path(name),
                    Some(("local-temp", name)) => core.services.temp_file(name),
                    _ => None,
                };
                responder.respond(protocol::serve(file, &request));
            });
        })
        .invoke_handler(tauri::generate_handler![
            ipc::native_invoke,
            ipc::native_send,
            ipc::sep_start,
            ipc::bridge_reply,
            ipc::bridge_event
        ])
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
