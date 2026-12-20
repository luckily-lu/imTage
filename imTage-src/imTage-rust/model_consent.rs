//! Shared by the installer builds of the host and inference worker.
use std::path::Path;

const LICENSE_SHA256: &str = "8251b26d8ffa77f159465216715f2f43bd06a28b9ef3c996f8c2cfcfca75cd69";

pub fn accepted(worker: &Path) -> bool {
    worker
        .parent()
        .and_then(|dir| std::fs::read_to_string(dir.join("licenses/model-consent.txt")).ok())
        .is_some_and(|receipt| receipt.trim() == LICENSE_SHA256)
}
