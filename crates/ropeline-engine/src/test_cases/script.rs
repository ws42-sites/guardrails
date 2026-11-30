//! JavaScript and TypeScript tests: `it`/`test` calls, usually inside `describe`.
//!
//! Mirrors the TypeScript checker's `inventory.ts` so both readers agree on titles, matcher
//! names and counts. Vitest, Jest, Mocha and `node:test` all share this call shape.

use super::{TestCase, choose_spec, hash_of, id_from_title, line_of};
use crate::parsing::node_text;
use tree_sitter::Node;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Test,
    Suite,
}

/// The callee of a call such as `it.only.each(table)`, reduced to what matters.
struct Head {
    name: String,
    each: bool,
    only: bool,
    skip: bool,
}

/// One enclosing `describe`. Skip, focus and ID are folded in from the outer scopes when it is
/// created, so a test only ever looks at its innermost scope.
struct Scope {
    parent: Option<usize>,
    title: String,
    id: Option<String>,
    skipped: bool,
    focused: bool,
}

pub(super) fn read(root: Node<'_>, content: &[u8]) -> Vec<TestCase> {
    let mut scopes: Vec<Scope> = Vec::new();
    let mut found = Vec::new();
    // Explicit stack: a long operator chain in a test file must not overflow the thread stack.
    let mut stack: Vec<(Node<'_>, Option<usize>)> = vec![(root, None)];
    while let Some((node, scope)) = stack.pop() {
        if let Some(call) = declaration(node, content) {
            let inherited = scope.map(|index| &scopes[index]);
            let skipped = call.skip || inherited.is_some_and(|s| s.skipped);
            let focused = call.only || inherited.is_some_and(|s| s.focused);
            let title_id = if call.literal {
                id_from_title(&call.title)
            } else {
                None
            };
            if call.kind == Kind::Suite {
                // Like inventory.ts, a describe without its own ID passes its parent's down.
                let id = title_id.or_else(|| inherited.and_then(|s| s.id.clone()));
                scopes.push(Scope {
                    parent: scope,
                    title: call.title,
                    id,
                    skipped,
                    focused,
                });
                let inner = Some(scopes.len() - 1);
                // The title is not a place tests can live; only the callbacks are.
                stack.extend(call.args.iter().skip(1).rev().map(|arg| (*arg, inner)));
                continue;
            }
            let suite_id = inherited.and_then(|s| s.id.clone());
            let (spec, spec_source) = choose_spec(title_id, None, None, suite_id);
            let matchers = assertions(&call.args[1..], content);
            found.push(TestCase {
                title: call.title,
                suites: suite_titles(&scopes, scope),
                line: line_of(node),
                spec,
                spec_source,
                assertions: matchers.len(),
                matchers,
                each: call.each,
                skipped,
                focused,
                hash: hash_of(node, content),
            });
            continue;
        }
        for index in (0..node.named_child_count()).rev() {
            if let Some(child) = node.named_child(index) {
                stack.push((child, scope));
            }
        }
    }
    found
}

fn suite_titles(scopes: &[Scope], innermost: Option<usize>) -> Vec<String> {
    let mut titles = Vec::new();
    let mut next = innermost;
    while let Some(index) = next {
        titles.push(scopes[index].title.clone());
        next = scopes[index].parent;
    }
    titles.reverse();
    titles
}

/// A recognised `it(...)` or `describe(...)` call.
struct Declaration<'t> {
    kind: Kind,
    title: String,
    /// The title is a string or template literal, so it can carry a spec ID.
    literal: bool,
    each: bool,
    only: bool,
    skip: bool,
    /// Every argument, comments excluded; the first is the title.
    args: Vec<Node<'t>>,
}

fn declaration<'t>(node: Node<'t>, content: &[u8]) -> Option<Declaration<'t>> {
    if node.kind() != "call_expression" {
        return None;
    }
    let head = head(node.child_by_field_name("function")?, content)?;
    let (kind, prefix_skip, prefix_only) = match head.name.as_str() {
        "it" | "test" => (Kind::Test, false, false),
        "xit" | "xtest" => (Kind::Test, true, false),
        "fit" => (Kind::Test, false, true),
        "describe" | "suite" | "context" => (Kind::Suite, false, false),
        "xdescribe" => (Kind::Suite, true, false),
        "fdescribe" => (Kind::Suite, false, true),
        _ => return None,
    };
    // A tagged template such as it.each`...` is a call whose argument is a template string,
    // not an argument list; it is the callee of the real call, never a test itself.
    let list = node.child_by_field_name("arguments")?;
    if list.kind() != "arguments" {
        return None;
    }
    let args = named_children(list);
    let first = *args.first()?;
    let (title, literal) = title_of(first, content);
    Some(Declaration {
        kind,
        title,
        literal,
        each: head.each,
        only: head.only || prefix_only,
        skip: head.skip || prefix_skip,
        args,
    })
}

