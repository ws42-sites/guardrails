import { describe, expect, it } from 'vitest';
import { checkLanguages } from '../src/checks/unchecked.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

describe('MODE-01 the language scan does not copy its lists once per file', () => {
  it('MODE-01 groups thousands of files in one unread language with a bounded number of array copies', () => {
    const files = ['src/core/a.ts', ...Array.from({ length: 3000 }, (_, i) => `app/F${i}.java`)];
    const ctx = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, BASE_CONFIG).commit().ctx();
    // Spreading an array calls its iterator; a per-file copy shows up as one call per file.
    const original = Array.prototype[Symbol.iterator];
    let spreads = 0;
    let out: ReturnType<typeof checkLanguages>;
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      spreads++;
      return original.call(this);
    };
    try {
      out = checkLanguages(ctx, files);
    } finally {
      Array.prototype[Symbol.iterator] = original;
    }
    expect(out.violations.map((x) => x.message)).toEqual([expect.stringContaining('3000 Java files')]);
    expect(spreads).toBeLessThan(500);
  });
});
