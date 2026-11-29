//! `ropeline tests`: every test a folder declares, as JSON, with the revision it was read at.

use ropeline_index::{SourceError, TestInventory, read_tests};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::Path;

/// Names the shape of the printed object, so a reader can refuse one it does not know.
pub const TESTS_FORMAT: &str = "ropeline.tests/1";

fn value_error(error: impl std::fmt::Display) -> SourceError {
    SourceError::new("ValueError", error.to_string())
}

/// The `counts` object: totals, and files and tests per language.
fn counts(inventory: &TestInventory) -> Value {
    let mut languages: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    let mut total = 0;
    for file in &inventory.files {
        let entry = languages.entry(file.language).or_default();
        entry.0 += 1;
        entry.1 += file.tests.len();
        total += file.tests.len();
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
    json!({
        "files": inventory.files.len(),
        "tests": total,
        "scanned_files": inventory.scanned_files,
        "parsed_files": inventory.parsed_files,
        "skipped_files": inventory.skipped_files,
        "languages": by_language,
    })
}

/// Reads the tests under `folder`. Each test carries its file, line and the spec ID it names with
/// where that ID came from; source text never appears, only a hash of each test. When a limit
/// cut the walk short, `truncated` is true and the counts are short.
pub fn list_tests(folder: &Path) -> Result<Value, SourceError> {
    let inventory = read_tests(folder)?;
    let mut files = Vec::new();
    for file in &inventory.files {
        let tests = serde_json::to_value(&file.tests).map_err(value_error)?;
        files.push(json!({
            "path": file.path,
            "language": file.language,
            "syntax_error": file.syntax_error,
            "truncated": file.truncated,
            "tests": tests,
        }));
    }
    Ok(json!({
        "format": TESTS_FORMAT,
        "revision": inventory.revision,
        "truncated": inventory.truncated,
        "counts": counts(&inventory),
        "files": files,
    }))
}

/// The same object as [`list_tests`], printed compactly straight from the inventory. Building
/// the `Value` first keeps the inventory, a `Value` copy of every test and the text alive at once,
/// which is several times the size of the output.
pub fn tests_json(folder: &Path) -> Result<String, SourceError> {
    let inventory = read_tests(folder)?;
    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(b"{\"format\":");
    serde_json::to_writer(&mut out, TESTS_FORMAT).map_err(value_error)?;
    out.extend_from_slice(b",\"revision\":");
    serde_json::to_writer(&mut out, &inventory.revision).map_err(value_error)?;
    out.extend_from_slice(b",\"truncated\":");
    serde_json::to_writer(&mut out, &inventory.truncated).map_err(value_error)?;
    out.extend_from_slice(b",\"counts\":");
    serde_json::to_writer(&mut out, &counts(&inventory)).map_err(value_error)?;
    out.extend_from_slice(b",\"files\":[");
    for (index, file) in inventory.files.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend_from_slice(b"{\"path\":");
        serde_json::to_writer(&mut out, &file.path).map_err(value_error)?;
        out.extend_from_slice(b",\"language\":");
        serde_json::to_writer(&mut out, file.language).map_err(value_error)?;
        out.extend_from_slice(b",\"syntax_error\":");
        serde_json::to_writer(&mut out, &file.syntax_error).map_err(value_error)?;
        out.extend_from_slice(b",\"truncated\":");
        serde_json::to_writer(&mut out, &file.truncated).map_err(value_error)?;
        out.extend_from_slice(b",\"tests\":");
        serde_json::to_writer(&mut out, &file.tests).map_err(value_error)?;
        out.push(b'}');
    }
    out.extend_from_slice(b"]}");
    String::from_utf8(out).map_err(value_error)
}
