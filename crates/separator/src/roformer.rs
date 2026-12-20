//! Mel-Band RoFormer vocal removal: predicts the vocals chunk by chunk and subtracts them.

use crate::mdx::{with_pipe, Hooks, MdxConfig, ModelRunner, SeparateError, Slot, Spectrogram, Stereo};

/// A RoFormer separator that takes fixed-length chunks and predicts the vocal stem's spectrogram.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RoformerConfig {
    pub n_fft: usize,
    pub hop: usize,
    /// samples per chunk; a multiple of hop
    pub chunk: usize,
    /// how many chunks cover each sample (num_overlap in Music-Source-Separation-Training); 2 or more
    pub overlap: usize,
}

/// Kim's Mel-Band RoFormer (vocals), as exported to ONNX by audiojs: 8 s chunks at 44.1 kHz,
/// in `[1, 4, 1025, 801]` (L re, L im, R re, R im) and the vocals out in the same layout.
pub const MEL_ROFORMER_KIM: RoformerConfig = RoformerConfig { n_fft: 2048, hop: 441, chunk: 352_800, overlap: 2 };

/// The spectrogram the model takes: every bin, one frame per hop plus the centred last one.
pub fn roformer_shape(cfg: RoformerConfig) -> MdxConfig {
    MdxConfig { n_fft: cfg.n_fft, hop: cfg.hop, dim_f: cfg.n_fft / 2 + 1, dim_t: cfg.chunk / cfg.hop + 1 }
}

/// Removes the vocals from a song: predicts them chunk by chunk and subtracts them from the
/// mix, so whatever the model doesn't call voice stays exactly as it was.
///
/// Chunking follows Music-Source-Separation-Training's demix(), which these models were
/// trained and evaluated with: the song's ends are mirrored so the first and last seconds
/// get full context, chunks overlap and cross-fade linearly, and a short last chunk is
/// filled by mirroring rather than silence.
pub fn remove_vocals<R>(
    left: &[f32],
    right: &[f32],
    cfg: RoformerConfig,
    run: &mut R,
    mut hooks: Hooks<'_>,
) -> Result<Stereo, SeparateError>
where
    R: ModelRunner + Send + ?Sized,
{
    let chunk = cfg.chunk;
    let n = left.len();
    let step = chunk / cfg.overlap;
    let fade = chunk / 10;
    let border = if n > 2 * (chunk - step) { chunk - step } else { 0 };
    let total = n + 2 * border;

    let shape = roformer_shape(cfg);
    let mut spec = Spectrogram::new(shape).map_err(SeparateError::Model)?;
    let size = 4 * shape.dim_f * shape.dim_t;
    let mut part_l = vec![0f32; chunk];
    let mut part_r = vec![0f32; chunk];
    let mut vox_l = vec![0f32; total];
    let mut vox_r = vec![0f32; total];
    let mut weight = vec![0f32; total];
    let count = total.div_ceil(step);

    // the mix with `border` samples mirrored onto each end, read straight from the song
    let prepare = |c: usize, spec: &mut Spectrogram, part_l: &mut [f32], part_r: &mut [f32], buf: &mut [f32]| {
        let start = c * step;
        let len = chunk.min(total - start);
        for k in 0..len {
            let i = start + k;
            let j = if i < border {
                border - i
            } else if i - border >= n {
                2 * (n - 1) - (i - border)
            } else {
                i - border
            };
            part_l[k] = left[j];
            part_r[k] = right[j];
        }
        let mirror = 2 * len > chunk;
        for k in len..chunk {
            if mirror {
                let j = 2 * (len - 1) - k;
                part_l[k] = part_l[j];
                part_r[k] = part_r[j];
            } else {
                part_l[k] = 0.0;
                part_r[k] = 0.0;
            }
        }
        spec.forward(part_l, part_r, buf);
    };

    let mut pred = vec![0f32; size];
    if count > 0 {
        with_pipe(run, 1, |pipe| {
            // two sets of buffers: the next chunk's spectrogram is built while the model reads the current one
            let mut first = Slot { input: vec![0f32; size], output: vec![0f32; size] };
            let mut spare = Some(Slot { input: vec![0f32; size], output: vec![0f32; size] });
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
                // a NaN anywhere would spread through the whole frame; treat it as no voice
                for (p, &v) in pred.iter_mut().zip(slot.output.iter()) {
                    *p = if v.is_finite() { v } else { 0.0 };
                }
                spare = Some(slot);
                spec.inverse(&pred, &mut part_l, &mut part_r);

                let start = c * step;
                let len = chunk.min(total - start);
                let first = c == 0;
                let last = start + step >= total;
                for j in 0..len {
                    let w = if !first && j < fade {
                        j as f64 / (fade as f64 - 1.0)
                    } else if !last && j >= chunk - fade {
                        (chunk - 1 - j) as f64 / (fade as f64 - 1.0)
                    } else {
                        1.0
                    };
                    let at = start + j;
                    vox_l[at] = (vox_l[at] as f64 + part_l[j] as f64 * w) as f32;
                    vox_r[at] = (vox_r[at] as f64 + part_r[j] as f64 * w) as f32;
                    weight[at] = (weight[at] as f64 + w) as f32;
                }
                hooks.progress(c + 1, count);
            }
            Ok(())
        })?;
    }

    let mut inst_l = vec![0f32; n];
    let mut inst_r = vec![0f32; n];
    for i in 0..n {
        let w = weight[border + i] as f64;
        let k = if w > 1e-6 { 1.0 / w } else { 0.0 };
        inst_l[i] = (left[i] as f64 - vox_l[border + i] as f64 * k) as f32;
        inst_r[i] = (right[i] as f64 - vox_r[border + i] as f64 * k) as f32;
    }
    Ok(Stereo { left: inst_l, right: inst_r })
}

