//! Python tests as pytest and unittest would discover them, found without importing anything.
//!
//! A test is a `test*` function at module level or in a suite class. A suite is a `Test*` class,
//! a `TestCase` subclass of any name, directly or through another class in the same file, or a
//! subclass of a base imported from another module (a shared `BaseCase` is usually one).
//! Functions nested in functions are never collected, fixtures are not tests, and only the last
//! definition of a name in one block counts, as in Python.

use super::{MAX_DEPTH, TestCase, choose_spec, hash_of, id_from_name, id_from_title, line_of};
use crate::parsing::node_text;
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

/// Decorator names (last dotted segment) that stop a test from running.
const SKIP_MARKERS: [&str; 4] = ["skip", "skipif", "skipIf", "skipUnless"];

/// Statements whose blocks run at import time, so their definitions are collected like any other.
const COMPOUND_STATEMENTS: [&str; 5] = [
    "if_statement",
    "try_statement",
    "with_statement",
    "for_statement",
    "while_statement",
];

/// The clauses of those statements that hold a block of their own.
const CLAUSES: [&str; 5] = [
    "elif_clause",
    "else_clause",
    "except_clause",
    "except_group_clause",
    "finally_clause",
];

/// `unittest`'s own names for an assertion, which the `assert` prefix does not cover.
const FAIL_NAMES: [&str; 8] = [
    "fail",
    "failUnless",
    "failIf",
    "failUnlessEqual",
    "failIfEqual",
    "failUnlessRaises",
    "failUnlessAlmostEqual",
    "failIfAlmostEqual",
];

/// Assertions one test may borrow from the helpers it calls, so a loop over helpers cannot make
/// the matcher list grow with their product.
const MAX_HELPER_MATCHERS: usize = 1_000;

/// What the whole file says about its classes and functions, found before any test is read.
struct Known {
    /// Classes that are suites.
    suites: HashSet<String>,
    /// Non-test functions and methods holding assertions, by name, with those assertions. A test
    /// that calls one has them counted as its own, one level deep.
    helpers: HashMap<String, Vec<String>>,
}

/// A suite class on the way down: its name and what it passes on to the tests inside.
struct Suite {
    name: String,
    id: Option<String>,
    skipped: bool,
    each: bool,
}

pub(super) fn read(root: Node<'_>, content: &[u8]) -> Vec<TestCase> {
    let mut found = Vec::new();
    let known = Known {
        suites: suite_names(root, content),
        helpers: helper_matchers(root, content),
    };
    visit(root, content, &known, &mut Vec::new(), &mut found, 0);
    found
}

/// The assertions inside every function or method that is not itself a test, by name. The first
/// definition of a name wins; functions nested in functions are not reachable by name.
fn helper_matchers(root: Node<'_>, content: &[u8]) -> HashMap<String, Vec<String>> {
    let mut helpers: HashMap<String, Vec<String>> = HashMap::new();
    let none = HashMap::new();
    let mut pending = vec![(root, 0usize)];
    while let Some((node, depth)) = pending.pop() {
        if depth > MAX_DEPTH {
            continue;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            if child.kind() == "function_definition" {
                let (Some(name), Some(body)) = (
                    child.child_by_field_name("name"),
                    child.child_by_field_name("body"),
                ) else {
                    continue;
                };
                let name = node_text(name, content);
                if name.starts_with("test") || helpers.contains_key(&name) {
                    continue;
                }
                let mut collector = Collector::new(content, &none);
                collector.collect(body, 0);
                if !collector.matchers.is_empty() {
                    helpers.insert(name, collector.matchers);
                }
                continue;
            }
            pending.push((child, depth + 1));
        }
    }
    helpers
}

