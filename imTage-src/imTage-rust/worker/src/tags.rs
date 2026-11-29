use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::File, io::Read, path::Path};

pub const COUNT: usize = 106_536;

// Pinned local CL Tagger v2_00 revision from imTage-model-files.json.
const FILES: [(&str, u64, &str); 3] = [
    (
        "model.onnx",
        791773,
        "9cff358bebe593f7187969e952f5338b7258506856bdccc9f6afb391384130e6",
    ),
    (
        "model.onnx.data",
        2204252264,
        "281ba888b39c6c9a4009c241d278f8ea87bfb56fed68241a94c588b93cb54e07",
    ),
    (
        "model_vocabulary.json",
        14366136,
        "638f2979e7d711f5403ddb1bbe5054004377239b7a5062b1ea95c4abb1479551",
    ),
];

pub fn verify(root: &Path, skip_data_hash: bool) -> Result<()> {
    let mut buffer = vec![0_u8; 4 * 1024 * 1024];
    for (name, size, expected) in FILES {
        let mut file = File::open(root.join(name)).with_context(|| format!("open {name}"))?;
        ensure!(
            file.metadata()?.len() == size,
            "CL model size mismatch for {name}"
        );
        if skip_data_hash && name == "model.onnx.data" {
            continue;
        }
        let mut hash = Sha256::new();
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
        }
        ensure!(
            format!("{:x}", hash.finalize()) == expected,
            "CL model checksum mismatch for {name}"
        );
    }
    Ok(())
}

#[derive(Deserialize)]
struct RawVocabulary {
    num_tags: usize,
    idx_to_tag: HashMap<String, String>,
    tag_to_idx: HashMap<String, usize>,
    tag_to_category: HashMap<String, String>,
}

pub struct Vocabulary {
    tags: Vec<VocabularyTag>,
    argmax: Vec<bool>,
}

struct VocabularyTag {
    name: String,
    category: String,
}

#[derive(Serialize)]
pub struct Tag<'a> {
    index: usize,
    name: &'a str,
    category: &'a str,
    score: f64,
    selected: bool,
}

fn argmax_category(category: &str) -> bool {
    matches!(category, "Rating" | "Quality")
}

impl Vocabulary {
    pub fn load(root: &Path) -> Result<Self> {
        let vocab_bytes = std::fs::read(root.join("model_vocabulary.json"))?;
        let mut vocab: RawVocabulary = serde_json::from_slice(&vocab_bytes)?;
        ensure!(
            vocab.num_tags == COUNT && vocab.idx_to_tag.len() == COUNT,
            "vocabulary_mismatch"
        );
        let mut tags = Vec::with_capacity(COUNT);
        for index in 0..COUNT {
            let name = vocab
                .idx_to_tag
                .remove(&index.to_string())
                .context("vocabulary_mismatch")?;
            ensure!(
                !name.is_empty() && vocab.tag_to_idx.get(&name) == Some(&index),
                "vocabulary_mismatch"
            );
            let category = vocab
                .tag_to_category
                .remove(&name)
                .unwrap_or_else(|| "General".into());
            tags.push(VocabularyTag { name, category });
        }
        let argmax = tags
            .iter()
            .map(|tag| argmax_category(&tag.category))
            .collect();
        Ok(Self { tags, argmax })
    }
}

pub fn select_filtered<'a>(
    vocab: &'a Vocabulary,
    logits: &[f32],
    selected_only: bool,
) -> Result<Vec<Tag<'a>>> {
    ensure!(logits.len() == COUNT, "model_shape_mismatch");
    let min_keep = if selected_only { 0.524 } else { 0.10 };
    let mut tags: Vec<Tag<'_>> = Vec::with_capacity(256);
    let mut winners: HashMap<&str, (usize, f64)> = HashMap::new();

    // Sigmoid(0) = 0.5 and sigmoid(-3) < 0.10. Most ordinary tags can be
    // skipped without a sigmoid or touching their strings; argmax still sees every score.
    let skip_below = if selected_only { 0.0 } else { -3.0 };
    for (index, (&logit, &forced)) in logits.iter().zip(&vocab.argmax).enumerate() {
        ensure!(logit.is_finite(), "invalid_model_output");
        if !forced && logit <= skip_below {
            continue;
        }
        let tag = &vocab.tags[index];
        let category = tag.category.as_str();
        let score = 1.0 / (1.0 + (-f64::from(logit).clamp(-80.0, 80.0)).exp());
        if forced {
            let entry = winners.entry(category).or_insert((index, score));
            if score > entry.1 {
                *entry = (index, score);
            }
            if !selected_only && score >= min_keep {
                tags.push(Tag {
                    index,
                    name: &tag.name,
                    category,
                    score,
                    selected: false,
                });
            }
        } else if score >= min_keep {
            tags.push(Tag {
                index,
                name: &tag.name,
                category,
                score,
                selected: score >= 0.524,
            });
        }
    }

    for &(winner_idx, winner_score) in winners.values() {
        if let Some(existing) = tags.iter_mut().find(|t| t.index == winner_idx) {
            existing.selected = true;
        } else {
            let vt = &vocab.tags[winner_idx];
            tags.push(Tag {
                index: winner_idx,
                name: &vt.name,
                category: &vt.category,
                score: winner_score,
                selected: true,
            });
        }
    }

    tags.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.index.cmp(&b.index)));
    if !selected_only {
        let reserved = tags
            .iter()
            .filter(|t| !t.selected && argmax_category(t.category))
            .count();
        let mut remaining = 128_usize.saturating_sub(reserved);
        tags.retain(|t| {
            if t.selected || argmax_category(t.category) {
                return true;
            }
            if remaining == 0 {
                return false;
            }
            remaining -= 1;
            true
        });
    }
    Ok(tags)
}
