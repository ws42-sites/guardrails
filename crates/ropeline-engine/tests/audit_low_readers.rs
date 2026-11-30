//! Low-severity reader gaps: Python imported bases, assertions held in helpers, shadowed
//! definitions, and Go subtests run through a name. Each test pins the finding's scenario.

use ropeline_engine::test_cases::{TestCase, file_tests};

fn read(language: &str, source: &str) -> Vec<TestCase> {
    file_tests(language, source.as_bytes())
        .expect("source parses")
        .tests
}

fn titles(cases: &[TestCase]) -> Vec<&str> {
    cases.iter().map(|case| case.title.as_str()).collect()
}

#[test]
fn a_python_class_on_an_imported_base_is_a_suite_but_a_mixin_or_unknown_base_is_not() {
    let cases = read(
        "python",
        r#"
import unittest
import base
from shared import BaseCase, HelperMixin as Mixin
from other import Plain

class LoginTests(BaseCase):
    def test_login(self):
        self.assertEqual(1, 1)

class DottedTests(base.ApiBase):
    def test_dotted(self):
        pass

class Chained(LoginTests):
    def test_chained(self):
        pass

class OnlyMixin(Mixin):
    def test_not_run_alone(self):
        pass

class Elsewhere(NeverImported):
    def test_unknown(self):
        pass

class TestX:
    def test_x(self):
        pass
"#,
    );
    assert_eq!(
        titles(&cases),
        ["test_login", "test_dotted", "test_chained", "test_x"]
    );
}

#[test]
fn python_assertions_moved_into_a_helper_still_count_for_the_test() {
    let inline = read(
        "python",
        "def test_helper():\n    assert x == 1\n    assert y == 2\n",
    );
    let extracted = read(
        "python",
        r#"
def check_it(x):
    assert x == 1
    assert x == 2

class TestK:
    def verify(self, value):
        self.assertEqual(value, 1)

    def test_method(self):
        self.verify(1)

def test_helper():
    check_it(1)

def test_nothing_to_borrow():
    unrelated(1)
"#,
    );
    assert_eq!(inline[0].assertions, 2);
    assert_eq!(
        titles(&extracted),
        ["test_method", "test_helper", "test_nothing_to_borrow"]
    );
    assert_eq!(extracted[0].matchers, ["assertEqual"]);
    // The refactor keeps the count the inline version had, so TEST-7 sees no loss.
    assert_eq!(extracted[1].assertions, inline[0].assertions);
    assert_eq!(extracted[2].assertions, 0);
}

#[test]
fn a_python_name_defined_twice_in_one_block_keeps_only_the_last_definition() {
    let cases = read(
        "python",
        r#"
def test_shadow():
    assert 1 == 2

def test_shadow():
    pass

class TestA:
    def test_m(self):
        assert 1

    def test_m(self):
        pass

if sys.platform == 'win32':
    def test_branch():
        assert 1
else:
    def test_branch():
        assert 2
"#,
    );
    let shown: Vec<_> = cases
        .iter()
        .map(|case| (case.title.as_str(), case.line, case.assertions))
        .collect();
    // Branches of one `if` are alternatives, so both stay; the rebound names keep the stub.
    assert_eq!(
        shown,
        [
            ("test_shadow", 5, 0),
            ("test_m", 12, 0),
            ("test_branch", 16, 1),
            ("test_branch", 19, 1)
        ]
    );
}

#[test]
fn python_branches_that_can_never_run_are_not_collected() {
    let cases = read(
        "python",
        r#"
if False:
    def test_never():
        assert 1
elif 0:
    def test_also_never():
        assert 1
else:
    def test_else():
        assert 1

if True:
    def test_taken():
        assert 1
else:
    def test_dead_else():
        assert 1

if flag:
    def test_maybe():
        assert 1
"#,
    );
    assert_eq!(titles(&cases), ["test_else", "test_taken", "test_maybe"]);
}

#[test]
fn go_assertions_moved_into_a_helper_still_count_for_the_test() {
    let cases = read(
        "go",
        r#"package p

func check(t *testing.T, got int) {
	t.Helper()
	if got != 1 {
		t.Fatalf("got %d", got)
	}
	assert.Equal(t, 1, got)
}

func TestHelperOnly(t *testing.T) {
	check(t, 1)
}

func TestNothing(t *testing.T) {
	other(t, 1)
}
"#,
    );
    assert_eq!(titles(&cases), ["TestHelperOnly", "TestNothing"]);
    assert_eq!(cases[0].matchers, ["Fatalf", "assert.Equal"]);
    assert_eq!(cases[1].assertions, 0);
}

#[test]
fn go_subtests_run_through_a_function_name_or_variable_are_subtests() {
    let cases = read(
        "go",
        r#"package p

func namedFn(t *testing.T) {
	t.Errorf("named")
}

func TestNamed(t *testing.T) {
	run := func(tt *testing.T) {
		tt.Fatal("var")
	}
	t.Run("named", namedFn)
	t.Run("v", run)
	t.Run("elsewhere", other.Case)
}
"#,
    );
    let shown: Vec<_> = cases
        .iter()
        .map(|case| (case.title.as_str(), case.matchers.as_slice()))
        .collect();
    assert_eq!(shown.len(), 4);
    assert_eq!(shown[0].0, "TestNamed");
    assert_eq!(shown[1], ("named", ["Errorf".to_owned()].as_slice()));
    assert_eq!(shown[2], ("v", ["Fatal".to_owned()].as_slice()));
    // A function that cannot be read still shows as a subtest, with nothing counted.
    assert_eq!(shown[3], ("elsewhere", [].as_slice()));
}

#[test]
fn a_go_function_that_runs_itself_as_a_subtest_does_not_loop() {
    let cases = read(
        "go",
        r#"package p

func loopy(t *testing.T) {
	t.Run("again", loopy)
}

func TestLoop(t *testing.T) {
	t.Run("start", loopy)
}
"#,
    );
    let names: Vec<_> = cases.iter().map(|case| case.title.as_str()).collect();
    assert_eq!(names, ["TestLoop", "start", "again"]);
}
