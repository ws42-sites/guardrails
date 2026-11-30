import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli-main.js';
import { affectedTests } from '../src/affected.js';
import { resolveDepth } from '../src/depth.js';
import { applyMisses, readLearnedEdges, readMisses, type Miss } from '../src/misses.js';
import { buildNightly, readNightly } from '../src/nightly.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

// CI-02 / CI-01: the nightly and the miss ratchet fail toward running more. A change under test, or a merged one, must not
// be able to forge a green nightly, turn the net off, or hide a failure.

const NOW = new Date('2026-11-27T07:00:00.000Z');
const DAY = 86_400_000;
const LF = String.fromCharCode(10);
const line = (s: string): string => `${s}${LF}`;
const FILES = {
  'package.json': line('{"name":"app"}'),
  'src/core/a.ts': line('export const a = 1;'), 'src/core/a.test.ts': line("import { a } from './a'; void a;"),
  'src/lib/b.ts': line('export const b = 2;'), 'src/lib/b.test.ts': line("import { b } from './b'; void b;"),
  'root.ts': line('export const r = 1;'), 'root.test.ts': line("import { r } from './root'; void r;"),
};
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'guardrails-forgery-')); dirs.push(d); return d; };
afterEach(() => { vi.restoreAllMocks(); while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true }); });
const git = (r: Repo, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: r.dir, encoding: 'utf8' }).trim();

/** Base commit on main, then a branch whose one commit changes src/core/a.ts. */
function pullRequest(extra: Record<string, string> = {}, config: object = BASE_CONFIG): { r: Repo; base: string } {
  const r = repo({ ...FILES, ...extra }, config);
  r.commit('base');
  const base = git(r, 'rev-parse', 'HEAD');
  git(r, 'checkout', '-q', '-b', 'feat');
  r.write({ 'src/core/a.ts': line('export const a = 2;') }).commit('change');
  return { r, base };
}
const record = (sha: string, o: { at?: Date; files?: string[]; failing?: string[]; passed?: number } = {}): string => {
  const files = o.files ?? ['src/core/a.test.ts', 'src/lib/b.test.ts', 'root.test.ts'];
  const failing = o.failing ?? [];
  return JSON.stringify({
    schema: 'guardrails.nightly/1', version: 't', sha, recordedAt: (o.at ?? new Date(NOW.getTime() - DAY)).toISOString(), green: !failing.length, partial: false,
    files: Object.fromEntries(files.map((f) => [f, failing.includes(f) ? 'failed' : 'passed']).concat(failing.filter((f) => !files.includes(f)).map((f) => [f, 'failed']))), failing,
    counts: { files: files.length, cases: files.length, passed: o.passed ?? files.length, failed: failing.length, skipped: 0 }, inputsSha256: 'x',
  });
};
const outside = (body: string): string => { const f = join(scratch(), 'nightly.json'); writeFileSync(f, body); return f; };
const run = (r: Repo, file: string | undefined) => affectedTests(r.dir, r.ctx().config, 'main', { merge: { nightly: file, now: NOW } });

describe('CI-02 a pull request cannot choose a shallower depth than merge', () => {
  it('CI-02 dev from the flag or GUARDRAILS_DEPTH becomes merge on a pull request event, and stays dev elsewhere', () => {
    const pr = { GITHUB_EVENT_NAME: 'pull_request' };
    expect(resolveDepth('dev', pr, 'main')).toEqual({ depth: 'merge', source: 'flag' });
    expect(resolveDepth(undefined, { ...pr, GUARDRAILS_DEPTH: 'dev' }, 'main')).toEqual({ depth: 'merge', source: 'env' });
    expect(resolveDepth(undefined, { GITHUB_EVENT_NAME: 'pull_request_target', GUARDRAILS_DEPTH: 'dev' }, 'main')?.depth).toBe('merge');
    expect(resolveDepth('dev', {}, 'main')).toEqual({ depth: 'dev', source: 'flag' });
  });
});

