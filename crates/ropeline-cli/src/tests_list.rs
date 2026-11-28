//! `ropeline tests`: every test a folder declares, as JSON, with the revision it was read at.

use ropeline_index::{SourceError, read_tests};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::Path;

/// Names the shape of the printed object, so a reader can refuse one it does not know.
pub const TESTS_FORMAT: &str = "ropeline.tests/1";

/// Reads the tests under `folder`. Each test carries its file, line and the spec ID it names with
/// where that ID came from; source text never appears, only a hash of each test.
pub fn list_tests(folder: &Path) -> Result<Value, SourceError> {
    let inventory = read_tests(folder)?;
    let mut languages: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    let mut total = 0;
    let mut files = Vec::new();
    for file in &inventory.files {
        let entry = languages.entry(file.language).or_default();
        entry.0 += 1;
        entry.1 += file.tests.len();
        total += file.tests.len();
        let tests = serde_json::to_value(&file.tests)
            .map_err(|error| SourceError::new("ValueError", error.to_string()))?;
        files.push(json!({
            "path": file.path,
            "language": file.language,
            "syntax_error": file.syntax_error,
            "truncated": file.truncated,
            "tests": tests,
        }));
    }
    let by_language: Map<String, Value> = languages
        .into_iter()
        .map(|(language, (files, tests))| {
            (
                language.to_owned(),
                json!({ "files": files, "tests": tests }),
            )
        })
        .collect();
    Ok(json!({
        "format": TESTS_FORMAT,
        "revision": inventory.revision,
        "counts": {
            "files": inventory.files.len(),
            "tests": total,
            "scanned_files": inventory.scanned_files,
            "skipped_files": inventory.skipped_files,
            "languages": by_language,
        },
        "files": files,
    }))
}
