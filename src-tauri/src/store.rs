//! Settings: one small JSON file, typed and range-checked on the way in.

use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::path::PathBuf;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Bool,
    Str,
    Num,
}

/// What the interface may read and write, and the type each value must have.
const SCHEMA: &[(&str, Kind)] = &[
    ("theme", Kind::Str),
    ("minimizeToTray", Kind::Bool),
    ("closeAction", Kind::Str),
    ("autoUpdaterEnabled", Kind::Bool),
    ("uiScale", Kind::Num),
    ("startPage", Kind::Str),
    ("rightPanel", Kind::Str),
    ("fxRemember", Kind::Bool),
    ("fxSpectrum", Kind::Bool),
    ("instrumentalAutoAdd", Kind::Bool),
    ("instrumentalModel", Kind::Str),
    ("glow", Kind::Bool),
    ("autoplay", Kind::Bool),
    ("volume", Kind::Num),
    ("audioQuality", Kind::Str),
    ("normalize", Kind::Str),
    ("trackParserEnabled", Kind::Bool),
    ("discordRichPresence", Kind::Bool),
    ("displayWhenIdling", Kind::Bool),
    ("displaySCSmallIcon", Kind::Bool),
    ("displayButtons", Kind::Bool),
    ("statusDisplayType", Kind::Num),
    ("discordClientId", Kind::Str),
    ("discordShowEffects", Kind::Bool),
    ("lastFmEnabled", Kind::Bool),
    ("lastFmApiKey", Kind::Str),
    ("lastFmSecret", Kind::Str),
    ("webhookEnabled", Kind::Bool),
    ("webhookUrl", Kind::Str),
    ("webhookTriggerPercentage", Kind::Num),
    ("proxyEnabled", Kind::Bool),
    ("proxyHost", Kind::Str),
    ("proxyPort", Kind::Str),
    ("proxyUser", Kind::Str),
    ("proxyPassword", Kind::Str),
];

const ENUMS: &[(&str, &[&str])] = &[
    ("theme", &["dark", "light"]),
    ("closeAction", &["ask", "tray", "quit"]),
    ("rightPanel", &["none", "queue", "effects"]),
    ("audioQuality", &["high", "low"]),
    ("normalize", &["off", "quiet", "normal", "loud"]),
    ("startPage", &["home", "feed", "library", "likes", "history"]),
    ("instrumentalModel", &["best", "fast"]),
];

fn defaults() -> Map<String, Value> {
    let v = json!({
        "proxyEnabled": false,
        "proxyHost": "",
        "proxyPort": "",
        "proxyData": { "user": "", "password": "" },
        "lastFmEnabled": false,
        "lastFmApiKey": "",
        "lastFmSecret": "",
        "lastFmSessionKey": "",
        "webhookEnabled": false,
        "webhookUrl": "",
        "webhookTriggerPercentage": 50,
        "displayWhenIdling": false,
        "displaySCSmallIcon": false,
        "discordRichPresence": true,
        "discordClientId": "",
        "discordShowEffects": true,
        "displayButtons": false,
        "statusDisplayType": 1,
        "theme": "dark",
        "minimizeToTray": false,
        "closeAction": "ask",
        "trackParserEnabled": true,
        "autoUpdaterEnabled": true,
        "uiScale": 1,
        "rightPanel": "none",
        "fxRemember": true,
        "fxSpectrum": true,
        "instrumentalAutoAdd": false,
        "instrumentalModel": "best",
        "glow": true,
        "autoplay": true,
        "volume": 0.8,
        "audioQuality": "high",
        "normalize": "loud",
        "startPage": "home"
    });
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

pub struct Store {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
    /// one save at a time: they share the temp file
    saving: Mutex<()>,
}

impl Store {
    pub fn open(path: PathBuf) -> Self {
        let mut data = defaults();
        if let Ok(raw) = std::fs::read(&path) {
            if let Ok(Value::Object(saved)) = serde_json::from_slice::<Value>(&raw) {
                data.extend(saved);
            }
        }
        Self { path, data: Mutex::new(data), saving: Mutex::new(()) }
    }

    pub fn get(&self, key: &str) -> Value {
        self.data.lock().get(key).cloned().unwrap_or(Value::Null)
    }

    pub fn bool(&self, key: &str) -> bool {
        self.data.lock().get(key).and_then(Value::as_bool).unwrap_or(false)
    }

    pub fn string(&self, key: &str) -> String {
        self.data.lock().get(key).and_then(Value::as_str).unwrap_or("").to_owned()
    }

    pub fn number(&self, key: &str, fallback: f64) -> f64 {
        self.data.lock().get(key).and_then(Value::as_f64).unwrap_or(fallback)
    }

    /// Stores a value and writes the file.
    pub fn set(&self, key: &str, value: Value) {
        {
            let mut data = self.data.lock();
            if data.get(key) == Some(&value) {
                return;
            }
            data.insert(key.to_owned(), value);
        }
        self.save();
    }

    /// Puts a key back to its default value, or removes it when it has none.
    pub fn reset(&self, key: &str) {
        match defaults().remove(key) {
            Some(default) => self.set(key, default),
            None => {
                let removed = self.data.lock().remove(key).is_some();
                if removed {
                    self.save();
                }
            }
        }
    }

    /// Writes the file: temp file + rename, so a crash can't truncate it. Settings change on
    /// several threads; whoever saves last writes the latest state.
    fn save(&self) {
        let _saving = self.saving.lock();
        let bytes = serde_json::to_vec_pretty(&*self.data.lock()).unwrap_or_default();
        let tmp = self.path.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &self.path);
        }
    }

    /// Everything the interface is allowed to see.
    pub fn all_for_ui(&self) -> Value {
        let data = self.data.lock();
        let mut out = Map::new();
        for (key, _) in SCHEMA {
            out.insert((*key).to_owned(), data.get(*key).cloned().unwrap_or(Value::Null));
        }
        let proxy = data.get("proxyData");
        let field = |name: &str| proxy.and_then(|p| p.get(name)).and_then(Value::as_str).unwrap_or("").to_owned();
        out.insert("proxyUser".into(), Value::String(field("user")));
        out.insert("proxyPassword".into(), Value::String(field("password")));
        let connected = data.get("lastFmSessionKey").and_then(Value::as_str).is_some_and(|s| !s.is_empty());
        out.insert("lastFmConnected".into(), Value::Bool(connected));
        Value::Object(out)
    }

    /// Validates and stores a setting coming from the interface. Returns false when refused.
    pub fn set_from_ui(&self, key: &str, value: &Value) -> bool {
        let Some((_, kind)) = SCHEMA.iter().find(|(k, _)| *k == key) else { return false };
        let ok = match kind {
            Kind::Bool => value.is_boolean(),
            Kind::Str => value.as_str().is_some_and(|s| s.len() <= 2048),
            Kind::Num => value.as_f64().is_some_and(f64::is_finite),
        };
        if !ok {
            return false;
        }
        if let Some((_, allowed)) = ENUMS.iter().find(|(k, _)| *k == key) {
            if !value.as_str().is_some_and(|s| allowed.contains(&s)) {
                return false;
            }
        }
        if key == "proxyUser" || key == "proxyPassword" {
            let mut proxy = match self.get("proxyData") {
                Value::Object(m) => m,
                _ => Map::new(),
            };
            proxy.insert(if key == "proxyUser" { "user" } else { "password" }.into(), value.clone());
            self.set("proxyData", Value::Object(proxy));
        } else {
            self.set(key, value.clone());
        }
        true
    }
}