/// Every class in the file that is a suite, so a subclass of one is a suite too whatever its
/// name. Classes inside functions are skipped: they are never collected.
fn suite_names(root: Node<'_>, content: &[u8]) -> HashSet<String> {
    let mut classes: HashMap<String, Vec<String>> = HashMap::new();
    let mut imports: HashSet<String> = HashSet::new();
    let mut pending = vec![(root, 0usize)];
    while let Some((node, depth)) = pending.pop() {
        if depth > MAX_DEPTH {
            continue;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            match child.kind() {
                "function_definition" => continue,
                "import_statement" | "import_from_statement" => {
                    imported_names(child, content, &mut imports);
                    continue;
                }
                "class_definition" => {
                    if let Some(name) = child.child_by_field_name("name") {
                        classes
                            .entry(node_text(name, content))
                            .or_default()
                            .extend(base_names(child, content));
                    }
                }
                _ => {}
            }
            pending.push((child, depth + 1));
        }
    }
    classes
        .keys()
        .filter(|name| derives_from_suite(name, &classes, &imports))
        .cloned()
        .collect()
}

/// The names an import statement binds in this module: `from base import Case as C` gives `C`,
/// `import pkg.sub` gives `pkg`. A star import binds nothing that can be named.
fn imported_names(statement: Node<'_>, content: &[u8], imports: &mut HashSet<String>) {
    let mut cursor = statement.walk();
    for name in statement.children_by_field_name("name", &mut cursor) {
        let bound = match name.kind() {
            "aliased_import" => name.child_by_field_name("alias"),
            _ => Some(name),
        };
        if let Some(bound) = bound {
            let text = node_text(bound, content);
            imports.insert(text.split('.').next().unwrap_or(&text).to_owned());
        }
    }
}

/// Each plain base as written: `unittest.TestCase` stays dotted. Keyword arguments such as
/// `metaclass=` are not bases.
fn base_names(class: Node<'_>, content: &[u8]) -> Vec<String> {
    let Some(bases) = class.child_by_field_name("superclasses") else {
        return Vec::new();
    };
    let mut cursor = bases.walk();
    bases
        .named_children(&mut cursor)
        .filter(|base| matches!(base.kind(), "identifier" | "attribute"))
        .map(|base| node_text(base, content))
        .collect()
}

/// Whether `name` is a `Test*` class, reaches a `*TestCase` base through classes in this file, or
/// has a base imported from another module, which pytest and unittest would run if it is a test
/// case there. A `*Mixin` is the usual exception: it carries tests but never runs them alone.
/// The visited set stops a cycle (`class A(B)` and `class B(A)`) from looping.
fn derives_from_suite(
    name: &str,
    classes: &HashMap<String, Vec<String>>,
    imports: &HashSet<String>,
) -> bool {
    let mut visited = HashSet::new();
    let mut pending = vec![name];
    while let Some(current) = pending.pop() {
        if !visited.insert(current) {
            continue;
        }
        if current.starts_with("Test") {
            return true;
        }
        for written in classes.get(current).into_iter().flatten() {
            let base = last_segment(written);
            if base.ends_with("TestCase") {
                return true;
            }
            if classes.contains_key(base) {
                pending.push(base);
            } else if !base.ends_with("Mixin")
                && imports.contains(written.split('.').next().unwrap_or(written))
            {
                return true;
            }
        }
    }
    false
}

/// What one definition (or compound statement) in a block contributed, and the name it binds.
struct Slot {
    name: Option<String>,
    cases: Vec<TestCase>,
}

/// Collects tests among the direct children of a module or class body, and among the blocks of
/// the compound statements in it. Stops descending past [`MAX_DEPTH`]. A name defined twice in one
/// block keeps only its last definition, because Python binds only that one: the earlier test
/// never runs.
fn visit(
    container: Node<'_>,
    content: &[u8],
    known: &Known,
    suites: &mut Vec<Suite>,
    found: &mut Vec<TestCase>,
    depth: usize,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let mut slots: Vec<Slot> = Vec::new();
    let mut cursor = container.walk();
    for child in container.named_children(&mut cursor) {
        let (definition, decorators) = if child.kind() == "decorated_definition" {
            let Some(inner) = child.child_by_field_name("definition") else {
                continue;
            };
            (inner, decorator_names(child, content))
        } else {
            (child, Vec::new())
        };
        let bound = definition
            .child_by_field_name("name")
            .map(|name| node_text(name, content));
        let mut cases = Vec::new();
        match definition.kind() {
            "function_definition" => {
                cases.extend(read_test(
                    definition,
                    child,
                    &decorators,
                    content,
                    known,
                    suites,
                ));
            }
            "class_definition" => {
                if is_suite(definition, content, &known.suites)
                    && let Some(body) = definition.child_by_field_name("body")
                {
                    suites.push(read_suite(definition, &decorators, content));
                    visit(body, content, known, suites, &mut cases, depth + 1);
                    suites.pop();
                }
            }
            kind if COMPOUND_STATEMENTS.contains(&kind) => {
                visit_blocks(definition, content, known, suites, &mut cases, depth + 1);
                slots.push(Slot { name: None, cases });
                continue;
            }
            _ => continue,
        }
        if let Some(name) = &bound {
            for earlier in slots
                .iter_mut()
                .filter(|slot| slot.name.as_ref() == Some(name))
            {
                earlier.cases.clear();
            }
        }
        slots.push(Slot { name: bound, cases });
    }
    found.extend(slots.into_iter().flat_map(|slot| slot.cases));
}

