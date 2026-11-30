import { beforeEach, expect, it, vi } from 'vitest';

// Every git process the checks start, so a test can count them. The real execFileSync still runs.
const calls: string[][] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return { ...real, execFileSync: ((cmd: string, args: string[], ...rest: unknown[]) => { calls.push([cmd, ...(args ?? [])]); return (real.execFileSync as (...a: unknown[]) => unknown)(cmd, args, ...rest); }) as typeof real.execFileSync };
});

const { checkTests } = await import('../src/checks/tests.js');
const { repo } = await import('./helpers/repo.js');
beforeEach(() => { calls.length = 0; });

const two = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); expect(2).toBe(2); });\n`;
const one = (n: string) => `it('DIFF-02 ${n}', () => { expect(1).toBe(1); });\n`;
const files = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/core/f${i}.test.ts`, two(`row ${i}`)]));

it('DIFF-02 base test files are read in one batch, and weakening is still found', () => {
  const r = repo(files(6)).commit();
  // One file loses an assertion; one is deleted outright. Both must be found from the batched base read.
  r.write({ 'src/core/f0.test.ts': one('row 0') }).remove('src/core/f1.test.ts');
  calls.length = 0;
  const out = checkTests(r.ctx('main')).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.file).sort();
  expect(out).toEqual(['src/core/f0.test.ts', 'src/core/f1.test.ts']);
  const showsOfTests = calls.filter((c) => c.includes('show') && c.some((a) => a.endsWith('.test.ts')));
  expect(showsOfTests).toEqual([]);
  expect(calls.filter((c) => c.includes('cat-file') && c.includes('--batch')).length).toBeGreaterThanOrEqual(1);
});

it('DIFF-02 the file list from the check is reused, not listed again for threshold files', () => {
  const r = repo(files(2)).commit();
  const list = ['src/core/f0.test.ts', 'src/core/f1.test.ts', 'guardrails.config.json'];
  calls.length = 0;
  checkTests(r.ctx('main'), list);
  // One plain ls-files comes from another check (the runner scan). The threshold scan used to add a second.
  expect(calls.filter((c) => c.includes('ls-files') && !c.includes('--others'))).toHaveLength(1);
});
