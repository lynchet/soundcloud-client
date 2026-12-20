//! Owns the audio-effects state. The audio itself runs in the page; every change funnels
//! through here, gets range-checked and is saved shortly after the last change.

use crate::store::Store;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// The usual range for a music equalizer; past it a boost only feeds the limiter.
const GAIN: (f64, f64) = (-12.0, 12.0);
const Q: (f64, f64) = (0.3, 8.0);

/// Every numeric field with its allowed range.
const RANGES: &[(&str, (f64, f64))] = &[
    ("speed", (0.5, 1.5)),
    ("pitch", (-12.0, 12.0)),
    ("reverbMix", (0.0, 1.0)),
    ("reverbDecay", (0.4, 8.0)),
    ("reverbPreDelay", (0.0, 120.0)),
    ("reverbTone", (0.0, 1.0)),
    ("bass", GAIN),
    ("bassFreq", (30.0, 250.0)),
    ("low", GAIN),
    ("lowFreq", (30.0, 800.0)),
    ("lowQ", Q),
    ("mid", GAIN),
    ("midFreq", (300.0, 5000.0)),
    ("midQ", Q),
    ("high", GAIN),
    ("highFreq", (1500.0, 14000.0)),
    ("highQ", Q),
    ("treble", GAIN),
    ("trebleFreq", (3000.0, 16000.0)),
    ("outputGain", (-12.0, 12.0)),
];

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

pub fn defaults() -> Map<String, Value> {
    obj(json!({
        "enabled": true, "speed": 1, "pitchFollowsSpeed": true, "pitch": 0,
        "reverbMix": 0, "reverbDecay": 2.8, "reverbPreDelay": 20, "reverbTone": 0.45,
        "bass": 0, "bassFreq": 90, "low": 0, "lowFreq": 250, "lowQ": 0.9,
        "mid": 0, "midFreq": 1000, "midQ": 0.8, "high": 0, "highFreq": 4000, "highQ": 0.9,
        "treble": 0, "trebleFreq": 9000, "outputGain": 0
    }))
}

/// Every preset starts from here, so band positions reset along with the gains.
fn flat() -> Map<String, Value> {
    let mut m = defaults();
    m.remove("enabled");
    m
}

fn preset(id: &str, name: &str, values: Value) -> (String, String, Map<String, Value>) {
    let mut merged = flat();
    merged.extend(obj(values));
    (id.to_owned(), name.to_owned(), merged)
}

pub fn presets() -> Vec<(String, String, Map<String, Value>)> {
    vec![
        preset("flat", "Flat", json!({})),
        preset(
            "slowed-reverb",
            "Slowed + Reverb",
            json!({ "speed": 0.82, "reverbMix": 0.38, "reverbDecay": 3.6, "reverbPreDelay": 28, "reverbTone": 0.35, "bass": 3, "treble": -2, "outputGain": -1 }),
        ),
        preset("nightcore", "Nightcore", json!({ "speed": 1.25, "treble": 2, "bass": 1 })),
        preset(
            "bass-boost",
            "Bass Boost",
            json!({ "bass": 12, "bassFreq": 85, "low": 4, "lowFreq": 55, "lowQ": 1.2, "mid": -2, "midFreq": 900 }),
        ),
        preset("vocal", "Vocal", json!({ "bass": -3, "low": -1.5, "mid": 3.5, "midFreq": 1800, "high": 2, "highFreq": 4500 })),
        preset(
            "lofi",
            "Lo-fi",
            json!({ "speed": 0.94, "reverbMix": 0.18, "reverbDecay": 1.6, "reverbTone": 0.2, "bass": 2, "treble": -9, "high": -4, "highFreq": 3500 }),
        ),
        preset("pitched-down", "Pitched Down", json!({ "pitch": -4, "bass": 3, "reverbMix": 0.15, "reverbDecay": 2.2 })),
        preset(
            "hall",
            "Concert Hall",
            json!({ "reverbMix": 0.32, "reverbDecay": 5.5, "reverbPreDelay": 45, "reverbTone": 0.55 }),
        ),
    ]
}

/// Keeps only known fields with the right type, clamped to range; anything else falls back to `base`.
pub fn sanitize(input: &Value, base: &Map<String, Value>) -> Map<String, Value> {
    let mut out = base.clone();
    let Some(src) = input.as_object() else { return out };
    for key in ["enabled", "pitchFollowsSpeed"] {
        if let Some(Value::Bool(b)) = src.get(key) {
            out.insert(key.into(), Value::Bool(*b));
        }
    }
    for (key, (min, max)) in RANGES {
        let Some(n) = src.get(*key).and_then(Value::as_f64) else { continue };
        if n.is_finite() {
            out.insert((*key).into(), json!(n.clamp(*min, *max)));
        }
    }
    out
}

