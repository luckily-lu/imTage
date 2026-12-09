use anyhow::{Context, Result, ensure};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{self, IgnoredAny, MapAccess, Visitor},
};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fmt, fs::File, io::Read, path::Path};

pub const COUNT: usize = 106_536;

// Pinned local CL Tagger v2_00 revision from imTage-model-files.json.
const MODEL_ONNX: (&str, u64, &str) = (
    "model.onnx",
    791773,
    "9cff358bebe593f7187969e952f5338b7258506856bdccc9f6afb391384130e6",
);
const MODEL_DATA: (&str, u64, &str) = (
    "model.onnx.data",
    2204252264,
    "281ba888b39c6c9a4009c241d278f8ea87bfb56fed68241a94c588b93cb54e07",
);
const VOCAB_JSON: (&str, u64, &str) = (
    "model_vocabulary.json",
    14366136,
    "638f2979e7d711f5403ddb1bbe5054004377239b7a5062b1ea95c4abb1479551",
);

fn verify_into_vec(root: &Path, (name, size, expected): (&str, u64, &str)) -> Result<Vec<u8>> {
    let mut file = File::open(root.join(name)).with_context(|| format!("open {name}"))?;
    ensure!(
        file.metadata()?.len() == size,
        "CL model size mismatch for {name}"
    );
    let mut bytes = Vec::with_capacity(size as usize);
    file.read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 == size,
        "CL model size mismatch for {name}"
    );
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == expected,
        "CL model checksum mismatch for {name}"
    );
    Ok(bytes)
}

/// Verify all pinned model files and return the already-verified in-memory bytes
/// of `model.onnx` and `model_vocabulary.json` so callers avoid reading them twice.
pub fn verify(root: &Path, skip_data_hash: bool) -> Result<(Vec<u8>, Vec<u8>)> {
    let model_bytes = verify_into_vec(root, MODEL_ONNX)?;
    let (name, size, expected) = MODEL_DATA;
    let mut data_file = File::open(root.join(name)).with_context(|| format!("open {name}"))?;
    ensure!(
        data_file.metadata()?.len() == size,
        "CL model size mismatch for {name}"
    );
    if !skip_data_hash {
        let mut buffer = vec![0_u8; 4 * 1024 * 1024];
        let mut hash = Sha256::new();
        loop {
            let n = data_file.read(&mut buffer)?;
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
    let vocab_bytes = verify_into_vec(root, VOCAB_JSON)?;
    Ok((model_bytes, vocab_bytes))
}

struct ParsedVocab {
    num_tags: usize,
    names: Vec<String>,
    categories: Vec<String>,
    tag_to_cat: HashMap<String, u8>,
}

fn intern_category(cats: &mut Vec<String>, name: &str) -> u8 {
    if let Some(pos) = cats.iter().position(|c| c == name) {
        pos as u8
    } else {
        let idx = cats.len() as u8;
        cats.push(name.to_owned());
        idx
    }
}

struct IdxToTag(Vec<String>);

impl<'de> Deserialize<'de> for IdxToTag {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = IdxToTag;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("idx_to_tag map")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut names = vec![String::new(); COUNT];
                let mut seen = 0usize;
                while let Some(k) = map.next_key::<&str>()? {
                    let idx: usize = k.parse().map_err(de::Error::custom)?;
                    let val: String = map.next_value()?;
                    if idx < COUNT {
                        if names[idx].is_empty() && !val.is_empty() {
                            seen += 1;
                        }
                        names[idx] = val;
                    }
                }
                if seen != COUNT {
                    return Err(de::Error::custom("vocabulary_mismatch"));
                }
                Ok(IdxToTag(names))
            }
        }
        deserializer.deserialize_map(V)
    }
}

impl<'de> Deserialize<'de> for ParsedVocab {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = ParsedVocab;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("vocabulary object")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut num_tags = 0usize;
                let mut names = Vec::new();
                let mut categories = vec!["General".to_owned()];
                let mut tag_to_cat = HashMap::new();
                while let Some(key) = map.next_key::<&str>()? {
                    match key {
                        "num_tags" => num_tags = map.next_value()?,
                        "idx_to_tag" => names = map.next_value::<IdxToTag>()?.0,
                        "tag_to_category" => {
                            struct CatMap<'a>(&'a mut Vec<String>, &'a mut HashMap<String, u8>);
                            impl<'de> de::DeserializeSeed<'de> for CatMap<'_> {
                                type Value = ();
                                fn deserialize<D: Deserializer<'de>>(
                                    self,
                                    d: D,
                                ) -> std::result::Result<(), D::Error> {
                                    struct CV<'a>(&'a mut Vec<String>, &'a mut HashMap<String, u8>);
                                    impl<'de> Visitor<'de> for CV<'_> {
                                        type Value = ();
                                        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                                            f.write_str("tag_to_category map")
                                        }
                                        fn visit_map<M: MapAccess<'de>>(
                                            self,
                                            mut m: M,
                                        ) -> std::result::Result<(), M::Error> {
                                            self.1.reserve(COUNT);
                                            while let Some((tag, cat)) =
                                                m.next_entry::<String, &str>()?
                                            {
                                                let cid = intern_category(self.0, cat);
                                                self.1.insert(tag, cid);
                                            }
                                            Ok(())
                                        }
                                    }
                                    d.deserialize_map(CV(self.0, self.1))
                                }
                            }
                            map.next_value_seed(CatMap(&mut categories, &mut tag_to_cat))?;
                        }
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(ParsedVocab {
                    num_tags,
                    names,
                    categories,
                    tag_to_cat,
                })
            }
        }
        deserializer.deserialize_map(V)
    }
}

