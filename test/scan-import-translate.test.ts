import { describe, expect, it } from 'vitest';
import { regexToGlobs } from '../src/scan/importers/depcruise.js';
import { matchesAny } from '../src/util.js';

const accepted: [string, string[]][] = [
  ['^src/ui/', ['src/ui/**']],
  ['^src/ui$', ['src/ui']],
  ['^src/ui', ['src/ui*', 'src/ui*/**']],
  ['^src/ui(/|$)', ['src/ui', 'src/ui/**']],
  ['^src/(ui|views)/', ['src/ui/**', 'src/views/**']],
  ['^src/(?:ui|views)$', ['src/ui', 'src/views']],
  ['^packages/(a|b)(/|$)', ['packages/a', 'packages/a/**', 'packages/b', 'packages/b/**']],
  ['^src/[^/]+/internal/', ['src/*/internal/**']],
  ['^src/[^/]+$', ['src/*']],
  ['^src/[^/]+', ['src/**']],
  ['^src/.+', ['src/**']],
  ['^src/ui/.*$', ['src/ui/**']],
  ['^src/a\\.ts$', ['src/a.ts']],
  ['^@scope/pkg-x/', ['@scope/pkg-x/**']],
  ['^src\\/ui\\/', ['src/ui/**']],
];

const refused: [string, string][] = [
  ['src/ui', 'anchored'],
  ['^src/.*\\.ts$', 'unescaped "."'],
  ['^src/\\d+/', 'no exact glob'],
  ['^src/(?=a)', 'plain list'],
  ['^src/(a|(b|c))/', 'plain list'],
  ['^src/[a-z]+/', 'character class'],
  ['^src/a+/', '"+"'],
  ['^src/(a|b)/(c|d)/', 'more than one group'],
  ['^src/(a|b', 'unbalanced'],
  ['^src/a)b', 'unbalanced'],
  ['^src/foo[^/]+/', 'whole one'],
  ['^src/$', 'folder slash'],
  ['^src/ui/$1', '"$"'],
  ['^$', 'does not name a path'],
  ['^/abs/', 'does not name a path'],
  ['^src/(.+)/', 'plain list'],
  ['^src/ui?', '"?"'],
  ['^src/(a|b)?', '"?"'],
  [`^src/(${Array.from({ length: 21 }, (_, i) => `a${i}`).join('|')})/`, 'more than 20'],
];

const SAMPLES = [
  'src/ui', 'src/ui/a.ts', 'src/uikit/a.ts', 'src/ui.ts', 'src/ui-kit/x.ts', 'src/views/x/y.ts', 'src/views', 'src/views/a', 'src/viewsx/a',
  'src/a.ts', 'src/a/internal/x.ts', 'src/x/internal', 'src/x/y/internal/z.ts', 'src/internal/z.ts', 'src/p/internal/z.ts', 'src/q/r.ts',
  'packages/a', 'packages/a/x.ts', 'packages/ab/x.ts', 'packages/b/index.ts', '@scope/pkg-x/i.ts', '@scope/pkg-xy/i.ts', 'lib/ui/x.ts',
  'src', 'other/src/ui/a.ts', 'tests/src/ui/a.ts', 'srcx/ui/a.ts', 'src/ui/deep/er/f.ts', 'src/a_ts', 'README.md',
];

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it.each(accepted)('SCAN-02 translates %s exactly', (re, globs) => {
    expect(regexToGlobs(re)).toEqual({ globs });
  });

  it.each(refused)('SCAN-02 refuses %s as not exact (%s)', (re, why) => {
    const t = regexToGlobs(re);
    expect(t).toHaveProperty('why');
    expect('why' in t ? t.why : '').toContain(why);
  });

  it('SCAN-02 produces globs that match the same paths as the original regex', () => {
    expect(SAMPLES.length).toBeGreaterThanOrEqual(30);
    for (const [re] of accepted) {
      const t = regexToGlobs(re);
      if (!('globs' in t)) throw new Error(`${re} was refused`);
      const rx = new RegExp(re);
      for (const p of SAMPLES) expect([re, p, matchesAny(p, t.globs)]).toEqual([re, p, rx.test(p)]);
    }
  });
});
