import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// Each "all" carries a reason code, and the first rule that fires wins.

const BASE = {
  'package.json': '{"name":"app"}\n',
  'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n",
  'src/lib/b.ts': 'export const b = 2;\n', 'src/lib/b.test.ts': "import { b } from './b';\nvoid b;\n",
  'src/core/unused.ts': 'export const u = 1;\n', 'src/core/orphan.ts': 'export const o = 1;\n',
};
const withCi = (ci: object) => ({ ...BASE_CONFIG, ci });
const sel = (a: Awaited<ReturnType<typeof affectedTests>>) => [a.all, a.code ?? null, a.tests] as const;

describe('CI-02 global files select all with GLOBAL_FILE', () => {
  it('CI-02 every core global file selects all, wherever it sits', async () => {
    const r = repo(BASE).commit();
    const names = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock', 'Cargo.toml', 'go.mod', 'go.work',
      'tsconfig.json', 'packages/web/tsconfig.base.json', 'vitest.config.mts', 'jest.config.js', 'playwright.config.ts', '.eslintrc.json', 'eslint.config.js', '.prettierrc', 'prettier.config.js',
      'vite.config.ts', 'webpack.config.js', 'pytest.ini', 'pyproject.toml', 'tests/conftest.py', '.nvmrc', '.node-version', '.tool-versions', '.env.local', 'Dockerfile.dev',
      '.github/workflows/ci.yml', 'guardrails.md', 'src/affected-graph.ts', 'packages/api/package.json'];
    const got: [string, string | undefined][] = [];
    for (const n of names) {
      r.write({ [n]: 'x\n' });
      got.push([n, (await affectedTests(r.dir, r.ctx().config, 'HEAD')).code]);
      r.remove(n);
    }
    expect(got.filter(([, code]) => code !== 'GLOBAL_FILE')).toEqual([]);
  });

  it('CI-02 ci.globalFiles adds files but can never remove a core one', async () => {
    const r = repo(BASE, withCi({ globalFiles: ['config/extra.yml'] })).commit();
    r.write({ 'config/extra.yml': 'a: 1\n' });
    const added = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    r.remove('config/extra.yml').write({ 'package.json': '{"name":"changed"}\n' });
    const core = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([added.code, added.reason, core.code]).toEqual(['GLOBAL_FILE', 'config/extra.yml changed', 'GLOBAL_FILE']);
    const none = repo(BASE, withCi({ globalFiles: [] })).commit();
    none.write({ 'tsconfig.json': '{}\n' });
    expect((await affectedTests(none.dir, none.ctx().config, 'HEAD')).code).toBe('GLOBAL_FILE');
  });
});

describe('CI-02 a base that cannot be trusted selects all with BASE_UNRESOLVED', () => {
  it('CI-02 a missing base ref selects every test', async () => {
    const r = repo(BASE).commit();
    r.write({ 'src/core/a.ts': 'export const a = 2;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'origin/nowhere');
    expect([...sel(out), out.inputs.mergeBase]).toEqual([true, 'BASE_UNRESOLVED', ['src/core/a.test.ts', 'src/lib/b.test.ts'], null]);
  });

  it('CI-02 a shallow clone selects every test', async () => {
    const r = repo(BASE).commit();
    const dest = mkdtempSync(join(tmpdir(), 'guardrails-shallow-'));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', pathToFileURL(r.dir).href, dest], { stdio: 'pipe' });
      const out = await affectedTests(dest, r.ctx().config, 'HEAD');
      expect(sel(out)).toEqual([true, 'BASE_UNRESOLVED', ['src/core/a.test.ts', 'src/lib/b.test.ts']]);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });
});

describe('CI-02 changes the graph cannot place select all', () => {
  it('CI-02 a deleted source file selects all with DELETED_SOURCE; a deleted test does not', async () => {
    const r = repo(BASE).commit();
    r.remove('src/core/orphan.ts');
    const gone = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    const t = repo(BASE).commit();
    t.remove('src/lib/b.test.ts').write({ 'src/core/a.ts': 'export const a = 2;\n' });
    const test = await affectedTests(t.dir, t.ctx().config, 'HEAD');
    expect([gone.code, sel(test)]).toEqual(['DELETED_SOURCE', [false, null, ['src/core/a.test.ts']]]);
  });

  it('CI-02 a changed file in a language with no graph selects all unless a test names it', async () => {
    const r = repo({ ...BASE, 'src/lib/c.test.ts': snippet('reads-engine-core') }).commit();
    const got: [string, boolean][] = [];
    for (const n of ['crates/x/src/lib.rs', 'cmd/main.go', 'tools/run.py', 'public/site.css', 'public/index.html']) {
      r.write({ [n]: 'x\n' });
      const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
      got.push([`${n} ${out.code}`, out.all]);
      r.remove(n);
    }
    r.write({ 'crates/x/src/engine_core.rs': 'x\n' });
    const named = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([got.every(([, all]) => all), got.map(([n]) => n.split(' ')[1]), sel(named)]).toEqual([true, ['NO_OWNER', 'NO_OWNER', 'NO_OWNER', 'NO_OWNER', 'NO_OWNER'], [false, null, ['src/lib/c.test.ts']]]);
  });

  it('CI-02 source that no test reaches selects all with EMPTY_SELECTION', async () => {
    const r = repo(BASE).commit();
    r.write({ 'src/core/unused.ts': 'export const u = 2;\n' });
    expect(sel(await affectedTests(r.dir, r.ctx().config, 'HEAD'))).toEqual([true, 'EMPTY_SELECTION', ['src/core/a.test.ts', 'src/lib/b.test.ts']]);
  });
});
