//! The tests a local folder declares, file by file. Files are read as inert bytes by the same
//! walk the indexer uses (no links followed, size-capped, UTF-8 only) and handed to the engine's
//! test readers; nothing is run and nothing is stored.

use crate::capture::{Capture, resolve_root};
use crate::clock::{Clock, MonotonicClock};
use crate::error::{Result, SourceError};
use crate::identity::git_blob_oid;
use crate::language::{name_of, suffix_of};
use ropeline_engine::test_cases::{TestCase, file_tests};
use std::cell::Cell;
use std::path::Path;

/// Files larger than this are left out and counted, as the indexer does.
const MAX_FILE_BYTES: u64 = 1_000_000;
/// A walk that takes longer than this stops with a timeout instead of hanging.
const TIMEOUT_SECONDS: f64 = 120.0;

/// One file that declares tests, or that looked like a test file but failed to parse cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestFile {
    pub path: String,
    pub language: &'static str,
    pub syntax_error: bool,
    /// Part of the file nests too deeply to read; its tests may be undercounted.
    pub truncated: bool,
    pub tests: Vec<TestCase>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestInventory {
    /// `tree-` and the git blob ID of the sorted list of files read with their blob IDs, so the
    /// same bytes always give the same revision and any edit changes it.
    pub revision: String,
    /// Files that hold tests or could not be fully read; `.rs` files without tests are left out.
    pub files: Vec<TestFile>,
    /// Every candidate file read, including `.rs` files that turned out to hold no tests.
    pub scanned_files: usize,
    /// Candidate files left out: too large, not UTF-8, a link, or a name that is not text.
    pub skipped_files: usize,
}

/// The language a file's tests are read as, by the conventions each runner discovers them with:
/// any `.rs` file (Rust keeps unit tests beside the code), `test_*.py` and `*_test.py` (pytest),
/// `*_test.go` outside `testdata/` and not starting with `_` (go test ignores both), and
/// `*.test.*` / `*.spec.*` or anything under `__tests__` for JavaScript and TypeScript.
pub fn test_language(path: &str) -> Option<&'static str> {
    let name = name_of(path);
    let suffix = suffix_of(&name);
    let stem = &name[..name.len() - suffix.len()];
    match suffix {
        ".rs" => Some("rust"),
        ".py" if stem.starts_with("test_") || stem.ends_with("_test") => Some("python"),
        ".go"
            if stem.ends_with("_test")
                && !stem.starts_with('_')
                && !path.split('/').any(|part| part == "testdata") =>
        {
            Some("go")
        }
        ".ts" | ".mts" | ".cts" | ".tsx" | ".js" | ".jsx" | ".mjs" | ".cjs" => {
            let marked = stem.ends_with(".test") || stem.ends_with(".spec");
            let in_tests_folder = path.split('/').any(|part| part == "__tests__");
            (marked || in_tests_folder).then_some(match suffix {
                ".tsx" => "tsx",
                ".ts" | ".mts" | ".cts" => "typescript",
                _ => "javascript",
            })
        }
        _ => None,
    }
}

/// Read every test file under `root`.
pub fn read_tests(root: &Path) -> Result<TestInventory> {
    let root = resolve_root(root)?;
    let clock = MonotonicClock::new();
    let skipped = Cell::new(0);
    let capture = Capture::new(
        root,
        false,
        MAX_FILE_BYTES,
        &clock,
        clock.now() + TIMEOUT_SECONDS,
        &skipped,
    )
    .tests_only();
    let mut files = Vec::new();
    let mut listing = String::new();
    let mut scanned = 0;
    for found in capture {
        let source = found?;
        let (Some(language), Some(data)) = (test_language(&source.path), source.data) else {
            continue;
        };
        scanned += 1;
        listing.push_str(&format!("{} {}\n", git_blob_oid(&data), source.path));
        let read = file_tests(language, &data)
            .map_err(|error| SourceError::new("ParseError", format!("{}: {error}", source.path)))?;
        // A `.rs` file with no tests is ordinary code, so only its truncation is worth reporting.
        if !read.tests.is_empty() || read.truncated || (read.syntax_error && language != "rust") {
            files.push(TestFile {
                path: source.path,
                language,
                syntax_error: read.syntax_error,
                truncated: read.truncated,
                tests: read.tests,
            });
        }
    }
    Ok(TestInventory {
        revision: format!("tree-{}", git_blob_oid(listing.as_bytes())),
        files,
        scanned_files: scanned,
        skipped_files: skipped.get(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_files_are_found_by_each_runners_naming_convention() {
        let cases = [
            ("src/lib.rs", Some("rust")),
            ("tests/test_api.py", Some("python")),
            ("pkg/api_test.py", Some("python")),
            ("pkg/api.py", None),
            ("conftest.py", None),
            ("cmd/run_test.go", Some("go")),
            ("cmd/run.go", None),
            ("cmd/testdata/fixture_test.go", None),
            ("cmd/_draft_test.go", None),
            ("src/a.test.ts", Some("typescript")),
            ("src/a.spec.mts", Some("typescript")),
            ("src/Button.test.tsx", Some("tsx")),
            ("src/a.spec.js", Some("javascript")),
            ("src/__tests__/a.jsx", Some("javascript")),
            ("src/a.ts", None),
            ("src/testing.ts", None),
            ("README.md", None),
        ];
        for (path, language) in cases {
            assert_eq!(test_language(path), language, "{path}");
        }
    }
}
