import { describe, expect, it } from 'vitest';
import { checkLint } from '../src/checks/lint.js';
import { repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

const lint = async (files: Record<string, string>) => (await checkLint(repo(files).ctx())).violations.map((v) => `${v.file}:${v.line} ${v.message.split(/[.;:(]/)[0].trim()}`);
const SKIPPED = snippet('skip-and-only');

describe('BAN-01 bracket and brace file names do not escape the test bans', () => {
  it.each(['src/core/[id].test.ts', 'src/core/{a,b}.test.ts', 'src/core/a(1)!x.test.ts', 'src/core/+@#.test.ts'])('still flags skip and only in %s', async (file) => {
    expect(await lint({ [file]: SKIPPED })).toEqual([`${file}:1 Disabled test`, `${file}:2 Focused tests are not allowed`]);
  });
});

describe('BAN-01 constant-condition skips are banned', () => {
  it('flags it.skipIf(true) and it.runIf(false) but not a real condition', async () => {
    const src = [
      "it.skipIf(true)('CORE-01 a', () => { expect(1).toBe(1) });",
      "it.runIf(false)('CORE-01 b', () => { expect(1).toBe(1) });",
      "it.skipIf(process.platform === 'win32')('CORE-01 c', () => { expect(1).toBe(1) });",
    ].join('\n');
    expect(await lint({ 'src/core/a.test.ts': src })).toEqual(['src/core/a.test.ts:1 Disabled test', 'src/core/a.test.ts:2 Disabled test']);
  });
});

describe('BAN-02 comments cannot exempt the clock and random bans', () => {
  it('still flags Date.now and Math.random when only a comment mentions fake timers or a seed', async () => {
    const src = [
      "it('CORE-01 a', () => { expect(Date.now()).toBeGreaterThan(0) });",
      "it('CORE-01 b', () => { expect(Math.random()).toBeLessThan(2) });",
      '// vi.useFakeTimers()',
      '/* seed */',
    ].join('\n');
    expect(await lint({ 'src/core/a.test.ts': src })).toEqual(['src/core/a.test.ts:1 Real clock in a test', 'src/core/a.test.ts:2 Randomness in a test']);
  });

  it('keeps the exemption when the fake clock is real code, and drops it when the call is only commented out', async () => {
    const src = "vi.useFakeTimers();\nit('CORE-01 a', () => { expect(Date.now()).toBeGreaterThan(-1) });\n";
    expect(await lint({ 'src/core/a.test.ts': src })).toEqual([]);
    expect(await lint({ 'src/core/a.test.ts': src.replace('vi.use', '// vi.use') })).toEqual(['src/core/a.test.ts:2 Real clock in a test']);
  });
});
