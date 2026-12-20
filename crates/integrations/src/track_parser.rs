//! Splits "Artist - Title" uploads into artist and track (port of `utils/trackParser.ts`).

use regex::Regex;
use std::sync::OnceLock;

use crate::js::{is_js_whitespace, js_trim};

/// Parsed track information with artist and track name separated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTrackInfo {
    /// `None` when the title has no usable "artist - track" split.
    pub artist: Option<String>,
    pub track: String,
}

/// Track information ready for display; neither field is ever empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedTrackInfo {
    pub artist: String,
    pub track: String,
}

/// hyphen, en dash, em dash, horizontal bar
fn is_dash(c: char) -> bool {
    matches!(c, '\u{002D}' | '\u{2013}' | '\u{2014}' | '\u{2015}')
}

fn separator() -> &'static Regex {
    static SEPARATOR: OnceLock<Regex> = OnceLock::new();
    SEPARATOR.get_or_init(|| {
        // JavaScript's \s, spelled out: the regex crate's \s is a slightly different set.
        let ws = r"[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]";
        let dash = r"[\x{2D}\x{2013}\x{2014}\x{2015}]";
        Regex::new(&format!("{ws}+{dash}+{ws}+|{dash}{{2,}}")).expect("separator regex")
    })
}

/// `/(.)\1{4,}/` as JavaScript runs it: five equal UTF-16 units in a row.
fn has_repeated_run(text: &str) -> bool {
    let mut previous = None;
    let mut run = 0;
    for unit in text.encode_utf16() {
        let line_terminator = matches!(unit, 0x0A | 0x0D | 0x2028 | 0x2029);
        if !line_terminator && previous == Some(unit) {
            run += 1;
            if run >= 5 {
                return true;
            }
        } else {
            run = 1;
        }
        previous = if line_terminator { None } else { Some(unit) };
    }
    false
}

fn has_invalid_patterns(text: &str) -> bool {
    let consecutive_dashes = {
        let mut previous_dash = false;
        text.chars().any(|c| {
            let dash = is_dash(c);
            let hit = dash && previous_dash;
            previous_dash = dash;
            hit
        })
    };
    text.chars().all(is_js_whitespace)
        || text.chars().next().is_some_and(is_dash)
        || text.chars().next_back().is_some_and(is_dash)
        || has_repeated_run(text)
        || consecutive_dashes
}

fn first_line(title: &str) -> &str {
    js_trim(title.split('\n').next().unwrap_or(""))
}

pub fn parse_soundcloud_title(title: &str) -> ParsedTrackInfo {
    if title.is_empty() {
        return ParsedTrackInfo { artist: None, track: String::new() };
    }

    let clean_title = first_line(title);

    if let Some(m) = separator().find(clean_title) {
        if m.start() > 0 {
            let artist = js_trim(&clean_title[..m.start()]);
            let track = js_trim(&clean_title[m.end()..]);
            if !artist.is_empty()
                && !track.is_empty()
                && !has_invalid_patterns(artist)
                && !has_invalid_patterns(track)
            {
                return ParsedTrackInfo { artist: Some(artist.to_owned()), track: track.to_owned() };
            }
        }
    }

    ParsedTrackInfo { artist: None, track: clean_title.to_owned() }
}

