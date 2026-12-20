//! Instrumentals the user chose to keep: WAV files plus a small JSON index.

use parking_lot::Mutex;
use rand::RngCore;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub struct Library {
    pub dir: PathBuf,
    index: PathBuf,
    items: Mutex<Vec<Map<String, Value>>>,
    on_changed: Box<dyn Fn() + Send + Sync>,
}

/// `<16 hex>.wav`, the only names the library ever writes or serves.
pub fn is_library_file(name: &str) -> bool {
    name.len() == 20 && name.ends_with(".wav") && name[..16].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn file_of(item: &Map<String, Value>) -> &str {
    item.get("file").and_then(Value::as_str).unwrap_or("")
}

impl Library {
    pub fn open(dir: PathBuf, on_changed: impl Fn() + Send + Sync + 'static) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let index = dir.join("library.json");
        let items = std::fs::read(&index)
            .ok()
            .and_then(|raw| serde_json::from_slice::<Vec<Map<String, Value>>>(&raw).ok())
            .map(|list| list.into_iter().filter(|i| is_library_file(file_of(i))).collect())
            .unwrap_or_default();
        Self { dir, index, items: Mutex::new(items), on_changed: Box::new(on_changed) }
    }

    fn find(&self, id: &str) -> Option<Map<String, Value>> {
        self.items.lock().iter().find(|i| i.get("id").and_then(Value::as_str) == Some(id)).cloned()
    }

    pub fn list(&self) -> Value {
        let changed;
        let mut sorted = {
            let mut items = self.items.lock();
            let before = items.len();
            // files deleted outside the app drop out of the list
            items.retain(|i| self.dir.join(file_of(i)).exists());
            changed = items.len() != before;
            items.clone()
        };
        if changed {
            self.save();
        }
        let created = |i: &Map<String, Value>| i.get("createdAt").and_then(Value::as_str).unwrap_or("").to_owned();
        sorted.sort_by_key(|i| std::cmp::Reverse(created(i)));
        Value::Array(sorted.into_iter().map(Value::Object).collect())
    }

    /// Moves a finished instrumental into the library and returns its entry.
    pub fn add(&self, source: &Path, meta: Map<String, Value>, duration_ms: f64, peaks: Value) -> Result<Value, String> {
        let mut raw = [0u8; 8];
        rand::thread_rng().fill_bytes(&mut raw);
        let id: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let file = format!("{id}.wav");
        let dest = self.dir.join(&file);
        if std::fs::rename(source, &dest).is_err() {
            std::fs::copy(source, &dest).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_file(source);
        }
        let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        let mut item = meta;
        {
            let mut items = self.items.lock();
            // negative, so it can never collide with a SoundCloud track id in the player
            let mut numeric = -chrono::Utc::now().timestamp_millis();
            while items.iter().any(|i| i.get("numericId").and_then(Value::as_i64) == Some(numeric)) {
                numeric -= 1;
            }
            item.insert("id".into(), json!(id));
            item.insert("numericId".into(), json!(numeric));
            item.insert("file".into(), json!(file));
            item.insert("kind".into(), json!("instrumental"));
            item.insert("durationMs".into(), json!(duration_ms));
            item.insert("peaks".into(), peaks);
            item.insert("sizeBytes".into(), json!(size));
            item.insert("createdAt".into(), json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
            items.push(item.clone());
        }
        self.save();
        Ok(Value::Object(item))
    }

    pub fn remove(&self, id: &str) {
        let Some(item) = self.find(id) else { return };
        let _ = std::fs::remove_file(self.dir.join(file_of(&item)));
        self.items.lock().retain(|i| i.get("id") != item.get("id"));
        self.save();
    }

    pub fn path_of(&self, id: &str) -> Option<PathBuf> {
        self.find(id).map(|item| self.dir.join(file_of(&item)))
    }

    /// A file name for "Save a copy": characters Windows won't allow are dropped.
    pub fn export_name(&self, id: &str) -> Option<String> {
        let item = self.find(id)?;
        let field = |k: &str| item.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
        let artist = field("artist");
        let full = format!("{}{} (Instrumental)", if artist.is_empty() { String::new() } else { format!("{artist} - ") }, field("title"));
        let base: String = full.chars().filter(|c| (*c as u32) >= 32 && !"<>:\"/\\|?*".contains(*c)).collect();
        let base: String = base.trim().chars().take(180).collect();
        Some(format!("{}.wav", if base.is_empty() { "Instrumental" } else { &base }))
    }

    pub fn file_path(&self, name: &str) -> Option<PathBuf> {
        is_library_file(name).then(|| self.dir.join(name))
    }

    fn save(&self) {
        let bytes = serde_json::to_vec(&*self.items.lock()).unwrap_or_default();
        let tmp = self.index.with_extension("json.tmp");
        if std::fs::write(&tmp, bytes).is_ok() {
            let _ = std::fs::rename(&tmp, &self.index);
        }
        (self.on_changed)();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_serves_its_own_file_names() {
        assert!(is_library_file("0123456789abcdef.wav"));
        assert!(!is_library_file("../0123456789abcdef.wav"));
        assert!(!is_library_file("0123456789ABCDEF.wav"));
        assert!(!is_library_file("0123456789abcdef.mp3"));
    }

    #[test]
    fn adds_lists_and_removes() {
        let dir = std::env::temp_dir().join(format!("sc-lib-{}", uuid::Uuid::new_v4()));
        let lib = Library::open(dir.clone(), || {});
        let src = dir.join("job.wav");
        std::fs::write(&src, b"RIFF").unwrap();
        let mut meta = Map::new();
        meta.insert("title".into(), json!("So?ng: <1>"));
        meta.insert("artist".into(), json!("A/B"));
        let item = lib.add(&src, meta, 1000.0, json!([0.1, 0.2])).unwrap();
        let id = item["id"].as_str().unwrap().to_owned();
        assert!(item["numericId"].as_i64().unwrap() < 0);
        assert_eq!(lib.list().as_array().unwrap().len(), 1);
        assert_eq!(lib.export_name(&id).unwrap(), "AB - Song 1 (Instrumental).wav");
        // survives a reopen
        assert_eq!(Library::open(dir.clone(), || {}).list().as_array().unwrap().len(), 1);
        lib.remove(&id);
        assert_eq!(lib.list().as_array().unwrap().len(), 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
