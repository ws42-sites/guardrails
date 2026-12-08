import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli-main.js';
import { checkCi } from '../src/checks/ci.js';
import { readBaseline } from '../src/baseline.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// CI-02: depth and --changed shape only `check` and `report`; no other command may inherit them.

const files = {
  'package.json': '{"name":"app"}\n',
  'AGENTS.md': '# Agents\n\nStart with the entry point.\n',
  'src/core/a.ts': 'export const a = 1;\n',
  'src/core/a.test.ts': "import { a } from './a';\nit('CORE-01 adds', () => { expect(a).toBe(1); });\n",
  'src/lib/b.test.ts': "it('LIB-01 formats', () => { expect('b').toBe('b'); });\n",
  'notes/plan.md': 'a stray planning doc\n',
};

async function cli(cwd: string, env: Record<string, string>, ...args: string[]) {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const k of ['GITHUB_ACTIONS', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME', 'GITHUB_REF', 'GITHUB_REF_TYPE', 'GUARDRAILS_DEPTH']) vi.stubEnv(k, '');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const argv = process.argv;
  process.argv = [argv[0], 'guardrails', ...args, '--cwd', cwd];
  try { return { code: await main(), out }; } finally { process.argv = argv; vi.restoreAllMocks(); vi.unstubAllEnvs(); }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('CI-02 baseline and review never inherit --changed', () => {
  it('CI-02 baseline --changed keeps the entries of every group it would have skipped', async () => {
    const r = repo(files).commit();
    await cli(r.dir, {}, 'baseline', '--no-knip');
    const before = readBaseline(r.dir, '.guardrails/baseline.json').entries.map((e) => e.rule);
    r.commit();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: r.dir });
    r.write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const res = await cli(r.dir, {}, 'baseline', '--changed', '--no-knip');
    const after = readBaseline(r.dir, '.guardrails/baseline.json').entries.map((e) => e.rule);
    expect([before.includes('DOC-1'), res.out.join(' ').includes('0 removed'), after]).toEqual([true, true, before]);
  });
});

describe('CI-02 affected ignores a depth guessed from the CI event unless --changed asks for it', () => {
  it('CI-02 a push to the default branch with no flag still selects against the base', async () => {
    const r = repo(files).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const push = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
    const plain = JSON.parse((await cli(r.dir, push, 'affected', '--json', '--base', 'HEAD')).out.join('\n')) as { decision: string; reason?: string };
    const flagged = JSON.parse((await cli(r.dir, push, 'affected', '--json', '--base', 'HEAD', '--depth', 'release')).out.join('\n')) as { decision: string; reason?: string };
    expect([plain.decision, flagged.decision, flagged.reason]).toEqual(['selected', 'all', 'RELEASE_DEPTH']);
  });

  it('CI-02 check --changed with a base that does not exist fails with a clear message', async () => {
    const r = repo(files).commit();
    await expect(cli(r.dir, {}, 'check', '--changed', '--base', 'origin/nope', '--no-knip')).rejects.toThrow('was not found');
  });
});

describe('CI-01 only whole words count as scoping a PR test run', () => {
  const wf = (cmd: string) => repo({
    'package.json': JSON.stringify({ scripts: { deploy: 'x', predeploy: 'npm run test:full' } }),
    '.github/workflows/ci.yml': `on:\n  pull_request:\njobs:\n  t:\n    steps:\n      - run: ${cmd}\n`,
    '.github/workflows/nightly.yml': 'on:\n  schedule:\n    - cron: "0 7 * * *"\njobs:\n  t:\n    steps:\n      - run: npm run test:full\n',
  }, { ...BASE_CONFIG, ci: { enabled: true } });
  const flagged = (cmd: string) => checkCi(wf(cmd).ctx()).violations.filter((v) => v.rule === 'CI-1').length;

  it('CI-01 "unrelated" and "unaffected" in a command do not count as scoped, the real words still do', () => {
    expect([flagged('npm test unrelated'), flagged('npm test && npm run unaffected'), flagged('npx guardrails affected && npm test'), flagged('npx vitest run related src/a.ts')]).toEqual([1, 1, 0, 0]);
  });
});
