import { describe, expect, it } from 'vitest';
import { resolveDepth } from '../src/depth.js';
import { affectedTests, releaseSelection } from '../src/affected.js';
import { buildProof, verifyProof } from '../src/affected-proof.js';
import { planChanged } from '../src/changed.js';
import { run } from '../src/runner.js';
import { repo } from './helpers/repo.js';

// CI-02: --depth dev|merge|release. The flag wins, then GUARDRAILS_DEPTH, then the CI event; a typo is an error.

const PKG = { 'package.json': '{"name":"app"}\n' };
const suite = { ...PKG, 'src/lib/a.ts': 'export const a = 1;\n', 'src/lib/a.test.ts': "import { a } from './a';\nvoid a;\n", 'src/lib/b.test.ts': 'export const b = 1;\n' };

describe('CI-02 the depth is read from the flag, then the environment, then the CI event', () => {
  it.each([
    ['the flag beats the environment and the event', 'release', { GUARDRAILS_DEPTH: 'dev', GITHUB_EVENT_NAME: 'pull_request' }, { depth: 'release', source: 'flag' }],
    ['GUARDRAILS_DEPTH beats the event', undefined, { GUARDRAILS_DEPTH: 'dev', GITHUB_EVENT_NAME: 'schedule' }, { depth: 'dev', source: 'env' }],
    ['a pull request is a merge gate', undefined, { GITHUB_EVENT_NAME: 'pull_request' }, { depth: 'merge', source: 'ci' }],
    ['pull_request_target is a merge gate', undefined, { GITHUB_EVENT_NAME: 'pull_request_target' }, { depth: 'merge', source: 'ci' }],
    ['a schedule is a release run', undefined, { GITHUB_EVENT_NAME: 'schedule' }, { depth: 'release', source: 'ci' }],
    ['a manual dispatch is a release run', undefined, { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { depth: 'release', source: 'ci' }],
    ['a push to a tag is a release run', undefined, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.2.0' }, { depth: 'release', source: 'ci' }],
    ['a push to the default branch is a release run', undefined, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }, { depth: 'release', source: 'ci' }],
    ['a push to any other branch has no depth', undefined, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feat/x' }, null],
    ['no flag, no environment, no CI has no depth', undefined, {}, null],
  ])('CI-02 %s', (_name, flag, env, expected) => {
    expect(resolveDepth(flag, env, 'main')).toEqual(expected);
  });

  it('CI-02 the default branch is the configured one, and a bad depth is an error naming where it came from', () => {
    expect(resolveDepth(undefined, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/trunk' }, 'trunk')).toEqual({ depth: 'release', source: 'ci' });
    expect(resolveDepth(undefined, { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }, 'trunk')).toBeNull();
    expect(() => resolveDepth('relase', {}, 'main')).toThrow('--depth "relase" is not a depth. Use one of: dev, merge, release.');
    expect(() => resolveDepth(undefined, { GUARDRAILS_DEPTH: 'fast' }, 'main')).toThrow('GUARDRAILS_DEPTH "fast" is not a depth');
  });
});

describe('CI-02 release depth runs everything and ignores the base', () => {
  it('CI-02 affected at release depth selects every test with RELEASE_DEPTH, whatever changed', async () => {
    const r = repo(suite).commit().write({ 'src/lib/a.ts': 'export const a = 2;\n' });
    const narrow = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    const full = releaseSelection(r.dir, r.ctx().config);
    expect([narrow.all, narrow.tests]).toEqual([false, ['src/lib/a.test.ts']]);
    expect([full.all, full.code, [...full.tests].sort(), full.changed]).toEqual([true, 'RELEASE_DEPTH', ['src/lib/a.test.ts', 'src/lib/b.test.ts'], []]);
  });

  it('CI-02 a release selection proof reproduces and carries no base to measure from', async () => {
    const r = repo(suite).commit();
    const proof = buildProof(releaseSelection(r.dir, r.ctx().config));
    r.write({ 'sel.json': JSON.stringify(proof) });
    expect([proof.decision, proof.reason, proof.base, proof.mergeBase]).toEqual(['all', 'RELEASE_DEPTH', '(release)', null]);
    expect(await verifyProof(r.dir, r.ctx().config, 'sel.json')).toEqual([]);
  });

  it('CI-02 check at release depth ignores --changed for gating, keeps the base for diff rules, and says everything runs', async () => {
    const r = repo(suite).commit().write({ 'README.md': '# changed\n' });
    const rep = await run({ cwd: r.dir, knip: false, env: {}, depth: 'release', changed: true, base: 'HEAD' });
    expect([rep.base, rep.depth, rep.skipped]).toEqual(['HEAD', { depth: 'release', label: 'release depth: everything runs', gated: false, base: 'HEAD' }, undefined]);
  });
});

describe('CI-02 dev and merge depth', () => {
  it('CI-02 dev depth compares the working tree with HEAD, labels the run as partial and lists what it skipped', async () => {
    const r = repo(suite).commit().write({ 'src/lib/a.ts': 'export const a = 2;\n', 'src/lib/new.ts': 'export const n = 1;\n' });
    const rep = await run({ cwd: r.dir, knip: false, env: {}, depth: 'dev', base: 'origin/ignored' });
    expect([rep.base, rep.depth?.label, rep.depth?.gated, rep.skipped?.map((s) => s.group)]).toEqual(['HEAD', 'dev depth: partial check', true, ['docs', 'runbook', 'ci', 'setup', 'flags']]);
  });

  it('CI-02 merge depth with --changed uses --base, and every skipped group carries a reason', async () => {
    const r = repo(suite).commit().write({ 'src/lib/a.ts': 'export const a = 2;\n' });
    const rep = await run({ cwd: r.dir, knip: false, env: {}, depth: 'merge', changed: true, base: 'HEAD' });
    expect([rep.base, rep.depth?.depth, rep.depth?.gated, rep.skipped?.every((s) => s.reason.length > 10)]).toEqual(['HEAD', 'merge', true, true]);
  });

  it('CI-02 with no depth and no --changed the report is exactly what it was before', async () => {
    const r = repo(suite).commit().write({ 'src/lib/a.ts': 'export const a = 2;\n' });
    const plain = await run({ cwd: r.dir, knip: false });
    const merge = await run({ cwd: r.dir, knip: false, env: {}, depth: 'merge', base: 'HEAD' });
    expect([Object.keys(plain).sort(), 'depth' in merge, 'skipped' in merge, merge.base]).toEqual([['base', 'counts', 'findings', 'metrics', 'ok', 'staleBaseline'], false, false, 'HEAD']);
  });
});

describe('CI-02 gating falls back to running everything when it cannot be trusted', () => {
  it('CI-02 an unknown base turns gating off with a note instead of skipping on a guess', async () => {
    const r = repo(suite).commit().write({ 'README.md': '# changed\n' });
    const given = await planChanged(r.dir, r.ctx().config, 'no-such-branch');
    const dflt = await run({ cwd: r.dir, knip: false, env: {}, changed: true });
    expect([given.active, given.skipped, given.note]).toEqual([false, [], 'no merge base with no-such-branch (missing ref or shallow clone), so every group runs']);
    expect([dflt.skipped, dflt.depth?.gated, dflt.depth?.note]).toEqual([[], false, 'the base origin/main was not found (pass --base), so every group runs']);
  });
});
