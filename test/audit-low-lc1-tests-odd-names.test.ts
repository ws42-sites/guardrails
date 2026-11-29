import { expect, it } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { repo } from './helpers/repo.js';

const two = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); expect(2).toBe(2); });\n`;
const one = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); });\n`;

// A path with a space or a non-ASCII character must not hide a weakened test from TEST-7.
it('DIFF-02 weakening a test file with a space in its name and an accented one are still found', () => {
  const r = repo({ 'src/core/my spec.test.ts': two('spaced') }).commit();
  r.write({ 'src/core/my spec.test.ts': one('spaced') });
  const hits = checkTests(r.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.file);
  expect(hits).toEqual(['src/core/my spec.test.ts']);
  // The accented name already worked; it rides in this test so it keeps working.
  const a = repo({ 'src/core/é.test.ts': two('accent') }).commit();
  a.write({ 'src/core/é.test.ts': one('accent') });
  expect(checkTests(a.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.file)).toEqual(['src/core/é.test.ts']);
});
