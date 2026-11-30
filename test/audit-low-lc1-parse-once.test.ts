import { beforeEach, expect, it, vi } from 'vitest';

let parses = 0;
vi.mock('../src/inventory.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/inventory.js')>();
  return { ...real, inventory: (...a: Parameters<typeof real.inventory>) => { parses++; return real.inventory(...a); } };
});

const { indexTests } = await import('../src/checks/tests.js');
const { repo } = await import('./helpers/repo.js');
beforeEach(() => { parses = 0; });

it('SPEC-01 a test file is parsed once however many checks index it, and an edit re-parses it', () => {
  const r = repo({
    'src/core/p1.test.ts': "it('CORE-01 parse once a', () => { expect(1).toBe(1); });\n",
    'src/core/p2.test.ts': "it('CORE-01 parse once b', () => { expect(1).toBe(1); });\n",
  }).commit();
  const ctx = r.ctx();
  // The tests, lint and journeys checks each index the same files.
  const first = indexTests(ctx);
  indexTests(ctx);
  indexTests(ctx);
  expect(parses).toBe(2);
  expect(Object.keys(first.byFile).sort()).toEqual(['src/core/p1.test.ts', 'src/core/p2.test.ts']);
  // The cache follows the source text, so a changed file is never served stale.
  r.write({ 'src/core/p1.test.ts': "it('CORE-01 parse once a', () => { expect(1).toBe(1); expect(2).toBe(2); });\n" });
  const again = indexTests(ctx);
  expect(again.byFile['src/core/p1.test.ts'][0].expects).toBe(2);
  expect(parses).toBe(3);
});
