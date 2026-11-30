import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectPackageManager } from '../src/detect.js';
import { init } from '../src/init.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const LF = String.fromCharCode(10);
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const WORKFLOW = '.github/workflows/guardrails.yml';
const repoWith = (extra: Record<string, string>, pkg: object = { name: 'demo', version: '1.0.0' }) => ({
  'package.json': `${JSON.stringify(pkg, null, 2)}${LF}`,
  'src/a.ts': `export const a = 1;${LF}`,
  ...extra,
});
/** The install and cache lines the generated workflow uses, one entry per job. */
const ci = (dir: string) => {
  const text = read(dir, WORKFLOW);
  return {
    installs: [...text.matchAll(/- run: ((?:npm|pnpm|yarn|bun) .*)/g)].map((m) => m[1].trim()),
    caches: [...text.matchAll(/cache: (\w+)/g)].map((m) => m[1]),
    corepack: text.includes('corepack enable'),
    bun: text.includes('oven-sh/setup-bun'),
    guardrails: [...text.matchAll(/(node node_modules[^ ]+) (?:report|check)/g)].map((m) => m[1]),
    unresolved: /{{(NODE_SETUP|INSTALL|GR)}}/.test(text),
  };
};

describe('INIT-01 the generated CI workflow installs the way the repo does', () => {
  it('INIT-01 uses npm ci and the npm cache only when a package-lock.json exists', () => {
    const withLock = fresh(repoWith({ 'package-lock.json': '{}' }));
    init({ cwd: withLock, owner: '@o' });
    const noLock = fresh(repoWith({}));
    init({ cwd: noLock, owner: '@o' });
    expect([ci(withLock).installs, ci(withLock).caches, ci(noLock).installs, ci(noLock).caches]).toEqual([['npm ci', 'npm ci'], ['npm', 'npm'], ['npm install', 'npm install'], []]);
  });

  it('INIT-01 uses a frozen pnpm install with the pnpm cache for a pnpm repo, and corepack to provide pnpm', () => {
    const dir = fresh(repoWith({ 'pnpm-lock.yaml': `lockfileVersion: '9.0'${LF}` }, { name: 'demo', packageManager: 'pnpm@9.1.0' }));
    init({ cwd: dir, owner: '@o' });
    expect(ci(dir)).toMatchObject({ installs: ['pnpm install --frozen-lockfile', 'pnpm install --frozen-lockfile'], caches: ['pnpm', 'pnpm'], corepack: true, unresolved: false });
  });

  it('INIT-01 picks yarn classic, yarn berry and bun from their lockfiles, and never freezes a missing lockfile', () => {
    const classic = fresh(repoWith({ 'yarn.lock': '# yarn lockfile v1' }));
    const berry = fresh(repoWith({ 'yarn.lock': '__metadata:', '.yarnrc.yml': `nodeLinker: node-modules${LF}` }));
    const bun = fresh(repoWith({ 'bun.lock': '{}' }));
    const pnpmBare = fresh(repoWith({}, { name: 'demo', packageManager: 'pnpm@9.1.0' }));
    for (const dir of [classic, berry, bun, pnpmBare]) init({ cwd: dir, owner: '@o' });
    expect([ci(classic).installs[0], ci(berry).installs[0], ci(bun).installs[0], ci(bun).bun, ci(pnpmBare).installs[0], ci(pnpmBare).caches]).toEqual([
      'yarn install --frozen-lockfile', 'yarn install --immutable', 'bun install --frozen-lockfile', true, 'pnpm install --no-frozen-lockfile', [],
    ]);
  });

  it('INIT-01 calls the installed package by path, never through a bare npx guardrails', () => {
    const dir = fresh(repoWith({ 'package-lock.json': '{}' }));
    init({ cwd: dir, owner: '@o' });
    expect([ci(dir).guardrails.length > 0, new Set(ci(dir).guardrails), /npx (--no-install )?guardrails/.test(read(dir, WORKFLOW))]).toEqual([true, new Set(['node node_modules/@ws42ca/guardrails/dist/cli.js']), false]);
  });

  it('INIT-01 detects the package manager from the packageManager field before any lockfile', () => {
    const dir = fresh(repoWith({ 'package-lock.json': '{}' }, { name: 'demo', packageManager: 'yarn@4.1.0' }));
    expect(detectPackageManager(dir)).toEqual({ name: 'yarn', lockfile: false, berry: true });
  });
});

describe('SETUP-02 init puts the owner lines in the CODEOWNERS file GitHub actually reads', () => {
  const OWN = `* @octo${LF}/src/ @team${LF}`;

  it('SETUP-02 merges into a root CODEOWNERS instead of shadowing it with a new .github file', () => {
    const dir = fresh(repoWith({ CODEOWNERS: OWN }));
    const res = init({ cwd: dir, owner: '@octo' });
    const merged = read(dir, 'CODEOWNERS');
    expect([merged.startsWith(OWN), merged.includes('/guardrails.config.json'), res.written.includes('CODEOWNERS'), res.written.includes('.github/CODEOWNERS')]).toEqual([true, true, true, false]);
    expect(() => read(dir, '.github/CODEOWNERS')).toThrow();
  });

  it('SETUP-02 merges into docs/CODEOWNERS, and leaves an existing .github/CODEOWNERS first in line', () => {
    const docs = fresh(repoWith({ 'docs/CODEOWNERS': OWN }));
    init({ cwd: docs, owner: '@octo' });
    const both = fresh(repoWith({ 'docs/CODEOWNERS': OWN, '.github/CODEOWNERS': `/lib/ @lib${LF}` }));
    init({ cwd: both, owner: '@octo' });
    expect([read(docs, 'docs/CODEOWNERS').includes('/guardrails.config.json'), read(both, '.github/CODEOWNERS').includes('/guardrails.config.json'), read(both, 'docs/CODEOWNERS')]).toEqual([true, true, OWN]);
  });
});
