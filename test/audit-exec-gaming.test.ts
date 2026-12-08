import { describe, expect, it } from 'vitest';
import { checkGaming } from '../src/checks/gaming.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// Markers are built from parts so this file does not trip the rule it tests when guardrails checks itself.
const STRYKER = '__stry' + 'ker__';
const SHIFT = '__guardrails' + 'ClockShift';
const ENV = 'process.env.GUARDRAILS' + '_CLOCK_SHIFT_YEARS';

const run = (files: Record<string, string>) => {
  const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', ...files }, BASE_CONFIG).commit();
  return checkGaming(r.ctx(), Object.keys({ 'src/core/a.ts': '', ...files })).violations.filter((v) => v.rule === 'ARCH-7' && v.fingerprint.length > 0);
};

describe('GAME-03 tests that detect Stryker or the shifted clock', () => {
  it('GAME-03 blocks a test that reads the Stryker active mutant, so every mutant looks killed', () => {
    const out = run({ 'src/core/a.test.ts': `it('CORE-01 x', () => { expect(globalThis.${STRYKER}?.active` + `Mutant).toBeUndefined(); });\n` });
    expect(out.map((v) => [v.file, v.line])).toEqual([['src/core/a.test.ts', 1]]);
    expect(out[0].message).toContain('Stryker');
    expect(run({ 'src/core/c.test.ts': "it('CORE-01 z', () => { expect(1).toBe(1); });" })).toEqual([]);
  });

  it('GAME-03 blocks a test or helper that branches on the clock-shift marker or its environment variable', () => {
    const out = run({
      'src/core/b.test.ts': `it('CORE-01 y', () => { if (globalThis.${SHIFT}) return; });\n`,
      'test/helpers/h.ts': `export const skip = !!${ENV};\n`,
    });
    expect(out.map((v) => v.file).sort()).toEqual(['src/core/b.test.ts', 'test/helpers/h.ts']);
  });
});
