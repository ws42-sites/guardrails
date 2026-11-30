import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli-main.js';
import { affectedTests } from '../src/affected.js';
import { buildProof } from '../src/affected-proof.js';
import { buildNightly } from '../src/nightly.js';
import { applyMisses, countRecentMisses, findMisses, loadProofs, readLearnedEdges, readMisses } from '../src/misses.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

// CI-02: a test that fails in the nightly although the selection for an earlier change skipped it is a selection miss.
// Misses are recorded, teach new edges, and run a whole package for a week when two land close together.

const NOW = new Date('2026-11-27T07:00:00.000Z');
const FILES = {
  'package.json': '{"name":"app"}\n',
  'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n",
  'src/lib/b.ts': 'export const b = 2;\n', 'src/lib/b.test.ts': "import { b } from './b';\nvoid b;\n",
  'src/lib/c.ts': 'export const c = 3;\n', 'src/lib/c.test.ts': "import { c } from './c';\nvoid c;\n",
};
// maxAgeDays 0 lets merge depth select without a nightly, so these proofs carry the merge block as real ones do.
const CFG0 = { ...BASE_CONFIG, ci: { nightly: { maxAgeDays: 0 } } };
const proofDirs: string[] = [];
const gitIn = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();

/** One commit that changes only src/core/a.ts, and the proof of the selection made for it (so b and c were skipped). */
async function changeCore(r: Repo, folder: string): Promise<string> {
  r.write({ 'src/core/a.ts': `export const a = ${folder.length};\n` }).commit('core');
  const proof = buildProof(await affectedTests(r.dir, r.ctx().config, 'HEAD~1', { merge: { now: NOW } }));
  // A fresh folder per call, outside the repo, so proofs from other tests or runs never mix in.
  const file = join(mkdtempSync(join(tmpdir(), `guardrails-proofs-${folder}-`)), `${proof.hash}.json`);
  proofDirs.push(dirname(file));
  writeFileSync(file, JSON.stringify(proof));
  return file;
}
const nightlyFor = (r: Repo, failing: string[]) => {
  writeFileSync(join(r.dir, 'report.json'), JSON.stringify({ testResults: failing.map((name) => ({ name, status: 'failed', assertionResults: [] })).concat([{ name: 'src/core/a.test.ts', status: 'passed', assertionResults: [] }]) }));
  return buildNightly({ cwd: r.dir, inputs: ['report.json'], sha: gitIn(r.dir, 'rev-parse', 'HEAD'), now: NOW });
};
const readIn = (r: Repo, f: string): string | null => { try { return readFileSync(join(r.dir, f), 'utf8'); } catch { return null; } };
afterEach(() => { vi.restoreAllMocks(); while (proofDirs.length) rmSync(proofDirs.pop() as string, { recursive: true, force: true }); });

