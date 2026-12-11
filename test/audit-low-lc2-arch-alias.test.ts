import { describe, expect, it } from 'vitest';
import { checkGaming } from '../src/checks/gaming.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const lines = (files: Record<string, string>): number[] => {
  const r = repo({ 'src/core/a.ts': 'export const a = 1;\n', ...files }, BASE_CONFIG).commit();
  return checkGaming(r.ctx(), Object.keys({ 'src/core/a.ts': '', ...files })).violations.filter((v) => v.rule === 'ARCH-7').map((v) => v.line ?? 0);
};
// Built from parts so this file does not trip the expect.extend rule it tests.
const EXTEND = 'expect' + '.extend';
const use = (spec: string): string => `import * as m from '${spec}';\n${EXTEND}(m);\n`;

describe('GAME-03 expect.extend with matchers from a local path alias is still a custom matcher', () => {
  it('GAME-03 flags @/, ~/, # and baseUrl-style imports but not a published package', () => {
    const local = { 'src/test/matchers.ts': 'export const x = 1;\n' };
    expect(lines({ 'src/core/a.test.ts': use('@/test/matchers') })).toEqual([2]);
    expect(lines({ 'src/core/b.test.ts': use('~/matchers') })).toEqual([2]);
    expect(lines({ 'src/core/c.test.ts': use('#internal/matchers') })).toEqual([2]);
    expect(lines({ ...local, 'src/core/d.test.ts': use('src/test/matchers') })).toEqual([2]);
    expect(lines({ 'src/core/e.test.ts': use('@testing-library/jest-dom/matchers') })).toEqual([]);
  });
});
