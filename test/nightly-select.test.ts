import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { buildProof, explainLines, verifyProof } from '../src/affected-proof.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

// CI-02: at merge depth the last green nightly vouches for the base. Without a fresh one everything runs,
// tests that failed in the nightly always run, and past misses (learned edges) are read from the base commit.

const NOW = new Date('2026-11-27T07:00:00.000Z');
const DAY = 86_400_000;
const FILES = {
  'package.json': '{"name":"app"}\n',
  'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n",
  'src/lib/b.ts': 'export const b = 2;\n', 'src/lib/b.test.ts': "import { b } from './b';\nvoid b;\n",
};
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

const git = (r: Repo, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: r.dir, encoding: 'utf8' }).trim();

/** A repo with a base commit on main (plus any extra base files), then a branch whose one commit changes src/core/a.ts. */
function pullRequest(extra: Record<string, string> = {}, config: object = BASE_CONFIG): { r: Repo; base: string } {
  const r = repo({ ...FILES, ...extra }, config);
  r.commit('base');
  const base = git(r, 'rev-parse', 'HEAD');
  git(r, 'checkout', '-q', '-b', 'feat');
  r.write({ 'src/core/a.ts': 'export const a = 2;\n' }).commit('change');
  return { r, base };
}

/** A nightly file kept outside the repo, as a CI artifact folder would be. */
function nightly(sha: string, o: { at?: Date; failing?: string[]; green?: boolean } = {}): string {
  const failing = o.failing ?? [];
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-nightly-'));
  dirs.push(dir);
  const file = join(dir, 'nightly.json');
  writeFileSync(file, JSON.stringify({
    schema: 'guardrails.nightly/1', version: 't', sha, recordedAt: (o.at ?? new Date(NOW.getTime() - DAY)).toISOString(),
    green: o.green ?? !failing.length, partial: false,
    files: Object.fromEntries([['src/core/a.test.ts', 'passed'], ['src/lib/b.test.ts', 'passed'], ...failing.map((f) => [f, 'failed'])]), failing,
    counts: { files: 2, cases: 1, passed: 1, failed: failing.length, skipped: 0 }, inputsSha256: 'x',
  }));
  return file;
}
const run = (r: Repo, nightlyFile: string | undefined, now = NOW) => affectedTests(r.dir, r.ctx().config, 'main', { merge: { nightly: nightlyFile, now } });

describe('CI-02 a stale or missing nightly runs everything at merge depth', () => {
  it('CI-02 a fresh green nightly keeps the short selection and the proof records it', async () => {
    const { r, base } = pullRequest();
    const a = await run(r, nightly(base));
    expect(a.all).toBe(false);
    expect(a.tests).toEqual(['src/core/a.test.ts']);
    const proof = buildProof(a);
    expect(proof.merge).toMatchObject({ now: NOW.toISOString(), nightly: { sha: base }, learned: [], missesLast30Days: 0 });
  });

  it('CI-02 a nightly three days old runs everything with NIGHTLY_STALE and a plain reason', async () => {
    const { r, base } = pullRequest();
    const a = await run(r, nightly(base, { at: new Date(NOW.getTime() - 3 * DAY) }));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('the last green nightly is 3 days old');
    expect(a.tests).toHaveLength(2);
  });

  it('CI-02 no nightly given runs everything, and maxAgeDays 0 turns the rule off', async () => {
    const { r } = pullRequest();
    const none = await run(r, undefined);
    expect(none).toMatchObject({ all: true, code: 'NIGHTLY_STALE', reason: 'no nightly status was given' });
    // The base commit's own setting turns the rule off; the same edit made inside a pull request does not (nightly-forgery).
    const off = await run(pullRequest({}, { ...BASE_CONFIG, ci: { nightly: { maxAgeDays: 0 } } }).r, undefined);
    expect(off.all).toBe(false);
    expect(off.tests).toEqual(['src/core/a.test.ts']);
  });

  it('CI-02 a nightly from history outside the base, or an unreadable one, runs everything', async () => {
    const { r } = pullRequest();
    const stranger = await run(r, nightly('a'.repeat(40)));
    expect(stranger).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(stranger.reason).toContain('not in the base history');
    const broken = join(mkdtempSync(join(tmpdir(), 'guardrails-nightly-')), 'n.json');
    dirs.push(join(broken, '..'));
    writeFileSync(broken, '{"schema":"nope"}');
    expect(await run(r, broken)).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect((await run(r, join(r.dir, 'missing.json'))).code).toBe('NIGHTLY_STALE');
  });

  it('CI-02 a nightly inside the checkout that the pull request changed cannot vouch for it', async () => {
    const { r, base } = pullRequest();
    // The change under test wrote its own "green" next to the code.
    r.write({ 'nightly.json': readFileSync(nightly(base), 'utf8') }).commit('forge');
    const a = await run(r, join(r.dir, 'nightly.json'));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('inside the repository');
  });

  it('CI-02 a nightly committed on the base is refused too: only a file outside the checkout can vouch', async () => {
    const r = repo(FILES);
    r.commit('seed');
    const body = readFileSync(nightly(git(r, 'rev-parse', 'HEAD')), 'utf8');
    r.write({ 'ci/nightly.json': body }).commit('base');
    git(r, 'checkout', '-q', '-b', 'feat');
    r.write({ 'src/core/a.ts': 'export const a = 2;\n' }).commit('change');
    const a = await run(r, join(r.dir, 'ci/nightly.json'));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('inside the repository');
  });
});

