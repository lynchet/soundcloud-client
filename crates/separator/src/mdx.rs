//! MDX-Net separation: the STFT/iSTFT the models were trained with, and the chunked
//! overlap-add driver.

use std::f64::consts::PI;
use std::fmt;
use std::sync::mpsc::{channel, Receiver, Sender};

use crate::fft::Fft;

/// Shape of a spectrogram model: FFT size, hop, and the bins × frames it takes.
/// For MDX-Net these come from UVR's model data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MdxConfig {
    pub n_fft: usize,
    pub hop: usize,
    pub dim_f: usize,
    pub dim_t: usize,
}

/// UVR-MDX-NET Inst HQ 5: full band, instrumental as the primary stem.
pub const INST_HQ_5: MdxConfig = MdxConfig { n_fft: 5120, hop: 1024, dim_f: 2560, dim_t: 256 };

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SeparateOptions {
    /// fraction each chunk overlaps the next; more is smoother and slower
    pub overlap: f64,
    /// also run the model on the inverted spectrum and average: cancels model noise, 2x cost
    pub denoise: bool,
}

/// Optional callbacks of a separation run.
#[derive(Default)]
pub struct Hooks<'a> {
    pub on_progress: Option<&'a mut dyn FnMut(usize, usize)>,
    pub is_cancelled: Option<&'a mut dyn FnMut() -> bool>,
}

impl Hooks<'_> {
    pub(crate) fn cancelled(&mut self) -> bool {
        self.is_cancelled.as_mut().is_some_and(|f| f())
    }

    pub(crate) fn progress(&mut self, done: usize, total: usize) {
        if let Some(f) = self.on_progress.as_mut() {
            f(done, total);
        }
    }
}

/// Runs the network on a `[batch, 4, dimF, dimT]` spectrogram and writes the same shape to `output`.
pub trait ModelRunner {
    fn run(&mut self, input: &[f32], batch: usize, output: &mut [f32]) -> Result<(), String>;
}

