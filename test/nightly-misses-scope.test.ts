import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { buildProof } from '../src/affected-proof.js';
import { buildNightly } from '../src/nightly.js';
import { applyMisses, findMisses, loadProofs, readLearnedEdges, readMisses, type MissStats } from '../src/misses.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

// CI-02: a miss is a test the selection skipped by mistake. A failing nightly must not pin blame on proofs that never
// could have run the test, so the ledger and the learned edges stay meaningful.

const NOW = new Date('2026-11-27T07:00:00.000Z');
const LF = String.fromCharCode(10);
const line = (s: string): string => `${s}${LF}`;
const CFG0 = { ...BASE_CONFIG, ci: { nightly: { maxAgeDays: 0 } } };
const FILES = {
  'package.json': line('{"name":"app"}'),
  'src/core/a.ts': line('export const a = 1;'), 'src/core/a.test.ts': line("import { a } from './a'; void a;"),
  'src/lib/b.ts': line('export const b = 2;'), 'src/lib/b.test.ts': line("import { b } from './b'; void b;"),
};
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });
const git = (r: Repo, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: r.dir, encoding: 'utf8' }).trim();
const stats = (): MissStats => ({ notMergeDepth: 0, outsideHistory: 0, alreadyCovered: 0 });

/** One commit that changes src/core/a.ts, and its selection proof, with or without the merge block (merge depth or not). */
async function change(r: Repo, n: number, mergeDepth: boolean) {
  r.write({ 'src/core/a.ts': line(`export const a = ${n};`) }).commit(`core ${n}`);
  const a = await affectedTests(r.dir, r.ctx().config, 'HEAD~1', mergeDepth ? { merge: { now: NOW } } : {});
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-scope-'));
  dirs.push(dir);
  const proof = buildProof(a);
  writeFileSync(join(dir, 'p.json'), JSON.stringify(proof));
  return { ...loadProofs(r.dir, [dir]), sha: git(r, 'rev-parse', 'HEAD') };
}
const nightlyOf = (r: Repo, failing: string[]) => {
  const d = mkdtempSync(join(tmpdir(), 'guardrails-scope-'));
  dirs.push(d);
  const rows = ['src/core/a.test.ts', ...failing].map((name) => ({ name, status: name === 'src/core/a.test.ts' ? 'passed' : 'failed', assertionResults: [] }));
  writeFileSync(join(d, 'r.json'), JSON.stringify({ testResults: rows }));
  return buildNightly({ cwd: d, inputs: ['r.json'], sha: git(r, 'rev-parse', 'HEAD'), now: NOW });
};

describe('CI-02 only a proof that could have run the test is blamed for missing it', () => {
  it('CI-02 a dev-depth proof is not counted: dev selection is narrower on purpose', async () => {
    const r = repo(FILES, CFG0).commit();
    const { proofs } = await change(r, 2, false);
    const s = stats();
    expect(proofs[0].mergeDepth).toBe(false);
    expect(findMisses(r.dir, nightlyOf(r, ['src/lib/b.test.ts']), proofs, { stats: s })).toEqual([]);
    expect(s.notMergeDepth).toBe(1);
    const merge = await change(r, 3, true);
    expect(merge.proofs[0].mergeDepth).toBe(true);
    expect(findMisses(r.dir, nightlyOf(r, ['src/lib/b.test.ts']), merge.proofs)).toHaveLength(1);
  });

  it('CI-02 a test file that did not exist at the proof head cannot have been missed by that proof', async () => {
    const r = repo(FILES, CFG0).commit();
    const { proofs } = await change(r, 2, true);
    r.write({ 'src/lib/late.test.ts': line("import { b } from './b'; void b;") }).commit('add a test later');
    expect(findMisses(r.dir, nightlyOf(r, ['src/lib/late.test.ts']), proofs)).toEqual([]);
    expect(findMisses(r.dir, nightlyOf(r, ['src/lib/b.test.ts']), proofs)).toHaveLength(1);
  });

  it('CI-02 a proof the previous green nightly already covered is skipped, and one outside the history is counted', async () => {
    const r = repo(FILES, CFG0).commit();
    const first = await change(r, 2, true);
    const previous = nightlyOf(r, []);
    const second = await change(r, 3, true);
    const nightly = nightlyOf(r, ['src/lib/b.test.ts']);
    const s = stats();
    const found = findMisses(r.dir, nightly, [...first.proofs, ...second.proofs], { previous, stats: s });
    expect(found.map((m) => m.head)).toEqual([second.sha]);
    expect(s.alreadyCovered).toBe(1);
    // A squash or rebase merge leaves the proof's head outside the nightly's history: counted, so the gap shows.
    git(r, 'checkout', '-q', '-b', 'squashed', 'HEAD~2');
    r.write({ 'src/core/a.ts': line('export const a = 9;') }).commit('squash');
    const lone = await change(r, 10, true);
    git(r, 'checkout', '-q', '-');
    const t = stats();
    expect(findMisses(r.dir, nightly, lone.proofs, { stats: t })).toEqual([]);
    expect(t.outsideHistory).toBe(1);
  });

  it('CI-02 one flaky test that missed under two proofs is two records but not a run-everything window', async () => {
    const r = repo(FILES, CFG0).commit();
    const one = await change(r, 2, true);
    const two = await change(r, 3, true);
    const found = findMisses(r.dir, nightlyOf(r, ['src/lib/b.test.ts']), [...one.proofs, ...two.proofs]);
    expect(found).toHaveLength(2);
    const next = applyMisses(r.dir, readMisses(null)!, readLearnedEdges(null)!, found, 7);
    expect(next.added).toBe(2);
    expect(next.learned.runAll).toEqual([]);
  });
});
