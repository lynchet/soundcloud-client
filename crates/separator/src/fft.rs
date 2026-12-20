//! Complex FFT for any size made of 2, 3, 4 and 5 (MDX-Net uses 5120 = 4^5 · 5).
//! Iterative Stockham autosort, decimation in frequency: each stage reads one buffer
//! and writes the other in natural order, so there is no bit-reversal pass.

use std::f64::consts::PI;

struct Stage {
    radix: usize,
    m: usize,
    s: usize,
    cos: Vec<f64>,
    sin: Vec<f64>,
}

pub struct Fft {
    n: usize,
    stages: Vec<Stage>,
    work_re: Vec<f64>,
    work_im: Vec<f64>,
}

impl Fft {
    pub fn new(n: usize) -> Result<Fft, String> {
        let mut radices = Vec::new();
        let mut rest = n;
        if n == 0 {
            return Err(format!("FFT size {n} must factor into 2, 3 and 5"));
        }
        for r in [4usize, 2, 3, 5] {
            while rest.is_multiple_of(r) {
                radices.push(r);
                rest /= r;
            }
        }
        if rest != 1 {
            return Err(format!("FFT size {n} must factor into 2, 3 and 5"));
        }
        let mut stages = Vec::with_capacity(radices.len());
        let mut len = n;
        let mut s = 1;
        for radix in radices {
            let m = len / radix;
            // twiddle w^(p·k) with w = e^(-2πi/len), for p < m and 1 <= k < radix
            let mut cos = vec![0.0; m * (radix - 1)];
            let mut sin = vec![0.0; m * (radix - 1)];
            for p in 0..m {
                for k in 1..radix {
                    let a = (-2.0 * PI * p as f64 * k as f64) / len as f64;
                    cos[p * (radix - 1) + k - 1] = a.cos();
                    sin[p * (radix - 1) + k - 1] = a.sin();
                }
            }
            stages.push(Stage { radix, m, s, cos, sin });
            len = m;
            s *= radix;
        }
        Ok(Fft { n, stages, work_re: vec![0.0; n], work_im: vec![0.0; n] })
    }

    pub fn len(&self) -> usize {
        self.n
    }

    pub fn is_empty(&self) -> bool {
        self.n == 0
    }

    /// In-place forward transform (unscaled).
    pub fn forward(&mut self, re: &mut [f64], im: &mut [f64]) {
        let n = self.n;
        let (re, im) = (&mut re[..n], &mut im[..n]);
        let (work_re, work_im) = (&mut self.work_re[..n], &mut self.work_im[..n]);
        let mut in_place = true;
        for st in &self.stages {
            if in_place {
                stage(st, re, im, work_re, work_im);
            } else {
                stage(st, work_re, work_im, re, im);
            }
            in_place = !in_place;
        }
        if !in_place {
            re.copy_from_slice(work_re);
            im.copy_from_slice(work_im);
        }
    }

    /// In-place inverse transform, scaled by 1/n.
    pub fn inverse(&mut self, re: &mut [f64], im: &mut [f64]) {
        let n = self.n;
        for v in &mut im[..n] {
            *v = -*v;
        }
        self.forward(re, im);
        let k = 1.0 / n as f64;
        for i in 0..n {
            re[i] *= k;
            im[i] = -im[i] * k;
        }
    }
}

