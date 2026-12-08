//! Go tests: `func TestX(t *testing.T)` and the `t.Run` subtests inside them.
//!
//! `go test` finds tests by name and signature alone, so this reader does the same. Subtests are
//! calls on the testing parameter, which means a parent's name for `t` (`t`, `tt`, `s`) has to be
//! tracked down each level of nesting.

use super::{
    MAX_DEPTH, SpecSource, TestCase, choose_spec, hash_of, id_from_name, id_from_title, line_of,
};
use crate::parsing::node_text;
use std::cell::Cell;
use std::collections::HashMap;
use tree_sitter::Node;

/// Source bytes of same-file functions that `t.Run` calls may pull in per file. A table can name
/// one function in thousands of calls, so the copies are bounded.
const MAX_RESOLVED_BYTES: usize = 4_000_000;
/// Assertions one test may borrow from the helpers it calls, so a loop over helpers cannot make
/// the matcher list grow with their product.
const MAX_HELPER_MATCHERS: usize = 1_000;

/// Methods on the testing parameter that fail the test.
const FAILURES: [&str; 6] = ["Error", "Errorf", "Fatal", "Fatalf", "Fail", "FailNow"];
const SKIPS: [&str; 3] = ["Skip", "Skipf", "SkipNow"];
/// Packages whose calls count as assertions, matching testify's names.
const ASSERT_PACKAGES: [&str; 2] = ["assert", "require"];
/// Methods on a testify object or suite that are not assertions: constructors, accessors and
/// runners. Every other call on such an object counts, since testify has dozens of assertions.
const NOT_ASSERTIONS: [&str; 9] = [
    "New", "T", "SetT", "Run", "Require", "Assert", "Skip", "Skipf", "SkipNow",
];
/// testify's assertion methods. A suite receiver also carries helpers, setup and cleanup, so
/// only these count there; a hollowed-out test that just calls `s.prepare()` stays at zero.
const SUITE_ASSERTIONS: [&str; 52] = [
    "Equal",
    "NotEqual",
    "EqualValues",
    "NotEqualValues",
    "EqualError",
    "EqualExportedValues",
    "Exactly",
    "Same",
    "NotSame",
    "NoError",
    "Error",
    "ErrorIs",
    "ErrorAs",
    "ErrorContains",
    "NotErrorIs",
    "True",
    "False",
    "Nil",
    "NotNil",
    "Zero",
    "NotZero",
    "Empty",
    "NotEmpty",
    "Len",
    "Contains",
    "NotContains",
    "ElementsMatch",
    "Subset",
    "NotSubset",
    "Greater",
    "GreaterOrEqual",
    "Less",
    "LessOrEqual",
    "Positive",
    "Negative",
    "InDelta",
    "InEpsilon",
    "JSONEq",
    "YAMLEq",
    "Regexp",
    "NotRegexp",
    "Panics",
    "NotPanics",
    "PanicsWithValue",
    "PanicsWithError",
    "WithinDuration",
    "Eventually",
    "Never",
    "FileExists",
    "DirExists",
    "Implements",
    "IsType",
];

