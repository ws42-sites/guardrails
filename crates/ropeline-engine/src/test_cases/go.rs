//! Go tests: `func TestX(t *testing.T)` and the `t.Run` subtests inside them.
//!
//! `go test` finds tests by name and signature alone, so this reader does the same. Subtests are
//! calls on the testing parameter, which means a parent's name for `t` (`t`, `tt`, `s`) has to be
//! tracked down each level of nesting.

use super::{
    MAX_DEPTH, SpecSource, TestCase, choose_spec, hash_of, id_from_name, id_from_title, line_of,
};
use crate::parsing::node_text;
use tree_sitter::Node;

/// Methods on the testing parameter that fail the test.
const FAILURES: [&str; 6] = ["Error", "Errorf", "Fatal", "Fatalf", "Fail", "FailNow"];
const SKIPS: [&str; 3] = ["Skip", "Skipf", "SkipNow"];
/// Packages whose calls count as assertions, matching testify's names.
const ASSERT_PACKAGES: [&str; 2] = ["assert", "require"];

pub(super) fn read(root: Node<'_>, content: &[u8]) -> Vec<TestCase> {
    let mut cases = Vec::new();
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        if node.kind() != "function_declaration" {
            continue;
        }
        let Some(name) = node.child_by_field_name("name") else {
            continue;
        };
        let title = node_text(name, content);
        if !is_test_name(&title) {
            continue;
        }
        let Some(param) = testing_param(node, content) else {
            continue;
        };
        let Some(body) = node.child_by_field_name("body") else {
            continue;
        };
        let doc = doc_first_line(node, content).and_then(|line| id_from_title(&line));
        let (spec, spec_source) = choose_spec(None, doc, id_from_name(&title), None);
        let case = Case {
            title,
            suites: Vec::new(),
            line: line_of(name),
            spec,
            spec_source,
            each: false,
            hash_node: node,
        };
        // The function sits one level under the file, so its body is two.
        emit(case, body, 2, &param, content, &mut cases);
    }
    cases
}

/// What is known about a test before its body has been read.
struct Case<'t> {
    title: String,
    suites: Vec<String>,
    line: usize,
    spec: Option<String>,
    spec_source: Option<SpecSource>,
    each: bool,
    hash_node: Node<'t>,
}

/// What one pass over a test's own body finds.
#[derive(Default)]
struct Scan<'t> {
    matchers: Vec<String>,
    skipped: bool,
    /// `Run` calls in source order, with whether each sat inside a loop and how deep it sat.
    subtests: Vec<(Node<'t>, bool, usize)>,
}

/// Pushes `case`, then each subtest it declares, so output stays in source order. `depth` is how
/// far `body` sits below the file's root; subtests are only found within [`MAX_DEPTH`], so this
/// recursion stops there too.
fn emit<'t>(
    case: Case<'t>,
    body: Node<'t>,
    depth: usize,
    param: &str,
    content: &[u8],
    out: &mut Vec<TestCase>,
) {
    let mut scan = Scan::default();
    walk(body, param, Flags::default(), depth, content, &mut scan);
    out.push(TestCase {
        title: case.title.clone(),
        suites: case.suites.clone(),
        line: case.line,
        spec: case.spec.clone(),
        spec_source: case.spec_source,
        assertions: scan.matchers.len(),
        matchers: scan.matchers,
        each: case.each,
        skipped: scan.skipped,
        focused: false,
        hash: hash_of(case.hash_node, content),
    });

    let mut suites = case.suites;
    suites.push(case.title);
    for (call, in_loop, call_depth) in scan.subtests {
        let Some((title, literal, func)) = run_parts(call, content) else {
            continue;
        };
        let Some(sub_body) = func.child_by_field_name("body") else {
            continue;
        };
        let (spec, spec_source) = choose_spec(id_from_title(&title), None, None, case.spec.clone());
        let sub = Case {
            title,
            suites: suites.clone(),
            line: line_of(call),
            spec,
            spec_source,
            // A title that is not a literal comes from a table, so one call stands for many tests.
            each: !literal || in_loop,
            hash_node: call,
        };
        let sub_param = func_param_name(func, content).unwrap_or_default();
        // call -> arguments -> function literal -> body.
        emit(sub, sub_body, call_depth + 3, &sub_param, content, out);
    }
}

