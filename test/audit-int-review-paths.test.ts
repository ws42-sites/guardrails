import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { EOL, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changedFiles } from '../src/affected.js';
import { generateTests } from '../src/cuj-generate.js';
import { detect } from '../src/detect.js';
import { appendFailures } from '../src/feedback.js';
import { evaluateCached } from '../src/evaluate.js';
import { parseConfig, loadConfig } from '../src/config.js';
import { runHoldout } from '../src/holdout.js';
import { record } from '../src/provenance.js';
import { readBridgedAt } from '../src/ropeline.js';
import { buildInput, review } from '../src/review/index.js';
import { writeSuiteBaseline, type SuiteBaseline } from '../src/test-suite.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const REVIEW = { enabled: true, onlyWhenRisky: false, stub: { failOn: ['WEAKEN'] } };
const WEAKEN = 'export const a = 1; // WEAKEN\n';
const FAKE = join(process.cwd(), 'test/helpers/fake-ropeline.mjs');
afterEach(() => vi.unstubAllEnvs());

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
/** A base commit on main, then a PR branch the caller edits and commits. */
function pr(files: Record<string, string>, config: object = { ...BASE_CONFIG, review: REVIEW }) {
  const r = repo({ 'src/auth/login.ts': 'export const a = 1;\n', ...files }, config);
  r.commit('base');
  sh(r.dir, 'branch', '-M', 'main');
  sh(r.dir, 'checkout', '-q', '-b', 'pr');
  return { r, commit: () => { sh(r.dir, 'add', '-A'); sh(r.dir, 'commit', '-q', '-m', 'pr'); } };
}
/** A folder inside the repo that really points outside it, and the outside folder. */
function escape(dir: string) {
  const outside = mkdtempSync(join(tmpdir(), 'guardrails-outside-'));
  symlinkSync(outside, join(dir, 'link'), 'junction');
  return outside;
}

describe('REVIEW-02 the reviewer sees the diff even when the PR hides it from git', () => {
  it('REVIEW-02 shows hunks for a file marked -diff in .gitattributes, so the stub reviewer still fails the change', async () => {
    const { r, commit } = pr({});
    r.write({ '.gitattributes': 'src/** -diff\n', 'src/auth/login.ts': WEAKEN });
    commit();
    const input = buildInput(r.dir, loadConfig(r.dir), { base: 'main' });
    expect(input.diff.text).toContain('+export const a = 1; // WEAKEN');
    expect(input.diff.text).not.toContain('Binary files');
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect([out.verdict, out.findings[0]?.file]).toEqual(['fail', 'src/auth/login.ts']);
  });

  it('REVIEW-02 refuses a base ref that git would read as an option, and writes nothing', async () => {
    const { r, commit } = pr({});
    r.write({ 'victim.txt': 'victim', 'src/auth/login.ts': WEAKEN });
    commit();
    expect(() => buildInput(r.dir, loadConfig(r.dir), { base: '--output=victim.txt' })).toThrow(/invalid base ref/);
    const out = await review(r.dir, loadConfig(r.dir), { base: '--output=victim.txt' });
    expect(out.verdict === 'fail' && out.findings[0]?.message).toMatch(/invalid base ref/);
    expect(readFileSync(join(r.dir, 'victim.txt'), 'utf8')).toBe('victim');
  });
});

describe('REVIEW-01 the base branch config decides the reviewer, and an unreadable one is not skipped', () => {
  it('REVIEW-01 blocks when the base config is not valid instead of trusting the PR settings', async () => {
    const { r, commit } = pr({ 'guardrails.config.json': '{ not json' });
    r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, review: { ...REVIEW, stub: { failOn: [] } } }), 'src/auth/login.ts': WEAKEN });
    commit();
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect(out.verdict).toBe('fail');
    expect(out.verdict === 'fail' && out.findings[0]?.message).toMatch(/base branch config could not be read/);
  });

  it('REVIEW-01 reads reviewer settings from guardrails.md on the base branch, as loadConfig does', async () => {
    const md = '```guardrails\n{"review":{"enabled":true,"onlyWhenRisky":false,"stub":{"failOn":["WEAKEN"]}}}\n```\n';
    const { r, commit } = pr({ 'guardrails.md': md }, BASE_CONFIG);
    r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, review: { ...REVIEW, stub: { failOn: [] } } }), 'src/auth/login.ts': WEAKEN });
    commit();
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect([out.verdict, out.findings[0]?.file]).toEqual(['fail', 'src/auth/login.ts']);
  });
});

describe('CI-02 tracked files in generated-looking folders still count', () => {
  it('CI-02 selects a changed test that is tracked under build/ and bridges it from the base branch', () => {
    const r = repo({ 'build/gen.test.ts': 'it("x", () => {});\n', 'build/test_gen.py': 'def test_generated():\n    assert True\n' }).commit();
    r.write({ 'build/gen.test.ts': 'it("y", () => {});\n', 'build/ignored/new.test.ts': 'x\n', 'node_modules/p/a.ts': 'x\n' });
    expect(changedFiles(r.dir, 'main')).toEqual(['build/gen.test.ts']);
    vi.stubEnv('ROPELINE_BINARY', FAKE);
    const base = readBridgedAt(r.dir, r.ctx().config, 'HEAD');
    expect(base && !('error' in base) && Object.keys(base.byFile)).toEqual(['build/test_gen.py']);
  });

  it('CI-02 still detects Python from a tracked file under build/', () => {
    const r = repo({ 'build/app.py': 'x = 1\n' }).commit();
    expect(detect(r.dir).stacks).toContain('python');
  });
});

