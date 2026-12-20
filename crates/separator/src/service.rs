//! Makes instrumentals locally: downloads a separation model once, runs it on a worker
//! thread (GPU via DirectML when available), and writes the result to a temporary WAV
//! until the user decides to keep it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use crate::download::fetch_model;
use crate::engine::{Device, Engine};
use crate::mdx::{js_round, separate, Hooks, SeparateError, SeparateOptions, Stereo, INST_HQ_5};
use crate::meta::{number, JobMeta};
use crate::models::{ModelId, ModelKind};
use crate::roformer::{remove_vocals, MEL_ROFORMER_KIM};
use crate::wav::{encode_wav, waveform_peaks, SAMPLE_RATE};

const MAX_SECONDS: usize = 30 * 60;
/// A loaded model holds hundreds of MB of GPU memory; let it go when nothing is queued.
const IDLE: Duration = Duration::from_millis(90_000);
/// Where the page loads a finished job's audio from: the `local://` protocol as Windows addresses it.
const TEMP_URL: &str = "http://local.localhost/local-temp/";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedJob {
    pub job_id: String,
    pub file: PathBuf,
    pub meta: JobMeta,
    pub peaks: Vec<f64>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    ModelProgress {
        model: ModelId,
        received: u64,
        total: u64,
    },
    Progress {
        job_id: String,
        done: usize,
        total: usize,
        device: Device,
    },
    Done {
        job_id: String,
        url: String,
        peaks: Vec<f64>,
        duration_ms: u64,
        device: Device,
        seconds: f64,
    },
    Error {
        job_id: String,
        message: String,
        /// `None` when the failure wasn't the model's: the payload then has no `cancelled` key
        cancelled: Option<bool>,
    },
}

impl Event {
    pub fn channel(&self) -> &'static str {
        match self {
            Event::ModelProgress { .. } => "sep:model-progress",
            Event::Progress { .. } => "sep:progress",
            Event::Done { .. } => "sep:done",
            Event::Error { .. } => "sep:error",
        }
    }

    pub fn payload(&self) -> Value {
        match self {
            Event::ModelProgress { model, received, total } => {
                json!({ "model": model.as_str(), "received": received, "total": total })
            }
            Event::Progress { job_id, done, total, device } => {
                json!({ "jobId": job_id, "done": done, "total": total, "device": device.as_str() })
            }
            Event::Done { job_id, url, peaks, duration_ms, device, seconds } => json!({
                "jobId": job_id,
                "url": url,
                "peaks": peaks.iter().map(|&v| number(v)).collect::<Vec<_>>(),
                "durationMs": duration_ms,
                "device": device.as_str(),
                "seconds": number(*seconds),
            }),
            Event::Error { job_id, message, cancelled } => {
                let mut payload = json!({ "jobId": job_id, "message": message });
                if let Some(cancelled) = cancelled {
                    payload["cancelled"] = json!(cancelled);
                }
                payload
            }
        }
    }
}

/// `/^[a-z0-9-]{8,64}$/i`
fn is_job_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `/^[a-z0-9-]{8,64}\.wav$/i`
fn is_temp_name(name: &str) -> bool {
    let Some(at) = name.len().checked_sub(4) else { return false };
    name.is_char_boundary(at) && is_job_id(&name[..at]) && name[at..].eq_ignore_ascii_case(".wav")
}

struct Job {
    job_id: String,
    model: ModelId,
    left: Vec<f32>,
    right: Vec<f32>,
}

#[derive(Default)]
struct State {
    running: HashMap<String, JobMeta>,
    finished: HashMap<String, FinishedJob>,
    queue: VecDeque<Job>,
    cancelled: HashSet<String>,
    worker: bool,
    shutdown: bool,
}

/// One download in flight; everyone who asks for the same model waits on it.
#[derive(Default)]
struct Download {
    result: Mutex<Option<Result<(), String>>>,
    finished: Condvar,
}