describe('CI-02 nightly failures and learned edges add tests', () => {
  it('CI-02 a test that failed in the nightly always runs, and --explain says so', async () => {
    const { r, base } = pullRequest();
    const a = await run(r, nightly(base, { failing: ['src/lib/b.test.ts'] }));
    expect(a.all).toBe(false);
    expect(a.tests).toEqual(['src/core/a.test.ts', 'src/lib/b.test.ts']);
    expect(a.edges.find((e) => e.test === 'src/lib/b.test.ts')?.kind).toBe('nightly-failure');
    expect(explainLines(a)).toContain('src/lib/b.test.ts  runs: failed in the last nightly');
  });

  it('CI-02 a learned edge in the base commit selects its test, and emptying it in the pull request does not dodge it', async () => {
    const learned = { schema: 'guardrails.learned-edges/1', edges: [{ test: 'src/lib/b.test.ts', from: ['src/core/a.ts'] }], runAll: [] };
    const { r, base } = pullRequest({ '.guardrails/learned-edges.json': JSON.stringify(learned) });
    const file = nightly(base);
    const a = await run(r, file);
    expect(a.tests).toEqual(['src/core/a.test.ts', 'src/lib/b.test.ts']);
    expect(explainLines(a).join('\n')).toContain('src/lib/b.test.ts  runs: learned from a past miss');
    expect(buildProof(a).merge?.learned).toEqual([{ test: 'src/lib/b.test.ts', from: ['src/core/a.ts'] }]);
    // Emptying the file in the working tree cannot hide the base copy, and the edit itself runs everything.
    r.write({ '.guardrails/learned-edges.json': JSON.stringify({ ...learned, edges: [] }) });
    const dodge = await run(r, file);
    expect(dodge.all).toBe(true);
    expect(dodge.tests).toContain('src/lib/b.test.ts');
  });

  it('CI-02 a package inside a run-everything window runs in full until the window closes', async () => {
    const until = (d: number) => new Date(NOW.getTime() + d * DAY).toISOString();
    const win = (u: string) => JSON.stringify({ schema: 'guardrails.learned-edges/1', edges: [], runAll: [{ package: 'src/core', runAllUntil: u }] });
    const open = pullRequest({ '.guardrails/learned-edges.json': win(until(2)) });
    const a = await run(open.r, nightly(open.base));
    expect(a).toMatchObject({ all: true, code: 'MISS_RATCHET' });
    expect(a.reason).toContain('src/core');
    const shut = pullRequest({ '.guardrails/learned-edges.json': win(until(-1)) });
    expect((await run(shut.r, nightly(shut.base))).all).toBe(false);
  });

  it('CI-02 a malformed misses file in the base commit runs everything instead of being ignored', async () => {
    const { r, base } = pullRequest({ '.guardrails/misses.json': '{"schema":"guardrails.misses/1","misses":"x"}' });
    expect(await run(r, nightly(base))).toMatchObject({ all: true, code: 'MISS_RATCHET' });
  });
});

describe('CI-02 a merge-depth proof reproduces with the time it recorded', () => {
  it('CI-02 verify recomputes with the recorded now, so a nightly that has since aged out still matches', async () => {
    const { r, base } = pullRequest();
    const file = nightly(base);
    const proof = buildProof(await run(r, file));
    const proofFile = join(mkdtempSync(join(tmpdir(), 'guardrails-proof-')), 'p.json');
    dirs.push(join(proofFile, '..'));
    writeFileSync(proofFile, JSON.stringify(proof));
    expect(await verifyProof(r.dir, r.ctx().config, proofFile, { nightly: file })).toEqual([]);
    // Without the nightly the recomputation cannot match, and says why.
    const without = await verifyProof(r.dir, r.ctx().config, proofFile);
    expect(without.join('\n')).toContain('pass --nightly');
  });
});
