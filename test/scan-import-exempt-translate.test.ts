import { describe, expect, it } from 'vitest';
import { exclusionToGlobs } from '../src/scan/importers/depcruise.js';
import { ignoreGlobs } from '../src/scan/importers/eslint-ignores.js';
import { matchesAny } from '../src/util.js';

const accepted: [string, string[]][] = [
  ['node_modules', ['**/*node_modules*', '**/*node_modules*/**']],
  ['(node_modules|dist)', ['**/*node_modules*', '**/*node_modules*/**', '**/*dist*', '**/*dist*/**']],
  ['(?:dist|coverage)', ['**/*dist*', '**/*dist*/**', '**/*coverage*', '**/*coverage*/**']],
  ['dist|build', ['**/*dist*', '**/*dist*/**', '**/*build*', '**/*build*/**']],
  ['\\.test\\.ts$', ['**/*.test.ts']],
  ['(a-b|c_d)$', ['**/*a-b', '**/*c_d']],
  ['^src/legacy/', ['src/legacy/**']],
];
const refused: [string, string][] = [
  ['src/legacy', 'not anchored'],
  ['.*legacy', 'not anchored'],
  ['dist.', 'not anchored'],
  ['(a|(b|c))', 'not anchored'],
  ['(a)|(b)', 'not anchored'],
  ['', 'not anchored'],
  ['a|', 'not anchored'],
  ['^src/[a-z]+/', 'character class'],
];
const SAMPLES = [
  'node_modules/x/index.ts', 'src/node_modules/x.ts', 'src/my_node_modules_x/a.ts', 'src/ui/a.ts', 'dist/a.js', 'src/dist', 'src/dist/a.js', 'distant/a.js',
  'src/a.test.ts', 'a.test.ts', 'src/a.test.tsx', 'src/atest.ts', 'src/a-b', 'src/x-a-b', 'src/c_d/e.ts', 'src/a-b/e.ts', 'coverage/lcov.info', 'src/legacy/a.ts',
  'src/legacyx/a.ts', 'src/build.ts', 'src/builds/a.ts', 'a/b/c/dist/d/e.ts', 'README.md', 'src', 'x.test.ts/y.ts',
];

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it.each(accepted)('SCAN-02 translates the exclusion %s exactly', (re, globs) => {
    expect(exclusionToGlobs(re)).toEqual({ globs });
  });

  it.each(refused)('SCAN-02 refuses the exclusion %s as not exact (%s)', (re, why) => {
    const t = exclusionToGlobs(re);
    expect(t).toHaveProperty('why');
    expect('why' in t ? t.why : '').toContain(why);
  });

  it('SCAN-02 makes exclusion globs that match the same paths as the original regex', () => {
    for (const [re] of accepted) {
      const t = exclusionToGlobs(re);
      if (!('globs' in t)) throw new Error(`${re} was refused`);
      const rx = new RegExp(re);
      for (const p of SAMPLES) expect([re, p, matchesAny(p, t.globs)]).toEqual([re, p, rx.test(p)]);
    }
  });

  it.each([
    ['dist', 'gitignore', ['**/dist', '**/dist/**']],
    ['/dist/', 'gitignore', ['dist/**']],
    ['src/gen', 'gitignore', ['src/gen', 'src/gen/**']],
    ['*.log', 'gitignore', ['**/*.log', '**/*.log/**']],
    ['gen/**', 'gitignore', ['gen/**']],
    ['dist/**', 'flat', ['dist/**']],
    ['coverage/', 'flat', ['coverage/**']],
    ['./build', 'flat', ['build', 'build/**']],
    ['**/*.test.ts', 'flat', ['**/*.test.ts', '**/*.test.ts/**']],
    ['src/ui/gen/*', 'flat', ['src/ui/gen/*', 'src/ui/gen/*/**']],
  ] as const)('SCAN-02 translates the ignore pattern %s (%s) exactly', (pattern, mode, globs) => {
    expect(ignoreGlobs([pattern], mode)).toEqual({ globs });
  });

  it.each([
    ['!keep', 'gitignore', 're-includes'],
    ['a[0-9]', 'gitignore', 'cannot translate'],
    ['a\\ b', 'gitignore', 'cannot translate'],
    ['a**b', 'gitignore', '"**" inside a name'],
    ['!keep', 'flat', 're-includes'],
    ['../x', 'flat', 'absolute or not portable'],
    ['/abs', 'flat', 'absolute or not portable'],
    ['src/!(a)', 'flat', 'cannot translate'],
  ] as const)('SCAN-02 refuses the ignore pattern %s (%s) as not exact', (pattern, mode, why) => {
    const t = ignoreGlobs([pattern], mode);
    expect('why' in t ? t.why : '').toContain(why);
  });

  it('SCAN-02 keeps gitignore anchoring: a bare name matches at any depth and a rooted or nested one only from the root', () => {
    const any = ignoreGlobs(['gen'], 'gitignore');
    const rooted = ignoreGlobs(['/gen'], 'gitignore');
    const nested = ignoreGlobs(['ui/gen'], 'gitignore');
    if (!('globs' in any && 'globs' in rooted && 'globs' in nested)) throw new Error('refused');
    expect([matchesAny('src/ui/gen/a.ts', any.globs), matchesAny('gen/a.ts', any.globs), matchesAny('gen', any.globs)]).toEqual([true, true, true]);
    expect([matchesAny('src/ui/gen/a.ts', rooted.globs), matchesAny('gen/a.ts', rooted.globs)]).toEqual([false, true]);
    expect([matchesAny('src/ui/gen/a.ts', nested.globs), matchesAny('ui/gen/a.ts', nested.globs)]).toEqual([false, true]);
  });
});