/// Where a node sits relative to the test's own body.
#[derive(Clone, Copy, Default)]
struct Flags {
    in_loop: bool,
    /// Inside a branch that may not run, so a skip there does not skip the whole test.
    conditional: bool,
}

/// Collects this body's matchers, skips and subtests. A subtest's literal is left alone: its
/// contents belong to the subtest, not to the test around it. Syntax deeper than [`MAX_DEPTH`]
/// is not entered, so a hostile file cannot overflow the stack.
fn walk<'t>(
    node: Node<'t>,
    param: &str,
    flags: Flags,
    depth: usize,
    content: &[u8],
    scan: &mut Scan<'t>,
) {
    if depth > MAX_DEPTH {
        return;
    }
    let mut flags = flags;
    match node.kind() {
        "for_statement" => flags.in_loop = true,
        // `if testing.Short() { t.Skip() }` skips some runs, not the test. The body handed to
        // `walk` is a block, so any function literal met here is some other function.
        "if_statement"
        | "expression_switch_statement"
        | "type_switch_statement"
        | "select_statement"
        | "func_literal" => flags.conditional = true,
        "call_expression" => {
            if is_run_call(node, param, content) {
                scan.subtests.push((node, flags.in_loop, depth));
                return;
            }
            record_call(node, param, flags.conditional, content, scan);
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        walk(child, param, flags, depth + 1, content, scan);
    }
}

fn record_call(
    call: Node<'_>,
    param: &str,
    conditional: bool,
    content: &[u8],
    scan: &mut Scan<'_>,
) {
    let Some((operand, method)) = selector_parts(call, content) else {
        return;
    };
    if operand == param {
        if SKIPS.contains(&method.as_str()) {
            scan.skipped |= !conditional;
        } else if FAILURES.contains(&method.as_str()) {
            scan.matchers.push(method);
        }
    } else if ASSERT_PACKAGES.contains(&operand.as_str()) {
        scan.matchers.push(format!("{operand}.{method}"));
    }
}

/// `operand.method(...)` split into its two names, when the callee is that simple.
fn selector_parts(call: Node<'_>, content: &[u8]) -> Option<(String, String)> {
    let callee = call.child_by_field_name("function")?;
    if callee.kind() != "selector_expression" {
        return None;
    }
    let operand = callee.child_by_field_name("operand")?;
    let field = callee.child_by_field_name("field")?;
    if operand.kind() != "identifier" {
        return None;
    }
    Some((node_text(operand, content), node_text(field, content)))
}

fn is_run_call(call: Node<'_>, param: &str, content: &[u8]) -> bool {
    selector_parts(call, content)
        .is_some_and(|(operand, method)| operand == param && method == "Run")
        && run_parts(call, content).is_some()
}

/// The title text, whether it was a string literal, and the function literal of a
/// `t.Run(title, func(t *testing.T) { ... })` call.
fn run_parts<'t>(call: Node<'t>, content: &[u8]) -> Option<(String, bool, Node<'t>)> {
    let args = call.child_by_field_name("arguments")?;
    let mut cursor = args.walk();
    let mut named = args.named_children(&mut cursor);
    let title = named.next()?;
    let func = named.next()?;
    if func.kind() != "func_literal" {
        return None;
    }
    let text = node_text(title, content);
    Some(match title.kind() {
        "interpreted_string_literal" | "raw_string_literal" => {
            (unquote(&text).to_owned(), true, func)
        }
        _ => (text, false, func),
    })
}

/// A string literal's content. Escapes in interpreted strings stay as written, which is what
/// a person searching the source for the title would type.
fn unquote(literal: &str) -> &str {
    literal
        .get(1..literal.len().saturating_sub(1))
        .unwrap_or_default()
}

/// Go's own rule: `Test` alone, or `Test` followed by anything but a lowercase letter.
fn is_test_name(name: &str) -> bool {
    name.strip_prefix("Test")
        .is_some_and(|rest| rest.chars().next().is_none_or(|c| !c.is_lowercase()))
}

