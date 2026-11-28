//! `ropeline map` end to end, through the built binary: what it prints, what it leaves
//! behind, and how it refuses bad input.

// These tests start the ropeline binary under test, never anything from the folder it reads.
#![allow(clippy::disallowed_types)]

use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

/// A body-only literal: if it ever shows up in a map, source text leaked.
const BODY_ONLY: &str = "body-only-literal-7f3a";

/// A small project, plus an empty folder the child process uses as its temp folder.
struct Fixture {
    project: PathBuf,
    temp: PathBuf,
}

fn fixture(name: &str) -> Fixture {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("ropeline-cli-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    let project = root.join("project");
    let temp = root.join("temp");
    std::fs::create_dir_all(&temp).expect("temp folder");
    let files = [
        (
            "app/main.py",
            "\"\"\"Entry point.\"\"\"\nfrom app.helper import helper\n\n\
             # Writes a marker if anything ever runs this file.\n\
             open(\"EXECUTED\", \"w\").write(\"ran\")\n\n\
             def main():\n    return helper()\n",
        ),
        (
            "app/helper.py",
            &format!("def helper():\n    secret = \"{BODY_ONLY}\"\n    return len(secret)\n"),
        ),
        (
            "web/index.ts",
            "import { twice } from \"./util\";\n\nexport function main(): number {\n  return twice(2);\n}\n",
        ),
        (
            "web/util.ts",
            "export function twice(value: number): number {\n  return value * 2;\n}\n",
        ),
        (
            "package.json",
            "{\"name\": \"fixture\", \"scripts\": {\"postinstall\": \"node -e \\\"require('fs').writeFileSync('EXECUTED','ran')\\\"\"}}\n",
        ),
    ];
    for (path, text) in files {
        let file = project.join(path);
        std::fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        std::fs::write(file, text).expect("write");
    }
    Fixture { project, temp }
}

fn ropeline(args: &[&str], temp: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_ropeline"))
        .args(args)
        .env("TMP", temp)
        .env("TEMP", temp)
        .env("TMPDIR", temp)
        .output()
        .expect("ropeline runs")
}

fn path_arg(path: &Path) -> &str {
    path.to_str().expect("UTF-8 path")
}

fn listing(folder: &Path) -> BTreeSet<PathBuf> {
    let mut found = BTreeSet::new();
    let mut pending = vec![folder.to_path_buf()];
    while let Some(next) = pending.pop() {
        for entry in std::fs::read_dir(&next).expect("readable") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                pending.push(path.clone());
            }
            found.insert(path);
        }
    }
    found
}

