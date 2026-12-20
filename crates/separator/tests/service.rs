//! The service's bookkeeping, without a model.

use std::fs;
use std::path::PathBuf;

use sc_separator::{sanitize_meta, ModelId, Separator};
use serde_json::json;

fn dirs(name: &str) -> (PathBuf, PathBuf) {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = fs::remove_dir_all(&root);
    (root.join("models"), root.join("local-temp"))
}

#[test]
fn reports_models_that_are_not_downloaded() {
    let (models, temp) = dirs("status");
    let sep = Separator::new(models.clone(), temp, |_| {});
    assert_eq!(sep.model_status(ModelId::Best), json!({ "installed": false, "bytes": 464_050_097 }));
    assert_eq!(sep.model_status(ModelId::Fast), json!({ "installed": false, "bytes": 59_074_342 }));
    // a file of the wrong size is a failed download, not a model
    fs::create_dir_all(&models).unwrap();
    fs::write(models.join("UVR-MDX-NET-Inst_HQ_5.onnx"), b"nope").unwrap();
    assert_eq!(sep.model_status(ModelId::Fast)["installed"], false);
}

#[test]
fn rejects_bad_requests_before_queueing() {
    let (models, temp) = dirs("start");
    let sep = Separator::new(models, temp, |_| {});
    let meta = || sanitize_meta(&json!({ "title": "t" }));
    let second = vec![0f32; 44_100];
    let start = |id: &str, l: Vec<f32>, r: Vec<f32>| sep.start(id.to_string(), l, r, meta(), ModelId::Fast);
    assert_eq!(start("short", second.clone(), second.clone()).unwrap_err(), "Bad job id");
    assert_eq!(start("bad_job_id", second.clone(), second.clone()).unwrap_err(), "Bad job id");
    assert_eq!(
        start("job-0001", second.clone(), vec![0f32; 44_101]).unwrap_err(),
        "Expected two equal-length Float32Array channels"
    );
    assert_eq!(start("job-0001", vec![0f32; 44_099], vec![0f32; 44_099]).unwrap_err(), "Unsupported length");
    let long = vec![0f32; 44_100 * 30 * 60 + 1];
    assert_eq!(start("job-0001", long.clone(), long).unwrap_err(), "Unsupported length");
    assert_eq!(start("job-0001", second.clone(), second).unwrap_err(), "The vocal remover model isn’t installed");
    assert!(sep.take("job-0001").is_none());
    // nothing is running, so these do nothing
    sep.cancel("job-0001");
    sep.discard("job-0001");
}

#[test]
fn owns_its_temp_files_and_nothing_else() {
    let (models, temp) = dirs("temp");
    fs::create_dir_all(&temp).unwrap();
    fs::write(temp.join("stale-job-1.wav"), b"old").unwrap();
    fs::write(temp.join("notes.txt"), b"not ours").unwrap();
    let sep = Separator::new(models, temp.clone(), |_| {});
    assert!(!temp.join("stale-job-1.wav").exists());
    assert!(temp.join("notes.txt").exists());

    assert_eq!(sep.temp_file("abcd-1234.wav"), Some(temp.join("abcd-1234.wav")));
    assert_eq!(sep.temp_file("abcd-1234.WAV"), Some(temp.join("abcd-1234.WAV")));
    assert_eq!(sep.temp_file("short.wav"), None);
    assert_eq!(sep.temp_file(r"..\abcd-1234.wav"), None);
    assert_eq!(sep.temp_file("../abcd-1234.wav"), None);
    assert_eq!(sep.temp_file("abcd-1234.mp3"), None);

    fs::write(temp.join("abcd-1234.wav"), b"result").unwrap();
    sep.shutdown();
    assert!(!temp.join("abcd-1234.wav").exists());
    assert!(temp.join("notes.txt").exists());
    let second = vec![0f32; 44_100];
    assert!(sep
        .start("job-0001".into(), second.clone(), second, sanitize_meta(&json!({})), ModelId::Fast)
        .is_err());
}