/// The blocks of one compound statement and of its clauses, never its conditions or headers. A
/// branch whose condition is a constant `False`, `0` or `None` never runs, and nothing after a
/// constant-true branch of an `if` does.
fn visit_blocks(
    statement: Node<'_>,
    content: &[u8],
    known: &Known,
    suites: &mut Vec<Suite>,
    found: &mut Vec<TestCase>,
    depth: usize,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let is_if = statement.kind() == "if_statement";
    let mut shadowed = false;
    let mut cursor = statement.walk();
    for child in statement.named_children(&mut cursor) {
        if child.kind() == "block" {
            let constant = is_if
                .then(|| constant_truth(statement.child_by_field_name("condition"), content))
                .flatten();
            if constant != Some(false) {
                visit(child, content, known, suites, found, depth + 1);
            }
            shadowed |= constant == Some(true);
        } else if CLAUSES.contains(&child.kind()) {
            if shadowed {
                continue;
            }
            let constant = (child.kind() == "elif_clause")
                .then(|| constant_truth(child.child_by_field_name("condition"), content))
                .flatten();
            if constant != Some(false) {
                visit_blocks(child, content, known, suites, found, depth + 1);
            }
            shadowed |= constant == Some(true);
        }
    }
}

/// What a condition that is a bare literal always evaluates to.
fn constant_truth(condition: Option<Node<'_>>, content: &[u8]) -> Option<bool> {
    let condition = condition?;
    match condition.kind() {
        "true" => Some(true),
        "false" | "none" => Some(false),
        "integer" => match node_text(condition, content).as_str() {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        },
        _ => None,
    }
}

fn read_suite(class: Node<'_>, decorators: &[String], content: &[u8]) -> Suite {
    let name = class
        .child_by_field_name("name")
        .map(|node| node_text(node, content))
        .unwrap_or_default();
    // A docstring ID beats the class name; the `Test` prefix is convention, not part of the ID.
    let bare = name
        .strip_prefix("Test_")
        .or_else(|| name.strip_prefix("Test"))
        .unwrap_or(&name);
    let id = docstring(class, content)
        .and_then(|line| id_from_title(&line))
        .or_else(|| id_from_name(bare));
    Suite {
        name,
        id,
        skipped: is_skipped(decorators),
        each: is_parametrized(decorators),
    }
}

fn read_test(
    function: Node<'_>,
    outer: Node<'_>,
    decorators: &[String],
    content: &[u8],
    known: &Known,
    suites: &[Suite],
) -> Option<TestCase> {
    let name_node = function.child_by_field_name("name")?;
    let name = node_text(name_node, content);
    // A fixture is named like a test but feeds tests; the runner never collects it.
    if !name.starts_with("test")
        || decorators
            .iter()
            .any(|name| last_segment(name) == "fixture")
    {
        return None;
    }
    let doc = docstring(function, content).and_then(|line| id_from_title(&line));
    let suite = suites.iter().rev().find_map(|suite| suite.id.clone());
    // Python has no title string, so the title slot stays empty.
    let (spec, spec_source) = choose_spec(None, doc, id_from_name(&name), suite);
    let mut collector = Collector::new(content, &known.helpers);
    if let Some(body) = function.child_by_field_name("body") {
        collector.collect(body, 0);
    }
    let matchers = collector.matchers;
    Some(TestCase {
        title: name,
        suites: suites.iter().map(|suite| suite.name.clone()).collect(),
        line: line_of(name_node),
        spec,
        spec_source,
        assertions: matchers.len(),
        matchers,
        each: is_parametrized(decorators) || suites.iter().any(|suite| suite.each),
        skipped: is_skipped(decorators) || suites.iter().any(|suite| suite.skipped),
        focused: false,
        hash: hash_of(outer, content),
    })
}