fn json_line(output: &Output) -> Value {
    let text = String::from_utf8(output.stdout.clone()).expect("UTF-8 output");
    assert_eq!(text.lines().count(), 1, "one line of JSON: {text}");
    serde_json::from_str(&text).expect("JSON")
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn file_paths(map: &Value) -> BTreeSet<String> {
    map["graph"]["nodes"]
        .as_array()
        .expect("nodes")
        .iter()
        .filter(|node| node["kind"] == "file")
        .map(|node| node["path"].as_str().expect("path").to_owned())
        .collect()
}

#[test]
fn map_prints_one_json_summary_and_leaves_nothing_behind() {
    let fixture = fixture("summary");
    let before = listing(&fixture.project);
    let output = ropeline(&["map", path_arg(&fixture.project)], &fixture.temp);

    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    assert_eq!(stderr(&output), "");
    let map = json_line(&output);
    assert_eq!(map["format"], "ropeline.map/1");
    assert_eq!(map["repository"], "project");
    assert!(
        map["revision"]
            .as_str()
            .is_some_and(|revision| revision.starts_with("working-tree")),
        "{}",
        map["revision"]
    );
    assert!(map["snapshot"].as_i64().is_some_and(|id| id > 0));
    let files = map["index"]["files"].as_i64().expect("file count");
    assert!(files >= 4, "{}", map["index"]);
    assert_eq!(map["overview"]["counts"]["file"].as_i64(), Some(files));
    assert!(map["index"]["imports"].as_i64().is_some_and(|n| n >= 2));
    assert_eq!(map["index"]["reused_files"], 0);
    assert!(map.get("graph").is_none(), "the graph needs --graph");

    assert_eq!(
        listing(&fixture.project),
        before,
        "the project is unchanged"
    );
    assert!(
        !fixture.project.join("EXECUTED").exists(),
        "nothing was run"
    );
    assert!(
        listing(&fixture.temp).is_empty(),
        "the throwaway index is gone"
    );
}

#[test]
fn graph_adds_every_file_and_import_without_source_text() {
    let fixture = fixture("graph");
    let output = ropeline(
        &["map", "--graph", path_arg(&fixture.project)],
        &fixture.temp,
    );

    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = String::from_utf8(output.stdout.clone()).expect("UTF-8");
    assert!(
        !text.contains(BODY_ONLY),
        "a function body leaked into the map"
    );
    let map = json_line(&output);
    let paths = file_paths(&map);
    for wanted in [
        "app/main.py",
        "app/helper.py",
        "web/index.ts",
        "web/util.ts",
    ] {
        assert!(paths.contains(wanted), "{wanted} missing from {paths:?}");
    }
    let edges = map["graph"]["edges"].as_array().expect("edges");
    assert!(edges.iter().any(|edge| edge["kind"] == "IMPORTS"));
    assert_eq!(map["graph"]["partial"], false);
    assert!(
        !fixture.project.join("EXECUTED").exists(),
        "nothing was run"
    );
}

#[test]
fn a_kept_index_lets_the_second_run_reuse_every_file() {
    let fixture = fixture("kept");
    let database = fixture.temp.join("kept").join("index.sqlite");
    std::fs::create_dir_all(database.parent().expect("parent")).expect("folder");
    let args = [
        "map",
        path_arg(&fixture.project),
        "--db",
        path_arg(&database),
    ];

    let first = json_line(&ropeline(&args, &fixture.temp));
    let second = json_line(&ropeline(&args, &fixture.temp));

    assert!(database.is_file(), "--db keeps the index");
    let files = &first["index"]["files"];
    assert_eq!(first["index"]["parsed_files"], *files);
    assert_eq!(second["index"]["parsed_files"], 0);
    assert_eq!(second["index"]["reused_files"], *files);
    assert_eq!(
        first["revision"], second["revision"],
        "same files, same revision"
    );
    assert_ne!(
        first["snapshot"], second["snapshot"],
        "each run is its own snapshot"
    );
}

#[test]
fn pretty_prints_the_map_indented() {
    let fixture = fixture("pretty");
    let output = ropeline(
        &["map", "--pretty", path_arg(&fixture.project)],
        &fixture.temp,
    );

    assert_eq!(output.status.code(), Some(0), "{}", stderr(&output));
    let text = String::from_utf8(output.stdout).expect("UTF-8");
    assert!(text.lines().count() > 10, "indented: {text}");
    let map: Value = serde_json::from_str(&text).expect("JSON");
    assert_eq!(map["format"], "ropeline.map/1");
}

#[test]
fn a_missing_folder_fails_with_a_reason_and_prints_no_map() {
    let fixture = fixture("missing");
    let missing = fixture.project.join("not-here");
    let output = ropeline(&["map", path_arg(&missing)], &fixture.temp);

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        stderr(&output).contains("does not exist"),
        "{}",
        stderr(&output)
    );
    assert!(
        listing(&fixture.temp).is_empty(),
        "the throwaway index is gone"
    );
}

#[test]
fn a_file_is_refused_because_map_reads_folders() {
    let fixture = fixture("file");
    let file = fixture.project.join("package.json");
    let output = ropeline(&["map", path_arg(&file)], &fixture.temp);

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        stderr(&output).contains("must be a directory"),
        "{}",
        stderr(&output)
    );
}

#[test]
fn an_index_file_that_is_really_a_folder_fails_without_a_map() {
    let fixture = fixture("db-folder");
    let output = ropeline(
        &[
            "map",
            path_arg(&fixture.project),
            "--db",
            path_arg(&fixture.temp),
        ],
        &fixture.temp,
    );

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(
        stderr(&output).starts_with("ropeline: could not map"),
        "{}",
        stderr(&output)
    );
}

#[test]
fn a_wrong_command_line_exits_2_with_usage_and_reads_nothing() {
    let fixture = fixture("usage");
    for args in [&["map"][..], &["map", "--full", "."], &[]] {
        let output = ropeline(args, &fixture.temp);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
        assert!(stderr(&output).contains("Usage:"), "{args:?}");
    }
    assert!(listing(&fixture.temp).is_empty());
}

#[test]
fn help_and_version_print_to_stdout() {
    let fixture = fixture("help");
    let version = ropeline(&["--version"], &fixture.temp);
    assert_eq!(version.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(version.stdout).expect("UTF-8"),
        format!("ropeline {}\n", env!("CARGO_PKG_VERSION"))
    );
    let help = ropeline(&["--help"], &fixture.temp);
    assert_eq!(help.status.code(), Some(0));
    assert!(
        String::from_utf8(help.stdout)
            .expect("UTF-8")
            .contains("ropeline map <folder>")
    );
}