fn named_children(node: Node<'_>) -> Vec<Node<'_>> {
    (0..node.named_child_count())
        .filter_map(|index| node.named_child(index))
        .filter(|child| child.kind() != "comment")
        .collect()
}

fn unparen(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        match node.named_child(0) {
            Some(inner) => node = inner,
            None => break,
        }
    }
    node
}

/// Unwraps `it.only.each(table)`, `test.concurrent.each\`..\`` and the like down to the base
/// identifier, noting `.each`, a wrapping call or template (each), `.only`, `.skip` and `.todo`.
fn head(callee: Node<'_>, content: &[u8]) -> Option<Head> {
    let mut node = unparen(callee);
    let mut head = Head {
        name: String::new(),
        each: false,
        only: false,
        skip: false,
    };
    loop {
        match node.kind() {
            "call_expression" => {
                head.each = true;
                node = unparen(node.child_by_field_name("function")?);
            }
            "member_expression" => {
                let property = node.child_by_field_name("property")?;
                match node_text(property, content).as_str() {
                    "each" => head.each = true,
                    "only" => head.only = true,
                    "skip" | "todo" => head.skip = true,
                    _ => {}
                }
                node = unparen(node.child_by_field_name("object")?);
            }
            "identifier" => {
                head.name = node_text(node, content);
                return Some(head);
            }
            _ => return None,
        }
    }
}

/// A string or template literal gives its text, with `${}` standing in for each substitution
/// as in `inventory.ts`; anything else gives its source text and cannot carry an ID.
fn title_of(arg: Node<'_>, content: &[u8]) -> (String, bool) {
    match arg.kind() {
        "string" => {
            let text = node_text(arg, content);
            let inner = text.get(1..text.len().saturating_sub(1)).unwrap_or("");
            (unescape(inner), true)
        }
        "template_string" => {
            let mut title = String::new();
            for part in named_children(arg) {
                if part.kind() == "template_substitution" {
                    title.push_str("${}");
                } else {
                    title.push_str(&unescape(&node_text(part, content)));
                }
            }
            (title, true)
        }
        _ => (node_text(arg, content), false),
    }
}

/// The JavaScript escapes a title can reasonably contain; unknown ones keep the character.
fn unescape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            None => out.push('\\'),
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('b') => out.push('\u{8}'),
            Some('f') => out.push('\u{c}'),
            Some('v') => out.push('\u{b}'),
            Some('0') => out.push('\0'),
            Some('\n') => {}
            Some(kind @ ('x' | 'u')) => {
                let mut hex = String::new();
                if kind == 'u' && chars.peek() == Some(&'{') {
                    chars.next();
                    for d in chars.by_ref() {
                        if d == '}' {
                            break;
                        }
                        hex.push(d);
                    }
                } else {
                    let digits = if kind == 'x' { 2 } else { 4 };
                    for _ in 0..digits {
                        if let Some(d) = chars.next_if(char::is_ascii_hexdigit) {
                            hex.push(d);
                        }
                    }
                }
                let decoded = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32);
                out.push(decoded.unwrap_or('\u{fffd}'));
            }
            Some(other) => out.push(other),
        }
    }
    out
}

