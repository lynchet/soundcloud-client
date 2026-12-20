//! The bits of JavaScript semantics the TypeScript services lean on: truthiness,
//! `Number()`, `String.prototype.trim`, UTF-16 lengths, `toFixed`, `toISOString`.

use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::Settings;

/// `Date.now()`
pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `store.get(key, fallback)`: the fallback only applies when the key is unset.
pub(crate) fn get_or(settings: &dyn Settings, key: &str, fallback: Value) -> Value {
    match settings.get(key) {
        Value::Null => fallback,
        v => v,
    }
}

/// `store.get(key) as string`, where anything falsy counts as missing.
pub(crate) fn get_string(settings: &dyn Settings, key: &str) -> String {
    let v = settings.get(key);
    if truthy(&v) {
        to_js_string(&v)
    } else {
        String::new()
    }
}

pub(crate) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `String(value)` for the primitives a settings store holds.
pub(crate) fn to_js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{D}'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// `String.prototype.trim`
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_whitespace)
}

fn parse_radix(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let mut out = 0.0_f64;
    for c in digits.chars() {
        match c.to_digit(radix) {
            Some(d) => out = out * f64::from(radix) + f64::from(d),
            None => return f64::NAN,
        }
    }
    out
}

/// `Number(string)`
pub(crate) fn str_to_number(s: &str) -> f64 {
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return parse_radix(rest, radix);
        }
    }
    // Rust's parser also takes "inf", "nan" and friends, which JavaScript does not.
    let decimal = t
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if decimal {
        t.parse::<f64>().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// "1:02:03" as seconds: every part goes through `Number()`, junk parts count as zero.
pub(crate) fn clock_to_seconds(clock: &str) -> f64 {
    let mut seconds = 0.0;
    for part in clock.split(':') {
        let part = str_to_number(part);
        seconds = seconds * 60.0 + if part.is_nan() { 0.0 } else { part };
    }
    seconds
}

/// `Number(value)`
pub(crate) fn to_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => str_to_number(s),
        Value::Array(_) | Value::Object(_) => f64::NAN,
    }
}

/// `Math.round`: halves go up, also for negative numbers.
pub(crate) fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// `string.length`
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// `string.slice(0, max)` counted in UTF-16 units. JavaScript can cut a surrogate pair
/// in half there; a Rust string cannot hold the stray half, so it is dropped.
pub(crate) fn utf16_prefix(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (index, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..index];
        }
    }
    s
}

/// `Number.prototype.toFixed`
pub(crate) fn to_fixed(x: f64, digits: usize) -> String {
    if x.is_nan() {
        return "NaN".to_owned();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    // Rust prints the exact binary value, so the digit after the cut decides the rounding;
    // JavaScript rounds a tie up, Rust's own formatter rounds it to even.
    let exact = format!("{:.*}", digits + 30, x.abs());
    let (int_part, frac_part) = exact.split_once('.').unwrap_or((exact.as_str(), ""));
    let mut kept: Vec<u8> = int_part.bytes().chain(frac_part.bytes().take(digits)).collect();
    if frac_part.as_bytes().get(digits).is_some_and(|d| *d >= b'5') {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let split = kept.len() - digits;
    let mut out = String::new();
    if x < 0.0 {
        out.push('-');
    }
    out.push_str(&String::from_utf8_lossy(&kept[..split]));
    if digits > 0 {
        out.push('.');
        out.push_str(&String::from_utf8_lossy(&kept[split..]));
    }
    out
}

/// `new Date(ms).toISOString()`
pub(crate) fn iso_timestamp(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);
    // civil-from-days, proleptic Gregorian calendar
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        month,
        day,
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    )
}

/// `encodeURIComponent`
pub(crate) fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A JSON number that prints like JavaScript would: `213`, not `213.0`.
pub(crate) fn json_number(x: f64) -> Value {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9_007_199_254_740_992.0 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map_or(Value::Null, Value::Number)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn number_follows_javascript() {
        assert_eq!(str_to_number(""), 0.0);
        assert_eq!(str_to_number("  12 "), 12.0);
        assert_eq!(str_to_number("3.5"), 3.5);
        assert_eq!(str_to_number("1e2"), 100.0);
        assert_eq!(str_to_number("0x10"), 16.0);
        assert_eq!(str_to_number("-Infinity"), f64::NEG_INFINITY);
        assert!(str_to_number("abc").is_nan());
        assert!(str_to_number("inf").is_nan());
        assert!(str_to_number("nan").is_nan());
        assert!(str_to_number("1 2").is_nan());
        assert!(str_to_number("12px").is_nan());
        assert!(str_to_number("-").is_nan());
        assert!(str_to_number(".").is_nan());
        assert_eq!(str_to_number(".5"), 0.5);
        assert_eq!(str_to_number("5."), 5.0);
        assert_eq!(str_to_number("+3"), 3.0);
        assert_eq!(to_number(&json!(true)), 1.0);
        assert_eq!(to_number(&json!("2")), 2.0);
        assert!(to_number(&json!({})).is_nan());
    }

    #[test]
    fn truthiness_follows_javascript() {
        assert!(!truthy(&json!(null)));
        assert!(!truthy(&json!(false)));
        assert!(!truthy(&json!(0)));
        assert!(!truthy(&json!("")));
        assert!(truthy(&json!("false")));
        assert!(truthy(&json!(1)));
        assert!(truthy(&json!([])));
    }

    #[test]
    fn to_fixed_rounds_ties_up() {
        assert_eq!(to_fixed(12.3456, 3), "12.346");
        assert_eq!(to_fixed(0.125, 2), "0.13");
        assert_eq!(to_fixed(1.005, 2), "1.00"); // 1.005 is really 1.00499999...
        assert_eq!(to_fixed(9.9996, 3), "10.000");
        assert_eq!(to_fixed(0.0, 3), "0.000");
        assert_eq!(to_fixed(-1.5, 0), "-2");
        assert_eq!(to_fixed(2.5, 0), "3");
        assert_eq!(to_fixed(0.045, 2), "0.04");
        assert_eq!(to_fixed(1.45, 1), "1.4");
        assert_eq!(to_fixed(8.345, 2), "8.35");
        assert_eq!(to_fixed(f64::INFINITY, 3), "Infinity");
    }

    #[test]
    fn utf16_helpers_count_like_javascript() {
        assert_eq!(utf16_len("a🎵"), 3);
        assert_eq!(utf16_prefix("a🎵b", 3), "a🎵");
        assert_eq!(utf16_prefix("a🎵b", 2), "a");
        assert_eq!(utf16_prefix("abc", 10), "abc");
    }

    #[test]
    fn iso_timestamp_matches_to_iso_string() {
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
        assert_eq!(iso_timestamp(1_797_681_600_000), "2026-12-19T12:00:00.000Z");
        assert_eq!(iso_timestamp(-1), "1969-12-31T23:59:59.999Z");
    }

    #[test]
    fn encode_uri_component_matches_javascript() {
        assert_eq!(encode_uri_component("abc-_.!~*'()123"), "abc-_.!~*'()123");
        assert_eq!(encode_uri_component("a b&c=d/é"), "a%20b%26c%3Dd%2F%C3%A9");
    }

    #[test]
    fn json_numbers_print_like_javascript() {
        assert_eq!(json_number(213.0).to_string(), "213");
        assert_eq!(json_number(12.5).to_string(), "12.5");
    }
}
