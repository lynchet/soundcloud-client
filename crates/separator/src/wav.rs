//! The finished audio as a file and as a waveform outline.

use crate::mdx::js_round;

pub const SAMPLE_RATE: u32 = 44_100;
const PEAK_BARS: usize = 360;

/// 16-bit stereo WAV; scaled down only if the separated audio would clip.
pub fn encode_wav(left: &[f32], right: &[f32]) -> Vec<u8> {
    let frames = left.len();
    let mut peak = 0f64;
    // Math.max: one NaN makes the peak NaN, which then never counts as clipping
    let mut nan = false;
    for i in 0..frames {
        let (l, r) = (left[i].abs() as f64, right[i].abs() as f64);
        nan |= l.is_nan() || r.is_nan();
        peak = peak.max(l).max(r);
    }
    let gain = if !nan && peak > 0.999 { 0.999 / peak } else { 1.0 };
    let data = (frames * 4) as u32;
    let mut buf = Vec::with_capacity(44 + frames * 4);
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&(36 + data).to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes());
    buf.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    buf.extend_from_slice(&(SAMPLE_RATE * 4).to_le_bytes());
    buf.extend_from_slice(&4u16.to_le_bytes());
    buf.extend_from_slice(&16u16.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data.to_le_bytes());
    // a NaN sample is written as silence
    let sample = |v: f32| js_round(v as f64 * gain * 32767.0).clamp(-32768.0, 32767.0) as i16;
    for i in 0..frames {
        buf.extend_from_slice(&sample(left[i]).to_le_bytes());
        buf.extend_from_slice(&sample(right[i]).to_le_bytes());
    }
    buf
}

/// 360 bars of the mono mix's peak level, each 0..1 to three decimals, the loudest at 1.
pub fn waveform_peaks(left: &[f32], right: &[f32]) -> Vec<f64> {
    let len = left.len();
    let step = len as f64 / PEAK_BARS as f64;
    let mut out = Vec::with_capacity(PEAK_BARS);
    let mut max = 0f64;
    let mut nan = false;
    for b in 0..PEAK_BARS {
        let mut peak = 0f64;
        let end = (((b + 1) as f64 * step).floor() as usize).min(len);
        let mut i = (b as f64 * step).floor() as usize;
        while i < end {
            let v = (left[i] as f64 + right[i] as f64).abs() / 2.0;
            nan |= v.is_nan();
            peak = peak.max(v);
            i += 4;
        }
        out.push(peak);
        max = max.max(peak);
    }
    // Math.max again: a NaN anywhere leaves no usable maximum, and every bar reads 0
    if nan || max == 0.0 {
        return vec![0.0; PEAK_BARS];
    }
    out.iter().map(|v| js_round((v / max) * 1000.0) / 1000.0).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn i16_at(buf: &[u8], at: usize) -> i16 {
        i16::from_le_bytes([buf[at], buf[at + 1]])
    }

    #[test]
    fn writes_a_44_1k_16_bit_stereo_header() {
        let wav = encode_wav(&[0.0, 0.5, -0.5], &[0.25, -1.0 / 32767.0, 0.0]);
        assert_eq!(wav.len(), 44 + 12);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(wav[4..8].try_into().unwrap()), 36 + 12);
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(u32::from_le_bytes(wav[16..20].try_into().unwrap()), 16);
        assert_eq!(u16::from_le_bytes(wav[20..22].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 44_100);
        assert_eq!(u32::from_le_bytes(wav[28..32].try_into().unwrap()), 176_400);
        assert_eq!(u16::from_le_bytes(wav[32..34].try_into().unwrap()), 4);
        assert_eq!(u16::from_le_bytes(wav[34..36].try_into().unwrap()), 16);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()), 12);
        // interleaved L, R; Math.round(0.5 * 32767) = 16384, Math.round(-0.5 * 32767) = -16383
        assert_eq!(i16_at(&wav, 44), 0);
        assert_eq!(i16_at(&wav, 46), 8192);
        assert_eq!(i16_at(&wav, 48), 16384);
        assert_eq!(i16_at(&wav, 50), -1);
        assert_eq!(i16_at(&wav, 52), -16383);
        assert_eq!(i16_at(&wav, 54), 0);
    }

    #[test]
    fn scales_down_only_when_it_would_clip() {
        let quiet = encode_wav(&[0.999], &[-0.999]);
        assert_eq!(i16_at(&quiet, 44), 32734);
        assert_eq!(i16_at(&quiet, 46), -32734);
        let loud = encode_wav(&[2.0, 1.0], &[-2.0, 0.0]);
        // gain 0.999 / 2
        assert_eq!(i16_at(&loud, 44), 32734);
        assert_eq!(i16_at(&loud, 46), -32734);
        assert_eq!(i16_at(&loud, 48), 16367);
        let nan = encode_wav(&[f32::NAN, 2.0], &[0.5, -2.0]);
        assert_eq!(i16_at(&nan, 44), 0);
        assert_eq!(i16_at(&nan, 46), 16384);
        assert_eq!(i16_at(&nan, 48), 32767);
        assert_eq!(i16_at(&nan, 50), -32768);
    }

    #[test]
    fn peaks_are_normalised_to_the_loudest_bar() {
        let n = 3600;
        let mut left = vec![0f32; n];
        let mut right = vec![0f32; n];
        // bar 0 covers samples 0..10 and looks at 0, 4, 8
        left[0] = 0.5;
        right[0] = 0.5;
        left[1] = 1.0; // skipped: only every fourth sample is read
        left[14] = -0.25; // bar 1 looks at 10, 14, 18
        right[14] = -0.25;
        left[20] = 0.2; // bar 2: opposite phase cancels
        right[20] = -0.2;
        let peaks = waveform_peaks(&left, &right);
        assert_eq!(peaks.len(), 360);
        assert_eq!(peaks[0], 1.0);
        assert_eq!(peaks[1], 0.5);
        assert_eq!(peaks[2], 0.0);
        assert!(peaks[3..].iter().all(|&v| v == 0.0));
        assert!(waveform_peaks(&vec![0f32; n], &vec![0f32; n]).iter().all(|&v| v == 0.0));
        left[40] = f32::NAN;
        assert!(waveform_peaks(&left, &right).iter().all(|&v| v == 0.0));
    }

    #[test]
    fn peaks_round_to_three_decimals() {
        let n = 360 * 4;
        let mut left = vec![0f32; n];
        left[0] = 1.0;
        left[4] = 1.0 / 3.0;
        let peaks = waveform_peaks(&left, &vec![0f32; n]);
        assert_eq!(peaks[0], 1.0);
        assert_eq!(peaks[1], 0.333);
    }
}
