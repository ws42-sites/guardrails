import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ropelineBinary } from '../src/ropeline.js';
import { run } from '../src/runner.js';
import { validateTest } from '../src/validate.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// The bridge runs whatever ROPELINE_BINARY names; a .mjs path runs with Node, so a fake stands in for the Rust build.
const FAKE = fileURLToPath(new URL('./helpers/fake-ropeline.mjs', import.meta.url));
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => vi.unstubAllEnvs());

const found = async (dir: string, opts: { base?: string; only?: string[] } = {}) => {
  const rep = await run({ cwd: dir, knip: false, only: opts.only ?? ['tests', 'languages'], base: opts.base });
  return { rep, rows: rep.findings.map((f) => [f.rule, f.file, f.mode, f.message]) };
};

describe('SPEC-01 Python, Rust and Go tests count toward specs through ropeline', () => {
  it('credits doc and name IDs, blocks a malformed doc ID, and treats an unknown name ID as untagged', async () => {
    const r = repo({
      'tests/test_core.py': [
        'def test_core_01_adds():', '    assert 1 + 1 == 2', '',
        'def test_formats():', '    """LIB-01 formats text"""', '    assert "a" == "a"', '',
        'def test_utf8_16_bytes():', '    assert len("ab") == 2', '',
        'def test_bad():', '    """core-1 lowercase"""', '    assert True', '',
      ].join('\n'),
    });
    const { rep, rows } = await found(r.dir);
    const test1 = rows.filter(([rule]) => rule === 'TEST-1');
    expect(test1).toEqual([
      ['TEST-1', 'tests/test_core.py', 'warn', '"test_utf8_16_bytes" has no spec ID. Start its docstring with the ID ("""CORE-01 ..."""), or name it like test_core_01_adds, using an ID from guardrails.config.json specs.items.'],
      ['TEST-1', 'tests/test_core.py', 'block', '"test_bad": "core-1" does not match ^[A-Z][A-Z0-9]{1,11}-[0-9]{2,4}$.'],
    ]);
    expect(rows.filter(([rule]) => rule === 'TEST-2')).toEqual([]);
    expect(rep.metrics.find((m) => m.name === 'tests.ropeline')).toEqual({ name: 'tests.ropeline', value: 4, detail: 'python 4' });
  });

  it('leaves non-JS tests unread without a binary, and reports a failing binary under CHECK-1', async () => {
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', 'tests/test_core.py': 'def test_core_01_adds():\n    assert True\n' });
    vi.stubEnv('ROPELINE_BINARY', `${FAKE}.missing`);
    const none = await found(r.dir);
    expect(none.rows.filter(([rule]) => rule !== 'CHECK-1').map(([rule, , , message]) => [rule, String(message).split(' ')[0]])).toEqual([['TEST-2', 'CORE-01'], ['TEST-2', 'LIB-01']]);
    vi.stubEnv('ROPELINE_BINARY', FAKE);
    vi.stubEnv('FAKE_ROPELINE_FAIL', '1');
    const broken = await found(r.dir);
    expect(broken.rows.filter(([rule]) => rule === 'CHECK-1').map(([, file, mode]) => [file, mode])).toEqual([['tests/', 'warn'], ['(ropeline)', 'block']]);
    // A PATH entry that is not absolute would resolve inside the repo being checked, so it is never searched.
    const dir = mkdtempSync(join(tmpdir(), 'guardrails-path-'));
    const exe = join(dir, process.platform === 'win32' ? 'ropeline.exe' : 'ropeline');
    writeFileSync(exe, '');
    expect([ropelineBinary({ PATH: relative(process.cwd(), dir) }), ropelineBinary({ PATH: `${dir}${delimiter}` })]).toEqual([null, exe]);
  });

  it('credits a spec added to the config without the tests changing', async () => {
    const r = repo({ 'tests/test_new.py': 'def test_newid_01_works():\n    assert 1 == 1\n' });
    const before = await found(r.dir, { only: ['tests'] });
    expect(before.rows.filter(([rule]) => rule === 'TEST-1').map(([, , mode]) => mode)).toEqual(['warn']);
    r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, specs: { items: { ...BASE_CONFIG.specs.items, 'NEWID-01': { tier: 'T1', behaviour: 'new behaviour' } } } }) });
    const after = await found(r.dir, { only: ['tests'] });
    expect(after.rows.filter(([rule, , , message]) => rule === 'TEST-1' || String(message).startsWith('NEWID-01'))).toEqual([]);
  });
});

describe('MCP-01 validate_test accepts Python, Rust and Go test files by their runner conventions', () => {
  it('passes a Go test file and still rejects a Go file that is not a test', () => {
    const r = repo({});
    const problems = (testFile: string) => validateTest({ cwd: r.dir, specId: 'CORE-01', testFile }).problems;
    expect([problems('pkg/add_test.go'), problems('tests/test_add.py'), problems('src/lib.rs')]).toEqual([[], [], []]);
    expect(problems('pkg/add.go').map((p) => p.split(' [')[0])).toEqual(['pkg/add.go does not match tests.globs']);
  });
});