/// A class is collected when [`suite_names`] found it to be a suite.
fn is_suite(class: Node<'_>, content: &[u8], suite_names: &HashSet<String>) -> bool {
    class
        .child_by_field_name("name")
        .is_some_and(|name| suite_names.contains(&node_text(name, content)))
}

/// The dotted names of a definition's decorators with call arguments dropped:
/// `@pytest.mark.skipif(x)` gives `pytest.mark.skipif`.
fn decorator_names(decorated: Node<'_>, content: &[u8]) -> Vec<String> {
    let mut cursor = decorated.walk();
    decorated
        .named_children(&mut cursor)
        .filter(|child| child.kind() == "decorator")
        .map(|decorator| {
            let text = node_text(decorator, content);
            let text = text.trim_start_matches('@').trim();
            text.split('(').next().unwrap_or(text).trim().to_owned()
        })
        .collect()
}

fn last_segment(dotted: &str) -> &str {
    dotted.rsplit('.').next().unwrap_or(dotted).trim()
}

fn is_skipped(decorators: &[String]) -> bool {
    decorators
        .iter()
        .any(|name| SKIP_MARKERS.contains(&last_segment(name)))
}

fn is_parametrized(decorators: &[String]) -> bool {
    decorators
        .iter()
        .any(|name| last_segment(name) == "parametrize")
}

/// The first non-blank line of a function or class docstring.
fn docstring(definition: Node<'_>, content: &[u8]) -> Option<String> {
    let body = definition.child_by_field_name("body")?;
    let statement = body.named_child(0)?;
    if statement.kind() != "expression_statement" {
        return None;
    }
    let string = statement.named_child(0)?;
    if string.kind() != "string" {
        return None;
    }
    let text = node_text(string, content);
    let text = text.trim_start_matches(|c: char| c.is_ascii_alphabetic());
    let inner = ["\"\"\"", "'''", "\"", "'"]
        .iter()
        .find_map(|quote| text.strip_prefix(quote)?.strip_suffix(quote))?;
    inner
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned)
}

/// Walks one test body for assertion forms in source order, skipping nested functions and
/// classes: their assertions belong to something else.
struct Collector<'a> {
    content: &'a [u8],
    helpers: &'a HashMap<String, Vec<String>>,
    matchers: Vec<String>,
    /// Assertions taken from helpers so far.
    borrowed: usize,
}

impl<'a> Collector<'a> {
    fn new(content: &'a [u8], helpers: &'a HashMap<String, Vec<String>>) -> Self {
        Self {
            content,
            helpers,
            matchers: Vec::new(),
            borrowed: 0,
        }
    }

    /// Stops descending past [`MAX_DEPTH`].
    fn collect(&mut self, node: Node<'_>, depth: usize) {
        if depth > MAX_DEPTH {
            return;
        }
        let mut cursor = node.walk();
        for child in node.named_children(&mut cursor) {
            match child.kind() {
                "function_definition" | "class_definition" => continue,
                "assert_statement" => self.matchers.push("assert".to_owned()),
                "call" => self.record_call(child),
                _ => {}
            }
            self.collect(child, depth + 1);
        }
    }

    /// A call to a same-file helper that holds assertions counts those; any other call counts
    /// when it is an assertion form itself.
    fn record_call(&mut self, call: Node<'_>) {
        if let Some(helper) = self.helper_for(call) {
            let room = MAX_HELPER_MATCHERS.saturating_sub(self.borrowed);
            let taken = helper.len().min(room);
            self.matchers.extend_from_slice(&helper[..taken]);
            self.borrowed += taken;
        } else if let Some(matcher) = call_matcher(call, self.content) {
            self.matchers.push(matcher);
        }
    }

