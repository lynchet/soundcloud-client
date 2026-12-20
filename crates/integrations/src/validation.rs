//! Sanitising of track data coming from the UI (port of `shared/validation.ts`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::js::{js_trim, utf16_prefix};

/// Information about the currently playing track.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrackInfo {
    pub title: String,
    pub author: String,
    /// URL of the artwork image
    pub artwork: String,
    /// Elapsed playback time, "M:SS" or "H:MM:SS"
    pub elapsed: String,
    /// Total duration, "M:SS" or "H:MM:SS"
    pub duration: String,
    pub is_playing: bool,
    pub is_liked: bool,
    /// SoundCloud URL of the track
    pub url: String,
    /// SoundCloud URL of the uploader's profile; empty when unknown
    pub author_url: String,
}

/// A track update as the renderer sends it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackUpdateMessage {
    pub data: TrackInfo,
    pub reason: String,
}

pub const TRACK_UPDATE_REASONS: [&str; 7] = [
    "playback-state-change",
    "track-change",
    "seek-change",
    "initial-state",
    "waveform-seek",
    "timeline-seek",
    "heartbeat",
];

/// Drops control characters, trims, and cuts to `max_length` UTF-16 units.
/// Anything that is not a string becomes "".
pub fn clean_track_string(value: &Value, max_length: usize) -> String {
    let Value::String(value) = value else {
        return String::new();
    };
    let printable: String = value.chars().filter(|c| u32::from(*c) >= 32 && *c != '\u{7F}').collect();
    utf16_prefix(js_trim(&printable), max_length).to_owned()
}

/// The cleaned URL if it is a valid https URL, otherwise "".
pub fn clean_track_url(value: &Value) -> String {
    let raw = clean_track_string(value, 2048);
    if raw.is_empty() {
        return String::new();
    }
    match Url::parse(&raw) {
        Ok(url) if url.scheme() == "https" => url.to_string(),
        _ => String::new(),
    }
}

pub fn validate_track_info(data: &Value) -> Option<TrackInfo> {
    let input = data.as_object()?;
    let field = |key: &str| input.get(key).unwrap_or(&Value::Null);

    Some(TrackInfo {
        title: clean_track_string(field("title"), 300),
        author: clean_track_string(field("author"), 200),
        artwork: clean_track_url(field("artwork")),
        elapsed: clean_track_string(field("elapsed"), 32),
        duration: clean_track_string(field("duration"), 32),
        is_playing: field("isPlaying").as_bool().unwrap_or(false),
        is_liked: field("isLiked").as_bool().unwrap_or(false),
        url: clean_track_url(field("url")),
        author_url: clean_track_url(field("authorUrl")),
    })
}

pub fn validate_track_update_payload(payload: &Value) -> Option<TrackUpdateMessage> {
    let input = payload.as_object()?;
    let data = validate_track_info(input.get("data").unwrap_or(&Value::Null))?;
    let reason = match input.get("reason").and_then(Value::as_str) {
        Some(reason) if TRACK_UPDATE_REASONS.contains(&reason) => reason,
        _ => "track-change",
    };
    Some(TrackUpdateMessage { data, reason: reason.to_owned() })
}