fn num(m: &Map<String, Value>, key: &str) -> f64 {
    m.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

pub struct Fx {
    store: Arc<Store>,
    state: Mutex<Map<String, Value>>,
    generation: AtomicU64,
    on_change: Box<dyn Fn(&Fx) + Send + Sync>,
}

impl Fx {
    pub fn new(store: Arc<Store>, on_change: impl Fn(&Fx) + Send + Sync + 'static) -> Arc<Self> {
        let state = if store.get("fxRemember").as_bool().unwrap_or(true) {
            sanitize(&store.get("fx"), &defaults())
        } else {
            defaults()
        };
        Arc::new(Self { store, state: Mutex::new(state), generation: AtomicU64::new(0), on_change: Box::new(on_change) })
    }

    pub fn state(&self) -> Value {
        Value::Object(self.state.lock().clone())
    }

    pub fn preset_list(&self) -> Value {
        Value::Array(presets().into_iter().map(|(id, name, _)| json!({ "id": id, "name": name })).collect())
    }

    pub fn update(self: &Arc<Self>, patch: &Value) -> Value {
        {
            let mut state = self.state.lock();
            let mut merged = state.clone();
            if let Some(p) = patch.as_object() {
                merged.extend(p.clone());
            }
            *state = sanitize(&Value::Object(merged), &state);
        }
        self.commit();
        self.state()
    }

    pub fn apply_preset(self: &Arc<Self>, id: &str) -> Value {
        let Some((_, _, values)) = presets().into_iter().find(|(pid, _, _)| pid == id) else { return self.state() };
        {
            let mut state = self.state.lock();
            let mut merged = state.clone();
            merged.extend(values);
            merged.insert("enabled".into(), Value::Bool(true));
            *state = sanitize(&Value::Object(merged), &state);
        }
        self.commit();
        self.state()
    }

    pub fn reset(self: &Arc<Self>) -> Value {
        *self.state.lock() = defaults();
        self.commit();
        self.state()
    }

    /// Which preset (if any) the current values match.
    pub fn match_preset(&self) -> Option<String> {
        let state = self.state.lock();
        for (id, _, values) in presets() {
            let mut merged = state.clone();
            merged.extend(values.clone());
            let merged = sanitize(&Value::Object(merged), &state);
            let same = values.keys().all(|k| match (merged.get(k), state.get(k)) {
                (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
                _ => (num(&merged, k) - num(&state, k)).abs() < 1e-6,
            });
            if same {
                return Some(id);
            }
        }
        None
    }

    /// Effective playback rate, used to stretch Discord timestamps.
    pub fn effective_rate(&self) -> f64 {
        let state = self.state.lock();
        if state.get("enabled").and_then(Value::as_bool).unwrap_or(true) {
            num(&state, "speed")
        } else {
            1.0
        }
    }

    /// Third line of the Discord card: what the effects are doing, or nothing.
    pub fn label(&self) -> Option<String> {
        if !self.store.get("discordShowEffects").as_bool().unwrap_or(true) {
            return None;
        }
        let s = self.state.lock().clone();
        if !s.get("enabled").and_then(Value::as_bool).unwrap_or(true) {
            return None;
        }
        let preset_name = self
            .match_preset()
            .filter(|id| id != "flat")
            .and_then(|id| presets().into_iter().find(|(pid, _, _)| *pid == id).map(|(_, name, _)| name));
        let speed = num(&s, "speed");
        let speed = ((speed - 1.0).abs() > 0.001).then(|| format!("{speed:.2}×"));
        let pitch = num(&s, "pitch");
        let pitch = (pitch.abs() >= 0.01).then(|| {
            let a = pitch.abs();
            let digits = if a.fract().abs() > 1e-9 { 1 } else { 0 };
            format!("{}{:.*} st", if pitch > 0.0 { "+" } else { "−" }, digits, a)
        });
        if let Some(name) = preset_name {
            return Some([Some(name), speed].into_iter().flatten().collect::<Vec<_>>().join(" · "));
        }
        let mut parts: Vec<String> = [speed, pitch].into_iter().flatten().collect();
        if num(&s, "reverbMix") >= 0.005 {
            parts.push("reverb".into());
        } else if ["bass", "treble", "low", "mid", "high"].iter().any(|k| num(&s, k).abs() >= 0.05) {
            parts.push("custom EQ".into());
        }
        let label = parts.join(" · ");
        let mut chars = label.chars();
        chars.next().map(|first| first.to_uppercase().collect::<String>() + chars.as_str())
    }

    /// Writes the state now (on quit).
    pub fn flush(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.store.set("fx", self.state());
    }

    fn commit(self: &Arc<Self>) {
        (self.on_change)(self);
        // save once the slider has rested for a moment, not on every tick of a drag
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            if me.generation.load(Ordering::SeqCst) == generation {
                me.store.set("fx", me.state());
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_out_of_range_values() {
        let s = sanitize(&json!({ "speed": 9, "bass": -99, "reverbMix": 2, "midFreq": 1, "pitch": 40, "lowQ": 0 }), &defaults());
        assert_eq!(num(&s, "speed"), 1.5);
        assert_eq!(num(&s, "bass"), -12.0);
        assert_eq!(num(&s, "reverbMix"), 1.0);
        assert_eq!(num(&s, "midFreq"), 300.0);
        assert_eq!(num(&s, "pitch"), 12.0);
        assert_eq!(num(&s, "lowQ"), 0.3);
    }

    #[test]
    fn ignores_garbage_and_keeps_the_base() {
        let mut base = defaults();
        base.insert("speed".into(), json!(0.8));
        let s = sanitize(&json!({ "speed": "fast", "treble": null, "enabled": "yes" }), &base);
        assert_eq!(num(&s, "speed"), 0.8);
        assert_eq!(num(&s, "treble"), 0.0);
        assert_eq!(s["enabled"], true);
    }

    #[test]
    fn presets_survive_sanitizing_unchanged() {
        for (_, _, values) in presets() {
            let mut merged = defaults();
            merged.extend(values);
            let clean = sanitize(&Value::Object(merged.clone()), &defaults());
            for (k, v) in &merged {
                match v {
                    Value::Bool(b) => assert_eq!(clean[k], *b),
                    _ => assert!((num(&clean, k) - v.as_f64().unwrap()).abs() < 1e-9, "{k}"),
                }
            }
        }
    }
}