fn stage(st: &Stage, xr: &[f64], xi: &[f64], yr: &mut [f64], yi: &mut [f64]) {
    let Stage { radix, m, s, ref cos, ref sin } = *st;
    let step = s * m;
    match radix {
        4 => {
            for p in 0..m {
                let t = p * 3;
                let (c1, s1, c2, s2, c3, s3) = (cos[t], sin[t], cos[t + 1], sin[t + 1], cos[t + 2], sin[t + 2]);
                for q in 0..s {
                    let i0 = q + s * p;
                    let (ar, ai) = (xr[i0], xi[i0]);
                    let (br, bi) = (xr[i0 + step], xi[i0 + step]);
                    let (cr, ci) = (xr[i0 + 2 * step], xi[i0 + 2 * step]);
                    let (dr, di) = (xr[i0 + 3 * step], xi[i0 + 3 * step]);
                    let (apcr, apci) = (ar + cr, ai + ci);
                    let (amcr, amci) = (ar - cr, ai - ci);
                    let (bpdr, bpdi) = (br + dr, bi + di);
                    // -i·(b - d)
                    let (jbdr, jbdi) = (bi - di, dr - br);
                    let o = q + s * 4 * p;
                    yr[o] = apcr + bpdr;
                    yi[o] = apci + bpdi;
                    let (r, i) = (amcr + jbdr, amci + jbdi);
                    yr[o + s] = r * c1 - i * s1;
                    yi[o + s] = r * s1 + i * c1;
                    let (r, i) = (apcr - bpdr, apci - bpdi);
                    yr[o + 2 * s] = r * c2 - i * s2;
                    yi[o + 2 * s] = r * s2 + i * c2;
                    let (r, i) = (amcr - jbdr, amci - jbdi);
                    yr[o + 3 * s] = r * c3 - i * s3;
                    yi[o + 3 * s] = r * s3 + i * c3;
                }
            }
        }
        2 => {
            for p in 0..m {
                let (c1, s1) = (cos[p], sin[p]);
                for q in 0..s {
                    let i0 = q + s * p;
                    let (ar, ai) = (xr[i0], xi[i0]);
                    let (br, bi) = (xr[i0 + step], xi[i0 + step]);
                    let o = q + s * 2 * p;
                    yr[o] = ar + br;
                    yi[o] = ai + bi;
                    let (r, i) = (ar - br, ai - bi);
                    yr[o + s] = r * c1 - i * s1;
                    yi[o + s] = r * s1 + i * c1;
                }
            }
        }
        5 => {
            let c1 = ((2.0 * PI) / 5.0).cos();
            let c2 = ((4.0 * PI) / 5.0).cos();
            let s1 = ((2.0 * PI) / 5.0).sin();
            let s2 = ((4.0 * PI) / 5.0).sin();
            for p in 0..m {
                let t = p * 4;
                for q in 0..s {
                    let i0 = q + s * p;
                    let (x0r, x0i) = (xr[i0], xi[i0]);
                    let (x1r, x1i) = (xr[i0 + step], xi[i0 + step]);
                    let (x2r, x2i) = (xr[i0 + 2 * step], xi[i0 + 2 * step]);
                    let (x3r, x3i) = (xr[i0 + 3 * step], xi[i0 + 3 * step]);
                    let (x4r, x4i) = (xr[i0 + 4 * step], xi[i0 + 4 * step]);
                    let (t1r, t1i) = (x1r + x4r, x1i + x4i);
                    let (t2r, t2i) = (x2r + x3r, x2i + x3i);
                    let (t3r, t3i) = (x1r - x4r, x1i - x4i);
                    let (t4r, t4i) = (x2r - x3r, x2i - x3i);
                    let (a1r, a1i) = (x0r + c1 * t1r + c2 * t2r, x0i + c1 * t1i + c2 * t2i);
                    let (a2r, a2i) = (x0r + c2 * t1r + c1 * t2r, x0i + c2 * t1i + c1 * t2i);
                    let (b1r, b1i) = (s1 * t3r + s2 * t4r, s1 * t3i + s2 * t4i);
                    let (b2r, b2i) = (s2 * t3r - s1 * t4r, s2 * t3i - s1 * t4i);
                    let o = q + s * 5 * p;
                    yr[o] = x0r + t1r + t2r;
                    yi[o] = x0i + t1i + t2i;
                    // y1 = a1 - i·b1, y2 = a2 - i·b2, y3 = a2 + i·b2, y4 = a1 + i·b1, then twiddles
                    let (r, i) = (a1r + b1i, a1i - b1r);
                    yr[o + s] = r * cos[t] - i * sin[t];
                    yi[o + s] = r * sin[t] + i * cos[t];
                    let (r, i) = (a2r + b2i, a2i - b2r);
                    yr[o + 2 * s] = r * cos[t + 1] - i * sin[t + 1];
                    yi[o + 2 * s] = r * sin[t + 1] + i * cos[t + 1];
                    let (r, i) = (a2r - b2i, a2i + b2r);
                    yr[o + 3 * s] = r * cos[t + 2] - i * sin[t + 2];
                    yi[o + 3 * s] = r * sin[t + 2] + i * cos[t + 2];
                    let (r, i) = (a1r - b1i, a1i + b1r);
                    yr[o + 4 * s] = r * cos[t + 3] - i * sin[t + 3];
                    yi[o + 4 * s] = r * sin[t + 3] + i * cos[t + 3];
                }
            }
        }
        _ => {
            // generic small-prime butterfly (3)
            const MAX: usize = 5;
            debug_assert!(radix <= MAX);
            let mut wr = [0.0f64; MAX];
            let mut wi = [0.0f64; MAX];
            for k in 0..radix {
                let a = (-2.0 * PI * k as f64) / radix as f64;
                wr[k] = a.cos();
                wi[k] = a.sin();
            }
            let mut in_r = [0.0f64; MAX];
            let mut in_i = [0.0f64; MAX];
            for p in 0..m {
                for q in 0..s {
                    let i0 = q + s * p;
                    for j in 0..radix {
                        in_r[j] = xr[i0 + j * step];
                        in_i[j] = xi[i0 + j * step];
                    }
                    let o = q + s * radix * p;
                    for k in 0..radix {
                        let mut r = 0.0;
                        let mut i = 0.0;
                        for j in 0..radix {
                            let w = (j * k) % radix;
                            r += in_r[j] * wr[w] - in_i[j] * wi[w];
                            i += in_r[j] * wi[w] + in_i[j] * wr[w];
                        }
                        if k > 0 {
                            let t = p * (radix - 1) + k - 1;
                            let tr = r * cos[t] - i * sin[t];
                            i = r * sin[t] + i * cos[t];
                            r = tr;
                        }
                        yr[o + k * s] = r;
                        yi[o + k * s] = i;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn naive_dft(re: &[f64], im: &[f64]) -> (Vec<f64>, Vec<f64>) {
        let n = re.len();
        let mut out_r = vec![0.0; n];
        let mut out_i = vec![0.0; n];
        for k in 0..n {
            let (mut sr, mut si) = (0.0, 0.0);
            for j in 0..n {
                let a = (-2.0 * PI * j as f64 * k as f64) / n as f64;
                sr += re[j] * a.cos() - im[j] * a.sin();
                si += re[j] * a.sin() + im[j] * a.cos();
            }
            out_r[k] = sr;
            out_i[k] = si;
        }
        (out_r, out_i)
    }

    /// The test suite's LCG: the same sequence the TypeScript tests use.
    pub(crate) fn random(n: usize, seed: u32) -> (Vec<f64>, Vec<f64>) {
        let mut s = seed;
        let mut next = || {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            s as f64 / 4294967296.0 - 0.5
        };
        let a: Vec<f64> = (0..n).map(|_| next()).collect();
        let b: Vec<f64> = (0..n).map(|_| next()).collect();
        (a, b)
    }

    #[test]
    fn matches_a_direct_dft() {
        for n in [2usize, 3, 4, 5, 8, 12, 20, 30, 60, 1024, 5120] {
            let (mut re, mut im) = random(n, n as u32);
            let (want_r, want_i) = naive_dft(&re, &im);
            let mut fft = Fft::new(n).unwrap();
            fft.forward(&mut re, &mut im);
            let mut err = 0.0f64;
            for i in 0..n {
                err = err.max((re[i] - want_r[i]).abs()).max((im[i] - want_i[i]).abs());
            }
            assert!(err < 1e-9 * n as f64, "n={n} err={err}");
        }
    }

    #[test]
    fn inverts_itself() {
        let (mut re, mut im) = random(5120, 7);
        let r0 = re.clone();
        let i0 = im.clone();
        let mut fft = Fft::new(5120).unwrap();
        fft.forward(&mut re, &mut im);
        fft.inverse(&mut re, &mut im);
        for i in 0..5120 {
            // toBeCloseTo(x, 10)
            assert!((re[i] - r0[i]).abs() < 0.5e-10);
            assert!((im[i] - i0[i]).abs() < 0.5e-10);
        }
    }

    #[test]
    fn rejects_sizes_with_other_prime_factors() {
        assert!(Fft::new(7 * 8).is_err());
    }
}
