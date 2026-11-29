//! The tests a source file declares, read from its syntax tree and never run.
//!
//! One reader per language turns a file into [`TestCase`] values: Rust (`#[test]` and friends),
//! Python (pytest and unittest), Go (`func TestX(t *testing.T)` and `t.Run` subtests) and
//! JavaScript or TypeScript (`it`/`test` inside `describe`). Every case says where its spec ID
//! came from, so a reader of the result can tell an ID written in a title from one derived from
//! a function name.

mod go;
mod python;
mod rust;
mod script;

use crate::EngineError;
use crate::parsing::parse_tree;
use regex::Regex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use tree_sitter::{Node, Parser, Tree};

/// Where a test's spec ID was found, strongest first. Only `Title` and `Doc` are written as an
/// ID by a person; `Name` is decoded from an identifier and `Suite` is inherited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SpecSource {
    /// The test's own title string: `it("CORE-01 adds", …)`, `t.Run("CORE-01 adds", …)`.
    Title,
    /// A doc comment or docstring that starts with the ID.
    Doc,
    /// The function name: `core_01_adds`, `test_core_01_adds`, `Test_CORE_01_adds`.
    Name,
    /// The nearest enclosing suite (describe block, test class, module or parent test).
    Suite,
}

/// One test as its runner would see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TestCase {
    /// The title string, or the function name when the test has no title.
    pub title: String,
    /// Enclosing suites, outermost first: describe titles, class names, module names, parent tests.
    pub suites: Vec<String>,
    /// 1-based line of the test's name or title.
    pub line: usize,
    /// Spec ID such as `CORE-01`, exactly as written; the consumer checks it against its specs.
    pub spec: Option<String>,
    pub spec_source: Option<SpecSource>,
    /// Assertions found in the test body.
    pub assertions: usize,
    /// The assertion forms used, in source order: `toBe`, `assert_eq`, `assertEqual`, `Errorf`.
    pub matchers: Vec<String>,
    /// Parametrised: `it.each`, `@pytest.mark.parametrize`, `#[test_case]`, a `t.Run` in a loop.
    pub each: bool,
    /// Marked skipped or ignored: `.skip`, `xit`, `#[ignore]`, `@pytest.mark.skip`, `t.Skip`.
    pub skipped: bool,
    /// Marked focused, which hides the rest of the suite: `.only`, `fit`, `fdescribe`.
    pub focused: bool,
    /// SHA-256 of the test's source text, so an edited test keeps its title but changes hash.
    pub hash: String,
}

/// Syntax nested deeper than this is not walked. Real tests never come close, and the readers
/// recurse, so a hostile file must not be able to overflow the stack.
pub const MAX_DEPTH: usize = 256;

/// Each test prints its whole suite chain, so output grows with tests x depth x title length: a
/// 150 KB file could print hundreds of MB. Chains keep their innermost [`MAX_SUITES`] suites, and
/// each suite title its first [`MAX_TITLE_CHARS`] characters; clamping sets `truncated`.
pub const MAX_SUITES: usize = 16;
pub const MAX_TITLE_CHARS: usize = 128;

/// One file's tests, and whether some of the file could not be read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileTests {
    pub tests: Vec<TestCase>,
    /// The counts may be short: part of the file did not parse.
    pub syntax_error: bool,
    /// The counts may be short: part of the file nests deeper than [`MAX_DEPTH`] and was skipped.
    pub truncated: bool,
}

/// The tests declared in `content`, in source order. `language` is one of `rust`, `python`,
/// `go`, `javascript`, `typescript` or `tsx`; a file with syntax errors is still read as far as
/// the grammar recovers.
pub fn file_tests(language: &str, content: &[u8]) -> Result<FileTests, EngineError> {
    let tree = parse(language, content)?;
    let root = tree.root_node();
    let mut tests = match language {
        "rust" => rust::read(root, content),
        "python" => python::read(root, content),
        "go" => go::read(root, content),
        "javascript" | "typescript" | "tsx" => script::read(root, content),
        other => return Err(EngineError::UnsupportedLanguage(other.to_owned())),
    };
    let clamped = clamp_suites(&mut tests);
    Ok(FileTests {
        tests,
        syntax_error: root.has_error(),
        truncated: clamped || deeper_than(root, MAX_DEPTH),
    })
}

