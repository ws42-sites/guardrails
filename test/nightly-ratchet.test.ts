import { expect, it } from 'vitest';
import { checkTests, compareConfigs } from '../src/checks/tests.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// DIFF-03: the misses ledger and the learned edges are ratchets. Removing or shrinking them, or loosening their settings, needs the config-approved label.

const APPROVED = 'guardrails:config-approved';
const sound = "it('CORE-01 adds', () => { expect(1).toBe(1); expect(2).toBe(2); });\n";
const hash = (c: string): string => c.repeat(64);
const miss = (test: string, c: string) => ({ test, proofHash: hash(c), base: 'main', head: 'a'.repeat(40), reason: 'no edge', changed: ['src/x.ts'], recordedAt: '2026-11-20T00:00:00.000Z' });
const ledger = (...ms: ReturnType<typeof miss>[]) => JSON.stringify({ schema: 'guardrails.misses/1', misses: ms });
const learned = (edges: { test: string; from: string[] }[], runAll: { package: string; runAllUntil: string }[] = []) => JSON.stringify({ schema: 'guardrails.learned-edges/1', edges, runAll });
const LEDGER = '.guardrails/misses.json';
const EDGES = '.guardrails/learned-edges.json';
const BASE = {
  'src/core/a.test.ts': sound,
  [LEDGER]: ledger(miss('src/lib/b.test.ts', 'a'), miss('src/lib/c.test.ts', 'b')),
  [EDGES]: learned([{ test: 'src/lib/b.test.ts', from: ['src/x.ts', 'src/y.ts'] }], [{ package: 'src/lib', runAllUntil: '2026-12-04T00:00:00.000Z' }]),
};
const flagged = (r: ReturnType<typeof repo>, labels: string[] = []) =>
  checkTests(r.ctx('main', labels)).violations.filter((v) => v.rule === 'TEST-7').map((v) => `${v.file}: ${v.message.split('. ')[0]}`);

it('DIFF-03 removing a miss record needs the config-approved label, and adding one stays quiet', () => {
  const r = repo(BASE).commit();
  r.write({ [LEDGER]: ledger(miss('src/lib/b.test.ts', 'a'), miss('src/lib/c.test.ts', 'b'), miss('src/lib/d.test.ts', 'c')) });
  expect(flagged(r)).toEqual([]);
  r.write({ [LEDGER]: ledger(miss('src/lib/b.test.ts', 'a')) });
  expect(flagged(r)).toEqual([`${LEDGER}: ratchet file loosened: removed 1 miss record(s): src/lib/c.test.ts`]);
  expect(flagged(r, [APPROVED])).toEqual([]);
});

it('DIFF-03 deleting the learned edges, or shrinking an edge or a run-everything window, is loosening', () => {
  const r = repo(BASE).commit();
  r.remove(EDGES);
  expect(flagged(r)).toEqual([`${EDGES}: ratchet file loosened: the file was deleted or can no longer be read`]);
  r.write({ [EDGES]: learned([{ test: 'src/lib/b.test.ts', from: ['src/x.ts'] }], [{ package: 'src/lib', runAllUntil: '2026-12-04T00:00:00.000Z' }]) });
  expect(flagged(r)).toEqual([`${EDGES}: ratchet file loosened: src/lib/b.test.ts: removed 1 source file(s) from its learned edge: src/y.ts`]);
  r.write({ [EDGES]: learned([{ test: 'src/lib/b.test.ts', from: ['src/x.ts', 'src/y.ts'] }], [{ package: 'src/lib', runAllUntil: '2026-11-25T00:00:00.000Z' }]) });
  expect(flagged(r)).toEqual([expect.stringContaining('run-everything window ends earlier')]);
  r.write({ [EDGES]: learned([], []) });
  expect(flagged(r)).toHaveLength(2);
  expect(flagged(r, [APPROVED])).toEqual([]);
});

it('DIFF-03 a file that can no longer be read counts as removed, and growing the learned edges stays quiet', () => {
  const r = repo(BASE).commit();
  r.write({ [LEDGER]: 'not json', [EDGES]: learned([{ test: 'src/lib/b.test.ts', from: ['src/x.ts', 'src/y.ts', 'src/z.ts'] }, { test: 'src/lib/e.test.ts', from: ['src/q.ts'] }], [{ package: 'src/lib', runAllUntil: '2027-01-01T00:00:00.000Z' }]) });
  expect(flagged(r)).toEqual([`${LEDGER}: ratchet file loosened: the file was deleted or can no longer be read`]);
});

it('DIFF-03 moving the ratchet files in the config cannot dodge the check, and is itself config loosening', () => {
  const r = repo(BASE).commit();
  r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, ci: { misses: { file: '.guardrails/other.json' } } }) }).remove(LEDGER);
  const found = flagged(r);
  expect(found).toContain(`${LEDGER}: ratchet file loosened: the file was deleted or can no longer be read`);
  expect(found.some((f) => f.includes('config loosened: ci.misses.file'))).toBe(true);
});

it('DIFF-03 raising ci.nightly.maxAgeDays, turning it off, or lowering ci.misses.runAllDays is config loosening', () => {
  const was = { ci: { nightly: { maxAgeDays: 2 }, misses: { runAllDays: 7, file: 'a.json', learnedEdges: 'b.json' } } };
  const cmp = (ci: object) => compareConfigs(was, { ci } as never);
  expect(cmp({ nightly: { maxAgeDays: 3 }, misses: was.ci.misses })).toEqual(['ci.nightly.maxAgeDays: 2 -> 3']);
  expect(cmp({ nightly: { maxAgeDays: 0 }, misses: was.ci.misses })).toEqual(['ci.nightly.maxAgeDays: 2 -> 0']);
  expect(cmp({ nightly: { maxAgeDays: 1 }, misses: { ...was.ci.misses, runAllDays: 3 } })).toEqual(['ci.misses.runAllDays: 7 -> 3']);
  expect(cmp({ nightly: { maxAgeDays: 2 }, misses: { ...was.ci.misses, learnedEdges: 'c.json' } })).toEqual(['ci.misses.learnedEdges: b.json -> c.json']);
  // Tightening, and turning the rule on from off, are not loosening.
  expect(cmp({ nightly: { maxAgeDays: 1 }, misses: { ...was.ci.misses, runAllDays: 14 } })).toEqual([]);
  expect(compareConfigs({ ci: { nightly: { maxAgeDays: 0 } } }, { ci: { nightly: { maxAgeDays: 2 } } })).toEqual([]);
});

it('DIFF-03 rewriting a miss record (its date, its changed files) counts as loosening, not only deleting it', () => {
  const r = repo(BASE).commit();
  const old = { ...miss('src/lib/b.test.ts', 'a'), recordedAt: '2025-01-01T00:00:00.000Z' };
  r.write({ [LEDGER]: ledger(old, miss('src/lib/c.test.ts', 'b')) });
  expect(flagged(r)).toEqual([`${LEDGER}: ratchet file loosened: changed 1 miss record(s): src/lib/b.test.ts`]);
  expect(flagged(r, [APPROVED])).toEqual([]);
});
