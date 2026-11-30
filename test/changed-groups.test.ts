import { describe, expect, it } from 'vitest';
import { planChanged } from '../src/changed.js';
import { baselineRules, run } from '../src/runner.js';
import { ratchet, readBaseline, writeBaseline } from '../src/baseline.js';
import { toJson, toMarkdown, toText } from '../src/report.js';
import { repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

// CI-02: check --changed leaves out the groups whose inputs did not change, says which and why, and never narrows
// arch, gaming, scope, the spec matrix or anything else that needs the whole repo.

const sound = "import { a } from './a';\nit('CORE-01 adds', () => { expect(a).toBe(1); });\n";
const base = {
  'package.json': '{"name":"app"}\n',
  'AGENTS.md': '# Agents\n\nStart with the entry point.\n',
  'src/core/a.ts': 'export const a = 1;\n',
  'src/core/a.test.ts': sound,
  'README.md': '# app\n',
};
const gate = (r: ReturnType<typeof repo>) => run({ cwd: r.dir, knip: false, changed: true, base: 'HEAD', env: {} });
const skippedOf = (rep: Awaited<ReturnType<typeof run>>) => (rep.skipped ?? []).map((s) => s.group);

describe('CI-02 a group runs only when something it reads changed', () => {
  it('CI-02 a product change leaves out docs, runbook, ci, setup and flags, and runs the rest', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const rep = await gate(r);
    expect(skippedOf(rep)).toEqual(['docs', 'runbook', 'ci', 'setup', 'flags']);
    expect(rep.ran).toEqual(expect.arrayContaining(['tests', 'lint', 'arch', 'gaming', 'scope', 'suite', 'journeys', 'languages']));
    expect(rep.ran).toEqual(expect.not.arrayContaining(['docs', 'flags']));
  });

  it('CI-02 a doc-only change runs docs and leaves out suite, journeys, languages, setup and lint', async () => {
    const r = repo(base).commit().write({ 'README.md': '# app\n\nmore\n' });
    const rep = await gate(r);
    expect(skippedOf(rep)).toEqual(['ci', 'suite', 'setup', 'flags', 'journeys', 'languages', 'lint']);
    expect(rep.skipped?.find((s) => s.group === 'lint')?.reason).toBe('no test or product file changed and no test was selected');
  });

  it('CI-02 docs also run when a doc names the source file that changed', async () => {
    const r = repo({ ...base, 'AGENTS.md': '# Agents\n\nThe entry point is src/core/a.ts.\n' }).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const rep = await gate(r);
    expect([skippedOf(rep).includes('docs'), rep.ran?.includes('docs')]).toEqual([false, true]);
  });

  it('CI-02 arch, gaming, scope and the whole spec matrix run even when only a doc changed', async () => {
    const r = repo(base).commit().write({ 'README.md': '# app\n\nmore\n' });
    const rep = await gate(r);
    expect(rep.ran).toEqual(expect.arrayContaining(['tests', 'arch', 'gaming', 'scope']));
    expect(skippedOf(rep)).toEqual(expect.not.arrayContaining(['tests', 'arch', 'gaming', 'scope', 'failbase', 'mutation']));
  });

  it('CI-02 an open flag keeps the flags group running even when the flags file did not change', async () => {
    const flags = JSON.stringify({ version: 1, flags: [{ id: 'F1', specId: 'CORE-01', file: 'src/core/a.test.ts', reason: 'the spec and the test disagree', createdAt: '2026-01-01T00:00:00Z' }] });
    const r = repo({ ...base, '.guardrails/flags.json': flags }).commit().write({ 'README.md': '# app\n\nmore\n' });
    const rep = await gate(r);
    expect([skippedOf(rep).includes('flags'), rep.findings.some((f) => f.rule === 'FLAG-1' && f.mode === 'block')]).toEqual([false, true]);
  });
});