/// Caps every suite chain in place, keeping the innermost suites since those tell tests apart.
/// Returns whether anything was cut.
fn clamp_suites(tests: &mut [TestCase]) -> bool {
    let mut clamped = false;
    for case in tests {
        if case.suites.len() > MAX_SUITES {
            case.suites.drain(..case.suites.len() - MAX_SUITES);
            clamped = true;
        }
        for suite in &mut case.suites {
            if let Some((end, _)) = suite.char_indices().nth(MAX_TITLE_CHARS) {
                suite.truncate(end);
                clamped = true;
            }
        }
    }
    clamped
}

/// Whether any node sits more than `limit` levels below `root`, found without recursion.
fn deeper_than(root: Node<'_>, limit: usize) -> bool {
    let mut cursor = root.walk();
    let mut depth = 0;
    loop {
        if depth > limit {
            return true;
        }
        if cursor.goto_first_child() {
            depth += 1;
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return false;
            }
            depth -= 1;
        }
    }
}

/// [`file_tests`] without the syntax-error flag.
pub fn test_cases(language: &str, content: &[u8]) -> Result<Vec<TestCase>, EngineError> {
    file_tests(language, content).map(|file| file.tests)
}

/// Go is parsed here and nowhere else: the index does not read Go yet, so `parsing` keeps refusing it.
fn parse(language: &str, content: &[u8]) -> Result<Tree, EngineError> {
    if language != "go" {
        return parse_tree(language, content);
    }
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_go::LANGUAGE.into())
        .map_err(|error| EngineError::Parser(error.to_string()))?;
    parser
        .parse(content, None)
        .ok_or_else(|| EngineError::Parser("the parser produced no tree".into()))
}

/// Port of the TypeScript checker's `ID_LIKE`: a leading token shaped like an ID, optionally in
/// brackets, followed by a space or a colon.
static TITLE_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\[?([A-Za-z][A-Za-z0-9_]*-[0-9]+)\]?[\s:]").expect("title ID pattern")
});

/// An identifier that encodes an ID: a word, an underscore and at least two digits. Two digits
/// keep ordinary names such as `parses_2_items` from reading as `PARSES-2`.
static NAME_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([A-Za-z][A-Za-z0-9]*)_([0-9]{2,})(?:_|$)").expect("name ID pattern")
});

/// The ID a title or doc line starts with: `"CORE-01 adds"` gives `CORE-01`.
pub(crate) fn id_from_title(text: &str) -> Option<String> {
    let padded = format!("{} ", text.trim_start());
    TITLE_ID
        .captures(&padded)
        .and_then(|found| found.get(1))
        .map(|id| id.as_str().to_owned())
}

/// The ID an identifier encodes, after an optional `test_` prefix (any case) or Go's `Test`
/// followed by a capital: `core_01_adds`, `test_core_01_adds`, `Test_CORE_01_adds` and
/// `TestCORE_01_adds` all give `CORE-01`.
pub(crate) fn id_from_name(identifier: &str) -> Option<String> {
    let rest = if identifier.to_ascii_lowercase().starts_with("test_") {
        &identifier[5..]
    } else if identifier.starts_with("Test")
        && identifier[4..].starts_with(|next: char| next.is_ascii_uppercase())
    {
        &identifier[4..]
    } else {
        identifier
    };
    let found = NAME_ID.captures(rest)?;
    Some(format!("{}-{}", found[1].to_ascii_uppercase(), &found[2]))
}

/// The strongest spec ID among the candidates, in [`SpecSource`] order.
pub(crate) fn choose_spec(
    title: Option<String>,
    doc: Option<String>,
    name: Option<String>,
    suite: Option<String>,
) -> (Option<String>, Option<SpecSource>) {
    [
        (title, SpecSource::Title),
        (doc, SpecSource::Doc),
        (name, SpecSource::Name),
        (suite, SpecSource::Suite),
    ]
    .into_iter()
    .find_map(|(id, source)| id.map(|id| (Some(id), Some(source))))
    .unwrap_or((None, None))
}

/// Lowercase hex SHA-256 of a node's source bytes.
pub(crate) fn hash_of(node: Node<'_>, content: &[u8]) -> String {
    hash_range(node.start_byte(), node.end_byte(), content)
}