/// Assertion forms inside a test's callbacks, in source order: `expect(x).not.toBe(y)` gives
/// `not.toBe`, `expect(1).toBe(1)` gives `toBe@expect(1)`, and `assert.equal(a, b)` gives
/// `assert.equal`.
fn assertions(body: &[Node<'_>], content: &[u8]) -> Vec<String> {
    let mut found = Vec::new();
    let mut stack: Vec<Node<'_>> = body.iter().rev().copied().collect();
    while let Some(node) = stack.pop() {
        if node.kind() == "call_expression" {
            found.extend(matcher(node, content));
        }
        for index in (0..node.named_child_count()).rev() {
            if let Some(child) = node.named_child(index) {
                stack.push(child);
            }
        }
    }
    found
}

fn matcher(call: Node<'_>, content: &[u8]) -> Option<String> {
    let mut callee = unparen(call.child_by_field_name("function")?);
    let mut props: Vec<String> = Vec::new();
    loop {
        match callee.kind() {
            "member_expression" => {
                let property = callee.child_by_field_name("property")?;
                if property.kind() == "property_identifier" {
                    props.push(node_text(property, content));
                }
                callee = unparen(callee.child_by_field_name("object")?);
            }
            // expect(x)["toBe"](y): the checker walks past computed members without naming them.
            "subscript_expression" => callee = unparen(callee.child_by_field_name("object")?),
            _ => break,
        }
    }
    props.reverse();
    match callee.kind() {
        "call_expression" if !props.is_empty() => {
            let target = unparen(callee.child_by_field_name("function")?);
            if target.kind() != "identifier" || node_text(target, content) != "expect" {
                return None;
            }
            // .resolves and .rejects only change how the value is awaited, not the matcher.
            props.retain(|p| p != "resolves" && p != "rejects");
            let mut name = props.join(".");
            let first = callee
                .child_by_field_name("arguments")
                .and_then(|list| named_children(list).first().copied());
            if let Some(value) = first.and_then(|arg| literal_value(unparen(arg), content)) {
                name.push_str(&format!("@expect({value})"));
            }
            Some(name)
        }
        "identifier" if node_text(callee, content) == "assert" => {
            props.insert(0, "assert".to_owned());
            Some(props.join("."))
        }
        _ => None,
    }
}

/// What `String(value)` gives for a literal argument, as the checker prints it.
fn literal_value(arg: Node<'_>, content: &[u8]) -> Option<String> {
    let text = node_text(arg, content);
    match arg.kind() {
        "string" => Some(unescape(text.get(1..text.len().saturating_sub(1))?)),
        "number" => Some(number_text(&text)),
        "true" | "false" | "null" | "regex" => Some(text),
        _ => None,
    }
}

fn number_text(text: &str) -> String {
    let clean = text.replace('_', "");
    let digits = clean.strip_suffix('n').unwrap_or(&clean);
    let lower = digits.to_ascii_lowercase();
    let radix = [("0x", 16), ("0o", 8), ("0b", 2)]
        .into_iter()
        .find_map(|(prefix, radix)| lower.strip_prefix(prefix).map(|rest| (rest, radix)));
    let parsed = match radix {
        Some((rest, radix)) => u64::from_str_radix(rest, radix).ok().map(|n| n as f64),
        None => lower.parse::<f64>().ok(),
    };
    parsed.map_or_else(|| text.to_owned(), |value| value.to_string())
}

#[cfg(test)]
mod tests {
    use super::super::{SpecSource, test_cases};
    use super::*;

    fn read_as(language: &str, source: &str) -> Vec<TestCase> {
        test_cases(language, source.as_bytes()).expect("the source parses")
    }

    fn read_ts(source: &str) -> Vec<TestCase> {
        read_as("typescript", source)
    }

    #[test]
    fn it_and_test_are_read_in_source_order_with_lines() {
        let cases = read_ts("it('a', () => {});\n\ntest(\"b\", async () => {});\n");
        let seen: Vec<_> = cases.iter().map(|c| (c.title.as_str(), c.line)).collect();
        assert_eq!(seen, [("a", 1), ("b", 3)]);
        assert!(cases.iter().all(|c| !c.skipped && !c.focused && !c.each));
        assert_eq!(cases[0].hash.len(), 64);
        assert_ne!(cases[0].hash, cases[1].hash);
    }

    #[test]
    fn describe_nesting_gives_suites_outermost_first() {
        let cases = read_ts(
            "describe('outer', () => { describe('inner', () => { it('x', () => {}); }); it('y', () => {}); });",
        );
        assert_eq!(cases[0].suites, ["outer", "inner"]);
        assert_eq!(cases[1].suites, ["outer"]);
    }

    #[test]
    fn only_skip_and_todo_set_flags() {
        let cases =
            read_ts("it.only('a', f); it.skip('b', f); it.todo('c'); test.only.each([1])('d', f);");
        let flags: Vec<_> = cases
            .iter()
            .map(|c| (c.focused, c.skipped, c.each))
            .collect();
        assert_eq!(
            flags,
            [
                (true, false, false),
                (false, true, false),
                (false, true, false),
                (true, false, true)
            ]
        );
    }

    #[test]
    fn xit_is_skipped_and_fit_is_focused() {
        let cases = read_ts("xit('a', f); xtest('b', f); fit('c', f);");
        let flags: Vec<_> = cases.iter().map(|c| (c.skipped, c.focused)).collect();
        assert_eq!(flags, [(true, false), (true, false), (false, true)]);
    }

    #[test]
    fn skipped_and_focused_suites_apply_to_their_children() {
        let cases = read_ts(
            "xdescribe('s', () => { it('a', f); });\n\
             describe.skip('t', () => { it('b', f); });\n\
             fdescribe('f', () => { describe('n', () => { it('c', f); }); });\n\
             describe.only('g', () => { it('d', f); });\n\
             describe('plain', () => { it('e', f); });",
        );
        let flags: Vec<_> = cases.iter().map(|c| (c.skipped, c.focused)).collect();
        assert_eq!(
            flags,
            [
                (true, false),
                (true, false),
                (false, true),
                (false, true),
                (false, false)
            ]
        );
    }

    #[test]
    fn each_covers_tables_wrapped_callees_and_tagged_templates() {
        let cases = read_ts(
            "it.each([1, 2])('a %i', (n) => {});\n\
             test.concurrent.each(table)('b', f);\n\
             it.each`\n  a | b\n  ${1} | ${2}\n`('c', f);\n\
             describe.each([1])('d', () => { it('e', f); });",
        );
        let seen: Vec<_> = cases.iter().map(|c| (c.title.as_str(), c.each)).collect();
        assert_eq!(
            seen,
            [("a %i", true), ("b", true), ("c", true), ("e", false)]
        );
    }

    #[test]
    fn template_literal_titles_mark_substitutions() {
        let cases = read_ts("it(`CORE-01 handles ${kind} input`, f); it(`plain`, f);");
        assert_eq!(cases[0].title, "CORE-01 handles ${} input");
        assert_eq!(cases[0].spec.as_deref(), Some("CORE-01"));
        assert_eq!(cases[1].title, "plain");
    }

    #[test]
    fn non_literal_titles_keep_their_source_and_carry_no_id() {
        let cases = read_ts("it(name, f); it(NAME_ID + ' x', f);");
        assert_eq!(cases[0].title, "name");
        assert_eq!(cases[1].title, "NAME_ID + ' x'");
        assert!(cases.iter().all(|c| c.spec.is_none()));
    }

    #[test]
    fn a_title_id_beats_the_describe_id_which_is_inherited_otherwise() {
        let cases = read_ts(
            "describe('SUITE-01 group', () => {\n\
               it('adds', f);\n\
               it('CORE-02 subtracts', f);\n\
               describe('inner', () => { it('nested', f); });\n\
             });\n\
             it('orphan', f);",
        );
        let specs: Vec<_> = cases
            .iter()
            .map(|c| (c.spec.as_deref(), c.spec_source))
            .collect();
        assert_eq!(
            specs,
            [
                (Some("SUITE-01"), Some(SpecSource::Suite)),
                (Some("CORE-02"), Some(SpecSource::Title)),
                (Some("SUITE-01"), Some(SpecSource::Suite)),
                (None, None),
            ]
        );
    }

    #[test]
    fn expects_are_counted_with_the_checkers_matcher_names() {
        let cases = read_ts(
            "it('m', async () => {\n\
               expect(a).toBe(1);\n\
               expect(a).not.toEqual(2);\n\
               await expect(p).resolves.toBe(3);\n\
               await expect(p).rejects.not.toThrow();\n\
               expect(5).toBeGreaterThan(1);\n\
               expect('s').toMatch(/s/);\n\
               expect.assertions(1);\n\
               expect(x);\n\
             });",
        );
        assert_eq!(cases[0].assertions, 6);
        assert_eq!(
            cases[0].matchers,
            [
                "toBe",
                "not.toEqual",
                "toBe",
                "not.toThrow",
                "toBeGreaterThan@expect(5)",
                "toMatch@expect(s)",
            ]
        );
    }

    #[test]
    fn node_assert_calls_count_as_assertions() {
        let cases = read_ts(
            "test('n', () => { assert(ok); assert.equal(a, 1); assert.deepStrictEqual(b, c); });",
        );
        assert_eq!(
            cases[0].matchers,
            ["assert", "assert.equal", "assert.deepStrictEqual"]
        );
        assert_eq!(cases[0].assertions, 3);
    }

    #[test]
    fn expects_outside_the_test_body_are_not_counted() {
        let cases = read_ts(
            "expect(top).toBe(1);\ndescribe('d', () => { it('a', () => { expect(1).toBe(1); }); it('b', f); });",
        );
        assert_eq!(cases.len(), 2);
        assert_eq!(cases[0].assertions, 1);
        assert_eq!(cases[1].assertions, 0);
    }

    #[test]
    fn javascript_and_tsx_files_are_read_too() {
        let js = read_as(
            "javascript",
            "describe('JS-01 suite', function () { it('works', function () { expect(1).toBe(1); }); });",
        );
        assert_eq!(js.len(), 1);
        assert_eq!(js[0].spec.as_deref(), Some("JS-01"));
        let tsx = read_as(
            "tsx",
            "it('renders', () => { const { getByText } = render(<App name=\"x\" />); expect(getByText('x')).toBeTruthy(); });",
        );
        assert_eq!(tsx.len(), 1);
        assert_eq!(tsx[0].matchers, ["toBeTruthy"]);
    }

    #[test]
    fn unrelated_calls_and_member_functions_are_not_tests() {
        let cases =
            read_ts("foo.it('a', f); it(); other('b', f); describe('d', () => { helper(); });");
        assert!(cases.is_empty());
    }

    #[test]
    fn titles_decode_escapes() {
        let cases = read_ts(r#"it('it\'s A\n', f);"#);
        assert_eq!(cases[0].title, "it's A\n");
    }
}