pub fn normalize_track_info(title_from_page: &str, author_from_page: &str, use_track_parser: bool) -> NormalizedTrackInfo {
    let or = |value: &str, fallback: &str| if value.is_empty() { fallback.to_owned() } else { value.to_owned() };

    if !use_track_parser || title_from_page.is_empty() {
        return NormalizedTrackInfo {
            artist: or(author_from_page, "Unknown Artist"),
            track: or(first_line(title_from_page), "Unknown Track"),
        };
    }

    let parsed = parse_soundcloud_title(title_from_page);
    NormalizedTrackInfo {
        artist: match parsed.artist {
            Some(artist) if !artist.is_empty() => artist,
            _ => or(author_from_page, "Unknown Artist"),
        },
        track: or(&parsed.track, "Unknown Track"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(title: &str) -> (Option<&'static str>, String) {
        let parsed = parse_soundcloud_title(title);
        (parsed.artist.map(|a| &*a.leak()), parsed.track)
    }

    // The cases listed (commented out) at the bottom of trackParser.ts, with the results
    // the TypeScript implementation produces for them.
    #[test]
    fn parses_the_reference_titles() {
        assert_eq!(parse("Artist Name - Song Title"), (Some("Artist Name"), "Song Title".into()));
        assert_eq!(parse("Artist Name -- Song Title"), (Some("Artist Name"), "Song Title".into()));
        assert_eq!(parse("Artist Name — Song Title"), (Some("Artist Name"), "Song Title".into()));
        // a single dash without spaces is not a separator
        assert_eq!(parse("Artist Name—Song Title"), (None, "Artist Name—Song Title".into()));
        assert_eq!(parse("Just a Song Title"), (None, "Just a Song Title".into()));
        assert_eq!(parse("- No Artist"), (None, "- No Artist".into()));
        assert_eq!(parse("No Song -"), (None, "No Song -".into()));
        assert_eq!(
            parse("Her head is so0o0o0o0 rolling (POST-MORTEM MIX)"),
            (None, "Her head is so0o0o0o0 rolling (POST-MORTEM MIX)".into())
        );
        assert_eq!(
            parse("FRONT DOOR ENTRY ONLY ---- until I cant feel a thing"),
            (Some("FRONT DOOR ENTRY ONLY"), "until I cant feel a thing".into())
        );
        assert_eq!(parse("a - b"), (Some("a"), "b".into()));
        assert_eq!(parse("Valid Artist - Valid Track"), (Some("Valid Artist"), "Valid Track".into()));
        assert_eq!(parse(""), (None, String::new()));
        assert_eq!(parse("Artist\nWith\nNewlines - Song Title"), (None, "Artist".into()));
    }

    #[test]
    fn rejects_splits_with_invalid_halves() {
        // five identical characters in a row
        assert_eq!(parse("Arrrrrtist - Song"), (None, "Arrrrrtist - Song".into()));
        assert_eq!(parse("Artist - Sooooong"), (None, "Artist - Sooooong".into()));
        // four is fine
        assert_eq!(parse("Arrrrtist - Song"), (Some("Arrrrtist"), "Song".into()));
        // a half that itself starts or ends with a dash
        assert_eq!(parse("Artist- - Song"), (None, "Artist- - Song".into()));
        // doubled dashes without spaces split, as long as both halves are clean
        assert_eq!(parse("Artist--Song"), (Some("Artist"), "Song".into()));
        // a second double dash later in the track part is invalid
        assert_eq!(parse("Artist - Song -- Remix"), (None, "Artist - Song -- Remix".into()));
        assert_eq!(parse("Artist -- -- Song"), (None, "Artist -- -- Song".into()));
        // JavaScript compares UTF-16 units, so five emoji are not "the same character five times"
        assert_eq!(parse("🎵🎵🎵🎵🎵 - Song"), (Some("🎵🎵🎵🎵🎵"), "Song".into()));
    }

    #[test]
    fn uses_the_first_separator() {
        assert_eq!(parse("A - B - C"), (Some("A"), "B - C".into()));
        assert_eq!(parse("  Artist – Song  "), (Some("Artist"), "Song".into()));
        assert_eq!(parse("Artist ― Song"), (Some("Artist"), "Song".into()));
    }

    #[test]
    fn normalizes_with_fallbacks() {
        let n = normalize_track_info("Artist - Song", "uploader", true);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("Artist", "Song"));

        let n = normalize_track_info("Artist - Song", "uploader", false);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("uploader", "Artist - Song"));

        let n = normalize_track_info("Just a Song", "uploader", true);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("uploader", "Just a Song"));

        let n = normalize_track_info("Just a Song", "", true);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("Unknown Artist", "Just a Song"));

        let n = normalize_track_info("", "", true);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("Unknown Artist", "Unknown Track"));

        let n = normalize_track_info("  \nsecond line", "uploader", false);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("uploader", "Unknown Track"));

        let n = normalize_track_info("   ", "uploader", true);
        assert_eq!((n.artist.as_str(), n.track.as_str()), ("uploader", "Unknown Track"));
    }
}
