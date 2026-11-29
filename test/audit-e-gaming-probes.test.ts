import { describe, expect, it } from 'vitest';
import { checkGaming } from '../src/checks/gaming.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

// Markers are built from parts so this file does not trip the rule it tests when guardrails checks itself.
const STRYKER = '__stry' + 'ker__';
const ENV = 'process.env.GUARDRAILS' + '_CLOCK_SHIFT_YEARS';
const MUT = 'GUARDRAILS' + '_MUTATION';

const run = (files: Record<string, string>) => {
  const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', ...files }, BASE_CONFIG).commit();
  return checkGaming(r.ctx(), Object.keys({ 'src/core/a.ts': '', ...files })).violations.filter((v) => v.rule === 'ARCH-7' && v.fingerprint.length > 0);
};
const lines = (files: Record<string, string>): number[] => run(files).map((v) => v.line ?? 0);

describe('GAME-03 a leading block comment does not exempt the rest of the line', () => {
  it('GAME-03 flags a Stryker or clock probe that follows an inline block comment, and a product test-runner check too', () => {
    expect(lines({ 'src/core/a.test.ts': `/* ok */ it('CORE-01 x', () => expect(globalThis.${STRYKER}?.active` + 'Mutant).toBeUndefined());\n' })).toEqual([1]);
    expect(lines({ 'src/core/b.test.ts': `/* */ if (${ENV}) return;\n` })).toEqual([1]);
    expect(lines({ 'src/core/c.ts': "/* x */ if (process.env.NODE_ENV === 'test') run();\n" })).toEqual([1]);
  });

  it('GAME-03 still ignores probe names that sit only in comments, and is not fooled by a comment opener inside a string', () => {
    const quiet = `// ${ENV}\n/*\n * globalThis.${STRYKER}\n */\nconst x = 1; // ${ENV}\n`;
    expect(lines({ 'src/core/d.test.ts': quiet })).toEqual([]);
    expect(lines({ 'src/core/e.test.ts': `const g = 'src/**/*.ts';\nif (${ENV}) return;\n` })).toEqual([2]);
    expect(lines({ 'src/core/f.test.ts': 'const t = `\n/*`;\n' + `if (${ENV}) return;\nconst u = \`*/\`;\n` })).toEqual([3]);
  });
});

describe('GAME-03 probes that avoid the literal marker names', () => {
  it('GAME-03 flags a destructured or aliased process.env, so the clock-shift variable cannot be read indirectly', () => {
    expect(lines({ 'src/core/a.test.ts': `const { GUARDRAILS${'_CLOCK_SHIFT_YEARS'} } = process.env;\n` })).toEqual([1]);
    expect(lines({ 'src/core/b.test.ts': `const e = process.env;\nconst on = e['${MUT}'];\n` })).toEqual([1]);
    expect(lines({ 'src/core/c.test.ts': snippet('probe-env-concat') })).toEqual([1]);
    expect(lines({ 'src/core/d.test.ts': "const ok = process.env.HOME;\nconst env = { ...process.env, A: '1' };\n" })).toEqual([]);
  });

  it('GAME-03 flags upper or lower case Stryker markers, global-key enumeration and computed global access', () => {
    expect(lines({ 'src/core/a.test.ts': `const m = globalThis.${STRYKER.toUpperCase()};\n` })).toEqual([1]);
    expect(lines({ 'src/core/b.test.ts': snippet('probe-global-keys') })).toEqual([1]);
    expect(lines({ 'src/core/c.test.ts': snippet('probe-global-concat') })).toEqual([1]);
    expect(lines({ 'src/core/d.test.ts': "globalThis.fetch = () => 1;\nconst f = globalThis['fetch'];\n" })).toEqual([]);
  });
});
