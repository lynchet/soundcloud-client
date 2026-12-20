//! What a job knows about the track it was made from.

use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobMeta {
    pub title: String,
    pub artist: String,
    pub artwork_url: Option<String>,
    /// SoundCloud ids are whole numbers; any finite JSON number is kept as it was sent.
    #[serde(serialize_with = "id")]
    pub source_track_id: Option<f64>,
    pub source_url: String,
    #[serde(serialize_with = "id")]
    pub source_user_id: Option<f64>,
}

fn id<S: Serializer>(v: &Option<f64>, s: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(v) => number(*v).serialize(s),
        None => s.serialize_none(),
    }
}

/// A JSON number written the way JavaScript writes it: whole values without a fraction.
pub(crate) fn number(v: f64) -> Value {
    if v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 {
        Value::from(v as i64)
    } else {
        Value::from(v)
    }
}

/// `s.slice(0, max)`: at most `max` UTF-16 code units, never splitting a character.
fn text(v: Option<&Value>, max: usize) -> String {
    let Some(s) = v.and_then(Value::as_str) else { return String::new() };
    let mut units = 0;
    let mut end = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            break;
        }
        end = i + c.len_utf8();
    }
    s[..end].to_string()
}

fn url(v: Option<&Value>) -> String {
    let s = text(v, 2048);
    if s.starts_with("https://") {
        s
    } else {
        String::new()
    }
}

fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}

/// Takes whatever the page sent and keeps only well-formed fields.
pub fn sanitize_meta(input: &Value) -> JobMeta {
    let m = |key: &str| input.as_object().and_then(|o| o.get(key));
    let title = text(m("title"), 300);
    let artwork_url = url(m("artworkUrl"));
    JobMeta {
        title: if title.is_empty() { "Untitled".into() } else { title },
        artist: text(m("artist"), 200),
        artwork_url: if artwork_url.is_empty() { None } else { Some(artwork_url) },
        source_track_id: num(m("sourceTrackId")),
        source_url: url(m("sourceUrl")),
        source_user_id: num(m("sourceUserId")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_well_formed_fields() {
        let meta = sanitize_meta(&json!({
            "title": "Song",
            "artist": "Someone",
            "artworkUrl": "https://i1.sndcdn.com/a.jpg",
            "sourceTrackId": 2430030894u64,
            "sourceUrl": "https://soundcloud.com/a/b",
            "sourceUserId": 12,
            "extra": true,
        }));
        assert_eq!(meta.title, "Song");
        assert_eq!(meta.artist, "Someone");
        assert_eq!(meta.artwork_url.as_deref(), Some("https://i1.sndcdn.com/a.jpg"));
        assert_eq!(meta.source_track_id, Some(2430030894.0));
        assert_eq!(meta.source_url, "https://soundcloud.com/a/b");
        assert_eq!(meta.source_user_id, Some(12.0));
        assert_eq!(
            serde_json::to_string(&meta).unwrap(),
            r#"{"title":"Song","artist":"Someone","artworkUrl":"https://i1.sndcdn.com/a.jpg","sourceTrackId":2430030894,"sourceUrl":"https://soundcloud.com/a/b","sourceUserId":12}"#
        );
    }

    #[test]
    fn replaces_anything_malformed() {
        for input in [json!(null), json!("x"), json!([1, 2]), json!({})] {
            assert_eq!(
                sanitize_meta(&input),
                JobMeta {
                    title: "Untitled".into(),
                    artist: String::new(),
                    artwork_url: None,
                    source_track_id: None,
                    source_url: String::new(),
                    source_user_id: None,
                }
            );
        }
        let meta = sanitize_meta(&json!({
            "title": "",
            "artist": 5,
            "artworkUrl": "http://insecure/a.jpg",
            "sourceTrackId": "12",
            "sourceUrl": "javascript:alert(1)",
            "sourceUserId": null,
        }));
        assert_eq!(meta.title, "Untitled");
        assert_eq!(meta.artist, "");
        assert_eq!(meta.artwork_url, None);
        assert_eq!(meta.source_track_id, None);
        assert_eq!(meta.source_url, "");
        assert_eq!(meta.source_user_id, None);
    }

    #[test]
    fn truncates_like_string_slice() {
        let long = "a".repeat(400);
        assert_eq!(sanitize_meta(&json!({ "title": long })).title.len(), 300);
        assert_eq!(sanitize_meta(&json!({ "artist": long })).artist.len(), 200);
        // an astral character is two UTF-16 units; one that would straddle the limit is dropped
        let emoji = format!("{}\u{1F3B5}", "a".repeat(299));
        assert_eq!(sanitize_meta(&json!({ "title": emoji })).title, "a".repeat(299));
        // a URL is cut first and checked after
        let url = format!("https://{}", "a".repeat(3000));
        assert_eq!(sanitize_meta(&json!({ "sourceUrl": url })).source_url.len(), 2048);
    }
}