/// The parameter name of a test function, when it takes exactly one `*testing.T`.
fn testing_param(function: Node<'_>, content: &[u8]) -> Option<String> {
    let params = function.child_by_field_name("parameters")?;
    let mut cursor = params.walk();
    let mut declarations = params.named_children(&mut cursor);
    let declaration = declarations.next()?;
    if declarations.next().is_some() || declaration.kind() != "parameter_declaration" {
        return None;
    }
    let ty = declaration.child_by_field_name("type")?;
    if node_text(ty, content) != "*testing.T" {
        return None;
    }
    let mut name_cursor = declaration.walk();
    let mut names = declaration.children_by_field_name("name", &mut name_cursor);
    let name = names.next().map(|name| node_text(name, content));
    if names.next().is_some() {
        return None;
    }
    Some(name.unwrap_or_default())
}

/// The first named parameter of a function literal.
fn func_param_name(func: Node<'_>, content: &[u8]) -> Option<String> {
    let params = func.child_by_field_name("parameters")?;
    let mut cursor = params.walk();
    let declaration = params
        .named_children(&mut cursor)
        .find(|node| node.kind() == "parameter_declaration")?;
    let mut name_cursor = declaration.walk();
    let name = declaration
        .children_by_field_name("name", &mut name_cursor)
        .next()?;
    Some(node_text(name, content))
}