/// Discord, Last.fm and the webhook keep their settings here too.
impl sc_integrations::Settings for Store {
    fn get(&self, key: &str) -> Value {
        Store::get(self, key)
    }

    /// `Null` deletes the key: it goes back to its default, as it would after a restart.
    fn set(&self, key: &str, value: Value) {
        if value.is_null() {
            self.reset(key);
        } else {
            Store::set(self, key, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> Store {
        let path = std::env::temp_dir().join(format!("sc-store-{}.json", uuid::Uuid::new_v4()));
        Store::open(path)
    }

    #[test]
    fn refuses_unknown_keys_wrong_types_and_bad_enums() {
        let s = temp();
        assert!(!s.set_from_ui("lastFmSessionKey", &json!("x")));
        assert!(!s.set_from_ui("volume", &json!("loud")));
        assert!(!s.set_from_ui("theme", &json!("purple")));
        assert!(s.set_from_ui("theme", &json!("light")));
        assert_eq!(s.string("theme"), "light");
    }

    #[test]
    fn keeps_values_across_reopen_and_hides_secrets_from_the_ui() {
        let s = temp();
        s.set("lastFmSessionKey", json!("secret"));
        assert!(s.set_from_ui("proxyUser", &json!("me")));
        let again = Store::open(s.path.clone());
        let ui = again.all_for_ui();
        assert_eq!(ui["proxyUser"], "me");
        assert_eq!(ui["lastFmConnected"], true);
        assert!(ui.get("lastFmSessionKey").is_none());
        assert_eq!(ui["normalize"], "loud");
        let _ = std::fs::remove_file(&s.path);
    }

    #[test]
    fn serves_as_the_integrations_settings() {
        use sc_integrations::Settings;
        let s = temp();
        let settings: &dyn Settings = &s;
        assert_eq!(settings.get("webhookTriggerPercentage"), json!(50));
        assert_eq!(settings.get("noSuchKey"), Value::Null);
        settings.set("lastFmSessionKey", json!("key"));
        assert_eq!(s.string("lastFmSessionKey"), "key");
        // deleting puts the default back, or removes a key that has none
        settings.set("lastFmSessionKey", Value::Null);
        assert_eq!(settings.get("lastFmSessionKey"), json!(""));
        settings.set("custom", json!(1));
        settings.set("custom", Value::Null);
        assert_eq!(settings.get("custom"), Value::Null);
        let again = Store::open(s.path.clone());
        assert_eq!(again.get("lastFmSessionKey"), json!(""));
        assert_eq!(again.get("custom"), Value::Null);
        let _ = std::fs::remove_file(&s.path);
    }

    #[test]
    fn saves_from_several_threads_keep_every_value() {
        let s = std::sync::Arc::new(temp());
        let writers: Vec<_> = (0..8)
            .map(|i| {
                let s = s.clone();
                std::thread::spawn(move || (0..20).for_each(|n| s.set(&format!("key{i}"), json!(n))))
            })
            .collect();
        writers.into_iter().for_each(|w| w.join().unwrap());
        let again = Store::open(s.path.clone());
        for i in 0..8 {
            assert_eq!(again.get(&format!("key{i}")), json!(19));
        }
        let _ = std::fs::remove_file(&s.path);
    }
}