pub(super) fn read(root: Node<'_>, content: &[u8]) -> Vec<TestCase> {
    let mut cases = Vec::new();
    let suite_types = suite_types(root, content);
    let ctx = Ctx {
        content,
        helpers: collect_helpers(root, content),
        resolvable_bytes: Cell::new(MAX_RESOLVED_BYTES),
    };
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        let kind = node.kind();
        if kind != "function_declaration" && kind != "method_declaration" {
            continue;
        }
        let Some(name) = node.child_by_field_name("name") else {
            continue;
        };
        let title = node_text(name, content);
        if !is_test_name(&title) {
            continue;
        }
        // A testify suite method takes no arguments: its receiver is both the assertion object
        // and the runner, so it plays the part of `t` and of an `assert.New(t)` variable.
        let mut suites = Vec::new();
        let (param, objects) = if kind == "method_declaration" {
            let Some((receiver, type_name)) = receiver_of(node, content) else {
                continue;
            };
            if !suite_types.contains(&type_name) || has_parameters(node) {
                continue;
            }
            suites.push(type_name);
            (
                receiver.clone(),
                vec![Object {
                    name: receiver,
                    suite: true,
                }],
            )
        } else {
            let Some(param) = testing_param(node, content) else {
                continue;
            };
            (param, Vec::new())
        };
        let Some(body) = node.child_by_field_name("body") else {
            continue;
        };
        let doc = doc_first_line(node, content).and_then(|line| id_from_title(&line));
        let (spec, spec_source) = choose_spec(None, doc, id_from_name(&title), None);
        let case = Case {
            title,
            suites,
            line: line_of(name),
            spec,
            spec_source,
            each: false,
            hash_node: node,
        };
        // The function sits one level under the file, so its body is two.
        let frame = Frame {
            depth: 2,
            param,
            objects,
            active: Vec::new(),
        };
        emit(case, Some(body), frame, &ctx, &mut cases);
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

/// A name whose method calls may be assertions. A bound `assert.New(t)` object only has
/// assertion methods, so any call counts; a suite receiver also has helpers, so only known
/// assertion names count.
#[derive(Clone)]
struct Object {
    name: String,
    suite: bool,
}

/// A same-file function that takes the testing parameter: a helper the tests call, or a function
/// a `t.Run` names. Its assertions are read once, with no helpers of its own (one level is enough
/// to follow an extracted check).
struct Helper<'t> {
    param: String,
    body: Node<'t>,
    matchers: Vec<String>,
}

/// What the readers share across one file.
struct Ctx<'t> {
    content: &'t [u8],
    helpers: HashMap<String, Helper<'t>>,
    /// What is left of [`MAX_RESOLVED_BYTES`].
    resolvable_bytes: Cell<usize>,
}

/// Where a body sits and what it inherits from the test around it.
struct Frame {
    /// How far the body sits below the file's root.
    depth: usize,
    param: String,
    objects: Vec<Object>,
    /// Functions already being read above this body, so a function that runs itself ends.
    active: Vec<String>,
}

/// What one pass over a test's own body finds.
struct Scan<'t> {
    matchers: Vec<String>,
    skipped: bool,
    /// Variables holding a testify object (`is := assert.New(t)`) or a suite receiver, whose
    /// method calls are assertions. Handed down to subtests, which close over them.
    objects: Vec<Object>,
    /// `Run` calls in source order, with whether each sat inside a loop and how deep it sat.
    subtests: Vec<(Node<'t>, bool, usize)>,
    /// `run := func(t *testing.T) {...}` variables: the literal, and how deep its body sits.
    locals: Vec<(String, Node<'t>, usize)>,
    helpers: &'t HashMap<String, Helper<'t>>,
    /// Assertions borrowed from helpers so far.
    borrowed: usize,
}

impl<'t> Scan<'t> {
    fn new(objects: Vec<Object>, helpers: &'t HashMap<String, Helper<'t>>) -> Self {
        Self {
            matchers: Vec::new(),
            skipped: false,
            objects,
            subtests: Vec::new(),
            locals: Vec::new(),
            helpers,
            borrowed: 0,
        }
    }
}

/// The top-level functions that take a `*testing.T` or `testing.TB`, with their assertions.
fn collect_helpers<'t>(root: Node<'t>, content: &[u8]) -> HashMap<String, Helper<'t>> {
    let mut helpers = HashMap::new();
    let mut cursor = root.walk();
    for node in root.named_children(&mut cursor) {
        if node.kind() != "function_declaration" {
            continue;
        }
        let (Some(name), Some(body), Some(param)) = (
            node.child_by_field_name("name"),
            node.child_by_field_name("body"),
            helper_param(node, content),
        ) else {
            continue;
        };
        helpers.entry(node_text(name, content)).or_insert(Helper {
            param,
            body,
            matchers: Vec::new(),
        });
    }
    let none = HashMap::new();
    for helper in helpers.values_mut() {
        let mut scan = Scan::new(Vec::new(), &none);
        walk(
            helper.body,
            &helper.param,
            Flags::default(),
            2,
            content,
            &mut scan,
        );
        helper.matchers = scan.matchers;
    }
    helpers
}

