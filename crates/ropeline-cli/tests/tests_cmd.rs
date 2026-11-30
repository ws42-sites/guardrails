//! `ropeline tests` end to end, through the built binary: one fixture with tests in every
//! supported language, and the guarantees that matter (nothing runs, no source text leaks,
//! build folders are skipped, the revision tracks the bytes).

// These tests start the ropeline binary under test, never anything from the folder it reads.
#![allow(clippy::disallowed_types)]

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

/// A body-only literal: if it ever shows up in the output, source text leaked.
const BODY_ONLY: &str = "body-only-literal-9c1e";

/// A Go test file with one empty test.
fn go_test(package: &str, name: &str) -> String {
    format!("package {package}\n\nimport \"testing\"\n\nfunc {name}(t *testing.T) {{}}\n")
}

fn fixture(name: &str) -> PathBuf {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("ropeline-tests-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    let files = [
        (
            "src/lib.rs",
            format!(
                "pub fn add(a: i32, b: i32) -> i32 {{ a + b }}\n\n#[cfg(test)]\nmod tests {{\n    \
                 #[test]\n    fn core_01_adds() {{\n        let _ = \"{BODY_ONLY}\";\n        \
                 assert_eq!(super::add(1, 1), 2);\n    }}\n}}\n"
            ),
        ),
        (
            "tests/test_api.py",
            "import os\nos.system('touch EXECUTED')\n\n\
             def test_get():\n    \"\"\"API-02 returns ok.\"\"\"\n    assert 1 == 1\n"
                .to_owned(),
        ),
        (
            "cmd/run_test.go",
            "package main\n\nimport \"testing\"\n\nfunc TestRun(t *testing.T) {\n\t\
             t.Run(\"RUN-03 starts\", func(t *testing.T) {\n\t\tt.Errorf(\"no\")\n\t})\n}\n"
                .to_owned(),
        ),
        (
            "web/page.test.ts",
            "describe('WEB-04 page', () => {\n  it('renders', () => {\n    expect(1).toBe(1);\n  });\n});\n"
                .to_owned(),
        ),
        // A real package named build: no project file beside it, so it is walked.
        (
            "pkg/build/build_test.go",
            go_test("build", "TestBuilds"),
        ),
        // Not test files by any runner's convention, or inside a build folder.
        ("Cargo.toml", "[package]\nname = \"fixture\"\n".to_owned()),
        (
            "cmd/testdata/fixture_test.go",
            go_test("x", "TestFixture"),
        ),
        ("cmd/_draft_test.go", go_test("main", "TestDraft")),
        (
            "app/main.py",
            "def test_hidden():\n    assert True\n".to_owned(),
        ),
        (
            "target/debug/build/gen.rs",
            "#[test]\nfn generated() {}\n".to_owned(),
        ),
    ];
    for (path, text) in files {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        std::fs::write(file, text).expect("write");
    }
    root
}

fn run(folder: &Path) -> (Value, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_ropeline"))
        .arg("tests")
        .arg(folder)
        .output()
        .expect("ropeline runs");
    assert!(output.status.success(), "{output:?}");
    let text = String::from_utf8(output.stdout).expect("UTF-8");
    (serde_json::from_str(&text).expect("JSON"), text)
}

type Row = (String, String, Option<String>, Option<String>);

/// `(path, title, spec, spec_source)` for every test, in output order.
fn summary(value: &Value) -> Vec<Row> {
    let mut rows = Vec::new();
    for file in value["files"].as_array().expect("files") {
        for test in file["tests"].as_array().expect("tests") {
            rows.push((
                file["path"].as_str().expect("path").to_owned(),
                test["title"].as_str().expect("title").to_owned(),
                test["spec"].as_str().map(str::to_owned),
                test["spec_source"].as_str().map(str::to_owned),
            ));
        }
    }
    rows
}

#[test]
fn every_language_is_read_with_its_spec_ids_and_nothing_runs_or_leaks() {
    let root = fixture("all");
    let (value, text) = run(&root);
    assert_eq!(value["format"], "ropeline.tests/1");
    let row = |path: &str, title: &str, spec: Option<&str>, source: Option<&str>| -> Row {
        (
            path.to_owned(),
            title.to_owned(),
            spec.map(str::to_owned),
            source.map(str::to_owned),
        )
    };
    let mut rows = summary(&value);
    rows.sort();
    assert_eq!(
        rows,
        [
            row(
                "cmd/run_test.go",
                "RUN-03 starts",
                Some("RUN-03"),
                Some("title")
            ),
            row("cmd/run_test.go", "TestRun", None, None),
            row("pkg/build/build_test.go", "TestBuilds", None, None),
            row("src/lib.rs", "core_01_adds", Some("CORE-01"), Some("name")),
            row("tests/test_api.py", "test_get", Some("API-02"), Some("doc")),
            row("web/page.test.ts", "renders", Some("WEB-04"), Some("suite")),
        ]
    );
    let counts = &value["counts"];
    assert_eq!(counts["files"], 5);
    assert_eq!(counts["tests"], 6);
    assert_eq!(counts["languages"]["go"]["tests"], 3);
    assert!(text.contains("\"hash\""), "{text}");
    assert!(!text.contains(BODY_ONLY), "source text leaked: {text}");
    assert!(!text.contains("generated"), "target/ was read: {text}");
    assert!(
        !text.contains("TestFixture") && !text.contains("TestDraft"),
        "{text}"
    );
    assert!(!root.join("EXECUTED").exists(), "a fixture file was run");
}

#[test]
fn the_revision_is_stable_for_the_same_bytes_and_changes_with_an_edit() {
    let root = fixture("revision");
    let (first, _) = run(&root);
    let (again, _) = run(&root);
    assert_eq!(first["revision"], again["revision"]);
    assert!(
        first["revision"]
            .as_str()
            .expect("revision")
            .starts_with("tree-")
    );
    std::fs::write(
        root.join("web/page.test.ts"),
        "it('WEB-05 edited', () => { expect(2).toBe(2); });\n",
    )
    .expect("edit");
    let (edited, _) = run(&root);
    assert_ne!(first["revision"], edited["revision"]);
}

#[test]
fn a_missing_folder_is_a_failure_with_a_reason() {
    let output = Command::new(env!("CARGO_BIN_EXE_ropeline"))
        .args(["tests", "definitely-not-a-folder-4b2"])
        .output()
        .expect("ropeline runs");
    assert_eq!(output.status.code(), Some(1));
    let message = String::from_utf8(output.stderr).expect("UTF-8");
    assert!(message.contains("could not read the tests in"), "{message}");
}