/// Lowercase hex SHA-256 of `content[start..end]`, for a test that spans several nodes (a Rust
/// function and the attributes above it).
pub(crate) fn hash_range(start: usize, end: usize, content: &[u8]) -> String {
    let digest = Sha256::digest(&content[start..end]);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 1-based line where `node` starts.
pub(crate) fn line_of(node: Node<'_>) -> usize {
    node.start_position().row + 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_give_ids_the_way_the_typescript_checker_reads_them() {
        assert_eq!(id_from_title("CORE-01 adds").as_deref(), Some("CORE-01"));
        assert_eq!(
            id_from_title("  [CORE-01] adds").as_deref(),
            Some("CORE-01")
        );
        assert_eq!(id_from_title("CORE-01: adds").as_deref(), Some("CORE-01"));
        assert_eq!(id_from_title("CORE-01").as_deref(), Some("CORE-01"));
        assert_eq!(id_from_title("adds CORE-01"), None);
        assert_eq!(id_from_title("CORE01 adds"), None);
    }

    #[test]
    fn names_give_ids_only_with_two_or_more_digits() {
        assert_eq!(id_from_name("core_01_adds").as_deref(), Some("CORE-01"));
        assert_eq!(
            id_from_name("test_core_01_adds").as_deref(),
            Some("CORE-01")
        );
        assert_eq!(
            id_from_name("Test_CORE_01_adds").as_deref(),
            Some("CORE-01")
        );
        assert_eq!(id_from_name("engpath_12").as_deref(), Some("ENGPATH-12"));
        assert_eq!(id_from_name("parses_2_items"), None);
        assert_eq!(id_from_name("decodes_utf8_16_bytes"), None);
        assert_eq!(id_from_name("TestCore01Adds"), None);
    }

    #[test]
    fn go_names_give_ids_after_test_and_a_capital() {
        assert_eq!(id_from_name("TestCORE_01_adds").as_deref(), Some("CORE-01"));
        assert_eq!(id_from_name("TestCore01Adds"), None);
        assert_eq!(id_from_name("Testable"), None);
    }

    #[test]
    fn files_nested_past_the_limit_are_flagged_and_read_without_overflowing() {
        let deep = format!("{}1{}", "(".repeat(20_000), ")".repeat(20_000));
        let source = format!("fn f() {{ let _ = {deep}; }}\n#[test]\nfn shallow() {{}}\n");
        let file = file_tests("rust", source.as_bytes()).expect("parsed");
        assert!(file.truncated);
        let shallow = file_tests("rust", b"#[test]\nfn t() {}\n").expect("parsed");
        assert!(!shallow.truncated);
    }

    #[test]
    fn the_strongest_candidate_wins() {
        let some = |id: &str| Some(id.to_owned());
        assert_eq!(
            choose_spec(None, some("DOC-01"), some("NAME-01"), some("SUITE-01")),
            (some("DOC-01"), Some(SpecSource::Doc))
        );
        assert_eq!(
            choose_spec(some("T-01"), some("DOC-01"), None, None),
            (some("T-01"), Some(SpecSource::Title))
        );
        assert_eq!(choose_spec(None, None, None, None), (None, None));
    }

    #[test]
    fn unknown_languages_are_refused() {
        assert_eq!(
            test_cases("cobol", b""),
            Err(EngineError::UnsupportedLanguage("cobol".into()))
        );
    }

    #[test]
    fn deep_suites_with_long_titles_are_capped_and_flagged() {
        let depth = 40;
        let title = "x".repeat(1_000);
        let open: String = (0..depth)
            .map(|_| format!("describe('{title}', () => {{\n"))
            .collect();
        let source = format!(
            "{open}it('CORE-01 works', () => {{}});\n{}",
            "});\n".repeat(depth)
        );
        let file = file_tests("typescript", source.as_bytes()).expect("parsed");
        let case = &file.tests[0];
        assert!(file.truncated);
        assert_eq!(case.suites.len(), MAX_SUITES);
        assert!(
            case.suites
                .iter()
                .all(|s| s.chars().count() <= MAX_TITLE_CHARS)
        );
        let printed = serde_json::to_string(&file).expect("serialised");
        assert!(printed.len() < 8_000, "printed {} bytes", printed.len());
        let shallow = file_tests(
            "typescript",
            b"describe('a', () => { it('b', () => {}); });\n",
        )
        .expect("parsed");
        assert!(!shallow.truncated);
        assert_eq!(shallow.tests[0].suites, ["a"]);
    }
}
