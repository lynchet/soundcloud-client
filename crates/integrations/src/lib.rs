//! Discord Rich Presence, Last.fm scrobbling and webhook posts for the SoundCloud client.
//!
//! A port of the Electron app's `presenceService`, `lastFmService` and `webhookService`
//! (plus the track parser and the track validation they share). Nothing here knows about
//! windows or Tauri: settings come in through [`Settings`], status goes out through
//! callbacks.
//!
//! Timers, pipe I/O and HTTP all run on a small runtime owned by this crate, so every
//! method may be called from any thread, inside or outside another tokio runtime.

mod ipc;
mod js;
mod lastfm;
mod presence;
mod track_parser;
mod validation;
mod webhook;

use std::future::Future;
use std::sync::OnceLock;

pub use lastfm::{generate_api_signature, LastFm, LASTFM_AUTH_CALLBACK};
pub use presence::{
    build_activity, format_time_ms, parse_time_to_ms, Activity, ActivityButton, ActivityOptions,
    ActivitySnapshot, Presence, DEFAULT_DISCORD_CLIENT_ID,
};
pub use track_parser::{normalize_track_info, parse_soundcloud_title, NormalizedTrackInfo, ParsedTrackInfo};
pub use validation::{
    clean_track_string, clean_track_url, validate_track_info, validate_track_update_payload, TrackInfo,
    TrackUpdateMessage, TRACK_UPDATE_REASONS,
};
pub use webhook::{Webhook, WebhookInput, WebhookTrackData};

/// The app's settings store. Keys and value types are the ones the Electron app used.
pub trait Settings: Send + Sync + 'static {
    /// The stored value, or `Value::Null` when the key is unset.
    fn get(&self, key: &str) -> serde_json::Value;
    /// Stores a value. `Value::Null` means "delete the key".
    fn set(&self, key: &str, value: serde_json::Value);
}

/// The runtime every background task of this crate runs on.
fn runtime() -> &'static tokio::runtime::Runtime {
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("sc-integrations")
            .enable_all()
            .build()
            .expect("sc-integrations: could not start the background runtime")
    })
}

fn spawn<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    runtime().spawn(future)
}

/// One HTTP client for Last.fm and webhooks. `None` when TLS could not be set up.
fn http() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .user_agent(concat!("sc-integrations/", env!("CARGO_PKG_VERSION")))
                .timeout(std::time::Duration::from_secs(30))
                .build()
                .map_err(|e| log::error!("HTTP client could not be created: {e}"))
                .ok()
        })
        .as_ref()
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::Settings;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct MemorySettings(Mutex<HashMap<String, Value>>);

    impl MemorySettings {
        pub fn with(pairs: &[(&str, Value)]) -> std::sync::Arc<Self> {
            let s = Self::default();
            for (k, v) in pairs {
                s.set(k, v.clone());
            }
            std::sync::Arc::new(s)
        }
    }

    impl Settings for MemorySettings {
        fn get(&self, key: &str) -> Value {
            self.0.lock().unwrap().get(key).cloned().unwrap_or(Value::Null)
        }
        fn set(&self, key: &str, value: Value) {
            let mut map = self.0.lock().unwrap();
            if value.is_null() {
                map.remove(key);
            } else {
                map.insert(key.to_owned(), value);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::MemorySettings;
    use super::*;

    fn assert_send<T: Send>(_: T) {}

    /// The services are shared across threads and their futures awaited from async
    /// commands, which need them to be `Send`.
    #[test]
    fn services_and_their_futures_cross_threads() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Presence>();
        assert_send_sync::<LastFm>();
        assert_send_sync::<Webhook>();

        let settings = MemorySettings::with(&[]);
        let presence = Presence::new(settings.clone(), |_| {});
        assert_send(presence.refresh_connection());
        assert_send(presence.reconnect());
        assert_send(presence.destroy());
        let lastfm = LastFm::new(settings.clone(), |_| {});
        assert_send(lastfm.authenticate());
        assert_send(lastfm.authenticate_in_browser());
        assert_send(lastfm.update_track_info("t", "a", "1:00", "0:00", true));
        let webhook = Webhook::new(settings);
        assert_send(webhook.update_track_info(WebhookInput::default(), true));
    }
}

/// A one-request-per-connection HTTP server for tests.
#[cfg(test)]
pub(crate) mod test_http {
    use std::collections::HashMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    #[derive(Debug)]
    pub struct Request {
        pub method: String,
        /// path and query
        pub target: String,
        /// names in lower case
        pub headers: HashMap<String, String>,
        pub body: String,
    }

    pub struct Server {
        pub url: String,
        pub requests: mpsc::UnboundedReceiver<Request>,
    }

    impl Server {
        pub async fn next(&mut self) -> Request {
            tokio::time::timeout(std::time::Duration::from_secs(15), self.requests.recv())
                .await
                .expect("a request within 15s")
                .expect("server alive")
        }
    }

    /// Serves every request with `200` and the JSON body `respond` returns for it.
    pub async fn serve(respond: impl Fn(&Request) -> String + Send + 'static) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (seen, requests) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let mut raw = Vec::new();
                let request = loop {
                    let mut chunk = [0u8; 4096];
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break None;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
                    let head = String::from_utf8_lossy(&raw[..end]).into_owned();
                    let mut lines = head.split("\r\n");
                    let mut first = lines.next().unwrap_or("").split(' ');
                    let method = first.next().unwrap_or("").to_owned();
                    let target = first.next().unwrap_or("").to_owned();
                    let headers: HashMap<String, String> = lines
                        .filter_map(|line| line.split_once(':'))
                        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
                        .collect();
                    let length = headers.get("content-length").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
                    if raw.len() < end + 4 + length {
                        continue;
                    }
                    let body = String::from_utf8_lossy(&raw[end + 4..end + 4 + length]).into_owned();
                    break Some(Request { method, target, headers, body });
                };
                let Some(request) = request else { continue };
                let body = respond(&request);
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
                let _ = seen.send(request);
            }
        });
        Server { url, requests }
    }
}
