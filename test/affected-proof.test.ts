import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli-main.js';
import { affectedTests } from '../src/affected.js';
import { buildProof, explainLines, verifyProof } from '../src/affected-proof.js';
import { repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// The proof records the inputs and the choice, so it can be recomputed and checked.

const FILES = {
  'package.json': '{"name":"app"}\n',
  'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n",
  'src/lib/b.ts': 'export const b = 2;\n', 'src/lib/b.test.ts': "import { b } from './b';\nvoid b;\n",
  'src/lib/note.test.ts': "run('data.rs');\n", 'crates/data.rs': 'fn d() {}\n',
};
const changedRepo = () => repo(FILES).commit().write({ 'src/core/a.ts': 'export const a = 2;\n', 'crates/data.rs': 'fn d() { 1; }\n' });
const scratch: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'guardrails-proof-')); scratch.push(d); return d; };
afterEach(() => { vi.restoreAllMocks(); while (scratch.length) rmSync(scratch.pop() as string, { recursive: true, force: true }); });

describe('CI-02 the selection proof records inputs, choice and edges', () => {
  it('CI-02 guardrails.selection/1 holds the SHAs, per-file classes, per-test edges, counts and a stable hash', async () => {
    const r = changedRepo();
    const a = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    const proof = buildProof(a);
    expect(proof).toMatchObject({
      schema: 'guardrails.selection/1', base: 'HEAD', decision: 'selected', reason: null,
      files: [{ path: 'crates/data.rs', class: 'source', deleted: false }, { path: 'src/core/a.ts', class: 'source', deleted: false }],
      tests: [{ path: 'src/core/a.test.ts', edge: { kind: 'import', path: 'src/core/a.ts' } }, { path: 'src/lib/note.test.ts', edge: { kind: 'mention', path: 'crates/data.rs' } }],
      counts: { changed: 2, tests: 2, e2e: 0, suiteTests: 3, suiteE2e: 0 },
    });
    expect([proof.head, proof.mergeBase]).toEqual([a.inputs.head, a.inputs.head]);
    expect(proof.head).toMatch(/^[0-9a-f]{40}$/);
    expect(proof.configSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(buildProof(await affectedTests(r.dir, r.ctx().config, 'HEAD')).hash).toBe(proof.hash);
    r.write({ 'src/lib/b.ts': 'export const b = 3;\n' });
    expect(buildProof(await affectedTests(r.dir, r.ctx().config, 'HEAD')).hash).not.toBe(proof.hash);
  });

  it('CI-02 an all decision records its reason code and the whole suite', async () => {
    const r = repo(FILES).commit().write({ 'package.json': '{"name":"other"}\n' });
    const proof = buildProof(await affectedTests(r.dir, r.ctx().config, 'HEAD'));
    expect([proof.decision, proof.reason, proof.reasonText, proof.tests.length, proof.tests[0].edge]).toEqual(['all', 'GLOBAL_FILE', 'package.json changed', 3, null]);
  });
});

describe('CI-02 --explain says in plain words why each test runs', () => {
  it('CI-02 one line per selected test, with the edge and the changed file', async () => {
    const r = changedRepo();
    const lines = explainLines(await affectedTests(r.dir, r.ctx().config, 'HEAD'));
    expect(lines).toEqual(['src/core/a.test.ts  runs: imports src/core/a.ts (changed)', 'src/lib/note.test.ts  runs: mentions crates/data.rs (changed)']);
  });

  it('CI-02 an all decision explains the reason in plain words, and a changed test says so', async () => {
    const r = repo(FILES).commit().write({ 'package.json': '{"name":"other"}\n' });
    const [line] = explainLines(await affectedTests(r.dir, r.ctx().config, 'HEAD'));
    expect(line).toBe('all tests run: a file that affects every test changed (a lockfile, package.json or a test config) (GLOBAL_FILE: package.json changed)');
    const t = repo(FILES).commit().write({ 'src/lib/b.test.ts': "import { b } from './b';\nvoid [b, 1];\n" });
    expect(explainLines(await affectedTests(t.dir, t.ctx().config, 'HEAD'))).toEqual(['src/lib/b.test.ts  runs: changed itself']);
  });
});

describe('CI-02 --verify recomputes a proof and reports every difference', () => {
  const saved = async (r: ReturnType<typeof repo>) => {
    const file = join(tmp(), 'proof.json');
    writeFileSync(file, JSON.stringify(buildProof(await affectedTests(r.dir, r.ctx().config, 'HEAD'))));
    return file;
  };

  it('CI-02 an untouched proof reproduces', async () => {
    const r = changedRepo();
    expect(await verifyProof(r.dir, r.ctx().config, await saved(r))).toEqual([]);
  });

  it('CI-02 a different change set, a new commit and a tampered proof are each reported', async () => {
    const r = changedRepo();
    const file = await saved(r);
    r.write({ 'src/lib/b.ts': 'export const b = 3;\n' });
    const changed = await verifyProof(r.dir, r.ctx().config, file);
    expect(changed).toEqual(expect.arrayContaining(['files: src/lib/b.ts is now included', 'tests: src/lib/b.test.ts is now included']));
    r.commit();
    expect((await verifyProof(r.dir, r.ctx().config, file)).some((d) => d.startsWith('head: recorded'))).toBe(true);
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { decision: string };
    doc.decision = 'all';
    writeFileSync(file, JSON.stringify(doc));
    expect((await verifyProof(r.dir, r.ctx().config, file))[0]).toBe('hash: the recorded hash does not match the proof content');
  });

  it('CI-02 a file that is not a selection proof fails', async () => {
    const r = changedRepo();
    const file = join(tmp(), 'x.json');
    writeFileSync(file, '{"schema":"other"}');
    expect(await verifyProof(r.dir, r.ctx().config, file)).toEqual([`${file}: schema is not guardrails.selection/1`]);
  });
});

describe('CI-02 the affected command prints a list, JSON, an explanation, or checks a proof', () => {
  const cli = async (cwd: string, ...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    const argv = process.argv;
    process.argv = [argv[0], 'guardrails', 'affected', '--cwd', cwd, '--base', 'HEAD', ...args];
    try { return { code: await main(), out, err }; } finally { process.argv = argv; vi.restoreAllMocks(); }
  };

  it('CI-02 the default output stays one file per line', async () => {
    const r = changedRepo();
    expect(await cli(r.dir)).toMatchObject({ code: 0, out: ['src/core/a.test.ts', 'src/lib/note.test.ts'] });
  });

  it('CI-02 --json prints the proof, --explain prints the lines, --proof saves it and --verify checks it', async () => {
    const r = changedRepo();
    const json = await cli(r.dir, '--json');
    expect(JSON.parse(json.out.join('\n')).schema).toBe('guardrails.selection/1');
    expect((await cli(r.dir, '--explain')).out).toEqual(['src/core/a.test.ts  runs: imports src/core/a.ts (changed)', 'src/lib/note.test.ts  runs: mentions crates/data.rs (changed)']);
    const saved = await cli(r.dir, '--proof', 'selection-proof.json');
    expect(JSON.parse(readFileSync(join(r.dir, 'selection-proof.json'), 'utf8')).hash).toBe(JSON.parse(json.out.join('\n')).hash);
    const ver = await cli(r.dir, '--verify', 'selection-proof.json');
    expect([saved.code, ver.code, ver.err]).toEqual([0, 0, []]);
    r.write({ 'src/lib/b.ts': 'export const b = 3;\n' });
    const bad = await cli(r.dir, '--verify', 'selection-proof.json');
    expect([bad.code, bad.err.join('\n')]).toEqual([1, expect.stringContaining('src/lib/b.ts is now included')]);
  });
});