// Every case of src/shared/validation.test.ts.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn s(value: &str, max: usize) -> String {
        clean_track_string(&json!(value), max)
    }

    fn u(value: &str) -> String {
        clean_track_url(&json!(value))
    }

    mod clean_track_string {
        use super::*;

        #[test]
        fn returns_empty_string_for_non_string_inputs() {
            assert_eq!(clean_track_string(&Value::Null, 100), "");
            // `undefined` has no JSON form; an absent value reaches the function as null
            assert_eq!(clean_track_string(&json!(123), 100), "");
            assert_eq!(clean_track_string(&json!({}), 100), "");
            assert_eq!(clean_track_string(&json!([]), 100), "");
            assert_eq!(clean_track_string(&json!(true), 100), "");
        }

        #[test]
        fn returns_the_string_unchanged_for_valid_input_within_max_length() {
            assert_eq!(s("Hello World", 100), "Hello World");
        }

        #[test]
        fn strips_control_characters() {
            assert_eq!(s("Hello\x00World", 100), "HelloWorld");
            assert_eq!(s("Hello\x01World", 100), "HelloWorld");
            assert_eq!(s("Hello\nWorld", 100), "HelloWorld");
            assert_eq!(s("Hello\tWorld", 100), "HelloWorld");
            assert_eq!(s("Hello\x1fWorld", 100), "HelloWorld");
        }

        #[test]
        fn strips_del_character() {
            assert_eq!(s("Hello\x7fWorld", 100), "HelloWorld");
        }

        #[test]
        fn keeps_printable_characters_including_space() {
            assert_eq!(s("Hello World!", 100), "Hello World!");
            assert_eq!(s("A-B_C.D", 100), "A-B_C.D");
            assert_eq!(s("~`!@#$%^&*()_+", 100), "~`!@#$%^&*()_+");
        }

        #[test]
        fn trims_leading_and_trailing_whitespace() {
            assert_eq!(s("  Hello  ", 100), "Hello");
            assert_eq!(s("\t\nHello\n\t", 100), "Hello");
        }

        #[test]
        fn respects_max_length_limit() {
            assert_eq!(s("Hello World", 5), "Hello");
            assert_eq!(s("Hi", 100), "Hi");
            assert_eq!(s("A", 1), "A");
            assert_eq!(s("AB", 1), "A");
        }

        #[test]
        fn handles_empty_string() {
            assert_eq!(s("", 100), "");
        }

        #[test]
        fn handles_string_that_becomes_empty_after_cleaning() {
            assert_eq!(s("\x00\x01\x02", 100), "");
            assert_eq!(s("   ", 100), "");
        }

        #[test]
        fn passes_angle_brackets_through() {
            // < > are printable; the rendering layer neutralises them, not this function
            let result = s("<script>alert(1)</script>", 100);
            assert_eq!(result, "<script>alert(1)</script>");
            assert!(result.len() <= 100);
        }

        #[test]
        fn handles_unicode_and_emoji_characters() {
            assert_eq!(s("Hello 🎵 World", 100), "Hello 🎵 World");
            assert_eq!(s("Tëst", 100), "Tëst");
        }

        #[test]
        fn handles_very_long_max_length_values() {
            assert_eq!(s(&"a".repeat(500), 300), "a".repeat(300));
        }

        #[test]
        fn counts_the_limit_in_utf16_units() {
            // not in the TypeScript suite: an emoji is two units and is never cut in half
            assert_eq!(s("a🎵b", 3), "a🎵");
            assert_eq!(s("a🎵b", 2), "a");
        }
    }

    mod clean_track_url {
        use super::*;

        #[test]
        fn returns_empty_string_for_non_string_inputs() {
            assert_eq!(clean_track_url(&Value::Null), "");
            assert_eq!(clean_track_url(&json!(123)), "");
        }

        #[test]
        fn returns_the_url_unchanged_for_valid_https_urls() {
            assert_eq!(u("https://soundcloud.com/track"), "https://soundcloud.com/track");
            assert_eq!(
                u("https://i1.sndcdn.com/artworks-000123456-t500x500.jpg"),
                "https://i1.sndcdn.com/artworks-000123456-t500x500.jpg"
            );
        }

        #[test]
        fn rejects_http_urls() {
            assert_eq!(u("http://soundcloud.com/track"), "");
        }

        #[test]
        fn rejects_non_url_strings() {
            assert_eq!(u("not a url"), "");
            assert_eq!(u("javascript:alert(1)"), "");
            assert_eq!(u("data:text/html,<script>alert(1)</script>"), "");
            assert_eq!(u("ftp://example.com/file"), "");
        }

        #[test]
        fn rejects_file_urls() {
            assert_eq!(u("file:///etc/passwd"), "");
        }

        #[test]
        fn handles_empty_string() {
            assert_eq!(u(""), "");
        }

        #[test]
        fn trims_whitespace_from_urls() {
            assert_eq!(u("  https://soundcloud.com/track  "), "https://soundcloud.com/track");
        }

        #[test]
        fn strips_control_characters_before_url_parsing() {
            assert_eq!(u("https://soundcloud.com/\x00track"), "https://soundcloud.com/track");
        }

        #[test]
        fn truncates_long_urls_before_validation() {
            let result = u(&format!("https://example.com/{}", "a".repeat(3000)));
            assert!(result.starts_with("https://example.com/"));
            assert!(result.len() <= 2048);
        }
    }

    mod validate_track_info {
        use super::*;

        #[test]
        fn returns_none_for_non_object_inputs() {
            assert_eq!(validate_track_info(&Value::Null), None);
            assert_eq!(validate_track_info(&json!("string")), None);
            assert_eq!(validate_track_info(&json!(123)), None);
            assert_eq!(validate_track_info(&json!(true)), None);
        }

        #[test]
        fn returns_none_for_arrays() {
            assert_eq!(validate_track_info(&json!([])), None);
            assert_eq!(validate_track_info(&json!(["title", "author"])), None);
        }

        #[test]
        fn validates_and_sanitizes_a_complete_valid_track_object() {
            let input = json!({
                "title": "My Track",
                "author": "My Artist",
                "artwork": "https://example.com/artwork.jpg",
                "elapsed": "1:23",
                "duration": "3:45",
                "isPlaying": true,
                "isLiked": true,
                "url": "https://soundcloud.com/artist/my-track",
                "authorUrl": "https://soundcloud.com/artist",
            });
            let result = validate_track_info(&input).unwrap();
            assert_eq!(serde_json::to_value(&result).unwrap(), input);
        }

        #[test]
        fn sanitizes_string_fields_by_stripping_control_characters() {
            let result = validate_track_info(&json!({
                "title": "My\u{0}Track",
                "author": "My\u{1}Artist",
                "artwork": "https://example.com/art.jpg",
                "elapsed": "1:23",
                "duration": "3:45",
                "isPlaying": true,
                "url": "https://soundcloud.com/track",
            }))
            .unwrap();
            assert_eq!(result.title, "MyTrack");
            assert_eq!(result.author, "MyArtist");
        }

        #[test]
        fn rejects_non_https_urls_for_artwork_and_url_fields() {
            let result = validate_track_info(&json!({
                "title": "Track",
                "author": "Artist",
                "artwork": "http://example.com/art.jpg",
                "elapsed": "0:00",
                "duration": "3:00",
                "isPlaying": false,
                "url": "http://soundcloud.com/track",
            }))
            .unwrap();
            assert_eq!(result.artwork, "");
            assert_eq!(result.url, "");
        }

        #[test]
        fn defaults_is_playing_to_false_for_non_boolean_values() {
            let result = validate_track_info(&json!({
                "title": "Track",
                "author": "Artist",
                "artwork": "",
                "elapsed": "",
                "duration": "",
                "isPlaying": "true",
                "url": "",
            }))
            .unwrap();
            assert!(!result.is_playing);
        }

        #[test]
        fn handles_missing_fields_by_defaulting_to_empty_strings() {
            let result = validate_track_info(&json!({})).unwrap();
            assert_eq!(
                serde_json::to_value(&result).unwrap(),
                json!({
                    "title": "",
                    "author": "",
                    "artwork": "",
                    "elapsed": "",
                    "duration": "",
                    "isPlaying": false,
                    "isLiked": false,
                    "url": "",
                    "authorUrl": "",
                })
            );
        }

        #[test]
        fn enforces_max_length_on_string_fields() {
            let result = validate_track_info(&json!({
                "title": "a".repeat(500),
                "author": "b".repeat(300),
                "artwork": "https://example.com/a.jpg",
                "elapsed": "x".repeat(100),
                "duration": "y".repeat(100),
                "isPlaying": true,
                "url": "https://soundcloud.com/track",
            }))
            .unwrap();
            assert_eq!(result.title.len(), 300);
            assert_eq!(result.author.len(), 200);
            assert_eq!(result.elapsed.len(), 32);
            assert_eq!(result.duration.len(), 32);
        }

        #[test]
        fn keeps_markup_in_the_title_as_text() {
            let result = validate_track_info(&json!({
                "title": "</div><img src=x onerror=\"alert(1)\"><div>",
                "author": "Artist",
                "artwork": "",
                "elapsed": "",
                "duration": "",
                "isPlaying": false,
                "url": "",
            }))
            .unwrap();
            assert_eq!(result.title, "</div><img src=x onerror=\"alert(1)\"><div>");
            assert!(result.title.len() <= 300);
        }
    }

    mod validate_track_update_payload {
        use super::*;

        fn base_data() -> Value {
            json!({
                "title": "Track",
                "author": "Artist",
                "artwork": "",
                "elapsed": "",
                "duration": "",
                "isPlaying": false,
                "url": "",
            })
        }

        #[test]
        fn returns_none_for_non_object_inputs() {
            assert_eq!(validate_track_update_payload(&Value::Null), None);
            assert_eq!(validate_track_update_payload(&json!("string")), None);
        }

        #[test]
        fn returns_none_for_arrays() {
            assert_eq!(validate_track_update_payload(&json!([])), None);
        }

        #[test]
        fn validates_a_complete_valid_payload() {
            let result = validate_track_update_payload(&json!({
                "data": {
                    "title": "Track",
                    "author": "Artist",
                    "artwork": "https://example.com/art.jpg",
                    "elapsed": "0:00",
                    "duration": "3:00",
                    "isPlaying": true,
                    "url": "https://soundcloud.com/track",
                },
                "reason": "track-change",
            }))
            .unwrap();
            assert_eq!(result.reason, "track-change");
            assert_eq!(result.data.title, "Track");
        }

        #[test]
        fn returns_none_when_data_is_invalid() {
            let input = json!({ "data": "not an object", "reason": "track-change" });
            assert_eq!(validate_track_update_payload(&input), None);
        }

        #[test]
        fn defaults_reason_to_track_change_for_invalid_reasons() {
            let input = json!({ "data": base_data(), "reason": "invalid-reason" });
            assert_eq!(validate_track_update_payload(&input).unwrap().reason, "track-change");
        }

        #[test]
        fn accepts_all_valid_reason_values() {
            for reason in TRACK_UPDATE_REASONS {
                let input = json!({ "data": base_data(), "reason": reason });
                assert_eq!(validate_track_update_payload(&input).unwrap().reason, reason);
            }
        }

        #[test]
        fn defaults_reason_to_track_change_when_reason_is_missing() {
            let input = json!({ "data": base_data() });
            assert_eq!(validate_track_update_payload(&input).unwrap().reason, "track-change");
        }

        #[test]
        fn defaults_reason_to_track_change_when_reason_is_non_string() {
            let input = json!({ "data": base_data(), "reason": 42 });
            assert_eq!(validate_track_update_payload(&input).unwrap().reason, "track-change");
        }

        #[test]
        fn handles_empty_object() {
            assert_eq!(validate_track_update_payload(&json!({})), None);
        }
    }

    mod track_update_reasons {
        use super::*;

        #[test]
        fn contains_expected_reason_values() {
            for reason in [
                "playback-state-change",
                "track-change",
                "seek-change",
                "initial-state",
                "waveform-seek",
                "timeline-seek",
            ] {
                assert!(TRACK_UPDATE_REASONS.contains(&reason));
            }
        }

        #[test]
        fn does_not_contain_arbitrary_strings() {
            assert!(!TRACK_UPDATE_REASONS.contains(&"arbitrary-reason"));
            assert!(!TRACK_UPDATE_REASONS.contains(&""));
        }
    }
}
