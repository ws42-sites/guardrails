//! Rust tests: functions marked `#[test]`, `#[tokio::test]`, `#[rstest]` or `#[test_case(..)]`.
//!
//! Limitation: tree-sitter-rust leaves macro arguments as raw token trees, so an assertion
//! written inside another macro's arguments (`debug_log!(assert!(x))`) is not seen. Hand-parsing
//! tokens would guess at what the macro expands to, so those assertions are left uncounted.
//!
//! The same limit hides whole tests: a test declared inside a macro invocation (`proptest! {
//! #[test] fn .. }`, a `macro_rules!` expansion) is not found, because its body is a token tree
//! and not a function item. Reparsing macro bodies would guess at what they expand to, so those
//! tests are not reported.

use super::{MAX_DEPTH, TestCase, choose_spec, hash_range, id_from_name, id_from_title, line_of};
use crate::parsing::node_text;
use tree_sitter::Node;

/// What the attributes above a function say about it.
#[derive(Default)]
struct Marks {
    test: bool,
    each: bool,
    ignored: bool,
    should_panic: bool,
}

pub(super) fn read(root: Node<'_>, content: &[u8]) -> Vec<TestCase> {
    let mut cases = Vec::new();
    walk(root, content, &mut Vec::new(), &mut cases, 0);
    cases
}

/// Visits the items of one scope. Attributes and doc comments attach to the next item, so they
/// are gathered until a non-trivia sibling arrives and then either used or dropped with it.
fn walk<'t>(
    scope: Node<'t>,
    content: &[u8],
    suites: &mut Vec<String>,
    cases: &mut Vec<TestCase>,
    depth: usize,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let mut attributes: Vec<Node<'t>> = Vec::new();
    let mut doc: Option<String> = None;
    let mut cursor = scope.walk();
    for child in scope.children(&mut cursor) {
        match child.kind() {
            "attribute_item" => attributes.push(child),
            "line_comment" | "block_comment" => {
                if doc.is_none() {
                    doc = doc_line(child, content);
                }
            }
            "function_item" => {
                if let Some(case) = read_function(child, content, &attributes, doc.take(), suites) {
                    cases.push(case);
                }
                attributes.clear();
            }
            "mod_item" => {
                if let (Some(name), Some(body)) = (
                    child.child_by_field_name("name"),
                    child.child_by_field_name("body"),
                ) {
                    suites.push(node_text(name, content));
                    walk(body, content, suites, cases, depth + 1);
                    suites.pop();
                }
                attributes.clear();
                doc = None;
            }
            _ => {
                attributes.clear();
                doc = None;
            }
        }
    }
}

/// The text of an outer `///` doc comment's first line. Plain `//` comments and `////` rules
/// are not docs; inner `//!` comments document the enclosing item, not the next one.
fn doc_line(comment: Node<'_>, content: &[u8]) -> Option<String> {
    let text = node_text(comment, content);
    let body = text.strip_prefix("///")?;
    if body.starts_with('/') {
        return None;
    }
    Some(body.trim().to_owned())
}