impl<F: FnMut(&[f32], usize, &mut [f32]) -> Result<(), String>> ModelRunner for F {
    fn run(&mut self, input: &[f32], batch: usize, output: &mut [f32]) -> Result<(), String> {
        self(input, batch, output)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeparateError {
    /// The job was cancelled between chunks. Displays as `cancelled`.
    Cancelled,
    /// The model (or its setup) failed; carries the message.
    Model(String),
}

impl fmt::Display for SeparateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SeparateError::Cancelled => f.write_str("cancelled"),
            SeparateError::Model(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for SeparateError {}

#[derive(Debug, Clone, PartialEq)]
pub struct Stereo {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
}

/// STFT / iSTFT with the conventions MDX-Net was trained with (torch.stft, center=True,
/// reflect padding, periodic Hann). Left and right are packed into one complex FFT.
pub struct Spectrogram {
    cfg: MdxConfig,
    pub bins: usize,
    fft: Fft,
    window: Vec<f64>,
    re: Vec<f64>,
    im: Vec<f64>,
    acc_l: Vec<f64>,
    acc_r: Vec<f64>,
    env: Vec<f64>,
}

impl Spectrogram {
    pub fn new(cfg: MdxConfig) -> Result<Spectrogram, String> {
        let n = cfg.n_fft;
        let fft = Fft::new(n)?;
        let window = (0..n).map(|i| 0.5 - 0.5 * ((2.0 * PI * i as f64) / n as f64).cos()).collect();
        Ok(Spectrogram {
            cfg,
            bins: n / 2 + 1,
            fft,
            window,
            re: vec![0.0; n],
            im: vec![0.0; n],
            acc_l: Vec::new(),
            acc_r: Vec::new(),
            env: Vec::new(),
        })
    }

    /// chunk (length hop·(dimT-1)) → model input `[4, dimF, dimT]`: L re, L im, R re, R im
    pub fn forward(&mut self, left: &[f32], right: &[f32], out: &mut [f32]) {
        let MdxConfig { n_fft, hop, dim_f, dim_t } = self.cfg;
        let len = left.len() as isize;
        let pad = (n_fft / 2) as isize;
        let plane = dim_f * dim_t;
        let (re, im, window) = (&mut self.re[..n_fft], &mut self.im[..n_fft], &self.window[..n_fft]);
        for t in 0..dim_t {
            let start = (t * hop) as isize - pad;
            for n in 0..n_fft {
                // torch "reflect": mirrors without repeating the edge sample
                let mut j = start + n as isize;
                if j < 0 {
                    j = -j;
                } else if j >= len {
                    j = 2 * (len - 1) - j;
                }
                let w = window[n];
                re[n] = left[j as usize] as f64 * w;
                im[n] = right[j as usize] as f64 * w;
            }
            self.fft.forward(re, im);
            for f in 0..dim_f {
                // unpack the two real spectra from Z = FFT(l + i·r)
                let g = if f == 0 { 0 } else { n_fft - f };
                let (zr, zi, cr, ci) = (re[f], im[f], re[g], -im[g]);
                let at = f * dim_t + t;
                out[at] = ((zr + cr) / 2.0) as f32; // L re
                out[plane + at] = ((zi + ci) / 2.0) as f32; // L im
                out[2 * plane + at] = ((zi - ci) / 2.0) as f32; // R re
                out[3 * plane + at] = (-(zr - cr) / 2.0) as f32; // R im
            }
        }
    }

    /// model output `[4, dimF, dimT]` → chunk; bins above dimF are taken as silent
    pub fn inverse(&mut self, spec: &[f32], left: &mut [f32], right: &mut [f32]) {
        let MdxConfig { n_fft, hop, dim_f, dim_t } = self.cfg;
        let len = left.len();
        let pad = n_fft / 2;
        let total = len + 2 * pad;
        for acc in [&mut self.acc_l, &mut self.acc_r, &mut self.env] {
            acc.clear();
            acc.resize(total, 0.0);
        }
        let (acc_l, acc_r, env) = (&mut self.acc_l[..], &mut self.acc_r[..], &mut self.env[..]);
        let (re, im, window) = (&mut self.re[..n_fft], &mut self.im[..n_fft], &self.window[..n_fft]);
        let plane = dim_f * dim_t;
        for t in 0..dim_t {
            re.fill(0.0);
            im.fill(0.0);
            for f in 0..dim_f {
                let at = f * dim_t + t;
                let (lr, li, rr, ri) = (
                    spec[at] as f64,
                    spec[plane + at] as f64,
                    spec[2 * plane + at] as f64,
                    spec[3 * plane + at] as f64,
                );
                if f == 0 || f == n_fft / 2 {
                    // a real signal's DC and Nyquist bins are real; like irfft, drop any imaginary part
                    re[f] = lr;
                    im[f] = rr;
                    continue;
                }
                // Z = XL + i·XR, plus the mirrored half so the result is l + i·r
                re[f] = lr - ri;
                im[f] = li + rr;
                let g = n_fft - f;
                re[g] = lr + ri;
                im[g] = -li + rr;
            }
            self.fft.inverse(re, im);
            let start = t * hop;
            let (al, ar, e) = (
                &mut acc_l[start..start + n_fft],
                &mut acc_r[start..start + n_fft],
                &mut env[start..start + n_fft],
            );
            for n in 0..n_fft {
                let w = window[n];
                al[n] += re[n] * w;
                ar[n] += im[n] * w;
                e[n] += w * w;
            }
        }
        for i in 0..len {
            let e = env[i + pad];
            let k = if e > 1e-11 { 1.0 / e } else { 0.0 };
            left[i] = (acc_l[i + pad] * k) as f32;
            right[i] = (acc_r[i + pad] * k) as f32;
        }
    }
}

/// `Math.round`: halves go up, not away from zero.
pub(crate) fn js_round(x: f64) -> f64 {
    let r = x.floor();
    if x - r >= 0.5 {
        r + 1.0
    } else {
        r
    }
}

/// One model call's buffers. They travel to the model thread and back, so nothing is copied.
pub(crate) struct Slot {
    pub input: Vec<f32>,
    pub output: Vec<f32>,
}

/// The model runs on its own thread so the next chunk's spectrogram is built, and the last
/// chunk's is turned back into audio, while the network is busy.
pub(crate) struct Pipe {
    jobs: Sender<Slot>,
    done: Receiver<(Slot, Result<(), String>)>,
}

impl Pipe {
    pub fn submit(&self, slot: Slot) {
        // a dead model thread shows up as an error on the next wait()
        let _ = self.jobs.send(slot);
    }

    pub fn wait(&self) -> Result<Slot, SeparateError> {
        match self.done.recv() {
            Ok((slot, Ok(()))) => Ok(slot),
            Ok((_, Err(message))) => Err(SeparateError::Model(message)),
            Err(_) => Err(SeparateError::Model("The model stopped unexpectedly".into())),
        }
    }
}

pub(crate) fn with_pipe<R, T>(
    run: &mut R,
    batch: usize,
    body: impl FnOnce(&Pipe) -> Result<T, SeparateError>,
) -> Result<T, SeparateError>
where
    R: ModelRunner + Send + ?Sized,
{
    std::thread::scope(|scope| {
        let (jobs, job_rx) = channel::<Slot>();
        let (done_tx, done) = channel();
        std::thread::Builder::new()
            .name("separator-model".into())
            .spawn_scoped(scope, move || {
                for mut slot in job_rx {
                    let result = run.run(&slot.input, batch, &mut slot.output);
                    if done_tx.send((slot, result)).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| SeparateError::Model(e.to_string()))?;
        // the pipe is dropped when the body returns, which lets the model thread finish
        body(&Pipe { jobs, done })
    })
}

/// Copies `src[from..from + dst.len()]` into `dst`, with silence wherever that range falls
/// outside `src` (`from` may be negative).
fn copy_padded(src: &[f32], from: isize, dst: &mut [f32]) {
    let len = src.len() as isize;
    let lo = (-from).clamp(0, dst.len() as isize) as usize;
    let hi = (len - from).clamp(lo as isize, dst.len() as isize) as usize;
    dst[..lo].fill(0.0);
    if hi > lo {
        let s = (from + lo as isize) as usize;
        dst[lo..hi].copy_from_slice(&src[s..s + (hi - lo)]);
    }
    dst[hi..].fill(0.0);
}

/// Splits a song into overlapping chunks the model can take, runs each, and blends the
/// results with Hann weights so chunk edges (where the model has the least context)
/// never dominate. Returns the model's primary stem.
pub fn separate<R>(
    left: &[f32],
    right: &[f32],
    cfg: MdxConfig,
    run: &mut R,
    opts: SeparateOptions,
    mut hooks: Hooks<'_>,
) -> Result<Stereo, SeparateError>
where
    R: ModelRunner + Send + ?Sized,
{
    let chunk = cfg.hop * (cfg.dim_t - 1);
    let step = cfg.hop.max(js_round(chunk as f64 * (1.0 - opts.overlap)) as usize);
    let lead = chunk - step;
    let len = left.len();
    let count = (((lead + len + lead).saturating_sub(chunk)).div_ceil(step) + 1).max(1);
    let total = (count - 1) * step + chunk;

    let mut out_l = vec![0f32; total];
    let mut out_r = vec![0f32; total];
    let mut weight = vec![0f32; total];
    let hann: Vec<f32> =
        (0..chunk).map(|i| (0.5 - 0.5 * ((2.0 * PI * i as f64) / (chunk as f64 - 1.0)).cos()) as f32).collect();

    let mut spec = Spectrogram::new(cfg).map_err(SeparateError::Model)?;
    let plane = cfg.dim_f * cfg.dim_t;
    let size = 4 * plane;
    let batch = if opts.denoise { 2 } else { 1 };
    let mut part_l = vec![0f32; chunk];
    let mut part_r = vec![0f32; chunk];
    let mut pred = vec![0f32; size];

    // the mix sits `lead` samples into a silent canvas of `total` samples
    let prepare = |c: usize, spec: &mut Spectrogram, part_l: &mut [f32], part_r: &mut [f32], buf: &mut [f32]| {
        let from = (c * step) as isize - lead as isize;
        copy_padded(left, from, part_l);
        copy_padded(right, from, part_r);
        spec.forward(part_l, part_r, buf);
        // MDX-Net is trained with the lowest three bins silenced
        for ch in 0..4 {
            buf[ch * plane..ch * plane + 3 * cfg.dim_t].fill(0.0);
        }
        if opts.denoise {
            let (pos, neg) = buf.split_at_mut(size);
            for (n, p) in neg.iter_mut().zip(pos.iter()) {
                *n = -*p;
            }
        }
    };

    with_pipe(run, batch, |pipe| {
        // two sets of buffers: the next chunk's spectrogram is built while the model reads the current one
        let mut first = Slot { input: vec![0f32; size * batch], output: vec![0f32; size * batch] };
        let mut spare = Some(Slot { input: vec![0f32; size * batch], output: vec![0f32; size * batch] });
        prepare(0, &mut spec, &mut part_l, &mut part_r, &mut first.input);
        pipe.submit(first);
        for c in 0..count {
            if hooks.cancelled() {
                return Err(SeparateError::Cancelled);
            }
            let next = if c + 1 < count {
                let mut slot = spare.take().expect("a free buffer");
                prepare(c + 1, &mut spec, &mut part_l, &mut part_r, &mut slot.input);
                Some(slot)
            } else {
                None
            };
            let slot = pipe.wait()?;
            if let Some(next) = next {
                pipe.submit(next);
            }
            let out = &slot.output;
            if opts.denoise {
                for i in 0..size {
                    pred[i] = (0.5 * (out[i] as f64 - out[size + i] as f64)) as f32;
                }
            } else {
                pred.copy_from_slice(&out[..size]);
            }
            spare = Some(slot);
            spec.inverse(&pred, &mut part_l, &mut part_r);
            let start = c * step;
            let (ol, or, wt) =
                (&mut out_l[start..start + chunk], &mut out_r[start..start + chunk], &mut weight[start..start + chunk]);
            for i in 0..chunk {
                let w = hann[i] as f64;
                ol[i] = (ol[i] as f64 + part_l[i] as f64 * w) as f32;
                or[i] = (or[i] as f64 + part_r[i] as f64 * w) as f32;
                wt[i] = (wt[i] as f64 + w) as f32;
            }
            hooks.progress(c + 1, count);
        }
        Ok(())
    })?;

    let mut res_l = vec![0f32; len];
    let mut res_r = vec![0f32; len];
    for i in 0..len {
        let w = weight[lead + i] as f64;
        let k = if w > 1e-6 { 1.0 / w } else { 0.0 };
        res_l[i] = (out_l[lead + i] as f64 * k) as f32;
        res_r[i] = (out_r[lead + i] as f64 * k) as f32;
    }
    Ok(Stereo { left: res_l, right: res_r })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fft::tests::random;

    /// `expect(a).toBeCloseTo(b, digits)`
    fn close(a: f64, b: f64, digits: i32) -> bool {
        (a - b).abs() < 0.5 * 10f64.powi(-digits)
    }

    #[test]
    fn spectrogram_matches_a_direct_windowed_dft_for_an_inner_frame_both_channels() {
        let cfg = INST_HQ_5;
        let len = cfg.hop * (cfg.dim_t - 1);
        let (l64, r64) = random(len, 3);
        let left: Vec<f32> = l64.iter().map(|&v| v as f32).collect();
        let right: Vec<f32> = r64.iter().map(|&v| v as f32).collect();
        let mut out = vec![0f32; 4 * cfg.dim_f * cfg.dim_t];
        Spectrogram::new(cfg).unwrap().forward(&left, &right, &mut out);
        let t = 40;
        let plane = cfg.dim_f * cfg.dim_t;
        for f in [0usize, 1, 17, 440, 2559] {
            for (ch, sig) in [(0usize, &left), (1, &right)] {
                let (mut sr, mut si) = (0.0f64, 0.0f64);
                for n in 0..cfg.n_fft {
                    let w = 0.5 - 0.5 * ((2.0 * PI * n as f64) / cfg.n_fft as f64).cos();
                    let x = sig[t * cfg.hop - cfg.n_fft / 2 + n] as f64 * w;
                    let a = (-2.0 * PI * f as f64 * n as f64) / cfg.n_fft as f64;
                    sr += x * a.cos();
                    si += x * a.sin();
                }
                let at = f * cfg.dim_t + t;
                assert!(close(out[2 * ch * plane + at] as f64, sr, 2), "re f={f} ch={ch}");
                assert!(close(out[(2 * ch + 1) * plane + at] as f64, si, 2), "im f={f} ch={ch}");
            }
        }
    }

    #[test]
    fn separate_reconstructs_the_input_when_the_model_passes_the_spectrum_through() {
        let rate = 44100usize;
        let len = rate * 13 + 777;
        let mut left = vec![0f32; len];
        let mut right = vec![0f32; len];
        for i in 0..len {
            let x = i as f64;
            left[i] = (0.4 * ((2.0 * PI * 440.0 * x) / rate as f64).sin()
                + 0.2 * ((2.0 * PI * 3150.0 * x) / rate as f64).sin()) as f32;
            right[i] = (0.3 * ((2.0 * PI * 1234.0 * x) / rate as f64).sin()) as f32;
        }
        let size = 4 * INST_HQ_5.dim_f * INST_HQ_5.dim_t;
        let mut calls = 0;
        for denoise in [false, true] {
            let mut model = |input: &[f32], batch: usize, output: &mut [f32]| {
                calls += 1;
                assert_eq!(input.len(), size * batch);
                output.copy_from_slice(input);
                Ok(())
            };
            let mut on_progress = |_: usize, _: usize| {};
            let res = separate(
                &left,
                &right,
                INST_HQ_5,
                &mut model,
                SeparateOptions { overlap: 0.5, denoise },
                Hooks { on_progress: Some(&mut on_progress), is_cancelled: None },
            )
            .unwrap();
            assert_eq!(res.left.len(), len);
            // the hard start/stop of the test tone puts energy in the lowest bins, which MDX
            // silences by design, so the very edges differ slightly; everything else is exact
            let edge = rate / 4;
            let (mut inner, mut edges) = (0f32, 0f32);
            for i in 0..len {
                let e = (res.left[i] - left[i]).abs().max((res.right[i] - right[i]).abs());
                if i < edge || i >= len - edge {
                    edges = edges.max(e);
                } else {
                    inner = inner.max(e);
                }
            }
            // denoise inverts the second pass; with an identity "model" that cancels to the same result
            assert!(inner < 1e-4, "inner={inner}");
            assert!(edges < 2e-2, "edges={edges}");
        }
        assert!(calls > 2);
    }

    #[test]
    fn separate_stops_between_chunks_when_cancelled() {
        let len = 44100 * 20;
        let zeros = vec![0f32; len];
        let mut n = 0;
        let mut is_cancelled = || {
            n += 1;
            n > 2
        };
        let mut model = |input: &[f32], _: usize, output: &mut [f32]| {
            output.copy_from_slice(input);
            Ok(())
        };
        let err = separate(
            &zeros,
            &zeros,
            INST_HQ_5,
            &mut model,
            SeparateOptions { overlap: 0.5, denoise: false },
            Hooks { on_progress: None, is_cancelled: Some(&mut is_cancelled) },
        )
        .unwrap_err();
        assert_eq!(err, SeparateError::Cancelled);
        assert_eq!(err.to_string(), "cancelled");
    }

    #[test]
    fn copy_padded_fills_silence_outside_the_source() {
        let src = [1f32, 2.0, 3.0];
        let mut dst = [9f32; 5];
        copy_padded(&src, -1, &mut dst);
        assert_eq!(dst, [0.0, 1.0, 2.0, 3.0, 0.0]);
        copy_padded(&src, 2, &mut dst);
        assert_eq!(dst, [3.0, 0.0, 0.0, 0.0, 0.0]);
        copy_padded(&src, -7, &mut dst);
        assert_eq!(dst, [0.0; 5]);
        copy_padded(&src, 5, &mut dst);
        assert_eq!(dst, [0.0; 5]);
    }

    #[test]
    fn js_round_rounds_halves_up() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(-2.6), -3.0);
        assert_eq!(js_round(0.49999999999999994), 0.0);
    }
}
