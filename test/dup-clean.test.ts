import { describe, expect, it } from 'vitest';
import { checkDuplication } from '../src/checks/dup.js';
import { repo } from './helpers/repo.js';

// jscpd exits 0 without writing a report when nothing is duplicated; that is a clean result, not a crash.
describe('DUP-02 new code with no copies reports 0% rather than a jscpd error', () => {
  it('reports the percentage metric for an original change', () => {
    const r = repo({ 'src/core/add.ts': 'export const add = (a: number, b: number): number => a - b;\n' }).commit();
    r.write({ 'src/core/add.ts': 'export const add = (a: number, b: number): number => a + b;\n' });
    expect(checkDuplication(r.ctx('main'), ['src/core/add.ts'])).toEqual({
      violations: [],
      metrics: [{ name: 'duplication.newCode', value: '0%', detail: '0 of 1 added product lines duplicated' }],
    });
  });
});
