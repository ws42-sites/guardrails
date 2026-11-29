import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { inventory } from '../src/inventory.js';
import { repo } from './helpers/repo.js';

// A fake ropeline stands in for the Rust build; each test's flags ride in a comment above its def.
const FAKE = fileURLToPath(new URL('./helpers/audit-g-ropeline.mjs', import.meta.url));
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => vi.unstubAllEnvs());

const py = (o: object, name = 'test_core_01_adds') => `# ${JSON.stringify(o)}\ndef ${name}():\n    pass\n`;
const found = (r: ReturnType<typeof repo>, rules: string[]) =>
  checkTests(r.ctx('main')).violations.filter((v) => rules.includes(v.rule)).map((v) => `${v.rule} ${v.file}: ${v.message}`);

describe('DIFF-01 a bridged test cannot be switched off', () => {
  it('blocks a skipped Python test and flags a base test that became skipped', () => {
    const r = repo({ 'tests/test_core.py': py({}) }).commit();
    r.write({ 'tests/test_core.py': py({ skipped: true }) });
    const out = found(r, ['TEST-5', 'TEST-7', 'TEST-2']);
    expect(out.some((x) => x.startsWith('TEST-5 tests/test_core.py: "test_core_01_adds" is skipped'))).toBe(true);
    expect(out.some((x) => x.startsWith('TEST-7') && x.includes('is now skipped'))).toBe(true);
    // A skipped test no longer credits its spec.
    expect(out.some((x) => x.startsWith('TEST-2') && x.includes('CORE-01'))).toBe(true);
  });

  it('blocks a focused test', () => {
    const r = repo({ 'tests/test_core.py': py({}) }).commit();
    r.write({ 'tests/test_core.py': py({ focused: true }) });
    expect(found(r, ['TEST-5']).some((x) => x.includes('is focused'))).toBe(true);
  });
});

describe('DIFF-02 loosened bridged assertions are TEST-7', () => {
  it('catches assertEqual swapped for assertTrue and a constant bare assert', () => {
    const r = repo({ 'tests/test_core.py': py({ matchers: ['assertEqual', 'assertEqual'] }) }).commit();
    r.write({ 'tests/test_core.py': py({ matchers: ['assertTrue', 'assertTrue'] }) });
    expect(found(r, ['TEST-7']).some((x) => x.includes('loosened a matcher'))).toBe(true);
    const r2 = repo({ 'tests/test_core.py': py({ matchers: ['assert@compare'] }) }).commit();
    r2.write({ 'tests/test_core.py': py({ matchers: ['assert@const'] }) });
    expect(found(r2, ['TEST-7']).some((x) => x.includes('loosened a matcher'))).toBe(true);
    expect(found(r2, ['TEST-5W']).some((x) => x.includes('only asserts constants'))).toBe(true);
  });
});

describe('DIFF-03 shrinking a data table is lost coverage', () => {
  it('flags a parametrize list that lost rows', () => {
    const r = repo({ 'tests/test_core.py': py({ cases: 5 }) }).commit();
    r.write({ 'tests/test_core.py': py({ cases: 1 }) });
    expect(found(r, ['TEST-7']).some((x) => x.includes('lost 4 of 5 data row(s)'))).toBe(true);
  });

  it('flags an it.each table that lost rows in TS', () => {
    const src = (rows: string) => `it.each([${rows}])('CORE-01 adds', (a) => { expect(a).toBe(a); });\n`;
    expect(inventory(src('1, 2, 3'), '^[A-Z]+-\d+$').tests[0].cases).toBe(3);
    const r = repo({ 'src/core/a.test.ts': src('1, 2, 3') }).commit();
    r.write({ 'src/core/a.test.ts': src('1') });
    expect(found(r, ['TEST-7']).some((x) => x.includes('lost 2 of 3 data row(s)'))).toBe(true);
  });
});