    /// The assertions of `check(..)`, `self.check(..)` or `cls.check(..)` when `check` is a
    /// helper in this file.
    fn helper_for(&self, call: Node<'_>) -> Option<&'a Vec<String>> {
        let function = call.child_by_field_name("function")?;
        let name = match function.kind() {
            "identifier" => node_text(function, self.content),
            "attribute" => {
                let object = node_text(function.child_by_field_name("object")?, self.content);
                if object != "self" && object != "cls" {
                    return None;
                }
                node_text(function.child_by_field_name("attribute")?, self.content)
            }
            _ => return None,
        };
        self.helpers.get(&name)
    }
}

/// `self.assertEqual(..)` gives `assertEqual`; `pytest.raises(..)` gives `raises`.
fn call_matcher(call: Node<'_>, content: &[u8]) -> Option<String> {
    let function = call.child_by_field_name("function")?;
    let (object, name) = match function.kind() {
        "attribute" => {
            let object = node_text(function.child_by_field_name("object")?, content);
            (
                Some(object),
                node_text(function.child_by_field_name("attribute")?, content),
            )
        }
        "identifier" => (None, node_text(function, content)),
        _ => return None,
    };
    // Bare `assert_array_equal(..)` and `assertEqual(..)` come from numpy, pandas and nose; a bare
    // `fail(..)` is too common a name to count.
    let unittest_style = if object.is_some() {
        name.starts_with("assert") || FAIL_NAMES.contains(&name.as_str())
    } else {
        name.starts_with("assert_")
            || name
                .strip_prefix("assert")
                .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_uppercase()))
    };
    let pytest_style = matches!(name.as_str(), "raises" | "warns")
        && object
            .as_deref()
            .is_none_or(|object| last_segment(object) == "pytest");
    (unittest_style || pytest_style).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_cases::SpecSource;

    fn read_source(source: &str) -> Vec<TestCase> {
        crate::test_cases::test_cases("python", source.as_bytes()).expect("python parses")
    }

    #[test]
    fn a_plain_test_function_is_a_test() {
        let found = read_source("import os\n\ndef test_adds():\n    assert 1 + 1 == 2\n");
        assert_eq!(found.len(), 1);
        let case = &found[0];
        assert_eq!(case.title, "test_adds");
        assert_eq!(case.line, 3);
        assert!(case.suites.is_empty());
        assert_eq!(case.assertions, 1);
        assert_eq!(case.matchers, ["assert"]);
        assert!(!case.skipped && !case.focused && !case.each);
        assert_eq!(case.spec, None);
        assert_eq!(case.hash.len(), 64);
    }

    #[test]
    fn async_tests_and_non_test_names_are_sorted_out() {
        let found = read_source("async def test_fetch():\n    pass\n\ndef helper():\n    pass\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].title, "test_fetch");
    }

    #[test]
    fn test_classes_collect_their_test_methods_only() {
        let found = read_source(
            "class TestMath:\n    def helper(self):\n        pass\n    def test_a(self):\n        pass\n    def test_b(self):\n        pass\n",
        );
        let titles: Vec<_> = found.iter().map(|case| case.title.as_str()).collect();
        assert_eq!(titles, ["test_a", "test_b"]);
        assert_eq!(found[0].suites, ["TestMath"]);
        assert_eq!(found[1].line, 6);
    }

    #[test]
    fn unittest_subclasses_are_suites_whatever_their_name() {
        let found = read_source(
            "import unittest\n\nclass Adds(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(1, 1)\n\nclass Late(IsolatedAsyncioTestCase):\n    async def test_two(self):\n        pass\n\nclass Plain:\n    def test_three(self):\n        pass\n",
        );
        let titles: Vec<_> = found.iter().map(|case| case.title.as_str()).collect();
        assert_eq!(titles, ["test_one", "test_two"]);
        assert_eq!(found[0].matchers, ["assertEqual"]);
    }

    #[test]
    fn nested_classes_nest_suites() {
        let found = read_source(
            "class TestOuter:\n    class TestInner:\n        def test_x(self):\n            pass\n",
        );
        assert_eq!(found[0].suites, ["TestOuter", "TestInner"]);
    }

    #[test]
    fn nested_functions_are_not_tests() {
        let found = read_source(
            "def test_outer():\n    def test_inner():\n        assert False\n    assert True\n",
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].assertions, 1);
    }

    #[test]
    fn a_docstring_id_is_read_from_its_first_line() {
        let found =
            read_source("def test_x():\n    \"\"\"CORE-07 adds\n\n    more\"\"\"\n    pass\n");
        assert_eq!(found[0].spec.as_deref(), Some("CORE-07"));
        assert_eq!(found[0].spec_source, Some(SpecSource::Doc));
    }

    #[test]
    fn a_name_id_is_decoded_and_loses_to_a_docstring() {
        let found = read_source(
            "def test_core_01_adds():\n    pass\n\ndef test_core_02_x():\n    '''DOC-09 wins'''\n",
        );
        assert_eq!(found[0].spec.as_deref(), Some("CORE-01"));
        assert_eq!(found[0].spec_source, Some(SpecSource::Name));
        assert_eq!(found[1].spec.as_deref(), Some("DOC-09"));
    }

    #[test]
    fn a_suite_id_is_inherited_from_the_class() {
        let found = read_source(
            "class TestCore_01:\n    def test_plain(self):\n        pass\n\nclass TestDocs:\n    \"\"\"API-03 docs\"\"\"\n    def test_plain(self):\n        pass\n",
        );
        assert_eq!(found[0].spec.as_deref(), Some("CORE-01"));
        assert_eq!(found[0].spec_source, Some(SpecSource::Suite));
        assert_eq!(found[1].spec.as_deref(), Some("API-03"));
    }

    #[test]
    fn skip_decorators_on_the_function_or_class_mark_skipped() {
        let found = read_source(
            "import pytest, unittest\n\n@pytest.mark.skip(reason='x')\ndef test_a():\n    pass\n\n@pytest.mark.xfail\ndef test_b():\n    pass\n\n@unittest.skipIf(True, 'x')\nclass TestC:\n    def test_c(self):\n        pass\n\n@skip\ndef test_d():\n    pass\n",
        );
        let skipped: Vec<_> = found.iter().map(|case| case.skipped).collect();
        assert_eq!(skipped, [true, false, true, true]);
    }

    #[test]
    fn parametrize_marks_each_on_function_and_class() {
        let found = read_source(
            "import pytest\n\n@pytest.mark.parametrize('n', [1, 2])\ndef test_a(n):\n    pass\n\n@pytest.mark.parametrize('n', [1])\nclass TestB:\n    def test_b(self, n):\n        pass\n\ndef test_c():\n    pass\n",
        );
        let each: Vec<_> = found.iter().map(|case| case.each).collect();
        assert_eq!(each, [true, true, false]);
    }

    #[test]
    fn decorated_tests_hash_their_decorators_and_locate_by_name() {
        let found = read_source("import pytest\n\n@pytest.mark.skip\ndef test_a():\n    pass\n");
        assert_eq!(found[0].line, 4);
        let bare = read_source("def test_a():\n    pass\n");
        assert_ne!(found[0].hash, bare[0].hash);
    }

    fn titles(source: &str) -> Vec<String> {
        read_source(source)
            .into_iter()
            .map(|case| case.title)
            .collect()
    }

    #[test]
    fn tests_gated_by_compound_statements_are_found() {
        let found = titles(
            "import sys\n\nif sys.platform == 'win32':\n    def test_win():\n        pass\nelif sys.platform == 'darwin':\n    def test_mac():\n        pass\nelse:\n    def test_other():\n        pass\n\ntry:\n    import numpy\n    class TestNumpy:\n        def test_a(self):\n            pass\nexcept ImportError:\n    def test_fallback():\n        pass\nelse:\n    def test_else():\n        pass\nfinally:\n    def test_finally():\n        pass\n\nwith open('x') as f:\n    def test_with():\n        pass\nfor i in range(2):\n    def test_for():\n        pass\nwhile False:\n    def test_while():\n        pass\n\nclass TestC:\n    if True:\n        def test_in_class(self):\n            pass\n",
        );
        assert_eq!(
            found,
            [
                "test_win",
                "test_mac",
                "test_other",
                "test_a",
                "test_fallback",
                "test_else",
                "test_finally",
                "test_with",
                "test_for",
                "test_while",
                "test_in_class"
            ]
        );
        let gated = read_source(
            "try:\n    class TestN:\n        def test_a(self):\n            pass\nexcept ImportError:\n    pass\n",
        );
        assert_eq!(gated[0].suites, ["TestN"]);
    }

    #[test]
    fn function_bodies_are_not_descended_into_for_tests() {
        assert_eq!(
            titles("def helper():\n    if True:\n        def test_inner():\n            pass\n"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn fixtures_are_not_tests() {
        let found = titles(
            "import pytest\nimport pytest_asyncio\n\n@pytest.fixture\ndef test_client():\n    pass\n\n@pytest.fixture(scope=\"session\")\ndef test_db():\n    pass\n\n@fixture\ndef test_a():\n    pass\n\n@pytest_asyncio.fixture(autouse=True)\nasync def test_b():\n    pass\n\n@pytest.mark.skip\ndef test_real():\n    pass\n",
        );
        assert_eq!(found, ["test_real"]);
    }

    #[test]
    fn unittest_base_classes_are_suites_directly_and_through_the_file() {
        let found = titles(
            "class Foo(APITestCase):\n    def test_a(self):\n        pass\n\nclass Bar(django.test.SimpleTestCase):\n    def test_b(self):\n        pass\n\nclass Base(unittest.TestCase):\n    pass\n\nclass Child(Base):\n    def test_c(self):\n        pass\n\nclass Grand(Child, metaclass=Meta):\n    def test_d(self):\n        pass\n\nclass Loop1(Loop2):\n    def test_x(self):\n        pass\n\nclass Loop2(Loop1):\n    def test_y(self):\n        pass\n\nclass Other(Elsewhere):\n    def test_z(self):\n        pass\n",
        );
        assert_eq!(found, ["test_a", "test_b", "test_c", "test_d"]);
    }

    #[test]
    fn a_class_deriving_from_a_test_named_class_in_the_file_is_a_suite() {
        let found = titles(
            "class TestBase:\n    pass\n\nclass Child(TestBase):\n    def test_a(self):\n        pass\n",
        );
        assert_eq!(found, ["test_a"]);
    }

    #[test]
    fn bare_assert_helpers_count_with_the_name_as_matcher() {
        let found = read_source(
            "def test_a():\n    assert_array_equal(a, b)\n    assert_frame_equal(x, y)\n    assertEqual(1, 1)\n    assertion(1)\n    assertable(2)\n    fail('x')\n",
        );
        assert_eq!(
            found[0].matchers,
            ["assert_array_equal", "assert_frame_equal", "assertEqual"]
        );
    }

    #[test]
    fn attribute_fail_calls_count_only_for_the_unittest_names() {
        let found = read_source(
            "def test_a(self):\n    self.fail('x')\n    self.failIfEqual(1, 2)\n    self.failUnlessRaises(E, f)\n    self.failure_report()\n    self.fails_over()\n    np.testing.assert_allclose(a, b)\n",
        );
        assert_eq!(
            found[0].matchers,
            ["fail", "failIfEqual", "failUnlessRaises", "assert_allclose"]
        );
    }

    #[test]
    fn deeply_nested_syntax_is_read_without_overflowing() {
        let deep = format!("{}1{}", "(".repeat(20_000), ")".repeat(20_000));
        let source = format!(
            "def test_shallow():\n    assert 1\n\ndef test_deep():\n    assert {deep}\n\ndef test_after():\n    assert 2\n"
        );
        assert_eq!(titles(&source), ["test_shallow", "test_deep", "test_after"]);
        let brackets = format!("{}1{}", "[".repeat(5_000), "]".repeat(5_000));
        let gated = format!("if x:\n    def test_gated():\n        assert {brackets}\n");
        assert_eq!(titles(&gated), ["test_gated"]);
    }

    #[test]
    fn assertions_count_asserts_unittest_calls_and_pytest_raises() {
        let found = read_source(
            "import pytest\n\ndef test_a(self):\n    assert x\n    self.assertEqual(1, 1)\n    self.failUnless(y)\n    with pytest.raises(ValueError):\n        f()\n    with pytest.warns(UserWarning):\n        g()\n    helper.verify()\n",
        );
        assert_eq!(found[0].assertions, 5);
        assert_eq!(
            found[0].matchers,
            ["assert", "assertEqual", "failUnless", "raises", "warns"]
        );
    }
}