describe('HOLD-01 holdout test names are quoted, never parsed by the shell', () => {
  it('HOLD-01 passes a hostile file name to the test command as one argument and runs nothing extra', () => {
    const tools = mkdtempSync(join(tmpdir(), 'guardrails-hold-'));
    const log = join(tools, 'args.log');
    // A stand-in test runner: it records its arguments and reports one passing test per file it was given.
    writeFileSync(join(tools, 'fake-run.mjs'), [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      'appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + String.fromCharCode(10));',
      "const out = args.find((a) => a.startsWith('--outputFile=')).slice(13);",
      "const files = args.filter((a) => !a.startsWith('--'));",
      "writeFileSync(out, JSON.stringify({ testResults: [{ assertionResults: files.map((f) => ({ title: f, status: 'passed' })) }] }));",
    ].join(EOL));
    vi.stubEnv('FAKE_LOG', log);
    const r = repo({}, { ...BASE_CONFIG, tests: { command: `node ${JSON.stringify(join(tools, 'fake-run.mjs'))}` }, holdout: { specs: ['CORE-01'] } });
    const hidden = mkdtempSync(join(tmpdir(), 'guardrails-hidden-'));
    const names = ['core/$(touch pwned).test.ts', 'core/a;touch pwned2.test.ts', "core/it's `touch pwned3`.test.ts"];
    execFileSync(process.execPath, ['-e', 'const fs = require("fs"); fs.mkdirSync("core"); for (const n of process.argv.slice(1)) fs.writeFileSync(n, "x");', ...names], { cwd: hidden });
    expect(runHoldout(r.dir, r.ctx().config, hidden)).toEqual({ violations: [], ran: 3 });
    const sent = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean).flatMap((l) => JSON.parse(l) as string[]);
    for (const n of names) expect(sent).toContain(`test/holdout/${n}`);
    expect(readdirSync(r.dir).filter((f) => f.startsWith('pwned'))).toEqual([]);
  });
});

describe('A symlinked folder cannot redirect a configured file outside the repository', () => {
  it('PROV-01 refuses a provenance.out that goes through a link', () => {
    const r = repo({});
    const outside = escape(r.dir);
    writeFileSync(join(r.dir, 'report.json'), JSON.stringify({ ok: true, findings: [] }));
    const provenance = parseConfig({ ...BASE_CONFIG, provenance: { enabled: true, out: 'link/p.json' } }).provenance;
    expect(() => record({ cwd: r.dir, report: 'report.json', provenance, git: () => 'a'.repeat(40), clock: () => new Date(0) })).toThrow(/outside the repository/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('FEED-01 refuses a feedback.logFile that goes through a link', () => {
    const r = repo({});
    const outside = escape(r.dir);
    const cfg = parseConfig({ ...BASE_CONFIG, feedback: { enabled: true, logFile: 'link/f.jsonl' } });
    const report = { findings: [{ rule: 'TEST-1', file: 'a.ts', mode: 'block', message: 'm' }] } as never;
    expect(() => appendFailures(r.dir, cfg, report, 'agent')).toThrow(/outside the repository/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('EVAL-01 refuses an evaluation.ledgerFile that goes through a link', () => {
    const r = repo({});
    const outside = escape(r.dir);
    writeFileSync(join(outside, 'ledger.jsonl'), 'secret\n');
    const cfg = parseConfig({ ...BASE_CONFIG, evaluation: { enabled: true, ledgerFile: 'link/ledger.jsonl' } });
    const cache = join(r.dir, 'cache');
    expect(() => evaluateCached(r.dir, [], cfg, { now: new Date(0), cache })).toThrow(/outside the repository/);
    expect(existsSync(cache)).toBe(false);
  });

  it('CUJ-06 refuses a journeys.dataFile and an output folder that go through a link', () => {
    const r = repo({}, { ...BASE_CONFIG, journeys: { dataFile: 'link/data.json' } });
    const outside = escape(r.dir);
    expect(() => generateTests(r.dir, r.ctx().config)).toThrow(/outside the repository/);
    expect(() => generateTests(r.dir, parseConfig(BASE_CONFIG), 'link/cuj')).toThrow(/outside the repository/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('SUITE-02 refuses a test-suite baseline file that goes through a link', () => {
    const r = repo({});
    const outside = escape(r.dir);
    const baseline = { version: 1, maxLines: 250, totals: { files: 0, lines: 0, tests: 0 }, byKind: {}, counts: {}, oversize: {} } as unknown as SuiteBaseline;
    expect(() => writeSuiteBaseline(r.dir, 'link/b.json', baseline)).toThrow(/outside the repository/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
