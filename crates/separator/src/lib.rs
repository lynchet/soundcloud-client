//! AI vocal remover ("make instrumental"): MDX-Net and Mel-Band RoFormer models run
//! through ONNX Runtime, with the audio maths around them.
//!
//! [`Separator`] is the whole service: model downloads, a one-at-a-time job queue on its
//! own thread, and finished jobs as temporary WAV files. The DSP ([`mdx`], [`roformer`],
//! [`fft`]) is usable on its own with any [`ModelRunner`].

pub mod fft;
pub mod mdx;
pub mod roformer;
pub mod wav;

mod download;
mod engine;
mod meta;
mod models;
mod service;

pub use engine::Device;
pub use mdx::{ModelRunner, SeparateError, Stereo};
pub use meta::{sanitize_meta, JobMeta};
pub use models::{ModelId, ModelInfo, ModelKind};
pub use service::{Event, FinishedJob, Separator};