/// First line of the `//` comment run directly above a declaration, without the slashes.
fn doc_first_line(function: Node<'_>, content: &[u8]) -> Option<String> {
    let mut first = None;
    let mut below = function;
    while let Some(comment) = below.prev_sibling() {
        let adjacent = comment.end_position().row + 1 >= below.start_position().row;
        let text = node_text(comment, content);
        if comment.kind() != "comment" || !adjacent || !text.starts_with("//") {
            break;
        }
        first = Some(text.trim_start_matches('/').trim().to_owned());
        below = comment;
    }
    first
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_cases::test_cases;

    fn read_go(source: &str) -> Vec<TestCase> {
        test_cases("go", source.as_bytes()).expect("go source parses")
    }

    fn titles(cases: &[TestCase]) -> Vec<&str> {
        cases.iter().map(|case| case.title.as_str()).collect()
    }

    #[test]
    fn a_test_function_is_a_test() {
        let cases = read_go("package p\n\nfunc TestAdds(t *testing.T) {}\n");
        assert_eq!(cases.len(), 1);
        let case = &cases[0];
        assert_eq!(case.title, "TestAdds");
        assert_eq!(case.line, 3);
        assert!(case.suites.is_empty());
        assert_eq!(case.spec, None);
        assert!(!case.each && !case.skipped && !case.focused);
        assert_eq!(case.hash.len(), 64);
    }

    #[test]
    fn only_real_test_signatures_count() {
        let cases = read_go(
            "package p\n\
             func Testable(t *testing.T) {}\n\
             func TestX(t *testing.B) {}\n\
             func TestY(a, b *testing.T) {}\n\
             func TestZ() {}\n\
             func BenchmarkX(b *testing.B) {}\n\
             func ExampleX() {}\n\
             func FuzzX(f *testing.F) {}\n\
             func Test(t *testing.T) {}\n\
             func Test_x(_ *testing.T) {}\n",
        );
        assert_eq!(titles(&cases), ["Test", "Test_x"]);
    }

    #[test]
    fn the_doc_comment_gives_an_id() {
        let cases = read_go(
            "package p\n// CORE-02 adds numbers\n// more detail\nfunc TestAdds(t *testing.T) {}\n",
        );
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-02"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Doc));
    }

    #[test]
    fn a_detached_comment_is_not_a_doc() {
        let cases = read_go("package p\n// CORE-02 adds\n\nfunc TestAdds(t *testing.T) {}\n");
        assert_eq!(cases[0].spec, None);
    }

    #[test]
    fn the_function_name_gives_an_id() {
        let cases = read_go("package p\nfunc Test_CORE_01_adds(t *testing.T) {}\n");
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-01"));
        assert_eq!(cases[0].spec_source, Some(SpecSource::Name));
    }

    #[test]
    fn the_doc_outranks_the_name() {
        let cases =
            read_go("package p\n// DOC-09 says so\nfunc Test_CORE_01_adds(t *testing.T) {}\n");
        assert_eq!(cases[0].spec.as_deref(), Some("DOC-09"));
    }

    #[test]
    fn subtests_read_their_title_and_id() {
        let cases = read_go(
            "package p\nfunc TestAdds(t *testing.T) {\n\
             \tt.Run(\"CORE-03 carries\", func(t *testing.T) {})\n\
             \tt.Run(`raw title`, func(t *testing.T) {})\n}\n",
        );
        assert_eq!(titles(&cases), ["TestAdds", "CORE-03 carries", "raw title"]);
        assert_eq!(cases[1].suites, ["TestAdds"]);
        assert_eq!(cases[1].line, 3);
        assert_eq!(cases[1].spec.as_deref(), Some("CORE-03"));
        assert_eq!(cases[1].spec_source, Some(SpecSource::Title));
        assert!(!cases[1].each);
        assert_eq!(cases[2].spec, None);
    }

    #[test]
    fn table_driven_subtests_are_each_and_inherit_the_suite() {
        let cases = read_go(
            "package p\n// CORE-04 table\nfunc TestTable(t *testing.T) {\n\
             \tfor _, tc := range cases {\n\
             \t\tt.Run(tc.name, func(t *testing.T) { t.Errorf(\"no\") })\n\t}\n}\n",
        );
        assert_eq!(cases.len(), 2);
        let sub = &cases[1];
        assert_eq!(sub.title, "tc.name");
        assert!(sub.each);
        assert_eq!(sub.spec.as_deref(), Some("CORE-04"));
        assert_eq!(sub.spec_source, Some(SpecSource::Suite));
        assert_eq!(sub.assertions, 1);
    }

    #[test]
    fn a_literal_title_inside_a_loop_is_each() {
        let cases = read_go(
            "package p\nfunc TestLoop(t *testing.T) {\n\
             \tfor i := 0; i < 3; i++ {\n\
             \t\tt.Run(\"same\", func(t *testing.T) {})\n\t}\n}\n",
        );
        assert!(cases[1].each);
        assert!(!cases[0].each);
    }

    #[test]
    fn nested_subtests_chain_their_suites_and_use_their_own_param_name() {
        let cases = read_go(
            "package p\nfunc TestOuter(t *testing.T) {\n\
             \tt.Run(\"mid\", func(tt *testing.T) {\n\
             \t\ttt.Run(\"CORE-05 inner\", func(s *testing.T) { s.Fatal(\"x\") })\n\
             \t\tt.Run(\"not a subtest of mid\", func(t *testing.T) {})\n\
             \t})\n}\n",
        );
        assert_eq!(titles(&cases), ["TestOuter", "mid", "CORE-05 inner"]);
        assert_eq!(cases[2].suites, ["TestOuter", "mid"]);
        assert_eq!(cases[2].matchers, ["Fatal"]);
        assert_eq!(cases[0].assertions, 0);
    }

    #[test]
    fn skip_marks_only_its_own_test() {
        let cases = read_go(
            "package p\nfunc TestSkips(t *testing.T) {\n\
             \tt.Skip(\"later\")\n}\n\
             func TestParent(t *testing.T) {\n\
             \tt.Run(\"child\", func(t *testing.T) { t.SkipNow() })\n}\n",
        );
        assert!(cases[0].skipped);
        assert!(!cases[1].skipped);
        assert!(cases[2].skipped);
        assert!(cases.iter().all(|case| !case.focused));
    }

    #[test]
    fn only_an_unconditional_skip_marks_the_test_skipped() {
        let skipped = |body: &str| {
            let source = format!("package p\nfunc TestS(t *testing.T) {{\n{body}\n}}\n");
            read_go(&source)[0].skipped
        };
        assert!(skipped("\tt.Skip(\"x\")"));
        assert!(!skipped("\tif testing.Short() { t.Skip(\"slow\") }"));
        assert!(!skipped(
            "\tswitch os { case \"windows\": t.Skipf(\"no %s\", os) }"
        ));
        assert!(!skipped("\tswitch v := x.(type) { case int: t.SkipNow() }"));
        assert!(!skipped("\tselect { case <-c: t.Skip() }"));
        assert!(!skipped("\tdefer func() { t.Skip() }()"));
        // A plain loop still counts as the test's own body.
        assert!(skipped("\tfor i := 0; i < 1; i++ { t.Skip() }"));
        // An unconditional skip after a conditional one is still a skip.
        assert!(skipped("\tif a { t.Skip() }\n\tt.Skip()"));
    }

    #[test]
    fn a_conditional_skip_in_a_subtest_leaves_the_parent_alone() {
        let cases = read_go(
            "package p\nfunc TestP(t *testing.T) {\n\
             \tt.Run(\"c\", func(t *testing.T) { if short { t.Skip() } })\n}\n",
        );
        assert!(!cases[0].skipped && !cases[1].skipped);
    }

    #[test]
    fn name_ids_see_the_whole_function_name() {
        let spec = |name: &str| {
            let source = format!("package p\nfunc {name}(t *testing.T) {{}}\n");
            let case = read_go(&source).remove(0);
            (case.spec, case.spec_source)
        };
        let name = Some(SpecSource::Name);
        assert_eq!(spec("TestCORE_01_adds"), (Some("CORE-01".into()), name));
        assert_eq!(spec("Test_CORE_01_adds"), (Some("CORE-01".into()), name));
        assert_eq!(spec("TestCore01Adds"), (None, None));
    }

    #[test]
    fn deeply_nested_bodies_are_read_without_overflowing() {
        let deep = format!("{}1{}", "(".repeat(20_000), ")".repeat(20_000));
        let source = format!(
            "package p\nfunc TestDeep(t *testing.T) {{\n\tt.Errorf(\"a\")\n\tassert.Equal(t, {deep}, 1)\n}}\n\
             func TestShallow(t *testing.T) {{ t.Fatal(\"b\") }}\n"
        );
        let cases = read_go(&source);
        assert_eq!(titles(&cases), ["TestDeep", "TestShallow"]);
        assert_eq!(cases[0].matchers, ["Errorf", "assert.Equal"]);
        assert_eq!(cases[1].matchers, ["Fatal"]);
    }

    #[test]
    fn deeply_nested_subtests_stop_at_the_depth_cap() {
        let depth = 3_000;
        let open = "t.Run(\"s\", func(t *testing.T) {\n".repeat(depth);
        let close = "})\n".repeat(depth);
        let source = format!(
            "package p\nfunc TestNest(t *testing.T) {{\n{open}{close}}}\n\
             func TestShallow(t *testing.T) {{}}\n"
        );
        let cases = read_go(&source);
        assert!(cases.len() < depth);
        assert_eq!(cases.first().map(|c| c.title.as_str()), Some("TestNest"));
        assert_eq!(cases.last().map(|c| c.title.as_str()), Some("TestShallow"));
    }

    #[test]
    fn assertions_count_in_their_own_body_only() {
        let cases = read_go(
            "package p\nfunc TestCounts(t *testing.T) {\n\
             \tt.Errorf(\"a\")\n\
             \tif bad { t.Fatalf(\"b\") }\n\
             \trequire.Equal(t, 1, 1)\n\
             \tassert.NoError(t, err)\n\
             \tt.Log(\"not an assertion\")\n\
             \tt.Run(\"child\", func(t *testing.T) { t.Error(\"c\"); t.Fail() })\n}\n",
        );
        assert_eq!(cases[0].assertions, 4);
        assert_eq!(
            cases[0].matchers,
            ["Errorf", "Fatalf", "require.Equal", "assert.NoError"]
        );
        assert_eq!(cases[1].matchers, ["Error", "Fail"]);
    }

    #[test]
    fn editing_a_test_changes_its_hash() {
        let before = read_go("package p\nfunc TestA(t *testing.T) { t.Fail() }\n");
        let after = read_go("package p\nfunc TestA(t *testing.T) { t.FailNow() }\n");
        assert_ne!(before[0].hash, after[0].hash);
    }
}