fn read_function(
    function: Node<'_>,
    content: &[u8],
    attributes: &[Node<'_>],
    doc: Option<String>,
    suites: &[String],
) -> Option<TestCase> {
    let marks = marks_of(attributes, content);
    if !marks.test {
        return None;
    }
    // Attributes change what a test does (a `#[test_case]` row, a `should_panic` message), so
    // they belong to its hash. Doc comments do not, and sit above the first attribute.
    let hash_start = attributes
        .first()
        .map_or(function.start_byte(), |first| first.start_byte());
    let name_node = function.child_by_field_name("name")?;
    let name = node_text(name_node, content);

    // The attribute comes before the body, so a `should_panic` matcher leads the list.
    let mut matchers = Vec::new();
    if marks.should_panic {
        matchers.push("should_panic".to_owned());
    }
    if let Some(body) = function.child_by_field_name("body") {
        collect_assertions(body, content, &mut matchers, 0);
    }

    // The nearest enclosing module that encodes an ID wins, however many plain modules sit between.
    let suite_id = suites.iter().rev().find_map(|suite| id_from_name(suite));
    let doc_id = doc.as_deref().and_then(id_from_title);
    let (spec, spec_source) = choose_spec(None, doc_id, id_from_name(&name), suite_id);

    Some(TestCase {
        title: name,
        suites: suites.to_vec(),
        line: line_of(name_node),
        spec,
        spec_source,
        assertions: matchers.len(),
        matchers,
        each: marks.each,
        skipped: marks.ignored,
        focused: false,
        hash: hash_range(hash_start, function.end_byte(), content),
    })
}

fn marks_of(attributes: &[Node<'_>], content: &[u8]) -> Marks {
    let mut marks = Marks::default();
    for item in attributes {
        let mut cursor = item.walk();
        let Some(attribute) = item.children(&mut cursor).find(|c| c.kind() == "attribute") else {
            continue;
        };
        let Some(path) = attribute.named_child(0) else {
            continue;
        };
        let full = node_text(path, content);
        match full.rsplit("::").next().unwrap_or(&full) {
            "test" => marks.test = true,
            "rstest" | "test_case" => {
                marks.test = true;
                marks.each = true;
            }
            "ignore" => marks.ignored = true,
            "should_panic" => marks.should_panic = true,
            _ => {}
        }
    }
    marks
}

/// Every `assert*!` call under `node`, in source order.
/// Stops descending past [`MAX_DEPTH`] so a hostile file cannot overflow the stack.
fn collect_assertions(node: Node<'_>, content: &[u8], matchers: &mut Vec<String>, depth: usize) {
    if depth > MAX_DEPTH {
        return;
    }
    if node.kind() == "macro_invocation"
        && let Some(path) = node.child_by_field_name("macro")
    {
        let full = node_text(path, content);
        let name = full.rsplit("::").next().unwrap_or(&full);
        if name.starts_with("assert")
            || name.starts_with("debug_assert")
            || name.starts_with("prop_assert")
        {
            matchers.push(name.to_owned());
        }
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_assertions(child, content, matchers, depth + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_cases::{SpecSource, test_cases};

    fn read_source(source: &str) -> Vec<TestCase> {
        test_cases("rust", source.as_bytes()).expect("rust source parses")
    }

    #[test]
    fn a_plain_test_is_read_with_its_line_and_hash() {
        let cases =
            read_source("fn helper() {}\n\n#[test]\nfn adds() {\n    assert_eq!(1 + 1, 2);\n}\n");
        assert_eq!(cases.len(), 1);
        let case = &cases[0];
        assert_eq!(case.title, "adds");
        assert_eq!(case.line, 4);
        assert_eq!(case.assertions, 1);
        assert!(!case.each && !case.skipped && !case.focused);
        assert_eq!(case.hash.len(), 64);
    }

    #[test]
    fn async_runtime_attributes_count_by_their_last_segment() {
        let cases = read_source(
            "#[tokio::test]\nasync fn a() {}\n#[async_std::test]\nasync fn b() {}\n#[sqlx::test(migrations = \"m\")]\nasync fn c() {}\n",
        );
        let titles: Vec<_> = cases.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, ["a", "b", "c"]);
    }

    #[test]
    fn ignore_marks_a_test_skipped() {
        let cases = read_source(
            "#[test]\n#[ignore = \"slow\"]\nfn a() {}\n#[ignore]\n#[test]\nfn b() {}\n#[test]\nfn c() {}\n",
        );
        let skipped: Vec<_> = cases.iter().map(|c| c.skipped).collect();
        assert_eq!(skipped, [true, true, false]);
    }

    #[test]
    fn should_panic_counts_as_an_assertion() {
        let cases = read_source(
            "#[test]\n#[should_panic(expected = \"boom\")]\nfn a() { panic!(\"boom\"); }\n#[test]\n#[should_panic]\nfn b() { assert!(false); }\n",
        );
        assert_eq!(cases[0].assertions, 1);
        assert_eq!(cases[0].matchers, ["should_panic"]);
        assert_eq!(cases[1].matchers, ["should_panic", "assert"]);
    }

    #[test]
    fn parametrised_forms_are_each() {
        let cases = read_source(
            "#[test_case(1)]\n#[test_case(2)]\nfn a(n: u8) {}\n#[test_case::test_case(3)]\nfn b(n: u8) {}\n#[rstest]\n#[case(1)]\nfn c(n: u8) {}\n#[test]\nfn d() {}\n",
        );
        let each: Vec<_> = cases.iter().map(|c| c.each).collect();
        assert_eq!(each, [true, true, true, false]);
    }

    #[test]
    fn nested_modules_become_suites() {
        let cases = read_source(
            "#[cfg(test)]\nmod tests {\n    #[test]\n    fn top() {}\n    mod inner {\n        #[test]\n        fn deep() {}\n    }\n}\n",
        );
        assert_eq!(cases[0].suites, ["tests"]);
        assert_eq!(cases[1].suites, ["tests", "inner"]);
        assert_eq!(cases[1].title, "deep");
    }

    #[test]
    fn functions_that_are_not_tests_are_skipped() {
        let cases = read_source(
            "fn plain() {}\n#[inline]\nfn fast() {}\n#[ignore]\nfn lonely() {}\n#[cfg(test)]\nfn helper() {}\n",
        );
        assert!(cases.is_empty());
    }

    #[test]
    fn a_doc_comment_id_beats_the_name_id() {
        let cases = read_source(
            "/// CORE-07 adds numbers\n#[test]\nfn engpath_01_x() {}\n// CORE-08 not a doc\n#[test]\nfn engpath_02_y() {}\n",
        );
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-07"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Doc));
        assert_eq!(cases[1].spec.as_deref(), Some("ENGPATH-02"));
        assert_eq!(cases[1].spec_source, Some(SpecSource::Name));
    }

    #[test]
    fn a_name_id_is_read_from_the_function_name() {
        let cases = read_source("#[test]\nfn engpath_01_x() {}\n");
        assert_eq!(cases[0].spec.as_deref(), Some("ENGPATH-01"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Name));
    }

    #[test]
    fn the_enclosing_module_supplies_a_suite_id() {
        let cases = read_source("mod core_03 {\n    #[test]\n    fn plain() {}\n}\n");
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-03"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Suite));
    }

    #[test]
    fn assertions_are_counted_in_source_order_with_their_macro_names() {
        let cases = read_source(
            "#[test]\nfn a() {\n    assert!(true);\n    assert_eq!(1, 1);\n    std::assert_ne!(1, 2);\n    debug_assert!(true);\n    println!(\"x\");\n}\n",
        );
        assert_eq!(cases[0].assertions, 4);
        assert_eq!(
            cases[0].matchers,
            ["assert", "assert_eq", "assert_ne", "debug_assert"]
        );
    }

    #[test]
    fn the_hash_covers_attributes_but_not_doc_comments() {
        let hash = |source: &str| read_source(source)[0].hash.clone();
        let base = hash("#[test_case(1)]\n#[test_case(2)]\nfn a(n: u8) {}\n");
        assert_ne!(base, hash("#[test_case(1)]\nfn a(n: u8) {}\n"));
        assert_ne!(
            hash("#[test]\n#[should_panic(expected = \"a\")]\nfn b() {}\n"),
            hash("#[test]\n#[should_panic]\nfn b() {}\n")
        );
        assert_eq!(
            hash("/// first\n#[test]\nfn c() {}\n"),
            hash("/// edited\n#[test]\nfn c() {}\n")
        );
        assert_eq!(
            read_source("#[test_case(1)]\nfn a(n: u8) {}\n")[0].title,
            "a"
        );
    }

    #[test]
    fn a_suite_id_is_inherited_through_plain_modules() {
        let cases = read_source(
            "mod core_01 {\n    mod inner {\n        #[test]\n        fn works() {}\n    }\n}\n",
        );
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-01"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Suite));
        let nearest = read_source(
            "mod core_01 {\n    mod core_02 {\n        #[test]\n        fn works() {}\n    }\n}\n",
        );
        assert_eq!(nearest[0].spec.as_deref(), Some("CORE-02"));
    }

    #[test]
    fn tests_inside_macro_invocations_are_not_found() {
        let cases = read_source(
            "proptest! {\n    #[test]\n    fn hidden() {}\n}\n#[test]\nfn visible() {}\n",
        );
        let titles: Vec<_> = cases.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, ["visible"]);
    }

    #[test]
    fn deeply_nested_syntax_is_not_walked_past_the_limit() {
        let deep = format!("{}1{}", "(".repeat(20_000), ")".repeat(20_000));
        let source = format!(
            "#[test]\nfn before() {{ assert!(true); }}\n#[test]\nfn deep() {{ assert!(true); let _ = {deep}; }}\n#[test]\nfn after() {{}}\n"
        );
        let cases = read_source(&source);
        let titles: Vec<_> = cases.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, ["before", "deep", "after"]);
        assert_eq!(cases[0].assertions, 1);
    }

    #[test]
    fn modules_nested_past_the_limit_are_not_walked() {
        let depth = MAX_DEPTH + 50;
        let source = format!(
            "#[test]\nfn shallow() {{}}\n{}#[test]\nfn buried() {{}}\n{}",
            "mod m {\n".repeat(depth),
            "}\n".repeat(depth)
        );
        let cases = read_source(&source);
        assert_eq!(cases.len(), 1);
        assert_eq!(cases[0].title, "shallow");
    }
}
