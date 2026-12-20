//! Login happens on SoundCloud's own sign-in page (with its own bot checks and social
//! logins), in the same browser profile the bridge uses. As soon as the session cookie
//! appears the window closes and the bridge picks up the new identity.

use crate::bridge::Bridge;
use std::sync::Arc;
use std::time::Duration;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const SIGNIN_URL: &str = "https://soundcloud.com/signin";
const LABEL: &str = "signin";

pub struct Auth {
    app: AppHandle,
    bridge: Arc<Bridge>,
    on_changed: Box<dyn Fn(bool) + Send + Sync>,
}

impl Auth {
    pub fn new(app: AppHandle, bridge: Arc<Bridge>, on_changed: impl Fn(bool) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self { app, bridge, on_changed: Box::new(on_changed) })
    }

    pub async fn login(&self) -> Result<bool, String> {
        if let Some(open) = self.app.get_webview_window(LABEL) {
            let _ = open.set_focus();
            // the call that opened it reports the outcome; this one just waits for it to close
            while self.app.get_webview_window(LABEL).is_some() {
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            return Ok(self.bridge.is_logged_in().await);
        }
        let mut builder = WebviewWindowBuilder::new(&self.app, LABEL, WebviewUrl::External(SIGNIN_URL.parse().unwrap()))
            .title("Sign in to SoundCloud")
            .inner_size(500.0, 760.0)
            .additional_browser_args(&crate::browser_args(&self.app))
            // Google / Apple / Facebook sign-in open popups, which share this profile
            .on_new_window(|_url, _features| NewWindowResponse::Allow);
        if let Some(dir) = self.bridge.data_directory() {
            builder = builder.data_directory(dir);
        }
        if let Some(main) = self.app.get_webview_window("main") {
            builder = builder.parent(&main).map_err(|e| e.to_string())?;
        }
        let win = builder.build().map_err(|e| e.to_string())?;
        loop {
            tokio::time::sleep(Duration::from_millis(700)).await;
            if self.app.get_webview_window(LABEL).is_none() {
                return Ok(false);
            }
            if self.bridge.is_logged_in().await {
                // give the page a moment to finish its own post-login requests
                tokio::time::sleep(Duration::from_millis(1200)).await;
                self.bridge.reset().await;
                (self.on_changed)(true);
                let _ = win.close();
                return Ok(true);
            }
        }
    }

    pub async fn logout(&self) {
        self.bridge.clear_session().await;
        self.bridge.reset().await;
        (self.on_changed)(false);
    }
}
