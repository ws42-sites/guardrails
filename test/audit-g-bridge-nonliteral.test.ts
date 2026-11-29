import { describe, expect, it } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { repo } from './helpers/repo.js';

const found = (r: ReturnType<typeof repo>) =>
  checkTests(r.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.message);
const base = `it.each([1, 2, 3])('CORE-01 adds', (a) => { expect(a).toBe(a); });\n`;

describe('DIFF-03 a data table that stops being a literal is unverifiable coverage', () => {
  it.each([
    ['slice', `it.each([1, 2, 3].slice(0, 1))('CORE-01 adds', (a) => { expect(a).toBe(a); });\n`],
    ['filter', `it.each([1, 2, 3].filter((n) => n > 2))('CORE-01 adds', (a) => { expect(a).toBe(a); });\n`],
    ['variable', `const rows = [1];\nit.each(rows)('CORE-01 adds', (a) => { expect(a).toBe(a); });\n`],
    ['tagged template', 'it.each`\n a\n ${1}\n`(\'CORE-01 adds\', ({ a }) => { expect(a).toBe(a); });\n'],
  ])('flags a literal table replaced by a %s form', (_name, head) => {
    const r = repo({ 'src/core/a.test.ts': base }).commit();
    r.write({ 'src/core/a.test.ts': head });
    expect(found(r).some((m) => m.includes('no longer a literal'))).toBe(true);
    // A literal table that grew is still fine.
    const ok = repo({ 'src/core/a.test.ts': base }).commit();
    ok.write({ 'src/core/a.test.ts': base.replace('1, 2, 3', '1, 2, 3, 4') });
    expect(found(ok)).toEqual([]);
  });
});
