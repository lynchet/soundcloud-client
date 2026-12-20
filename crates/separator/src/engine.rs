//! The loaded model: ONNX Runtime on the GPU through DirectML when that works, on the CPU when it doesn't.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use ort::environment::Environment;
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::TensorRef;

use crate::mdx::{MdxConfig, ModelRunner, INST_HQ_5};
use crate::models::ModelKind;
use crate::roformer::{roformer_shape, MEL_ROFORMER_KIM};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    Gpu,
    Cpu,
}

impl Device {
    pub fn as_str(self) -> &'static str {
        match self {
            Device::Gpu => "gpu",
            Device::Cpu => "cpu",
        }
    }
}

/// ONNX Runtime allows one environment per process.
fn environment() -> Result<&'static Environment, String> {
    static ENV: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENV.get_or_init(|| ort::init().with_name("separator").with_telemetry(false).build().map_err(|e| e.to_string()))
        .as_ref()
        .map_err(Clone::clone)
}

pub(crate) struct Engine {
    pub path: PathBuf,
    pub device: Device,
    session: Session,
    input: String,
    dims: [usize; 3],
}

impl Engine {
    /// Loads a model, trying the GPU first.
    pub fn load(path: &Path, kind: ModelKind) -> Result<Engine, String> {
        // pass bytes, not a path: ONNX Runtime can't open paths past 260 characters on Windows
        let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
        let shape: MdxConfig = match kind {
            ModelKind::Mel => roformer_shape(MEL_ROFORMER_KIM),
            ModelKind::Mdx => INST_HQ_5,
        };
        let dims = [4, shape.dim_f, shape.dim_t];
        Engine::attempt(path, &bytes, dims, Device::Gpu).or_else(|_| Engine::attempt(path, &bytes, dims, Device::Cpu))
    }

    fn attempt(path: &Path, bytes: &[u8], dims: [usize; 3], device: Device) -> Result<Engine, String> {
        let text = |e: &dyn std::fmt::Display| e.to_string();
        let mut builder = Session::builder(environment()?)
            .map_err(|e| text(&e))?
            .with_optimization_level(GraphOptimizationLevel::All)
            .map_err(|e| text(&e))?;
        if device == Device::Gpu {
            builder = builder
                // DirectML needs both of these off; ONNX Runtime also forces them itself
                .with_memory_pattern(false)
                .map_err(|e| text(&e))?
                .with_parallel_execution(false)
                .map_err(|e| text(&e))?
                .with_execution_providers([ort::ep::DirectML::default().with_device_id(0).build().error_on_failure()])
                .map_err(|e| text(&e))?;
        }
        let session = builder.commit_from_memory(bytes).map_err(|e| text(&e))?;
        let input = session.inputs().first().map(|i| i.name().to_string()).ok_or("The model has no inputs")?;
        if session.outputs().is_empty() {
            return Err("The model has no outputs".into());
        }
        let mut engine = Engine { path: path.to_path_buf(), device, session, input, dims };
        // a warm-up run surfaces driver problems now instead of mid-song
        let size = dims.iter().product::<usize>();
        let mut out = vec![0f32; size];
        engine.run(&vec![0f32; size], 1, &mut out)?;
        Ok(engine)
    }
}

impl ModelRunner for Engine {
    fn run(&mut self, x: &[f32], batch: usize, out: &mut [f32]) -> Result<(), String> {
        let [c, f, t] = self.dims;
        let tensor = TensorRef::from_array_view(([batch, c, f, t], x)).map_err(|e| e.to_string())?;
        let outputs = self.session.run(ort::inputs![self.input.as_str() => tensor]).map_err(|e| e.to_string())?;
        let (_, data) = outputs[0].try_extract_tensor::<f32>().map_err(|e| e.to_string())?;
        if data.len() != out.len() {
            return Err(format!("The model returned {} values where {} were expected", data.len(), out.len()));
        }
        out.copy_from_slice(data);
        Ok(())
    }
}
