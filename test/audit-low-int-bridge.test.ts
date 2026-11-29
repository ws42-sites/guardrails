import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { readBridged } from '../src/ropeline.js';
import { run } from '../src/runner.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const FAKE = fileURLToPath(new URL('./helpers/fake-ropeline.mjs', import.meta.url));
const LOGGED = fileURLToPath(new URL('./helpers/audit-low-int-ropeline.mjs', import.meta.url));
const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-low-int-'));
  made.push(dir);
  return dir;
};
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => {
  vi.unstubAllEnvs();
  while (made.length) rmSync(made.pop() as string, { recursive: true, force: true });
});

const PY = 'def test_core_01_adds():\n    assert 1 == 1\n';
const canned = (extra: object): string => {
  const file = join(scratch(), 'out.json');
  const test = { title: 'test_core_01_adds', suites: [], line: 1, spec: 'CORE-01', spec_source: 'name', assertions: 1, matchers: [], each: false, hash: 'h' };
  writeFileSync(file, JSON.stringify({ format: 'ropeline.tests/1', files: [{ path: 'tests/test_core.py', language: 'python', syntax_error: false, truncated: false, tests: [test] }], ...extra }));
  return file;
};
const cfg = parseConfig(BASE_CONFIG);

describe('SPEC-01 truncated ropeline output is a blocking CHECK-1 problem', () => {
  it('reports the read as failed when the binary says its output was cut, and reads normally when it does not say so', async () => {
    const cut = repo({ 'tests/test_core.py': PY });
    vi.stubEnv('FAKE_ROPELINE_JSON', canned({ truncated: true }));
    const read = readBridged(cut.dir, cfg, ['tests/test_core.py']);
    expect(read).toEqual({ error: expect.stringContaining('truncated') });
    const rep = await run({ cwd: cut.dir, knip: false, only: ['tests', 'languages'] });
    expect(rep.findings.filter((f) => f.rule === 'CHECK-1' && f.file === '(ropeline)').map((f) => f.mode)).toEqual(['block']);

    // Older binaries leave the key out, and a false is the same as leaving it out.
    for (const extra of [{}, { truncated: false }]) {
      const ok = repo({ 'tests/test_core.py': PY });
      vi.stubEnv('FAKE_ROPELINE_JSON', canned(extra));
      const good = readBridged(ok.dir, cfg, ['tests/test_core.py']);
      expect(good && 'error' in good).toBe(false);
      expect(good && !('error' in good) ? Object.keys(good.byFile) : null).toEqual(['tests/test_core.py']);
    }
  });
});

describe('DIFF-01 the base read is skipped when the diff holds no bridged file', () => {
  it('reads base only when a Python, Rust or Go file changed, and still counts the unchanged ones against base', async () => {
    const log = join(scratch(), 'runs.log');
    vi.stubEnv('ROPELINE_BINARY', LOGGED);
    vi.stubEnv('AUDIT_LOW_LOG', log);
    const runs = (): number => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
    const js = (n: number): string => Array.from({ length: n }, (_, i) => `it('CORE-01 case ${i}', () => { expect(${i}).toBe(${i}); });`).join('\n');
    const r = repo({ 'tests/test_core.py': PY, 'src/core/a.ts': 'export const a = 1;\n', 'tests/a.test.ts': js(3) }).commit();

    // Only a JS test lost a case: one read (head), and the Python test must not hide the drop.
    r.write({ 'tests/a.test.ts': js(2) });
    const jsOnly = await run({ cwd: r.dir, knip: false, only: ['tests'], base: 'main' });
    expect(runs()).toBe(1);
    expect(jsOnly.findings.filter((f) => f.rule === 'TEST-10').map((f) => f.message)).toEqual(['test count dropped by 1 (4 on base, 3 now).']);
    expect(jsOnly.metrics.find((m) => m.name === 'tests.vsBase')?.value).toBe(-1);

    // A Python file in the diff brings the base read back: head and base, two more runs.
    r.write({ 'tests/test_core.py': `${PY}\ndef test_core_01_more():\n    assert 2 == 2\n` });
    await run({ cwd: r.dir, knip: false, only: ['tests'], base: 'main' });
    expect(runs()).toBe(3);
  });
});

describe('SPEC-01 the bridge sources stay plain text', () => {
  it('has no NUL byte and no carriage return in ropeline.ts or checks/tests.ts, which would turn git diffs binary or whole-file', () => {
    for (const f of ['../src/ropeline.ts', '../src/checks/tests.ts']) {
      const bytes = readFileSync(fileURLToPath(new URL(f, import.meta.url)));
      expect([f, bytes.includes(0), bytes.includes(13)]).toEqual([f, false, false]);
    }
  });
});