describe('CI-02 only a nightly outside the checkout can vouch for the base', () => {
  it('CI-02 a nightly that an earlier merged pull request committed to the base is refused, even when this one leaves it alone', async () => {
    const seed = repo(FILES);
    seed.commit('seed');
    const { r } = pullRequest({ 'guardrails.nightly.json': record(git(seed, 'rev-parse', 'HEAD')) });
    const a = await run(r, join(r.dir, 'guardrails.nightly.json'));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('inside the repository');
  });

  it('CI-02 a file called ..nightly.json in the repository root is inside the checkout, not outside it', async () => {
    const { r, base } = pullRequest();
    writeFileSync(join(r.dir, '..nightly.json'), record(base));
    const a = await run(r, join(r.dir, '..nightly.json'));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('inside the repository');
    rmSync(join(r.dir, '..nightly.json'));
    expect((await run(r, outside(record(base)))).all).toBe(false);
  });

  it('CI-01 nightly record needs --out, refuses a path inside the checkout and refuses an agent', async () => {
    const r = repo({ 'ok.json': '{"testResults":[{"name":"x.test.ts","status":"passed","assertionResults":[{"status":"passed"}]}]}' }).commit();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const keep = { argv: process.argv, agent: process.env.GUARDRAILS_AGENT };
    const call = (...a: string[]) => { process.argv = ['node', 'guardrails', '--cwd', r.dir, 'nightly', 'record', '--results', 'ok.json', '--sha', 'a'.repeat(40), ...a]; return main(); };
    try {
      expect(await call()).toBe(2);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('--out <path> is required'));
      expect(await call('--out', 'guardrails.nightly.json')).toBe(2);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('inside the repository'));
      process.env.GUARDRAILS_AGENT = 'claude';
      expect(await call('--out', join(scratch(), 'n.json'))).toBe(1);
      expect(err).toHaveBeenCalledWith(expect.stringContaining('humans only'));
    } finally { process.argv = keep.argv; if (keep.agent === undefined) delete process.env.GUARDRAILS_AGENT; else process.env.GUARDRAILS_AGENT = keep.agent; }
  });

  it('CI-02 the CLI always uses the real clock: no environment variable can make an old nightly look fresh', async () => {
    const { r, base } = pullRequest();
    const file = outside(record(base, { at: new Date('2026-11-20T00:00:00.000Z') }));
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const keep = { argv: process.argv, now: process.env.GUARDRAILS_NOW };
    try {
      process.argv = ['node', 'guardrails', '--cwd', r.dir, 'affected', '--depth', 'merge', '--base', 'main', '--nightly', file, '--json'];
      // Even inside the test runner a clock override is not honoured: product code must not behave differently under test.
      process.env.GUARDRAILS_NOW = '2026-11-21T00:00:00.000Z';
      await main();
    } finally {
      process.argv = keep.argv;
      if (keep.now === undefined) delete process.env.GUARDRAILS_NOW; else process.env.GUARDRAILS_NOW = keep.now;
    }
    expect(out.mock.calls.join(' ')).toContain('NIGHTLY_STALE');
  });
});

describe('CI-02 the settings come from the base commit, not from the pull request', () => {
  // Editing the config file is a global change and already runs everything; this covers a head config that differs in memory.
  it('CI-02 a head config that turns maxAgeDays off, lengthens it or moves the ratchet files runs everything', async () => {
    const { r, base } = pullRequest();
    const file = outside(record(base));
    const cfg = r.ctx().config;
    const withCi = (ci: object) => affectedTests(r.dir, { ...cfg, ci: { ...cfg.ci, ...ci } }, 'main', { merge: { nightly: file, now: NOW } });
    expect((await run(r, file)).all).toBe(false);
    for (const ci of [{ nightly: { maxAgeDays: 0 } }, { nightly: { maxAgeDays: 30 } }, { misses: { ...cfg.ci.misses, file: 'elsewhere.json' } }, { misses: { ...cfg.ci.misses, learnedEdges: 'x/edges.json' } }])
      expect(await withCi(ci)).toMatchObject({ all: true, code: 'MISS_RATCHET' });
    // Tightening is fine.
    expect((await withCi({ nightly: { maxAgeDays: 1 } })).all).toBe(false);
  });
});

