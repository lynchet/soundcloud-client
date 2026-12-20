//! The maths against the TypeScript implementation this crate was ported from.
//! `data/ts-golden.json` holds samples of what `mdx.ts` / `roformer.ts` produced for the
//! inputs and the stand-in model below.

use sc_separator::mdx::{separate, Hooks, MdxConfig, SeparateOptions, Spectrogram, INST_HQ_5};
use sc_separator::roformer::{remove_vocals, RoformerConfig};
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("data/ts-golden.json")).unwrap()
}

fn floats(v: &Value) -> Vec<f32> {
    v.as_array().unwrap().iter().map(|x| x.as_f64().unwrap() as f32).collect()
}

fn indices(v: &Value) -> Vec<usize> {
    v.as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as usize).collect()
}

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

/// A "model" whose output depends on position, so any index slip shows up.
fn model(x: &[f32], batch: usize, out: &mut [f32]) -> Result<(), String> {
    let size = x.len() / batch;
    for b in 0..batch {
        for i in 0..size {
            out[b * size + i] = (x[b * size + i] as f64 * (0.25 + (0.5 * (i % 7) as f64) / 7.0)) as f32;
        }
    }
    Ok(())
}

fn assert_samples(got: &[f32], idx: &[usize], want: &[f32], tolerance: f32, what: &str) {
    assert_eq!(idx.len(), want.len());
    for (&i, &w) in idx.iter().zip(want) {
        assert!((got[i] - w).abs() <= tolerance, "{what}[{i}]: {} != {w}", got[i]);
    }
}

#[test]
fn spectrogram_matches_typescript() {
    let g = &golden()["spec"];
    let cfg = INST_HQ_5;
    let len = cfg.hop * (cfg.dim_t - 1);
    let (l, r) = song(len, 3);
    let mut out = vec![0f32; 4 * cfg.dim_f * cfg.dim_t];
    let mut spec = Spectrogram::new(cfg).unwrap();
    spec.forward(&l, &r, &mut out);
    assert_samples(&out, &indices(&g["idx"]), &floats(&g["fwd"]), 2e-5, "forward");
    let (mut bl, mut br) = (vec![0f32; len], vec![0f32; len]);
    spec.inverse(&out, &mut bl, &mut br);
    let idx = indices(&g["invIdx"]);
    assert_samples(&bl, &idx, &floats(&g["invL"]), 1e-6, "inverse left");
    assert_samples(&br, &idx, &floats(&g["invR"]), 1e-6, "inverse right");
}

#[test]
fn remove_vocals_matches_typescript() {
    let g = &golden()["roformer"];
    let cfg = RoformerConfig { n_fft: 64, hop: 16, chunk: 640, overlap: 2 };
    for n in [300usize, 641, 5003] {
        let g = &g[n.to_string()];
        let (l, r) = song(n, 11);
        let res = remove_vocals(&l, &r, cfg, &mut model, Hooks::default()).unwrap();
        let idx = indices(&g["idx"]);
        assert_samples(&res.left, &idx, &floats(&g["left"]), 1e-6, "left");
        assert_samples(&res.right, &idx, &floats(&g["right"]), 1e-6, "right");
    }
}

#[test]
fn separate_matches_typescript() {
    let g = &golden()["mdx"];
    let cfg = MdxConfig { n_fft: 64, hop: 16, dim_f: 32, dim_t: 16 };
    for (name, overlap, denoise) in [("gpu", 0.5, true), ("cpu", 0.25, false), ("odd", 0.37, false)] {
        let g = &g[name];
        let (l, r) = song(2001, 13);
        let mut chunks = 0;
        let mut on_progress = |_: usize, total: usize| chunks = total;
        let res = separate(
            &l,
            &r,
            cfg,
            &mut model,
            SeparateOptions { overlap, denoise },
            Hooks { on_progress: Some(&mut on_progress), is_cancelled: None },
        )
        .unwrap();
        assert_eq!(chunks as u64, g["chunks"].as_u64().unwrap(), "{name}");
        let idx = indices(&g["idx"]);
        assert_samples(&res.left, &idx, &floats(&g["left"]), 1e-6, name);
        assert_samples(&res.right, &idx, &floats(&g["right"]), 1e-6, name);
    }
}
