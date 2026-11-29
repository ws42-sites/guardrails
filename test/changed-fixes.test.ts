import { describe, expect, it } from 'vitest';
import { planChanged } from '../src/changed.js';
import { run } from '../src/runner.js';
import { toJson, toMarkdown, toText } from '../src/report.js';
import { repo } from './helpers/repo.js';

// CI-02: review fixes for --depth and --changed. Each case below is a way a gated run could report less than a full one.

const sound = "import { a } from './a';\nit('CORE-01 adds', () => { expect(a).toBe(1); });\n";
const base = {
  'package.json': '{"name":"app"}\n',
  'AGENTS.md': '# Agents\n\nStart with the entry point.\n',
  'src/core/a.ts': 'export const a = 1;\n',
  'src/core/a.test.ts': sound,
  'README.md': '# app\n',
};
const opts = (r: ReturnType<typeof repo>) => ({ cwd: r.dir, knip: false, base: 'HEAD', env: {} as NodeJS.ProcessEnv });
const groups = (rep: Awaited<ReturnType<typeof run>>) => (rep.skipped ?? []).map((s) => s.group);

describe('CI-02 release depth adds groups and never drops a rule that reads the diff', () => {
  it('CI-02 a deleted base test is still reported at release depth when a base is given', async () => {
    const r = repo(base).commit().remove('src/core/a.test.ts');
    const full = await run(opts(r));
    const release = await run({ ...opts(r), depth: 'release', changed: true });
    const hits = (rep: typeof full) => rep.findings.filter((f) => f.rule === 'TEST-7' && f.mode === 'block').length;
    expect([hits(full) > 0, hits(release), release.depth?.gated, release.skipped]).toEqual([true, hits(full), false, undefined]);
  });
});

describe('CI-02 a group runs when a file it reads changed, even with an ordinary name', () => {
  const boot = "import { beforeEach, expect } from 'vitest';\nbeforeEach(() => { expect.hasAssertions(); });\n";
  const withBoot = { ...base, 'vitest.config.ts': "export default { test: { setupFiles: ['./tools/boot.ts'] } };\n", 'tools/boot.ts': boot };

  it('CI-02 emptying a setup file that is not named "setup" still raises TEST-9 under --changed', async () => {
    const r = repo(withBoot).commit().write({ 'tools/boot.ts': 'export {};\n' });
    const full = await run(opts(r));
    const gated = await run({ ...opts(r), changed: true });
    const t9 = (rep: typeof full) => rep.findings.filter((f) => f.rule === 'TEST-9' && f.mode === 'block').length;
    expect([t9(full) > 0, t9(gated) > 0, groups(gated).includes('setup')]).toEqual([true, true, false]);
  });

  it('CI-02 a change to the journey data file runs the journeys group, because generated specs are built from it', async () => {
    const data = (email: string) => JSON.stringify({ email });
    const r = repo({ ...base, '.guardrails/client-data.json': data('a@x.com') }).commit().write({ '.guardrails/client-data.json': data('b@x.com') });
    const plan = await planChanged(r.dir, r.ctx().config, 'HEAD');
    expect([plan.active, plan.skipped.map((s) => s.group).includes('journeys')]).toEqual([true, false]);
    const cuj = repo({ ...base, 'e2e/cuj/_runtime.ts': 'export const a = 1;\n' }).commit().write({ 'e2e/cuj/_runtime.ts': 'export const a = 2;\n' });
    expect((await planChanged(cuj.dir, cuj.ctx().config, 'HEAD')).skipped.map((s) => s.group)).not.toContain('journeys');
  });
});

describe('CI-02 a base that hides committed work cannot be used to dodge the gate', () => {
  it('CI-02 on a pull request, a base at HEAD turns gating off and every group runs', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const pr = await planChanged(r.dir, r.ctx().config, 'HEAD', { GITHUB_EVENT_NAME: 'pull_request' });
    expect([pr.active, pr.skipped, pr.note]).toEqual([false, [], 'the base HEAD is HEAD or ahead of it, so committed changes would not show; every group runs']);
  });

  it('CI-02 off a pull request a base at HEAD still gates, with a warning and both SHAs in the report', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const rep = await run({ ...opts(r), changed: true });
    expect([rep.depth?.gated, rep.depth?.warn, rep.depth?.mergeBase?.length]).toEqual([true, 'the base HEAD is HEAD or ahead of it, so only uncommitted changes count', 40]);
    expect(toText(rep)).toContain('warning: the base HEAD is HEAD or ahead of it');
  });

  it('CI-02 dev depth in CI runs every group and says why, instead of reading a clean checkout as no change', async () => {
    const r = repo(base).commit();
    const rep = await run({ cwd: r.dir, knip: false, depth: 'dev', env: { GITHUB_ACTIONS: 'true' } });
    expect([rep.depth?.gated, rep.skipped, rep.depth?.note]).toEqual([false, [], 'dev depth is for a local working tree; in CI every group runs (use merge depth to gate a pull request)']);
  });

  it('CI-02 a base that does not exist is a clear error naming it, not a raw git failure', async () => {
    const r = repo(base).commit();
    await expect(run({ ...opts(r), base: 'origin/nope', changed: true })).rejects.toThrow('the base "origin/nope" was not found, so --changed cannot tell what changed');
  });
});

describe('CI-02 a partial run says it is partial', () => {
  it('CI-02 a gated pass is labelled partial in text, markdown and JSON, and a full pass is not', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const rep = await run({ ...opts(r), changed: true });
    const full = await run(opts(r));
    expect(rep.ok).toBe(true);
    expect(toText(rep)).toContain('PASS (partial: 5 groups left out, lint limited to changed files and selected tests; not a full check): 0 blocking');
    expect(toMarkdown(rep)).toContain('### Guardrails: ✅ pass (partial)');
    expect([(JSON.parse(toJson(rep)) as { partial?: boolean }).partial, full.partial, toText(full)]).toEqual([true, undefined, expect.not.stringContaining('partial')]);
  });
});
