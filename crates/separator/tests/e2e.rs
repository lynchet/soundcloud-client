//! Real separations with the models already downloaded by the app. Nothing is fetched:
//! a model that isn't in `%APPDATA%\SoundCloud Client\models` is skipped.
//!
//! `cargo test --release --test e2e -- --ignored --nocapture --test-threads=1`

use std::f64::consts::PI;
use std::fs;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use sc_separator::{sanitize_meta, Event, ModelId, Separator};
use serde_json::json;

const RATE: usize = 44_100;

fn models_dir() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("APPDATA")?).join("SoundCloud Client").join("models");
    dir.is_dir().then_some(dir)
}

fn separator(name: &str) -> Option<(Separator, Receiver<Event>, PathBuf)> {
    let models = models_dir()?;
    let temp = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name).join("local-temp");
    let (tx, rx) = channel();
    let tx = Mutex::new(tx);
    let sep = Separator::new(models, temp.clone(), move |e| {
        let _ = tx.lock().unwrap().send(e);
    });
    Some((sep, rx, temp))
}

/// A chord, a moving tone and some noise: enough for the models to chew on.
fn song(seconds: usize) -> (Vec<f32>, Vec<f32>) {
    let n = RATE * seconds;
    let mut seed = 1u32;
    let mut noise = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed as f64 / 4294967296.0 - 0.5
    };
    let (mut left, mut right) = (Vec::with_capacity(n), Vec::with_capacity(n));
    for i in 0..n {
        let t = i as f64 / RATE as f64;
        let chord = (2.0 * PI * 220.0 * t).sin() + (2.0 * PI * 277.18 * t).sin() + (2.0 * PI * 329.63 * t).sin();
        let lead = (2.0 * PI * (600.0 + 200.0 * (2.0 * PI * 0.5 * t).sin()) * t).sin();
        left.push((0.15 * chord + 0.2 * lead + 0.05 * noise()) as f32);
        right.push((0.15 * chord + 0.1 * lead + 0.05 * noise()) as f32);
    }
    (left, right)
}

fn run(model: ModelId, seconds: usize) {
    let Some((sep, events, temp)) = separator(model.as_str()) else {
        return eprintln!("no models folder, skipping");
    };
    if sep.model_status(model)["installed"] != true {
        return eprintln!("{} model not installed, skipping", model.as_str());
    }
    let (left, right) = song(seconds);
    let job_id = format!("e2e-{}-job", model.as_str());
    let meta = sanitize_meta(&json!({ "title": "Test tone", "sourceTrackId": 42 }));
    let started = Instant::now();
    sep.start(job_id.clone(), left.clone(), right, meta, model).unwrap();
    assert!(started.elapsed() < Duration::from_millis(500), "start() must not block");

    let mut chunks = 0;
    let mut first_progress = None;
    loop {
        match events.recv_timeout(Duration::from_secs(900)).expect("the job to finish") {
            Event::Progress { job_id: id, done, total, device } => {
                assert_eq!(id, job_id);
                first_progress.get_or_insert_with(|| started.elapsed());
                chunks = total;
                eprintln!("  {done}/{total} on {} at {:.1}s", device.as_str(), started.elapsed().as_secs_f64());
            }
            Event::Done { job_id: id, url, peaks, duration_ms, device, seconds: took } => {
                assert_eq!(id, job_id);
                assert_eq!(url, format!("http://local.localhost/local-temp/{job_id}.wav"));
                assert_eq!(peaks.len(), 360);
                assert_eq!(duration_ms, seconds as u64 * 1000);
                eprintln!(
                    "{}: {seconds}s of audio, {chunks} chunks, device={}, seconds={took} (first chunk after {:.1}s, wall {:.1}s)",
                    model.as_str(),
                    device.as_str(),
                    first_progress.unwrap_or_default().as_secs_f64(),
                    started.elapsed().as_secs_f64()
                );
                break;
            }
            Event::Error { message, .. } => panic!("separation failed: {message}"),
            Event::ModelProgress { .. } => unreachable!(),
        }
    }

    let file = sep.temp_file(&format!("{job_id}.wav")).unwrap();
    assert_eq!(file, temp.join(format!("{job_id}.wav")));
    let wav = fs::read(&file).unwrap();
    assert_eq!(wav.len(), 44 + left.len() * 4);
    assert_eq!(&wav[..4], b"RIFF");
    // the result is audio: not silence, not clipped noise
    let samples: Vec<i16> = wav[44..].as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)).collect();
    let rms = (samples.iter().map(|&s| (s as f64 / 32768.0).powi(2)).sum::<f64>() / samples.len() as f64).sqrt();
    eprintln!("  output rms {rms:.4}");
    assert!(rms > 0.001 && rms < 0.9, "rms={rms}");

    let job = sep.take(&job_id).expect("a finished job");
    assert_eq!(job.file, file);
    assert_eq!(job.meta.title, "Test tone");
    assert_eq!(job.meta.source_track_id, Some(42.0));
    assert_eq!(job.duration_ms, seconds as u64 * 1000);
    assert!(sep.take(&job_id).is_none());
    sep.shutdown();
    assert!(!file.exists());
}

#[test]
#[ignore = "needs a downloaded model"]
fn fast_model_makes_an_instrumental() {
    run(ModelId::Fast, 12);
}

#[test]
#[ignore = "needs a downloaded model"]
fn best_model_makes_an_instrumental() {
    run(ModelId::Best, 12);
}

#[test]
#[ignore = "needs a downloaded model"]
fn a_running_job_can_be_cancelled_and_the_next_one_still_runs() {
    let Some((sep, events, _)) = separator("cancel") else { return eprintln!("no models folder, skipping") };
    if sep.model_status(ModelId::Fast)["installed"] != true {
        return eprintln!("fast model not installed, skipping");
    }
    let (left, right) = song(60);
    let meta = || sanitize_meta(&json!({}));
    sep.start("e2e-cancel-1".into(), left.clone(), right.clone(), meta(), ModelId::Fast).unwrap();
    sep.start("e2e-cancel-2".into(), left[..RATE * 3].to_vec(), right[..RATE * 3].to_vec(), meta(), ModelId::Fast)
        .unwrap();
    let mut cancelled = false;
    loop {
        match events.recv_timeout(Duration::from_secs(900)).expect("events") {
            Event::Progress { job_id, .. } if job_id == "e2e-cancel-1" => sep.cancel("e2e-cancel-1"),
            Event::Progress { .. } => {}
            Event::Error { job_id, message, cancelled: flag } => {
                assert_eq!(job_id, "e2e-cancel-1");
                assert_eq!(message, "cancelled");
                assert_eq!(flag, Some(true));
                cancelled = true;
            }
            Event::Done { job_id, .. } => {
                assert_eq!(job_id, "e2e-cancel-2");
                break;
            }
            Event::ModelProgress { .. } => unreachable!(),
        }
    }
    assert!(cancelled);
    assert!(sep.take("e2e-cancel-1").is_none());
    sep.discard("e2e-cancel-2");
    assert!(!sep.temp_file("e2e-cancel-2.wav").unwrap().exists());
}
