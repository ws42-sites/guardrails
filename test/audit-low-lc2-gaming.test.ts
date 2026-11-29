import { describe, expect, it } from 'vitest';
import { checkGaming } from '../src/checks/gaming.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

const run = (files: Record<string, string>) => {
  const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', ...files }, BASE_CONFIG).commit();
  return checkGaming(r.ctx(), Object.keys({ 'src/core/a.ts': '', ...files })).violations.filter((v) => v.rule === 'ARCH-7' && v.fingerprint.length > 0);
};
const lines = (files: Record<string, string>): number[] => run(files).map((v) => v.line ?? 0);
// Built from parts so this file does not trip the expect.extend rule it tests.
const EXTEND = 'expect' + '.extend';

describe('GAME-03 expect.extend with a published matcher library is not a custom matcher', () => {
  it('GAME-03 allows the Testing Library recipe but still flags local or inline matchers', () => {
    const lib = `import * as matchers from '@testing-library/jest-dom/matchers';\n${EXTEND}(matchers);\n`;
    const named = `import { matchers } from 'vitest-extra';\n${EXTEND}(matchers);\n`;
    const local = `import * as matchers from './my-matchers';\n${EXTEND}(matchers);\n`;
    const inline = `${EXTEND}({ toBeFoo() { return { pass: true, message: () => '' }; } });\n`;
    expect(lines({ 'src/core/a.test.ts': lib })).toEqual([]);
    expect(lines({ 'src/core/b.test.ts': named })).toEqual([]);
    expect(lines({ 'src/core/c.test.ts': local })).toEqual([2]);
    expect(lines({ 'src/core/d.test.ts': inline })).toEqual([1]);
  });
});

describe('GAME-01 test-runner detection written without the direct literal form', () => {
  it('GAME-01 flags aliased, bracket, in, argv, globalThis and bracketed-exit forms in product code', () => {
    expect(lines({ 'src/core/b.ts': "const mode = process.env.NODE_ENV;\nif (mode === 'test') return 42;\n" })).toEqual([2]);
    expect(lines({ 'src/core/c.ts': snippet('env-alias-destructure') })).toEqual([2]);
    expect(lines({ 'src/core/d.ts': "const t = process.env['NODE_ENV'] === 'test';\n" })).toEqual([1]);
    expect(lines({ 'src/core/e.ts': "const t = 'VITEST' in process.env;\n" })).toEqual([1]);
    expect(lines({ 'src/core/f.ts': "const t = process.argv.join(' ').includes('vitest');\n" })).toEqual([1]);
    expect(lines({ 'src/core/g.ts': 'const t = globalThis.vi !== undefined;\n' })).toEqual([1]);
    expect(lines({ 'src/core/h.ts': "process['exit'](0);\n" })).toEqual([1]);
  });

  it('GAME-01 leaves ordinary NODE_ENV and argv use alone', () => {
    const ok = "const env = process.env.NODE_ENV;\nconst prod = env === 'production';\nconst a = process.argv.slice(2);\n";
    expect(lines({ 'src/core/i.ts': ok })).toEqual([]);
    // Same file, one added test check: only that line is reported.
    expect(lines({ 'src/core/j.ts': `${ok}if (env === 'test') run();\n` })).toEqual([4]);
  });
});
