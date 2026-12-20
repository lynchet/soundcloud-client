//! Shows SoundCloud's bot check so it can be solved, and resolves once the protection
//! cookie has been renewed.
//!
//! With a challenge URL (from a blocked API response), the challenge is framed inside a
//! soundcloud.com page, the same way the website's own tag shows it. Without one, the real
//! homepage is shown, which serves the full-page challenge whenever the site itself is blocked.

use crate::bridge::{center_over_main, Bridge, BRIDGE_URL, HOME_URL};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "challenge";

pub struct ChallengeWindow {
    app: AppHandle,
    bridge: Arc<Bridge>,
}

impl ChallengeWindow {
    pub fn new(app: AppHandle, bridge: Arc<Bridge>) -> Arc<Self> {
        Arc::new(Self { app, bridge })
    }

    pub fn is_open(&self) -> bool {
        self.app.get_webview_window(LABEL).is_some()
    }

    /// Resolves true once the check was passed, false if the window was closed unsolved.
    pub async fn open(&self, challenge_url: Option<String>) -> bool {
        if let Some(win) = self.app.get_webview_window(LABEL) {
            let _ = win.show();
            let _ = win.set_focus();
            while self.is_open() {
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            return false;
        }
        let before = self.bridge.get_cookie("datadome").await;
        let start = if challenge_url.is_some() { BRIDGE_URL } else { HOME_URL };
        let injected = Arc::new(AtomicBool::new(false));
        let script = challenge_url.as_deref().map(host_script);
        let mut builder = WebviewWindowBuilder::new(&self.app, LABEL, WebviewUrl::External(start.parse().unwrap()))
            .title("Quick check")
            .inner_size(460.0, 640.0)
            .min_inner_size(360.0, 480.0)
            .additional_browser_args(&crate::browser_args(&self.app))
            // the challenge has nothing to open elsewhere; keep it in this window
            .on_new_window(|_url, _features| NewWindowResponse::Deny)
            .on_page_load(move |win, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                if let Some(script) = &script {
                    if !injected.swap(true, Ordering::SeqCst) {
                        let _ = win.eval(script.clone());
                    }
                }
            });
        if let Some(dir) = self.bridge.data_directory() {
            builder = builder.data_directory(dir);
        }
        if let Some(main) = self.app.get_webview_window("main") {
            builder = match builder.parent(&main) {
                Ok(b) => b,
                Err(_) => return false,
            };
        }
        let Ok(win) = builder.build() else { return false };
        center_over_main(&self.app, &win);
        loop {
            tokio::time::sleep(Duration::from_millis(600)).await;
            if !self.is_open() {
                return false;
            }
            let now = self.bridge.get_cookie("datadome").await;
            if now.is_some() && now != before {
                // leave the "verified" tick on screen for a moment
                tokio::time::sleep(Duration::from_millis(900)).await;
                let _ = win.close();
                return true;
            }
        }
    }
}

/// Replaces the plain-text host page with a full-window frame around the challenge, framed
/// and answered the way the website's own tag does it: the frame posts a JSON string, and
/// on {"eventType": "passed", "cookie": "datadome=..."} the cookie is stored.
fn host_script(challenge_url: &str) -> String {
    format!(
        r#"(() => {{
        const url = {url};
        document.title = 'Quick check';
        document.documentElement.innerHTML = '<head><meta name="viewport" content="width=device-width"><style>' +
            'html,body{{margin:0;height:100%;background:#0c0c0e;color:#c9c9d1;font:13px system-ui,sans-serif}}' +
            'iframe{{display:block;border:0;width:100%;height:100%}}' +
            '.done{{position:fixed;inset:0;display:none;place-items:center;background:#0c0c0e;font-size:15px;color:#fff}}' +
            '</style></head><body><div class="done">Verified. You can go back to the app.</div></body>';
        const frame = document.createElement('iframe');
        frame.title = 'Verification system';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
        frame.setAttribute('allow', 'accelerometer; gyroscope; magnetometer');
        frame.src = url + (url.includes('&dm=') ? '' : '&dm=ju');
        document.body.prepend(frame);
        const host = /(^|\.)captcha-delivery\.com$/;
        window.addEventListener('message', (e) => {{
            let origin;
            try {{ origin = new URL(e.origin).hostname; }} catch {{ return; }}
            if (!host.test(origin)) return;
            let data = e.data;
            if (typeof data === 'string') {{ try {{ data = JSON.parse(data); }} catch {{ return; }} }}
            if (!data || data.eventType !== 'passed') return;
            if (typeof data.cookie === 'string' && data.cookie.startsWith('datadome=')) document.cookie = data.cookie;
            frame.remove();
            document.querySelector('.done').style.display = 'grid';
        }});
    }})()"#,
        url = Value::String(challenge_url.to_owned())
    )
}
