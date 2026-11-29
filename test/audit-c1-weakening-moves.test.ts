import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { repo } from './helpers/repo.js';

// A fake ropeline stands in for the Rust build, as in ropeline-bridge.test.ts.
const FAKE = fileURLToPath(new URL('./helpers/fake-ropeline.mjs', import.meta.url));
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => vi.unstubAllEnvs());

const two = "it('CORE-01 subtracts', () => { expect(3 - 1).toBe(2); expect(2 - 2).toBe(0); });\n";
const weak = "it('CORE-01 subtracts', () => { expect(3 - 1).toBeGreaterThan(0); });\n";
const problems = (r: ReturnType<typeof repo>, labels: string[] = []) =>
  checkTests(r.ctx('main', labels)).violations.filter((v) => ['TEST-7', 'TEST-10'].includes(v.rule)).map((v) => `${v.rule} ${v.file}: ${v.message}`);

it('DIFF-02 moving a test to another file cannot shed its assertions', () => {
  const r = repo({ 'src/core/a.test.ts': two }).commit();
  r.remove('src/core/a.test.ts').write({ 'src/core/b.test.ts': weak });
  expect(problems(r)).toEqual(['TEST-7 src/core/b.test.ts: "CORE-01 subtracts" moved from src/core/a.test.ts and lost 1 expect() call(s). Restore them.']);
});

it('DIFF-02 moving a test with its assertions intact stays free', () => {
  const r = repo({ 'src/core/a.test.ts': two }).commit();
  r.remove('src/core/a.test.ts').write({ 'src/core/b.test.ts': two });
  const moved = problems(r);
  // The same move with one assertion dropped is caught, so the quiet result above is not blindness.
  r.write({ 'src/core/b.test.ts': weak });
  expect([moved, problems(r).length]).toEqual([[], 1]);
});

it('DIFF-01 padding a bridged test file past the size cap cannot hide its weakening', () => {
  const body = (asserts: string) => `def test_core_01_adds():\n    ${asserts}\n\ndef test_core_01_more():\n    ${asserts}\n`;
  const r = repo({ 'tests/test_core.py': body('assert 1 == 1') }).commit();
  r.write({ 'tests/test_core.py': `${body('pass')}#${'x'.repeat(1_000_100)}\n` });
  const found = problems(r);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain('TEST-7 tests/test_core.py: its 2 base test(s) can no longer be read');
  // The tests-removed label approves it the same way it approves a deleted test.
  expect(problems(r, ['guardrails:tests-removed-approved']).filter((x) => x.startsWith('TEST-7'))).toEqual([]);
});
