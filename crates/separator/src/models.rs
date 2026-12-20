//! The separation models: where they come from and how they are verified.

use serde::{Deserialize, Serialize};

/// mdx: MDX-Net, predicts the instrumental. mel: Mel-Band RoFormer, predicts the vocals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKind {
    Mdx,
    Mel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelId {
    Best,
    Fast,
}

impl ModelId {
    pub fn parse(s: &str) -> Option<ModelId> {
        match s {
            "best" => Some(ModelId::Best),
            "fast" => Some(ModelId::Fast),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ModelId::Best => "best",
            ModelId::Fast => "fast",
        }
    }

    pub fn info(self) -> &'static ModelInfo {
        match self {
            ModelId::Best => &BEST,
            ModelId::Fast => &FAST,
        }
    }
}

/// Downloaded on first use and checked against a pinned SHA-256 before it's used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelInfo {
    pub kind: ModelKind,
    pub file: &'static str,
    pub url: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

// Kim's Mel-Band RoFormer (MIT), fp16 ONNX export by audiojs, pinned to a commit
const BEST: ModelInfo = ModelInfo {
    kind: ModelKind::Mel,
    file: "mel-band-roformer-kim.fp16.onnx",
    url: "https://huggingface.co/audiojs/mel-roformer/resolve/c1aba02c00a0bee852d6754fe6ede8164f90a4b3/mel-roformer.fp16.onnx",
    bytes: 464_050_097,
    sha256: "adcbbb826f12453fbb86652b503242d565a9c81cdef1bca2fe0e54752eba91ef",
};

// UVR-MDX-NET Inst HQ 5
const FAST: ModelInfo = ModelInfo {
    kind: ModelKind::Mdx,
    file: "UVR-MDX-NET-Inst_HQ_5.onnx",
    url: "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/UVR-MDX-NET-Inst_HQ_5.onnx",
    bytes: 59_074_342,
    sha256: "811cb24095d865763752310848b7ec86aeede0626cb05749ab35350e46897000",
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_round_trip_as_lowercase_strings() {
        assert_eq!(ModelId::parse("best"), Some(ModelId::Best));
        assert_eq!(ModelId::parse("fast"), Some(ModelId::Fast));
        assert_eq!(ModelId::parse("Best"), None);
        assert_eq!(serde_json::to_string(&ModelId::Best).unwrap(), "\"best\"");
        assert_eq!(serde_json::from_str::<ModelId>("\"fast\"").unwrap(), ModelId::Fast);
    }
}