#[cfg(test)]
mod tests {
    use super::*;

    // small enough to run fast, same structure as the real model's settings
    const CFG: RoformerConfig = RoformerConfig { n_fft: 64, hop: 16, chunk: 640, overlap: 2 };

    fn song(n: usize, seed: u32) -> (Vec<f32>, Vec<f32>) {
        let mut s = seed;
        let mut next = || {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            (s as f64 / 4294967296.0 - 0.5) as f32
        };
        let l: Vec<f32> = (0..n).map(|_| next()).collect();
        let r: Vec<f32> = (0..n).map(|_| next()).collect();
        (l, r)
    }

    fn scaled(k: f64) -> impl FnMut(&[f32], usize, &mut [f32]) -> Result<(), String> + Send {
        move |x, _, out| {
            for (o, &v) in out.iter_mut().zip(x) {
                *o = (v as f64 * k) as f32;
            }
            Ok(())
        }
    }

    fn max_diff(a: &[f32], b: &[f32]) -> f32 {
        assert_eq!(a.len(), b.len());
        a.iter().zip(b).fold(0f32, |m, (x, y)| m.max((x - y).abs()))
    }

    fn times(a: &[f32], k: f64) -> Vec<f32> {
        a.iter().map(|&v| (v as f64 * k) as f32).collect()
    }

    #[test]
    fn roformer_shape_matches_the_mel_band_roformer_export() {
        assert_eq!(roformer_shape(MEL_ROFORMER_KIM), MdxConfig { n_fft: 2048, hop: 441, dim_f: 1025, dim_t: 801 });
    }

    // shorter than two borders (no mirroring), exactly one chunk, a short last chunk, many chunks
    const LENGTHS: [usize; 5] = [300, 640, 641, 1000, 5003];

    #[test]
    fn leaves_silence_when_the_model_calls_everything_voice() {
        for n in LENGTHS {
            let (l, r) = song(n, n as u32);
            let res = remove_vocals(&l, &r, CFG, &mut scaled(1.0), Hooks::default()).unwrap();
            assert_eq!(res.left.len(), n);
            assert!(max_diff(&res.left, &vec![0f32; n]) < 1e-4, "n={n}");
            assert!(max_diff(&res.right, &vec![0f32; n]) < 1e-4, "n={n}");
        }
    }

    #[test]
    fn keeps_the_mix_untouched_when_the_model_hears_no_voice() {
        for n in LENGTHS {
            let (l, r) = song(n, n as u32 + 1);
            let res = remove_vocals(&l, &r, CFG, &mut scaled(0.0), Hooks::default()).unwrap();
            assert_eq!(max_diff(&res.left, &l), 0.0, "n={n}");
            assert_eq!(max_diff(&res.right, &r), 0.0, "n={n}");
        }
    }

    #[test]
    fn blends_chunks_without_changing_the_level() {
        for n in LENGTHS {
            let (l, r) = song(n, n as u32 + 2);
            let res = remove_vocals(&l, &r, CFG, &mut scaled(0.25), Hooks::default()).unwrap();
            assert!(max_diff(&res.left, &times(&l, 0.75)) < 1e-4, "n={n}");
            assert!(max_diff(&res.right, &times(&r, 0.75)) < 1e-4, "n={n}");
        }
    }

    #[test]
    fn keeps_left_and_right_apart() {
        let n = 2000;
        let (l, _) = song(n, 7);
        let silent = vec![0f32; n];
        let res = remove_vocals(&l, &silent, CFG, &mut scaled(0.5), Hooks::default()).unwrap();
        assert!(max_diff(&res.right, &silent) < 1e-5);
        assert!(max_diff(&res.left, &times(&l, 0.5)) < 1e-4);
    }

    #[test]
    fn ignores_nan_from_the_model() {
        let (l, r) = song(1500, 7);
        let mut nan = |_: &[f32], _: usize, out: &mut [f32]| {
            out.fill(f32::NAN);
            Ok(())
        };
        let res = remove_vocals(&l, &r, CFG, &mut nan, Hooks::default()).unwrap();
        assert_eq!(max_diff(&res.left, &l), 0.0);
    }

    #[test]
    fn reports_each_chunk_and_can_be_cancelled() {
        let (l, r) = song(5000, 7);
        let mut seen: Vec<f64> = Vec::new();
        let mut on_progress = |done: usize, total: usize| seen.push(done as f64 / total as f64);
        remove_vocals(
            &l,
            &r,
            CFG,
            &mut scaled(0.0),
            Hooks { on_progress: Some(&mut on_progress), is_cancelled: None },
        )
        .unwrap();
        assert!(seen.len() > 5);
        assert_eq!(*seen.last().unwrap(), 1.0);
        let mut calls = 0;
        let mut is_cancelled = || {
            calls += 1;
            calls > 2
        };
        let err = remove_vocals(
            &l,
            &r,
            CFG,
            &mut scaled(0.0),
            Hooks { on_progress: None, is_cancelled: Some(&mut is_cancelled) },
        )
        .unwrap_err();
        assert_eq!(err, SeparateError::Cancelled);
    }
}