pub struct Vocabulary {
    names: Vec<String>,
    cat_ids: Vec<u8>,
    categories: Vec<String>,
    /// Maps category id -> argmax slot index (if Rating/Quality), else u8::MAX.
    cat_argmax_slot: Vec<u8>,
    /// Pre-indexed (tag_index, argmax_slot) pairs for Rating/Quality (~8 entries total).
    argmax_entries: Vec<(usize, u8)>,
    argmax_slot_count: usize,
}

#[derive(Serialize)]
pub struct Tag<'a> {
    index: usize,
    name: &'a str,
    category: &'a str,
    score: f64,
    selected: bool,
}

#[inline]
fn argmax_category(category: &str) -> bool {
    matches!(category, "Rating" | "Quality")
}

impl Vocabulary {
    pub fn load(vocab_bytes: &[u8]) -> Result<Self> {
        let mut parsed: ParsedVocab = serde_json::from_slice(vocab_bytes)?;
        ensure!(
            parsed.num_tags == COUNT && parsed.names.len() == COUNT,
            "vocabulary_mismatch"
        );
        let mut cat_argmax_slot = vec![u8::MAX; parsed.categories.len()];
        let mut argmax_slot_count = 0usize;
        for (cid, cat) in parsed.categories.iter().enumerate() {
            if argmax_category(cat) {
                cat_argmax_slot[cid] = argmax_slot_count as u8;
                argmax_slot_count += 1;
            }
        }
        let mut cat_ids = Vec::with_capacity(COUNT);
        let mut argmax_entries = Vec::with_capacity(16);
        for (idx, name) in parsed.names.iter().enumerate() {
            ensure!(!name.is_empty(), "vocabulary_mismatch");
            let cid = parsed.tag_to_cat.remove(name).unwrap_or(0);
            cat_ids.push(cid);
            let slot = cat_argmax_slot[cid as usize];
            if slot != u8::MAX {
                argmax_entries.push((idx, slot));
            }
        }
        Ok(Self {
            names: parsed.names,
            cat_ids,
            categories: parsed.categories,
            cat_argmax_slot,
            argmax_entries,
            argmax_slot_count,
        })
    }
}

#[inline]
fn sigmoid(logit: f32) -> f64 {
    1.0 / (1.0 + (-f64::from(logit).clamp(-80.0, 80.0)).exp())
}

pub fn select_filtered<'a>(
    vocab: &'a Vocabulary,
    logits: &[f32],
    selected_only: bool,
) -> Result<Vec<Tag<'a>>> {
    ensure!(logits.len() == COUNT, "model_shape_mismatch");
    let min_keep = if selected_only { 0.524 } else { 0.10 };
    // Exact logit thresholds: ln(0.524 / 0.476) = 0.09607..., ln(0.10 / 0.90) = -2.19722...
    // Slightly conservative margins avoid any f32/f64 boundary discrepancy while skipping 99.9% of tags.
    let skip_below: f32 = if selected_only { 0.095 } else { -2.20 };
    let mut tags: Vec<Tag<'_>> = Vec::with_capacity(128);

    // Single linear scan over f32 logits only (no parallel bool array load).
    for (index, &logit) in logits.iter().enumerate() {
        ensure!(logit.is_finite(), "invalid_model_output");
        if logit <= skip_below {
            continue;
        }
        let cid = vocab.cat_ids[index] as usize;
        if vocab.cat_argmax_slot[cid] != u8::MAX {
            continue;
        }
        let score = sigmoid(logit);
        if score >= min_keep {
            tags.push(Tag {
                index,
                name: &vocab.names[index],
                category: &vocab.categories[cid],
                score,
                selected: score >= 0.524,
            });
        }
    }

    // Handle the ~8 Rating/Quality argmax tags directly with zero HashMap allocations.
    let mut winners: Vec<Option<(usize, f64)>> = vec![None; vocab.argmax_slot_count];
    for &(index, slot) in &vocab.argmax_entries {
        let score = sigmoid(logits[index]);
        let entry = &mut winners[slot as usize];
        if entry.is_none_or(|(_, best)| score > best) {
            *entry = Some((index, score));
        }
        if !selected_only && score >= min_keep {
            let cid = vocab.cat_ids[index] as usize;
            tags.push(Tag {
                index,
                name: &vocab.names[index],
                category: &vocab.categories[cid],
                score,
                selected: false,
            });
        }
    }

    for winner in winners.into_iter().flatten() {
        let (winner_idx, winner_score) = winner;
        if let Some(existing) = tags.iter_mut().find(|t| t.index == winner_idx) {
            existing.selected = true;
        } else {
            let cid = vocab.cat_ids[winner_idx] as usize;
            tags.push(Tag {
                index: winner_idx,
                name: &vocab.names[winner_idx],
                category: &vocab.categories[cid],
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