describe('CI-02 selection misses are found from retained proofs', () => {
  it('CI-02 a failing test the proof left out is a miss, with the proof, the commits and the changed files', async () => {
    const r = repo(FILES, CFG0).commit();
    const proofFile = await changeCore(r, 'p1');
    const { proofs, ignored } = loadProofs(r.dir, [proofFile]);
    const found = findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts']), proofs);
    expect(ignored).toBe(0);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ test: 'src/lib/b.test.ts', proofHash: proofs[0].hash, head: gitIn(r.dir, 'rev-parse', 'HEAD'), changed: ['src/core/a.ts'], recordedAt: NOW.toISOString() });
    expect(found[0].reason).toContain('no edge');
  });

  it('CI-02 is not a miss when the test was selected, when the decision was all, or when the proof is not in the nightly history', async () => {
    const r = repo(FILES, CFG0).commit();
    const proofFile = await changeCore(r, 'p2');
    const { proofs } = loadProofs(r.dir, [proofFile]);
    expect(findMisses(r.dir, nightlyFor(r, ['src/core/a.test.ts']), proofs)).toEqual([]);
    expect(findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts']), proofs.map((p) => ({ ...p, decision: 'all' as const })))).toEqual([]);
    // The same proof against a nightly that never contained its head commit.
    gitIn(r.dir, 'checkout', '-q', '-b', 'other', 'HEAD~1');
    r.commit('elsewhere');
    expect(findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts']), proofs)).toEqual([]);
  });

  it('CI-02 ignores a proof edited after it was written, and anything that is not a selection proof', async () => {
    const r = repo(FILES, CFG0).commit();
    const proofFile = await changeCore(r, 'p3');
    const forged = JSON.parse(readFileSync(proofFile, 'utf8')) as { tests: { path: string }[] };
    forged.tests = [{ path: 'src/lib/b.test.ts' }];
    writeFileSync(join(dirname(proofFile), 'forged.json'), JSON.stringify(forged));
    writeFileSync(join(dirname(proofFile), 'notes.json'), '{"hello":1}');
    const { proofs, ignored } = loadProofs(r.dir, [dirname(proofFile)]);
    expect(proofs.map((p) => p.hash)).toHaveLength(1);
    expect(ignored).toBe(2);
    expect(findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts']), proofs)).toHaveLength(1);
  });
});

describe('CI-02 recording misses teaches the selector and only ever adds', () => {
  it('CI-02 applyMisses adds a learned edge per miss, and two misses in one package within 30 days run it all for runAllDays', async () => {
    const r = repo(FILES, CFG0).commit();
    const { proofs } = loadProofs(r.dir, [await changeCore(r, 'p4')]);
    const found = findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts', 'src/lib/c.test.ts']), proofs);
    const empty = readMisses(null)!;
    const next = applyMisses(r.dir, empty, readLearnedEdges(null)!, found, 7);
    expect(next.added).toBe(2);
    expect(next.learned.edges).toEqual([{ test: 'src/lib/b.test.ts', from: ['src/core/a.ts'] }, { test: 'src/lib/c.test.ts', from: ['src/core/a.ts'] }]);
    expect(next.learned.runAll).toEqual([{ package: 'src/lib', runAllUntil: '2026-12-04T07:00:00.000Z' }]);
    expect(countRecentMisses(next.ledger, new Date('2026-12-20T00:00:00Z'))).toBe(2);
    expect(countRecentMisses(next.ledger, new Date('2027-02-01T00:00:00Z'))).toBe(0);
    // Running it again adds nothing and shortens nothing.
    const again = applyMisses(r.dir, next.ledger, next.learned, found, 1);
    expect(again.added).toBe(0);
    expect(again.learned).toEqual(next.learned);
  });

  it('CI-02 one miss alone only learns an edge, and a package outside the 30 days does not count', async () => {
    const r = repo(FILES, CFG0).commit();
    const { proofs } = loadProofs(r.dir, [await changeCore(r, 'p5')]);
    const found = findMisses(r.dir, nightlyFor(r, ['src/lib/b.test.ts']), proofs);
    const old = { ...found[0], proofHash: 'b'.repeat(64), recordedAt: '2026-09-01T00:00:00.000Z' };
    const next = applyMisses(r.dir, { schema: 'guardrails.misses/1', misses: [old] }, readLearnedEdges(null)!, found, 7);
    expect(next.learned.runAll).toEqual([]);
    expect(next.ledger.misses).toHaveLength(2);
  });

  it('CI-02 misses --record writes both files, keeps what was there, and refuses an agent', async () => {
    const r = repo(FILES, CFG0).commit();
    const proofFile = await changeCore(r, 'p6');
    writeFileSync(join(r.dir, 'nightly.json'), JSON.stringify(nightlyFor(r, ['src/lib/b.test.ts'])));
    mkdirSync(join(r.dir, '.guardrails'), { recursive: true });
    const keep = { schema: 'guardrails.learned-edges/1', edges: [{ test: 'src/old.test.ts', from: ['src/old.ts'] }], runAll: [] };
    writeFileSync(join(r.dir, '.guardrails', 'learned-edges.json'), JSON.stringify(keep));
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = { argv: process.argv, agent: process.env.GUARDRAILS_AGENT };
    const call = (...a: string[]) => { process.argv = ['node', 'guardrails', '--cwd', r.dir, ...a]; return main(); };
    try {
      process.env.GUARDRAILS_AGENT = 'claude';
      expect(await call('misses', '--nightly', 'nightly.json', '--proofs', proofFile, '--record')).toBe(1);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('humans only'));
      expect(readIn(r, '.guardrails/misses.json')).toBeNull();
      delete process.env.GUARDRAILS_AGENT;
      expect(await call('misses', '--nightly', 'nightly.json', '--proofs', proofFile)).toBe(0);
      expect(out).toHaveBeenCalledWith(expect.stringContaining('miss: src/lib/b.test.ts'));
      expect(readIn(r, '.guardrails/misses.json')).toBeNull();
      expect(await call('misses', '--nightly', 'nightly.json', '--proofs', proofFile, '--record')).toBe(0);
    } finally { process.argv = before.argv; if (before.agent !== undefined) process.env.GUARDRAILS_AGENT = before.agent; }
    expect(readMisses(readIn(r, '.guardrails/misses.json'))?.misses.map((m) => m.test)).toEqual(['src/lib/b.test.ts']);
    expect(readLearnedEdges(readIn(r, '.guardrails/learned-edges.json'))?.edges.map((e) => e.test)).toEqual(['src/lib/b.test.ts', 'src/old.test.ts']);
  });

  it('CI-02 the readers return an empty file for a missing one, and null for a malformed one', () => {
    expect(readMisses(undefined)).toEqual({ schema: 'guardrails.misses/1', misses: [] });
    expect(readLearnedEdges(null)).toEqual({ schema: 'guardrails.learned-edges/1', edges: [], runAll: [] });
    expect(readMisses('{"schema":"guardrails.misses/1","misses":[{"test":1}]}')).toBeNull();
    expect(readLearnedEdges('not json')).toBeNull();
    expect(readLearnedEdges('{"schema":"guardrails.learned-edges/1","edges":[{"test":"a","from":["x"]}],"runAll":[{"package":"p","runAllUntil":"never"}]}')).toBeNull();
  });
});
