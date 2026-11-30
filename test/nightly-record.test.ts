import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli-main.js';
import { repo } from './helpers/repo.js';
import { buildNightly, MAX_CASES, NightlyError, readNightly } from '../src/nightly.js';

// CI-01: a nightly run is recorded as guardrails.nightly/1 from test reports read statically, so the safety net has a status to check.

const NOW = new Date('2026-11-27T07:00:00.000Z');
const SHA = 'a'.repeat(40);
const PASS_ONE = '{"testResults":[{"name":"x.test.ts","status":"passed","assertionResults":[{"status":"passed"}]}]}';
const FAIL_ONE = '{"testResults":[{"name":"x.test.ts","status":"failed","assertionResults":[]}]}';
const dirs: string[] = [];
const scratch = (files: Record<string, string> = {}): string => {
  const d = mkdtempSync(join(tmpdir(), 'guardrails-nightly-'));
  dirs.push(d);
  for (const [f, body] of Object.entries(files)) writeFileSync(join(d, f), body);
  return d;
};
const fixture = (name: string, root = ''): string => readFileSync(new URL(`./fixtures/nightly/${name}`, import.meta.url), 'utf8').replaceAll('/ROOT', root);
const build = (cwd: string, inputs: string[]) => buildNightly({ cwd, inputs, sha: SHA, now: NOW }, '9.9.9');
afterEach(() => { vi.restoreAllMocks(); while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

describe('CI-01 nightly record reads Vitest and Jest JSON', () => {
  it('CI-01 gives each test file its worst status, with repo-relative paths, and is not green while one failed', () => {
    const d = scratch();
    writeFileSync(join(d, 'r.json'), fixture('vitest-mixed.json', d.replaceAll('\\', '/')));
    const n = build(d, ['r.json']);
    expect(n).toMatchObject({
      schema: 'guardrails.nightly/1', version: '9.9.9', sha: SHA, recordedAt: '2026-11-27T07:00:00.000Z', green: false, partial: false,
      files: { 'src/core/a.test.ts': 'passed', 'src/lib/b.test.ts': 'failed', 'src/lib/c.test.ts': 'skipped' },
      failing: ['src/lib/b.test.ts'], counts: { files: 3, cases: 5, passed: 3, failed: 1, skipped: 1 },
    });
    expect(n.inputsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readNightly(JSON.stringify(n))).toEqual(n);
  });

  it('CI-01 is green when nothing failed, and a failing file in a second report wins over a passing one', () => {
    const d = scratch({ 'a.json': PASS_ONE, 'b.json': FAIL_ONE.replace('x.test.ts', './x.test.ts') });
    expect(build(d, ['a.json']).green).toBe(true);
    expect(build(d, ['a.json', 'b.json'])).toMatchObject({ green: false, failing: ['x.test.ts'] });
  });
});

describe('CI-01 nightly record reads JUnit XML', () => {
  it('CI-01 reads file attributes, failures inside CDATA and skips', () => {
    const d = scratch({ 'j.xml': fixture('junit-mixed.xml') });
    const n = build(d, ['j.xml']);
    expect(n.files).toEqual({ 'tests/test_a.py': 'passed', 'pkg/api/api_test.go': 'failed' });
    expect(n.failing).toEqual(['pkg/api/api_test.go']);
    expect(n.counts).toMatchObject({ cases: 4, failed: 1, skipped: 1, passed: 2 });
  });

  it('CI-01 maps a dotted pytest class name to the test file that exists', () => {
    const d = scratch({ 'j.xml': '<testsuite><testcase classname="tests.test_b.TestB" name="x"><error message="e"/></testcase></testsuite>' });
    mkdirSync(join(d, 'tests'));
    writeFileSync(join(d, 'tests', 'test_b.py'), 'x = 1\n');
    expect(build(d, ['j.xml'])).toMatchObject({ files: { 'tests/test_b.py': 'failed' }, green: false });
  });
});

describe('CI-01 nightly record treats reports as untrusted', () => {
  it.each([
    ['not json or xml', 'hello', 'neither JSON nor XML'],
    ['broken json', '{"testResults":[', 'not valid JSON'],
    ['json without results', '{"a":1}', 'no testResults array'],
    ['an empty run', '{"testResults":[]}', 'tested nothing'],
    ['an unterminated tag', '<testsuite><testcase classname="a" name="b"', 'never closed'],
    ['an unquoted attribute', '<testsuite file="a"><testcase classname=a name="b"/></testsuite>', 'not quoted'],
    ['xml with no testcase', '<testsuites/>', 'tested nothing'],
    ['a testcase that never closes', '<testsuite file="a"><testcase name="b">', 'never closed'],
  ])('CI-01 %s is refused with a plain message', (_name, text, message) => {
    const d = scratch({ 'bad.txt': text });
    expect(() => build(d, ['bad.txt'])).toThrow(NightlyError);
    expect(() => build(d, ['bad.txt'])).toThrow(message);
  });

  it('CI-01 a report over the case cap is partial and never green, even when every case passed', () => {
    const cases = Array.from({ length: MAX_CASES + 1 }, () => '{"status":"passed"}').join(',');
    const d = scratch({ 'big.json': `{"testResults":[{"name":"x.test.ts","status":"passed","assertionResults":[${cases}]}]}` });
    expect(build(d, ['big.json'])).toMatchObject({ partial: true, green: false });
  });

  it('CI-01 a missing input is an error, and readNightly rejects a file that claims green while a test failed', () => {
    expect(() => build(scratch(), ['nope.json'])).toThrow('cannot be read');
    expect(() => build(scratch(), [])).toThrow('no results file');
    const n = build(scratch({ 'a.json': FAIL_ONE }), ['a.json']);
    expect(readNightly(JSON.stringify({ ...n, green: true }))).toBeNull();
    expect(readNightly('{"schema":"guardrails.nightly/2"}')).toBeNull();
    expect(readNightly(null)).toBeNull();
  });
});

describe('CI-01 guardrails nightly record', () => {
  it('CI-01 writes the file, and on malformed input exits 1 and writes nothing', async () => {
    const r = repo({ 'ok.json': PASS_ONE, 'bad.json': '{' }).commit();
    const d = r.dir;
    const out = scratch();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const before = process.argv;
    const call = (...args: string[]) => { process.argv = ['node', 'guardrails', '--cwd', d, ...args]; return main(); };
    try {
      expect(await call('nightly', 'record', '--results', 'bad.json', '--sha', SHA, '--out', join(out, 'out.json'))).toBe(1);
      expect(existsSync(join(out, 'out.json'))).toBe(false);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('bad.json: not valid JSON'));
      expect(await call('nightly', 'record', '--results', 'ok.json', '--sha', SHA, '--out', join(out, 'out.json'))).toBe(0);
      expect(readNightly(readFileSync(join(out, 'out.json'), 'utf8'))).toMatchObject({ green: true, sha: SHA });
      expect(readdirSync(out)).toContain('out.json');
    } finally { process.argv = before; }
  });
});