describe('WEAK-01 a bridged test with no assertions warns, unless it only runs subtests', () => {
  it('skips a Go parent whose t.Run subtests assert', async () => {
    const r = repo({ 'pkg/add_test.go': 'package pkg\n' });
    const test = (title: string, suites: string[], assertions: number) => ({ title, suites, line: 1, spec: null, spec_source: null, assertions, matchers: [], each: false, skipped: false, focused: false, hash: title });
    const canned = join(r.dir, 'canned.json');
    writeFileSync(canned, JSON.stringify({ format: 'ropeline.tests/1', files: [{ path: 'pkg/add_test.go', language: 'go', syntax_error: false, truncated: false, tests: [test('TestAdd', [], 0), test('adds', ['TestAdd'], 1), test('TestEmpty', [], 0)] }] }));
    vi.stubEnv('FAKE_ROPELINE_JSON', canned);
    const { rows } = await found(r.dir, { only: ['tests'] });
    expect(rows.filter(([rule]) => rule === 'TEST-5W').map(([, , , message]) => message)).toEqual(['"TestEmpty": no assertions found. Assert the observable result.']);
  });
});

describe('DIFF-01 deleting a base Python test blocks like a deleted JS test', () => {
  it('flags the deletion and the count drop against the base branch', async () => {
    const r = repo({ 'tests/test_core.py': 'def test_core_01_adds():\n    assert 1 == 1\n\ndef test_core_01_again():\n    assert 2 == 2\n' }).commit();
    r.write({ 'tests/test_core.py': 'def test_core_01_adds():\n    assert 1 == 1\n' });
    const { rows } = await found(r.dir, { base: 'main', only: ['tests'] });
    expect(rows.filter(([rule]) => rule === 'TEST-7' || rule === 'TEST-10').map(([rule, file, , message]) => [rule, file, message])).toEqual([
      ['TEST-10', '(diff)', 'test count dropped by 1 (2 on base, 1 now).'],
      ['TEST-7', 'tests/test_core.py', 'deleted base test "test_core_01_again". Deleting base tests needs a code owner to add the "guardrails:tests-removed-approved" label, which approves removing tests.'],
    ]);
  });
});

describe('DIFF-01 base and head compare the same bridged files', () => {
  it('catches a deleted test whose generic name survives elsewhere, without false deletions for files that never grew unreadable', async () => {
    const r = repo({
      'a/test_x.py': 'def test_init():\n    assert 1 == 1\n',
      'b/test_y.py': 'def test_init():\n    assert "longer body" == "longer body"\n',
      'build/test_gen.py': 'def test_generated():\n    assert True\n',
      'tests/test_grow.py': 'def test_core_01_grows():\n    assert True\n',
    }).commit();
    r.write({ 'a/test_x.py': '', 'tests/test_grow.py': `def test_core_01_grows():\n    assert True\n${'#\n'.repeat(600_000)}` });
    const { rows } = await found(r.dir, { base: 'main', only: ['tests'] });
    expect(rows.filter(([rule]) => ['TEST-7', 'TEST-10'].includes(String(rule))).map(([rule, file]) => [rule, file])).toEqual([['TEST-7', 'tests/test_grow.py'], ['TEST-10', '(diff)'], ['TEST-7', 'a/test_x.py']]);
    expect(rows.filter(([rule, file]) => rule === 'TEST-1' && file === 'tests/test_grow.py').map(([, , mode, message]) => [mode, message])).toEqual([
      ['warn', 'read only partly: not read by ropeline (over 1 MB, or in a dot-folder), so its test counts may be short.'],
    ]);
  });
});

describe('DIFF-02 a Rust test that lost an assertion blocks', () => {
  it('compares assertion counts with the base branch and words them for Rust', async () => {
    const r = repo({ 'src/lib.rs': '#[test]\nfn core_01_adds() {\n    assert_eq!(1, 1);\n    assert!(true);\n}\n' }).commit();
    r.write({ 'src/lib.rs': '#[test]\nfn core_01_adds() {\n    assert!(true);\n}\n' });
    const { rows } = await found(r.dir, { base: 'main', only: ['tests'] });
    expect(rows.filter(([rule]) => rule === 'TEST-7').map(([, file, mode, message]) => [file, mode, message])).toEqual([
      ['src/lib.rs', 'block', '"core_01_adds" lost 1 assertion(s). Restore them.'],
    ]);
  });
});

describe('SIZE-01 the test-file cap fits each language', () => {
  it('skips Rust product files that hold unit tests but caps dedicated test files', async () => {
    const r = repo({
      'src/lib.rs': `${'// product code\n'.repeat(320)}#[test]\nfn core_01_adds() {\n    assert!(true);\n}\n`,
      'tests/test_big.py': `def test_core_01_adds():\n    assert True\n${'# padding\n'.repeat(320)}`,
    });
    const { rows } = await found(r.dir, { only: ['tests'] });
    expect(rows.filter(([rule]) => rule === 'TEST-4').map(([, file, mode]) => [file, mode])).toEqual([['tests/test_big.py', 'warn']]);
  });
});

describe('MODE-01 CHECK-1 only warns for a language whose tests ropeline reads', () => {
  it('downgrades a Python-only project from block to warn and says what is still unchecked', async () => {
    const r = repo({ 'app/main.py': 'x = 1\n', 'tests/test_core.py': 'def test_core_01_adds():\n    assert True\n' }, { ...BASE_CONFIG, specs: { items: { 'CORE-01': { tier: 'T1', behaviour: 'core adds numbers' } } } });
    const { rep, rows } = await found(r.dir);
    expect([rep.ok, rows]).toEqual([true, [['CHECK-1', 'app/', 'warn', '2 Python files: their tests are checked through ropeline, but the code rules read JavaScript and TypeScript only (mostly app/).']]]);
    // An installed binary that finds no tests checked nothing, so the project still blocks.
    const empty = await found(repo({ 'app/main.py': 'x = 1\n' }).dir);
    expect([empty.rep.ok, empty.rows.filter(([rule]) => rule === 'CHECK-1').map(([, , mode]) => mode)]).toEqual([false, ['block']]);
  });
});
