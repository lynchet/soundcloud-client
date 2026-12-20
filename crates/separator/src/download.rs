//! Fetches a model file and checks it against its pinned SHA-256.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

use crate::models::ModelInfo;

/// Streams `model` to `target` through a `.part` file, calling `progress(received)` about
/// seven times a second and once more when the verified file is in place.
pub(crate) fn fetch_model(model: &ModelInfo, target: &Path, progress: &dyn Fn(u64)) -> Result<(), String> {
    if let Some(dir) = target.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut part = target.as_os_str().to_owned();
    part.push(".part");
    let part = Path::new(&part);

    let result = download(model, part, progress);
    if result.is_err() {
        let _ = fs::remove_file(part);
        return result;
    }
    fs::rename(part, target).map_err(|e| e.to_string())?;
    progress(model.bytes);
    Ok(())
}

fn download(model: &ModelInfo, part: &Path, progress: &dyn Fn(u64)) -> Result<(), String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        // the system's TLS and its certificate store
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
        .http_status_as_error(false)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(60)))
        .build()
        .into();
    let res = agent.get(model.url).call().map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("Model download failed ({})", res.status().as_u16()));
    }
    let mut body = res.into_body().into_reader();
    let mut out = File::create(part).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut received = 0u64;
    let mut last_emit: Option<Instant> = None;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = body.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        received += n as u64;
        hash.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        if last_emit.is_none_or(|t| t.elapsed() > Duration::from_millis(150)) {
            last_emit = Some(Instant::now());
            progress(received);
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    if received != model.bytes {
        return Err("The model download was incomplete".into());
    }
    if hex(&hash.finalize()) != model.sha256 {
        return Err("The model file failed verification".into());
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::ModelKind;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::Mutex;

    /// Answers every request with `status` and `body`, on a port of its own.
    fn serve(status: &'static str, body: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                while lines.next().is_some_and(|l| l.is_ok_and(|l| !l.is_empty())) {}
                let head = format!("HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        format!("http://{address}/model.onnx")
    }

    fn model(url: String, bytes: u64, sha256: String) -> ModelInfo {
        ModelInfo { kind: ModelKind::Mdx, file: "model.onnx", url: url.leak(), bytes, sha256: sha256.leak() }
    }

    /// Next to the test binary, so nothing lands in the system's temp folder.
    fn target(name: &str) -> PathBuf {
        let dir = std::env::current_exe().unwrap().parent().unwrap().join("download-tests").join(name);
        let _ = fs::remove_dir_all(&dir);
        dir.join("models").join("model.onnx")
    }

    fn part(target: &Path) -> PathBuf {
        target.with_extension("onnx.part")
    }

    #[test]
    fn downloads_verifies_and_reports() {
        let body: Vec<u8> = (0..700_000u32).map(|i| (i * 31 % 251) as u8).collect();
        let sha = hex(&Sha256::digest(&body));
        let target = target("ok");
        let seen = Mutex::new(Vec::new());
        let info = model(serve("200 OK", body.clone()), body.len() as u64, sha);
        fetch_model(&info, &target, &|received| seen.lock().unwrap().push(received)).unwrap();
        assert_eq!(fs::read(&target).unwrap(), body);
        assert!(!part(&target).exists());
        let seen = seen.into_inner().unwrap();
        // the first chunk reports at once, the finished file reports the full size
        assert!(seen.len() >= 2);
        assert!(seen[0] > 0 && seen[0] <= info.bytes);
        assert!(seen.windows(2).all(|w| w[0] <= w[1]));
        assert_eq!(*seen.last().unwrap(), info.bytes);
    }

    #[test]
    fn refuses_what_it_cannot_trust() {
        let body = b"not the model you are looking for".to_vec();
        let sha = hex(&Sha256::digest(&body));
        let cases = [
            ("status", "404 Not Found", body.len() as u64, sha.clone(), "Model download failed (404)"),
            ("short", "200 OK", body.len() as u64 + 1, sha.clone(), "The model download was incomplete"),
            ("hash", "200 OK", body.len() as u64, "0".repeat(64), "The model file failed verification"),
        ];
        for (name, status, bytes, sha, message) in cases {
            let target = target(name);
            let info = model(serve(status, body.clone()), bytes, sha);
            assert_eq!(fetch_model(&info, &target, &|_| {}).unwrap_err(), message);
            assert!(!target.exists(), "{name}");
            assert!(!part(&target).exists(), "{name}");
        }
    }
}
