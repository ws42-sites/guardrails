//! `ropeline tests` printing: the compact output is written straight from the inventory and has
//! to stay the same object `list_tests` builds, now with the truncation flag and parse count.

use ropeline_cli::{list_tests, tests_json};
use serde_json::Value;
use std::path::PathBuf;

fn fixture() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("audit-low-tests-output");
    let _ = std::fs::remove_dir_all(&root);
    let files = [
        (
            "src/lib.rs",
            "#[test]\nfn core_01_adds() { assert_eq!(1, 1); }\n",
        ),
        ("src/plain.rs", "pub fn add() {}\n"),
        ("tests/test_api.py", "def test_get():\n    assert 1 == 1\n"),
        (
            "cmd/run_test.go",
            "package main\n\nimport \"testing\"\n\nfunc TestRun(t *testing.T) { t.Errorf(\"no\") }\n",
        ),
    ];
    for (path, text) in files {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        std::fs::write(file, text).expect("write");
    }
    root
}

#[test]
fn compact_output_matches_the_value_and_reports_truncation_and_parsing() {
    let root = fixture();
    let text = tests_json(&root).expect("compact output");
    let value = list_tests(&root).expect("value");
    assert_eq!(text, serde_json::to_string(&value).expect("encodes"));

    let parsed: Value = serde_json::from_str(&text).expect("valid JSON");
    assert_eq!(parsed["truncated"], false);
    assert_eq!(parsed["counts"]["scanned_files"], 4);
    assert_eq!(parsed["counts"]["parsed_files"], 3);
    assert_eq!(parsed["counts"]["tests"], 3);
}
