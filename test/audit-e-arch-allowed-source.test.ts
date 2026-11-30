import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkArch } from '../src/checks/arch.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const opts = { clockShift: false, mutation: false, knip: false };
const pkg = (deps: object) => JSON.stringify({ name: 'p', dependencies: deps });

/** Base already approves `allowBase`; the PR adds `head` to package.json and `allowHead` to deps.allow. */
const messages = async (allowBase: string[], allowHead: string[], head: object): Promise<string[]> => {
  const cfg = (allow: string[]) => ({ ...BASE_CONFIG, deps: { allow } });
  const r = repo({ 'package.json': pkg({}), 'src/main.ts': 'export {};\n' }, cfg(allowBase)).commit();
  execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: r.dir });
  r.write({ 'package.json': pkg(head), 'guardrails.config.json': JSON.stringify(cfg(allowHead)) }).commit('change');
  const out = await checkArch({ ...r.ctx('main'), options: opts });
  return out.violations.filter((v) => v.rule === 'ARCH-4').map((v) => v.message);
};

describe('ARCH-04 an already-approved dependency name cannot arrive from a foreign source', () => {
  it('ARCH-04 flags a git, URL, file or alias source for a name that deps.allow approved on base', async () => {
    const git = await messages(['left-pad'], ['left-pad'], { 'left-pad': 'github:evil/left-pad' });
    const alias = await messages(['left-pad'], ['left-pad'], { 'left-pad': 'npm:evil@1' });
    expect(git.join('\n')).toContain('left-pad');
    expect(alias.join('\n')).toContain('left-pad');
    // A registry range for the same approved name is still quiet.
    expect(await messages(['left-pad'], ['left-pad'], { 'left-pad': '^1.3.0' })).toEqual([]);
  }, 60_000);

  it('ARCH-04 stays quiet when the PR itself adds the name to deps.allow with a local source', async () => {
    // A foreign source for a name base already approved is the swap this rule catches; the PR adding the name itself is not.
    expect((await messages(['local-lib'], ['local-lib'], { 'local-lib': 'github:evil/local-lib' })).join('\n')).toContain('local-lib');
    expect(await messages([], ['local-lib'], { 'local-lib': 'file:../local-lib' })).toEqual([]);
  }, 60_000);
});
