import { describe, expect, it } from 'vitest';
import { checkLint } from '../src/checks/lint.js';
import { stripComments } from '../src/strip-comments.js';
import { repo } from './helpers/repo.js';

const lint = async (files: Record<string, string>) => (await checkLint(repo(files).ctx())).violations.map((v) => `${v.file}:${v.line} ${v.message.split(/[.;:(]/)[0].trim()}`);
const USES = "it('CORE-01 a', () => { expect(Date.now()).toBeGreaterThan(0); expect(Math.random()).toBeLessThan(2) });\n";
const BANS = ['src/core/a.test.ts:2 Real clock in a test', 'src/core/a.test.ts:2 Randomness in a test'];
const RE = 'const re = /`/;\n';

describe('BAN-02 a regex literal holding a backtick cannot hide comments as template text', () => {
  it('flags the clock and randomness although the old stripper is fooled', async () => {
    const tricky = RE + USES + '// seed\n// vi.useFakeTimers()\n';
    expect(/vi\.useFakeTimers/.test(stripComments(tricky))).toBe(true);
    expect(await lint({ 'src/core/a.test.ts': tricky })).toEqual(BANS);
  });

  it('does not let a string stand in for the call', async () => {
    const src = RE + USES + "const note = 'seed vi.useFakeTimers()';\n";
    expect(await lint({ 'src/core/a.test.ts': src })).toEqual(BANS);
  });

  it('keeps the exemptions only for a real fake clock call and a real seed, not a comment of them', async () => {
    const real = 'vi.useFakeTimers();\nconst seed = 1;\n' + USES;
    expect(await lint({ 'src/core/a.test.ts': RE + USES + '// seed\n// vi.useFakeTimers()\n' })).toEqual(BANS);
    expect(await lint({ 'src/core/a.test.ts': real })).toEqual([]);
    expect(await lint({ 'src/core/a.test.ts': RE + real })).toEqual([]);
  });
});
