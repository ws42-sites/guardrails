//! `read_tests` output caps and the Rust prefilter: a folder can hold any number of files, so the
//! walk has to stop on its own, say so, and not parse files that cannot hold a test.

use ropeline_index::{TestLimits, read_tests, read_tests_within};
use std::path::PathBuf;

/// A fresh folder holding `files`, each `(path, text)`.
fn folder(name: &str, files: &[(&str, String)]) -> PathBuf {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("audit-low-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    for (path, text) in files {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().expect("parent")).expect("folder");
        std::fs::write(file, text).expect("write");
    }
    root
}

/// A Rust file with `count` tests.
fn rust_tests(count: usize) -> String {
    (0..count)
        .map(|index| format!("#[test]\nfn case_{index}() {{ assert_eq!(1, 1); }}\n"))
        .collect()
}

#[test]
fn a_test_count_limit_keeps_what_fits_stops_the_walk_and_says_so() {
    let root = folder(
        "count",
        &[
            ("a.rs", rust_tests(4)),
            ("b.rs", rust_tests(4)),
            ("c.rs", rust_tests(4)),
        ],
    );
    let all = read_tests(&root).expect("read");
    assert!(!all.truncated);
    assert_eq!(all.files.len(), 3);

    let limits = TestLimits {
        tests: 6,
        ..TestLimits::default()
    };
    let cut = read_tests_within(&root, limits).expect("read");
    assert!(cut.truncated);
    let paths: Vec<_> = cut.files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(paths, ["a.rs", "b.rs"]);
    assert_eq!(cut.files[0].tests.len(), 4);
    assert_eq!(cut.files[1].tests.len(), 2);
    // The file that was cut says so itself, so a reader of one file is not misled.
    assert!(!cut.files[0].truncated && cut.files[1].truncated);
}

#[test]
fn an_output_size_limit_stops_the_walk_before_the_tests_that_would_exceed_it() {
    let root = folder(
        "bytes",
        &[("a.rs", rust_tests(10)), ("b.rs", rust_tests(10))],
    );
    let limits = TestLimits {
        output_bytes: 1_000,
        ..TestLimits::default()
    };
    let cut = read_tests_within(&root, limits).expect("read");
    assert!(cut.truncated);
    let kept: usize = cut.files.iter().map(|file| file.tests.len()).sum();
    assert!((1..10).contains(&kept), "kept {kept} tests");
    assert_eq!(cut.files.len(), 1);
}

#[test]
fn rust_files_that_never_say_test_are_scanned_but_not_parsed() {
    let root = folder(
        "prefilter",
        &[
            (
                "src/plain.rs",
                "pub fn add(a: i32) -> i32 { a + 1 }\n".to_owned(),
            ),
            (
                "src/more.rs",
                "pub fn sub(a: i32) -> i32 { a - 1 }\n".to_owned(),
            ),
            ("src/lib.rs", rust_tests(2)),
        ],
    );
    let inventory = read_tests(&root).expect("read");
    assert_eq!(inventory.scanned_files, 3);
    assert_eq!(inventory.parsed_files, 1);
    assert_eq!(inventory.files.len(), 1);
    assert_eq!(inventory.files[0].tests.len(), 2);
    // The revision still covers the files that were not parsed.
    let without = folder("prefilter-without", &[("src/lib.rs", rust_tests(2))]);
    assert_ne!(
        inventory.revision,
        read_tests(&without).expect("read").revision
    );
}