struct Inner {
    models_dir: PathBuf,
    temp_dir: PathBuf,
    on_event: Box<dyn Fn(Event) + Send + Sync>,
    state: Mutex<State>,
    wake: Condvar,
    downloads: Mutex<HashMap<ModelId, Arc<Download>>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Separator {
    inner: Arc<Inner>,
}

impl Separator {
    /// `models_dir` holds the downloaded models (`<models_dir>/<model file>`); `temp_dir` holds
    /// finished jobs nobody has kept yet (`<temp_dir>/<job id>.wav`). Results left over from
    /// an earlier run are deleted. `on_event` is called from the worker and download threads.
    pub fn new(models_dir: PathBuf, temp_dir: PathBuf, on_event: impl Fn(Event) + Send + Sync + 'static) -> Self {
        clear_temp(&temp_dir);
        let _ = fs::create_dir_all(&temp_dir);
        Separator {
            inner: Arc::new(Inner {
                models_dir,
                temp_dir,
                on_event: Box::new(on_event),
                state: Mutex::new(State::default()),
                wake: Condvar::new(),
                downloads: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// `{ installed, bytes }`
    pub fn model_status(&self, model: ModelId) -> Value {
        json!({ "installed": self.inner.installed(model), "bytes": model.info().bytes })
    }

    /// Downloads and verifies a model; concurrent callers share one download. Blocks until it's done.
    pub fn download_model(&self, model: ModelId) -> Result<(), String> {
        let inner = &self.inner;
        if inner.installed(model) {
            return Ok(());
        }
        let (download, leader) = {
            let mut downloads = lock(&inner.downloads);
            match downloads.get(&model) {
                Some(d) => (d.clone(), false),
                None => {
                    let d = Arc::new(Download::default());
                    downloads.insert(model, d.clone());
                    (d, true)
                }
            }
        };
        if !leader {
            let mut result = lock(&download.result);
            loop {
                if let Some(r) = result.as_ref() {
                    return r.clone();
                }
                result = download.finished.wait(result).unwrap_or_else(|e| e.into_inner());
            }
        }
        let info = model.info();
        let emit = |received: u64| inner.emit(Event::ModelProgress { model, received, total: info.bytes });
        let result = catch_unwind(AssertUnwindSafe(|| fetch_model(info, &inner.model_path(model), &emit)))
            .unwrap_or_else(|_| Err("Model download failed".into()));
        lock(&inner.downloads).remove(&model);
        *lock(&download.result) = Some(result.clone());
        download.finished.notify_all();
        result
    }

    /// Queues a job and returns at once. Channels are 44.1 kHz. Jobs run one at a time; the GPU is shared.
    pub fn start(
        &self,
        job_id: String,
        left: Vec<f32>,
        right: Vec<f32>,
        meta: JobMeta,
        model: ModelId,
    ) -> Result<(), String> {
        let inner = &self.inner;
        if !is_job_id(&job_id) {
            return Err("Bad job id".into());
        }
        if left.len() != right.len() {
            return Err("Expected two equal-length Float32Array channels".into());
        }
        let rate = SAMPLE_RATE as usize;
        if left.len() < rate || left.len() > rate * MAX_SECONDS {
            return Err("Unsupported length".into());
        }
        if !inner.installed(model) {
            return Err("The vocal remover model isn\u{2019}t installed".into());
        }
        let mut state = lock(&inner.state);
        if state.shutdown {
            return Err("The vocal remover has shut down".into());
        }
        if !state.worker {
            let worker = inner.clone();
            std::thread::Builder::new()
                .name("separator".into())
                .spawn(move || worker.work())
                .map_err(|e| e.to_string())?;
            state.worker = true;
        }
        state.running.insert(job_id.clone(), meta);
        state.queue.push_back(Job { job_id, model, left, right });
        inner.wake.notify_all();
        Ok(())
    }

    pub fn cancel(&self, job_id: &str) {
        let mut state = lock(&self.inner.state);
        if state.running.contains_key(job_id) {
            state.cancelled.insert(job_id.to_string());
        }
    }

    /// Hands a finished job over (for the library) and forgets it.
    pub fn take(&self, job_id: &str) -> Option<FinishedJob> {
        lock(&self.inner.state).finished.remove(job_id)
    }

    pub fn discard(&self, job_id: &str) {
        if let Some(job) = self.take(job_id) {
            let _ = fs::remove_file(job.file);
        }
    }

    /// The path a temporary result is served from, if `name` is one of ours (`<job id>.wav`).
    pub fn temp_file(&self, name: &str) -> Option<PathBuf> {
        is_temp_name(name).then(|| self.inner.temp_dir.join(name))
    }

    /// Stops the worker after the chunk it's on, drops everything queued or unclaimed, and
    /// deletes the temporary results. Nothing is reported for the jobs this ends.
    pub fn shutdown(&self) {
        let inner = &self.inner;
        {
            let mut state = lock(&inner.state);
            state.shutdown = true;
            state.queue.clear();
            state.running.clear();
            state.finished.clear();
            inner.wake.notify_all();
        }
        clear_temp(&inner.temp_dir);
        let _ = fs::remove_dir(&inner.temp_dir);
    }
}

impl Drop for Separator {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Deletes the results in `dir`. Only files named like ours go, so pointing this at the
/// wrong folder costs nothing.
fn clear_temp(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_str().is_some_and(is_temp_name) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

impl Inner {
    fn model_path(&self, model: ModelId) -> PathBuf {
        self.models_dir.join(model.info().file)
    }

    fn installed(&self, model: ModelId) -> bool {
        fs::metadata(self.model_path(model)).is_ok_and(|m| m.len() == model.info().bytes)
    }

    /// A listener that panics must not take the worker down with it.
    fn emit(&self, event: Event) {
        let _ = catch_unwind(AssertUnwindSafe(|| (self.on_event)(event)));
    }

    /// The worker thread: one song at a time, and gone once it has been idle for a while.
    fn work(self: Arc<Self>) {
        let mut engine: Option<Engine> = None;
        loop {
            let job = {
                let mut state = lock(&self.state);
                let idle_since = Instant::now();
                loop {
                    if state.shutdown {
                        state.worker = false;
                        return;
                    }
                    if let Some(job) = state.queue.pop_front() {
                        break job;
                    }
                    let left = IDLE.saturating_sub(idle_since.elapsed());
                    if left.is_zero() {
                        state.worker = false;
                        return;
                    }
                    state = self.wake.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
                }
            };
            let started = Instant::now();
            let outcome = catch_unwind(AssertUnwindSafe(|| self.run(&mut engine, &job)));
            let ms = started.elapsed().as_millis() as f64;
            lock(&self.state).cancelled.remove(&job.job_id);
            match outcome {
                Ok(result) => self.finish(&job.job_id, result, ms),
                Err(_) => {
                    // whatever state the model was left in, don't reuse it
                    engine = None;
                    let lost: Vec<String> = {
                        let mut state = lock(&self.state);
                        state.queue.clear();
                        state.running.drain().map(|(job_id, _)| job_id).collect()
                    };
                    for job_id in lost {
                        self.emit(Event::Error {
                            job_id,
                            message: "The vocal remover stopped unexpectedly (panic)".into(),
                            cancelled: None,
                        });
                    }
                }
            }
        }
    }

    fn run(&self, engine: &mut Option<Engine>, job: &Job) -> Result<(Stereo, Device), SeparateError> {
        let mut is_cancelled = || {
            let state = lock(&self.state);
            state.shutdown || state.cancelled.contains(&job.job_id)
        };
        if is_cancelled() {
            return Err(SeparateError::Cancelled);
        }
        let info = job.model.info();
        let path = self.model_path(job.model);
        if engine.as_ref().is_none_or(|e| e.path != path) {
            // only one model fits comfortably in GPU memory next to everything else
            *engine = None;
            *engine = Some(Engine::load(&path, info.kind).map_err(SeparateError::Model)?);
        }
        let engine = engine.as_mut().expect("a loaded model");
        let device = engine.device;
        let gpu = device == Device::Gpu;
        let mut on_progress = |done: usize, total: usize| {
            if lock(&self.state).running.contains_key(&job.job_id) {
                self.emit(Event::Progress { job_id: job.job_id.clone(), done, total, device });
            }
        };
        let hooks = Hooks { on_progress: Some(&mut on_progress), is_cancelled: Some(&mut is_cancelled) };
        let res = match info.kind {
            ModelKind::Mel => remove_vocals(&job.left, &job.right, MEL_ROFORMER_KIM, engine, hooks),
            ModelKind::Mdx => separate(
                &job.left,
                &job.right,
                INST_HQ_5,
                engine,
                // on a GPU the extra passes cost seconds; on a CPU they'd cost minutes
                SeparateOptions { overlap: if gpu { 0.5 } else { 0.25 }, denoise: gpu },
                hooks,
            ),
        }?;
        Ok((res, device))
    }

    fn finish(&self, job_id: &str, result: Result<(Stereo, Device), SeparateError>, ms: f64) {
        let Some(meta) = lock(&self.state).running.remove(job_id) else { return };
        let (audio, device) = match result {
            Ok(done) => done,
            Err(error) => {
                return self.emit(Event::Error {
                    job_id: job_id.to_string(),
                    message: error.to_string(),
                    cancelled: Some(error == SeparateError::Cancelled),
                })
            }
        };
        let file = self.temp_dir.join(format!("{job_id}.wav"));
        if let Err(error) = fs::write(&file, encode_wav(&audio.left, &audio.right)) {
            return self.emit(Event::Error { job_id: job_id.to_string(), message: error.to_string(), cancelled: None });
        }
        let job = FinishedJob {
            job_id: job_id.to_string(),
            file,
            meta,
            peaks: waveform_peaks(&audio.left, &audio.right),
            duration_ms: js_round((audio.left.len() as f64 / SAMPLE_RATE as f64) * 1000.0) as u64,
        };
        let done = Event::Done {
            job_id: job.job_id.clone(),
            url: format!("{TEMP_URL}{job_id}.wav"),
            peaks: job.peaks.clone(),
            duration_ms: job.duration_ms,
            device,
            seconds: js_round(ms / 100.0) / 10.0,
        };
        {
            let mut state = lock(&self.state);
            if state.shutdown {
                drop(state);
                let _ = fs::remove_file(&job.file);
                return;
            }
            state.finished.insert(job.job_id.clone(), job);
        }
        self.emit(done);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payloads_match_what_the_page_expects() {
        let e = Event::ModelProgress { model: ModelId::Best, received: 12, total: 464_050_097 };
        assert_eq!(e.channel(), "sep:model-progress");
        assert_eq!(e.payload().to_string(), r#"{"model":"best","received":12,"total":464050097}"#);

        let e = Event::Progress { job_id: "abcdefgh".into(), done: 3, total: 9, device: Device::Gpu };
        assert_eq!(e.channel(), "sep:progress");
        assert_eq!(e.payload(), json!({ "jobId": "abcdefgh", "done": 3, "total": 9, "device": "gpu" }));

        let e = Event::Done {
            job_id: "abcdefgh".into(),
            url: format!("{TEMP_URL}abcdefgh.wav"),
            peaks: vec![0.0, 0.25, 1.0],
            duration_ms: 6000,
            device: Device::Cpu,
            seconds: 12.0,
        };
        assert_eq!(e.channel(), "sep:done");
        let mut keys: Vec<_> = e.payload().as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["device", "durationMs", "jobId", "peaks", "seconds", "url"]);
        assert_eq!(e.payload()["url"], "http://local.localhost/local-temp/abcdefgh.wav");
        // numbers are written as JSON.stringify writes them
        assert_eq!(e.payload()["peaks"].to_string(), "[0,0.25,1]");
        assert_eq!(e.payload()["seconds"].to_string(), "12");
        assert_eq!(e.payload()["durationMs"].to_string(), "6000");

        let e = Event::Error { job_id: "abcdefgh".into(), message: "cancelled".into(), cancelled: Some(true) };
        assert_eq!(e.channel(), "sep:error");
        assert_eq!(e.payload(), json!({ "jobId": "abcdefgh", "message": "cancelled", "cancelled": true }));
        let e = Event::Error { job_id: "abcdefgh".into(), message: "x".into(), cancelled: None };
        assert_eq!(e.payload(), json!({ "jobId": "abcdefgh", "message": "x" }));
    }

    #[test]
    fn can_be_shared_between_threads() {
        fn shared<T: Send + Sync>() {}
        shared::<Separator>();
    }

    #[test]
    fn names_are_validated_like_the_original() {
        assert!(is_job_id("abcdefgh"));
        assert!(is_job_id("A1-b2-C3-d4"));
        assert!(is_job_id(&"a".repeat(64)));
        assert!(!is_job_id("abcdefg"));
        assert!(!is_job_id(&"a".repeat(65)));
        assert!(!is_job_id("abcdefg_"));
        assert!(!is_job_id("../../etc"));
        assert!(!is_job_id("abcdefgé"));
        assert!(is_temp_name("abcdefgh.wav"));
        assert!(is_temp_name("abcdefgh.WAV"));
        assert!(!is_temp_name("abcdefgh.mp3"));
        assert!(!is_temp_name("abcdefg.wav"));
        assert!(!is_temp_name("..\\abcdefgh.wav"));
        assert!(!is_temp_name("a/bcdefgh.wav"));
        assert!(!is_temp_name(".wav"));
        assert!(!is_temp_name("é"));
    }
}
