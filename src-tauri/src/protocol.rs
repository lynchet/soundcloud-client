//! `local://` serves kept and freshly made instrumentals to the player, with byte ranges
//! so it can seek. On Windows the page addresses it as http://local.localhost/...

use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use tauri::http::{header, Request, Response, StatusCode};

/// open-ended range requests are answered in pieces, so a seek never loads a whole song
const MAX_CHUNK: u64 = 4 * 1024 * 1024;

fn plain(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*").body(Vec::new()).unwrap()
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` → inclusive (start, end), or None when unsatisfiable.
pub fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let spec = value.strip_prefix("bytes=")?;
    let (a, b) = spec.split_once('-')?;
    if size == 0 {
        return None;
    }
    let (start, end) = match (a.is_empty(), b.is_empty()) {
        (true, true) => return None,
        (false, _) => {
            let start: u64 = a.parse().ok()?;
            let end = if b.is_empty() { size - 1 } else { b.parse::<u64>().ok()?.min(size - 1) };
            (start, end)
        }
        (true, false) => (size.saturating_sub(b.parse().ok()?), size - 1),
    };
    (start <= end && start < size).then_some((start, end))
}

pub fn serve(file: Option<PathBuf>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some(path) = file else { return plain(StatusCode::NOT_FOUND) };
    let Ok(mut f) = std::fs::File::open(&path) else { return plain(StatusCode::NOT_FOUND) };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let (start, end, partial) = match range {
        Some(value) => match parse_range(value, size) {
            Some((start, end)) => (start, end.min(start + MAX_CHUNK - 1), true),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Vec::new())
                    .unwrap()
            }
        },
        None => (0, size.saturating_sub(1), false),
    };
    let len = if size == 0 { 0 } else { end - start + 1 };
    let mut body = vec![0u8; len as usize];
    if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut body).is_err() {
        return plain(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let mut response = Response::builder()
        .status(if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK })
        .header(header::CONTENT_TYPE, "audio/wav")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_LENGTH, len);
    if partial {
        response = response.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    response.body(body).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ranges() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=5-2", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
    }

    #[test]
    fn serves_a_slice_with_the_right_headers() {
        let path = std::env::temp_dir().join(format!("sc-proto-{}.wav", uuid::Uuid::new_v4()));
        std::fs::write(&path, (0u8..200).collect::<Vec<_>>()).unwrap();
        let req = Request::builder().header(header::RANGE, "bytes=10-19").body(Vec::new()).unwrap();
        let res = serve(Some(path.clone()), &req);
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.headers()[header::CONTENT_RANGE], "bytes 10-19/200");
        assert_eq!(res.body(), &(10u8..20).collect::<Vec<_>>());
        let whole = serve(Some(path.clone()), &Request::builder().body(Vec::new()).unwrap());
        assert_eq!(whole.status(), StatusCode::OK);
        assert_eq!(whole.body().len(), 200);
        assert_eq!(serve(None, &req).status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_file(path);
    }
}
