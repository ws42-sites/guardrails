import { describe, expect, it, vi } from 'vitest';
import { checkLint } from '../src/checks/lint.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// Record which files reach ESLint, without changing what it does.
const seen = vi.hoisted(() => ({ files: [] as string[] }));
vi.mock('eslint', async (orig) => {
  const mod = await orig<typeof import('eslint')>();
  class Spy extends mod.ESLint {
    override lintFiles(patterns: string | string[]) {
      seen.files.push(...[patterns].flat());
      return super.lintFiles(patterns);
    }
  }
  return { ...mod, ESLint: Spy };
});

describe('LINT-02 product files are parsed only when they can hold a banned comment', () => {
  it('LINT-02 sends only product files mentioning the banned comment to ESLint, and still reports it', async () => {
    seen.files.length = 0;
    const banned = '// ' + 'Stryker' + ' disable next-line\nexport const b = 1;\n';
    const r = repo({ 'src/core/plain.ts': 'export const a = 1;\n', 'src/core/flagged.ts': banned, 'src/core/a.test.ts': "it('CORE-01 x', () => { expect(1).toBe(1); });\n" }, BASE_CONFIG).commit();
    const out = await checkLint(r.ctx(), ['src/core/plain.ts', 'src/core/flagged.ts', 'src/core/a.test.ts']);
    expect(seen.files.sort()).toEqual(['src/core/a.test.ts', 'src/core/flagged.ts']);
    expect(out.violations.map((x) => x.file)).toEqual(['src/core/flagged.ts']);
  });
});