/// The name of the parameter that carries `*testing.T`, `testing.TB` or `*testing.TB`, wherever it
/// sits in the list. An unnamed or blank parameter cannot be used, so it gives nothing.
fn helper_param(function: Node<'_>, content: &[u8]) -> Option<String> {
    let params = function.child_by_field_name("parameters")?;
    let mut cursor = params.walk();
    for declaration in params.named_children(&mut cursor) {
        if declaration.kind() != "parameter_declaration" {
            continue;
        }
        let ty = declaration.child_by_field_name("type")?;
        if !matches!(
            node_text(ty, content).as_str(),
            "*testing.T" | "testing.TB" | "*testing.TB"
        ) {
            continue;
        }
        let mut names = declaration.walk();
        return declaration
            .children_by_field_name("name", &mut names)
            .next()
            .map(|name| node_text(name, content))
            .filter(|name| name != "_");
    }
    None
}

/// Pushes `case`, then each subtest it declares, so output stays in source order. `depth` is how
/// far `body` sits below the file's root; subtests are only found within [`MAX_DEPTH`], so this
/// recursion stops there too.
fn emit<'t>(
    case: Case<'t>,
    body: Option<Node<'t>>,
    frame: Frame,
    ctx: &'t Ctx<'t>,
    out: &mut Vec<TestCase>,
) {
    let content = ctx.content;
    let Frame {
        depth,
        param,
        objects,
        active,
    } = frame;
    let mut scan = Scan::new(objects, &ctx.helpers);
    // A body that cannot be found (a function from another file) reads as empty.
    if let Some(body) = body {
        walk(body, &param, Flags::default(), depth, content, &mut scan);
    }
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
    let objects = scan.objects;
    let locals = scan.locals;
    for (call, in_loop, call_depth) in scan.subtests {
        let Some((title, literal, target)) = run_parts(call, content) else {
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
        // The function can be a literal, a variable bound to one, or a function in this file.
        // Anything else still counts as a subtest, so deleting it shows, with nothing to read.
        let mut sub_active = active.clone();
        let (func, sub_depth) = match target.kind() {
            // call -> arguments -> function literal -> body.
            "func_literal" => (Some(target), call_depth + 3),
            "identifier" => {
                let name = node_text(target, content);
                if active.contains(&name) {
                    (None, 0)
                } else {
                    sub_active.push(name.clone());
                    resolve_named(&name, &locals, ctx)
                }
            }
            _ => (None, 0),
        };
        // A suite's `s.Run("x", func() {...})` takes no parameter and keeps using the receiver.
        let sub_param = match func.and_then(|func| func_param_name(func, content)) {
            Some(name) => name,
            None if func.is_some_and(has_parameters) => String::new(),
            None => param.clone(),
        };
        let frame = Frame {
            depth: sub_depth,
            param: sub_param,
            objects: objects.clone(),
            active: sub_active,
        };
        let sub_body = func.and_then(|func| func.child_by_field_name("body"));
        emit(sub, sub_body, frame, ctx, out);
    }
}

/// The function a `t.Run` names: a local `run := func(...)` first, then a function declared in
/// this file, with how deep its body sits. Each use draws on a per-file byte budget.
fn resolve_named<'t>(
    name: &str,
    locals: &[(String, Node<'t>, usize)],
    ctx: &'t Ctx<'t>,
) -> (Option<Node<'t>>, usize) {
    let found = locals
        .iter()
        .rev()
        .find(|(local, _, _)| local == name)
        .map(|(_, literal, depth)| (*literal, *depth))
        .or_else(|| Some((ctx.helpers.get(name)?.body.parent()?, 2)));
    let Some((function, depth)) = found else {
        return (None, 0);
    };
    let size = function.end_byte() - function.start_byte();
    let left = ctx.resolvable_bytes.get();
    if size > left {
        return (None, 0);
    }
    ctx.resolvable_bytes.set(left - size);
    (Some(function), depth)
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
        "short_var_declaration" | "assignment_statement" => {
            bind_object(node, content, scan);
            bind_local_function(node, depth, content, scan);
        }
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
    // `check(t, got)`: a same-file helper's assertions belong to the test that calls it.
    if let Some(callee) = call.child_by_field_name("function")
        && callee.kind() == "identifier"
        && let Some(helper) = scan.helpers.get(&node_text(callee, content))
    {
        let room = MAX_HELPER_MATCHERS.saturating_sub(scan.borrowed);
        let taken = helper.matchers.len().min(room);
        scan.matchers.extend_from_slice(&helper.matchers[..taken]);
        scan.borrowed += taken;
        return;
    }
    // `s.Require().Equal(...)` and `s.T().Errorf(...)`: look through the accessor call.
    if let Some(((recv, accessor), method)) = chained_parts(call, content)
        && ASSERT_PACKAGES.contains(&recv.as_str())
        && accessor == "New"
    {
        // `assert.New(t).Equal(...)`: the object is built and used in one expression.
        if !NOT_ASSERTIONS.contains(&method.as_str()) {
            scan.matchers.push(format!("{recv}.{method}"));
        }
        return;
    }
    if let Some(((recv, accessor), method)) = chained_parts(call, content)
        && scan.objects.iter().any(|object| object.name == recv)
    {
        match accessor.as_str() {
            "Require" | "Assert" if !NOT_ASSERTIONS.contains(&method.as_str()) => {
                scan.matchers
                    .push(format!("{}.{method}", accessor.to_lowercase()));
            }
            "T" => record_testing_method(&method, conditional, scan),
            _ => {}
        }
        return;
    }
    let Some((operand, method)) = selector_parts(call, content) else {
        return;
    };
    if operand == param {
        record_testing_method(&method, conditional, scan);
    }
    // A suite receiver is also its own `t`, so a failure method has already counted above.
    let counted_as_failure = operand == param && FAILURES.contains(&method.as_str());
    if let Some(object) = scan.objects.iter().find(|object| object.name == operand) {
        let counts = if object.suite {
            SUITE_ASSERTIONS.contains(&method.as_str())
        } else {
            !NOT_ASSERTIONS.contains(&method.as_str())
        };
        if !counted_as_failure && counts {
            scan.matchers.push(format!("{operand}.{method}"));
        }
    } else if operand != param
        && ASSERT_PACKAGES.contains(&operand.as_str())
        && !NOT_ASSERTIONS.contains(&method.as_str())
    {
        // `assert.New(t)` only builds the object; calls on that object are the assertions.
        scan.matchers.push(format!("{operand}.{method}"));
    }
}

fn record_testing_method(method: &str, conditional: bool, scan: &mut Scan<'_>) {
    if SKIPS.contains(&method) {
        scan.skipped |= !conditional;
    } else if FAILURES.contains(&method) {
        scan.matchers.push(method.to_owned());
    }
}

/// `recv.Accessor().method(...)` as `((recv, Accessor), method)`.
fn chained_parts(call: Node<'_>, content: &[u8]) -> Option<((String, String), String)> {
    let callee = call.child_by_field_name("function")?;
    if callee.kind() != "selector_expression" {
        return None;
    }
    let inner = callee.child_by_field_name("operand")?;
    if inner.kind() != "call_expression" {
        return None;
    }
    let method = node_text(callee.child_by_field_name("field")?, content);
    Some((selector_parts(inner, content)?, method))
}

/// Records `is := assert.New(t)` and `is := require.New(t)`: later calls on `is` are assertions.
fn bind_object(node: Node<'_>, content: &[u8], scan: &mut Scan<'_>) {
    let (Some(left), Some(right)) = (
        node.child_by_field_name("left"),
        node.child_by_field_name("right"),
    ) else {
        return;
    };
    if left.named_child_count() != 1 || right.named_child_count() != 1 {
        return;
    }
    let (Some(target), Some(value)) = (left.named_child(0), right.named_child(0)) else {
        return;
    };
    if target.kind() != "identifier" || value.kind() != "call_expression" {
        return;
    }
    let is_constructor = selector_parts(value, content)
        .is_some_and(|(pkg, method)| ASSERT_PACKAGES.contains(&pkg.as_str()) && method == "New");
    if is_constructor {
        scan.objects.push(Object {
            name: node_text(target, content),
            suite: false,
        });
    }
}

/// Records `run := func(t *testing.T) {...}`, so a later `t.Run("x", run)` can find its body.
/// `depth` is the declaration's; the body sits three levels under it (list of values, function
/// literal, body), and the literal's own depth is what `resolve_named` hands on.
fn bind_local_function<'t>(node: Node<'t>, depth: usize, content: &[u8], scan: &mut Scan<'t>) {
    let (Some(left), Some(right)) = (
        node.child_by_field_name("left"),
        node.child_by_field_name("right"),
    ) else {
        return;
    };
    if left.named_child_count() != 1 || right.named_child_count() != 1 {
        return;
    }
    let (Some(target), Some(value)) = (left.named_child(0), right.named_child(0)) else {
        return;
    };
    if target.kind() == "identifier" && value.kind() == "func_literal" {
        scan.locals
            .push((node_text(target, content), value, depth + 3));
    }
}

/// Receiver name and type name of a method (`func (s *S) TestX()` gives `s` and `S`).
fn receiver_of(method: Node<'_>, content: &[u8]) -> Option<(String, String)> {
    let receiver = method.child_by_field_name("receiver")?;
    let mut cursor = receiver.walk();
    let declaration = receiver
        .named_children(&mut cursor)
        .find(|node| node.kind() == "parameter_declaration")?;
    let name = node_text(declaration.child_by_field_name("name")?, content);
    let ty = node_text(declaration.child_by_field_name("type")?, content);
    Some((name, ty.trim_start_matches('*').to_owned()))
}

/// Whether a function or literal declares any parameter.
fn has_parameters(function: Node<'_>) -> bool {
    function
        .child_by_field_name("parameters")
        .is_some_and(|params| params.named_child_count() > 0)
}

/// Names of the struct types in the file that embed `suite.Suite`.
fn suite_types(root: Node<'_>, content: &[u8]) -> Vec<String> {
    let mut found = Vec::new();
    let mut cursor = root.walk();
    for declaration in root.named_children(&mut cursor) {
        if declaration.kind() != "type_declaration" {
            continue;
        }
        let mut inner = declaration.walk();
        for spec in declaration.named_children(&mut inner) {
            let (Some(name), Some(ty)) = (
                spec.child_by_field_name("name"),
                spec.child_by_field_name("type"),
            ) else {
                continue;
            };
            if ty.kind() == "struct_type" && embeds_suite(ty, content) {
                found.push(node_text(name, content));
            }
        }
    }
    found
}

fn embeds_suite(struct_type: Node<'_>, content: &[u8]) -> bool {
    let mut cursor = struct_type.walk();
    let lists: Vec<Node<'_>> = struct_type.named_children(&mut cursor).collect();
    lists.into_iter().any(|list| {
        let mut inner = list.walk();
        let fields: Vec<Node<'_>> = list.named_children(&mut inner).collect();
        fields.into_iter().any(|field| {
            field.child_by_field_name("name").is_none()
                && field.child_by_field_name("type").is_some_and(|ty| {
                    node_text(ty, content).trim_start_matches('*') == "suite.Suite"
                })
        })
    })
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

/// The title text, whether it was a string literal, and the function argument of a
/// `t.Run(title, func(t *testing.T) { ... })` call. The function may also be a name or any other
/// expression; the caller decides whether it can be read.
fn run_parts<'t>(call: Node<'t>, content: &[u8]) -> Option<(String, bool, Node<'t>)> {
    let args = call.child_by_field_name("arguments")?;
    let mut cursor = args.walk();
    let mut named = args.named_children(&mut cursor);
    let title = named.next()?;
    let func = named.next()?;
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

    #[test]
    fn testify_suite_methods_are_tests_and_count_receiver_assertions() {
        let cases = read_go(
            "package p\n\
             type S struct{ suite.Suite }\n\
             type Plain struct{}\n\
             func (s *S) TestSuiteOne() { s.Equal(1, 1)\n s.Require().NoError(err)\n s.T().Errorf(\"x\") }\n\
             func (s *S) SetupTest() { s.Equal(1, 1) }\n\
             func (p *Plain) TestNotASuite() { p.Equal(1, 1) }\n\
             func TestRunSuite(t *testing.T) { suite.Run(t, new(S)) }\n",
        );
        assert_eq!(titles(&cases), ["TestSuiteOne", "TestRunSuite"]);
        assert_eq!(cases[0].suites, ["S"]);
        assert_eq!(cases[0].matchers, ["s.Equal", "require.NoError", "Errorf"]);
        assert_eq!(cases[1].assertions, 0);
    }

    #[test]
    fn suite_subtests_keep_using_the_receiver() {
        let cases = read_go(
            "package p\ntype S struct{ suite.Suite }\n\
             func (s *S) TestMany() { s.Run(\"inner\", func() { s.Equal(1, 1) }) }\n",
        );
        assert_eq!(titles(&cases), ["TestMany", "inner"]);
        assert_eq!(cases[0].assertions, 0);
        assert_eq!(cases[1].matchers, ["s.Equal"]);
    }

    #[test]
    fn calls_on_an_assert_new_object_count_and_the_constructor_does_not() {
        let cases = read_go(
            "package p\nfunc TestIs(t *testing.T) {\n\
             \tis := assert.New(t)\n\tis.Equal(1, 1)\n\tis.Equal(2, 2)\n\
             \tr := require.New(t)\n\tr.NoError(err)\n\
             \tt.Run(\"sub\", func(t *testing.T) { is.True(ok) })\n}\n\
             func TestEmptied(t *testing.T) {\n\tis := assert.New(t)\n\t_ = is\n}\n",
        );
        assert_eq!(cases[0].matchers, ["is.Equal", "is.Equal", "r.NoError"]);
        assert_eq!(cases[1].matchers, ["is.True"]);
        assert_eq!(cases[2].assertions, 0);
    }

    #[test]
    fn inline_assert_new_calls_count_as_assertions() {
        let cases = read_go(
            "package p
func TestInline(t *testing.T) {
             	assert.New(t).Equal(1, 1)
	require.New(t).NoError(err)
}
             func TestOnlyBuilt(t *testing.T) {
	_ = assert.New(t)
}
",
        );
        assert_eq!(cases[0].matchers, ["assert.Equal", "require.NoError"]);
        assert_eq!(cases[1].assertions, 0);
    }

    #[test]
    fn suite_helper_calls_are_not_assertions() {
        let cases = read_go(
            "package p
type S struct{ suite.Suite }
             func (s *S) TestHollow() { s.prepare()
 s.setup()
 s.Cleanup(nil)
 s.SetupSubTest()
 s.Suite.T() }
             func (s *S) TestReal() { s.prepare()
 s.Equal(1, 1)
 s.Len(x, 2) }
",
        );
        assert_eq!(cases[0].assertions, 0);
        assert_eq!(cases[1].matchers, ["s.Equal", "s.Len"]);
    }

    #[test]
    fn any_method_on_an_assert_new_variable_still_counts() {
        let cases = read_go(
            "package p
func TestIs(t *testing.T) {
	is := assert.New(t)
	is.Somethingcustom(1)
}
",
        );
        assert_eq!(cases[0].matchers, ["is.Somethingcustom"]);
    }
}