describe('CI-02 a nightly must have run the suite, close to the base', () => {
  it('CI-02 a nightly that ran one shard, or only skipped, does not vouch for the suite', async () => {
    const { r, base } = pullRequest();
    expect(await run(r, outside(record(base, { files: ['src/core/a.test.ts'] })))).toMatchObject({ all: true, code: 'NIGHTLY_STALE', reason: expect.stringContaining('1 of 3') });
    const d = scratch();
    writeFileSync(join(d, 's.json'), '{"testResults":[{"name":"x.test.ts","status":"passed","assertionResults":[{"status":"skipped"}]}]}');
    const n = buildNightly({ cwd: d, inputs: ['s.json'], sha: base, now: NOW });
    expect(n).toMatchObject({ green: false, failing: [] });
    expect(readNightly(JSON.stringify({ ...n, green: true }))).toBeNull();
    expect(await run(r, outside(record(base, { passed: 0 })))).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
  });

  it('CI-02 a nightly more than 200 commits before the base is stale however new its timestamp', async () => {
    const r = repo(FILES);
    r.commit('base');
    const old = git(r, 'rev-parse', 'HEAD');
    const stream = Array.from({ length: 201 }, (_, i) => ['commit refs/heads/main', `committer t <t@t> ${1_700_000_000 + i} +0000`, 'data 1', 'x', ...(i === 0 ? [`from ${old}`] : []), ''].join(LF)).join(LF);
    execFileSync('git', ['fast-import', '--quiet'], { cwd: r.dir, input: line(stream) });
    git(r, 'reset', '-q', '--hard', 'main');
    git(r, 'checkout', '-q', '-b', 'feat');
    r.write({ 'src/core/a.ts': line('export const a = 2;') }).commit('change');
    const a = await run(r, outside(record(old)));
    expect(a).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(a.reason).toContain('201 commits before the base');
  });
});

describe('CI-02 a nightly failure that cannot be run runs everything', () => {
  it('CI-02 a failing name that is not a test file here (a Go package, a deleted file) is not dropped, and a docs-only change still runs real failures', async () => {
    const { r, base } = pullRequest();
    const lost = await run(r, outside(record(base, { failing: ['example.com/pkg/api'] })));
    expect(lost).toMatchObject({ all: true, code: 'NIGHTLY_STALE' });
    expect(lost.reason).toContain('example.com/pkg/api');
    git(r, 'reset', '-q', '--hard', base);
    r.write({ 'README.md': line('# docs') }).commit('docs only');
    const docs = await run(r, outside(record(base, { failing: ['src/lib/b.test.ts'] })));
    expect(docs.all).toBe(false);
    expect(docs.tests).toEqual(['src/lib/b.test.ts']);
  });
});

describe('CI-02 root-level tests get a run-everything window', () => {
  const miss = (test: string, h: string): Miss => ({ test, proofHash: h.repeat(64), base: 'main', head: 'a'.repeat(40), reason: 'no edge', changed: ['root.ts'], recordedAt: NOW.toISOString() });
  it('CI-02 two root-level tests that missed add a "." window, and a change to a root file then runs everything', async () => {
    const { r } = pullRequest();
    const next = applyMisses(r.dir, readMisses(null)!, readLearnedEdges(null)!, [miss('root.test.ts', 'a'), miss('other.test.ts', 'b')], 7);
    expect(next.learned.runAll).toEqual([{ package: '.', runAllUntil: new Date(NOW.getTime() + 7 * DAY).toISOString() }]);
    const open = pullRequest({ '.guardrails/learned-edges.json': JSON.stringify(next.learned) });
    open.r.write({ 'root.ts': line('export const r = 2;') }).commit('root change');
    expect(await run(open.r, outside(record(open.base)))).toMatchObject({ all: true, code: 'MISS_RATCHET' });
  });
});