describe('CI-02 anything global switches gating off, and a skipped group never makes the baseline look fixed', () => {
  it('CI-02 a changed tsconfig, lockfile or CI file runs every group and says why', async () => {
    const r = repo({ ...base, 'tsconfig.json': '{}\n' }).commit().write({ 'tsconfig.json': '{ "compilerOptions": {} }\n' });
    const rep = await gate(r);
    expect([rep.skipped, rep.depth?.gated, rep.depth?.note]).toEqual([[], false, 'tsconfig.json changed and can affect everything, so every group runs']);
    expect(rep.ran).toEqual(expect.arrayContaining(['docs', 'runbook', 'ci', 'suite', 'setup', 'flags', 'journeys', 'languages']));
  });

  it('CI-02 a baselined finding in a skipped group is not reported as fixed', async () => {
    const r = repo({ ...base, 'notes/plan.md': 'x\n' }).commit();
    const first = await run({ cwd: r.dir, knip: false });
    writeBaseline(r.dir, '.guardrails/baseline.json', ratchet(readBaseline(r.dir, '.guardrails/baseline.json'), first.findings, true, baselineRules({})).baseline);
    r.commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const full = await run({ cwd: r.dir, knip: false });
    const rep = await gate(r);
    const known = (x: Awaited<ReturnType<typeof run>>) => x.findings.filter((f) => f.known).map((f) => f.rule);
    expect([known(full).includes('DOC-1'), skippedOf(rep).includes('docs'), known(rep).includes('DOC-1'), rep.staleBaseline]).toEqual([true, true, false, 0]);
  });

  it('CI-02 an unchanged unreadable-language file is not a reason to run the languages group, a new one is', async () => {
    const r = repo({ ...base, 'tools/x.py': 'print(1)\n' }).commit().write({ 'README.md': '# app\n\nmore\n' });
    const quiet = await planChanged(r.dir, r.ctx().config, 'HEAD');
    r.write({ 'tools/y.py': 'print(2)\n' });
    const loud = await planChanged(r.dir, r.ctx().config, 'HEAD');
    expect([quiet.skipped.map((s) => s.group).includes('languages'), loud.skipped.map((s) => s.group).includes('languages')]).toEqual([true, false]);
  });
});

describe('CI-02 lint covers the changed files and the selected tests, or everything when a lint config changed', () => {
  const bad = { 'src/core/bad.test.ts': `${snippet('only-a')}` };

  it('CI-02 an untouched test with a focused case is not linted, a touched one is', async () => {
    const r = repo({ ...base, ...bad }).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const full = await run({ cwd: r.dir, knip: false, only: ['lint'] });
    const narrow = await gate(r);
    const touched = await gate(r.write({ 'src/core/bad.test.ts': `${snippet('only-a')}// touched\n` }));
    const lintHits = (rep: Awaited<ReturnType<typeof run>>) => rep.findings.filter((f) => f.rule === 'TEST-5' && f.file === 'src/core/bad.test.ts').length;
    expect([lintHits(full) > 0, lintHits(narrow), lintHits(touched) > 0]).toEqual([true, 0, true]);
  });

  it('CI-02 a changed ESLint ignore file lints every test again', async () => {
    const r = repo({ ...base, ...bad }).commit().write({ '.eslintignore': 'dist\n' });
    const plan = await planChanged(r.dir, r.ctx().config, 'HEAD');
    const rep = await gate(r);
    expect([plan.lintFiles, rep.findings.filter((f) => f.rule === 'TEST-5' && f.file === 'src/core/bad.test.ts').length > 0]).toEqual([null, true]);
  });
});

describe('CI-02 the report shows what was skipped and why', () => {
  it('CI-02 text, markdown and JSON all list the skipped groups with their reasons', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const rep = await gate(r);
    const text = toText(rep);
    expect(text).toContain('Skipped (inputs unchanged): docs, runbook, ci, setup, flags \u00b7 Ran: ');
    expect(text).toContain('    docs: no doc, agent file or file a doc mentions changed');
    expect(toMarkdown(rep)).toContain('Skipped (inputs unchanged): docs (no doc, agent file or file a doc mentions changed); runbook');
    expect((JSON.parse(toJson(rep)) as { skipped: { group: string }[] }).skipped.map((s) => s.group)).toEqual(['docs', 'runbook', 'ci', 'setup', 'flags']);
  });
});
