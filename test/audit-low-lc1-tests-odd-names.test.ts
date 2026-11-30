import { beforeEach, expect, it, vi } from 'vitest';

// Every git process the checks start, with the input they were given, so a test can see which files were read from base.
const calls: { args: string[]; input: string }[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    execFileSync: ((cmd: string, args: string[], ...rest: unknown[]) => {
      calls.push({ args: [cmd, ...(args ?? [])], input: String((rest[0] as { input?: unknown } | undefined)?.input ?? '') });
      return (real.execFileSync as (...a: unknown[]) => unknown)(cmd, args, ...rest);
    }) as typeof real.execFileSync,
  };
});

const { checkTests } = await import('../src/checks/tests.js');
const { repo } = await import('./helpers/repo.js');
beforeEach(() => { calls.length = 0; });

const two = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); expect(2).toBe(2); });\n`;
const one = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); });\n`;

// A path with a space or a non-ASCII character must not hide a weakened test from TEST-7.
it('DIFF-02 weakening a test file with a space in its name and an accented one are still found', () => {
  const r = repo({ 'src/core/my spec.test.ts': two('spaced'), 'src/core/same.test.ts': two('same') }).commit();
  r.write({ 'src/core/my spec.test.ts': one('spaced') });
  calls.length = 0;
  const hits = checkTests(r.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.file);
  expect(hits).toEqual(['src/core/my spec.test.ts']);
  // The changed file with the space goes to base in the one batch, and a file the diff does not list is not read from base at all.
  const batch = calls.filter((c) => c.args.includes('cat-file') && c.args.includes('--batch')).map((c) => c.input).join('');
  expect(batch).toContain(':src/core/my spec.test.ts\n');
  expect(batch).not.toContain('same.test.ts');
  // The accented name already worked; it rides in this test so it keeps working.
  const a = repo({ 'src/core/é.test.ts': two('accent') }).commit();
  a.write({ 'src/core/é.test.ts': one('accent') });
  expect(checkTests(a.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.file)).toEqual(['src/core/é.test.ts']);
});
