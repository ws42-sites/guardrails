import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// Blind spots: a changed file that no test is tied to must never be dropped just because another change selected a test.

const BASE = {
  'package.json': '{"name":"app"}\n',
  'src/lib/a.ts': 'export const a = 1;\n', 'src/lib/a.test.ts': "import { a } from './a';\nvoid a;\n",
  'src/lib/other.ts': 'export const o = 1;\n', 'src/lib/o.test.ts': "import { o } from './other';\nvoid o;\n",
  'src/lib/z.test.ts': "expect(globalThis.zed).toBe(1);\n",
};
const bumpOther = { 'src/lib/other.ts': 'export const o = 2;\n' };
const run = async (files: Record<string, string>, change: Record<string, string>, remove: string[] = []) => {
  const r = repo({ ...BASE, ...files }).commit();
  r.write(change).remove(...remove);
  return affectedTests(r.dir, r.ctx().config, 'HEAD');
};
const sel = (a: Awaited<ReturnType<typeof affectedTests>>) => [a.all, a.code ?? null] as const;

describe('CI-02 a changed file nothing is tied to selects all, even beside a change that selects a test', () => {
  it('CI-02 a setup file no test imports, changed with a normal source file, selects all with NO_OWNER', async () => {
    const out = await run({ 'src/lib/setup.ts': 'globalThis.zed = 1;\n' }, { 'src/lib/setup.ts': 'globalThis.zed = 2;\n', ...bumpOther });
    expect(sel(out)).toEqual([true, 'NO_OWNER']);
  });

  it('CI-02 an unclassified file (a schema) changed alone selects all with NO_OWNER, not nothing', async () => {
    const out = await run({ 'db/schema.sql': 'create table a (id int);\n' }, { 'db/schema.sql': 'create table a (id bigint);\n' });
    expect([...sel(out), out.tests.length]).toEqual([true, 'NO_OWNER', 3]);
  });

  it('CI-02 a runtime-read config folder changed beside another change selects all', async () => {
    const out = await run({ 'config/rules.json': '{}\n', 'src/lib/cfg.test.ts': "readdirSync('config');\n" }, { 'config/rules.json': '{"a":1}\n', ...bumpOther });
    expect(sel(out)).toEqual([true, 'NO_OWNER']);
  });

  it('CI-02 a deleted data file read by a computed path selects all beside another change', async () => {
    const out = await run({ 'fixtures/sample.json': '{}\n', 'src/lib/x.test.ts': "read('fixtures/' + name);\n" }, bumpOther, ['fixtures/sample.json']);
    expect(sel(out)).toEqual([true, 'NO_OWNER']);
  });

  it('CI-02 tool settings that no test names are global files', async () => {
    const names = ['.npmrc', 'pnpm-workspace.yaml', 'babel.config.js', '.babelrc', '.swcrc', 'jsconfig.json', 'requirements.txt', 'tox.ini', 'setup.cfg', 'Gemfile.lock',
      'build.gradle', 'pom.xml', 'rust-toolchain.toml', '.cargo/config.toml', 'Makefile', 'docker-compose.yml', '.mocharc.json', 'tsup.config.ts', 'rollup.config.mjs'];
    const r = repo(BASE).commit();
    const got: [string, string | undefined][] = [];
    for (const n of names) {
      r.write({ [n]: 'x\n', ...bumpOther });
      got.push([n, (await affectedTests(r.dir, r.ctx().config, 'HEAD')).code]);
      r.remove(n);
    }
    expect(got.filter(([, code]) => code !== 'GLOBAL_FILE')).toEqual([]);
  });

  it('CI-02 a retargeted symlink is never tied to a test, so it selects all', async () => {
    const r = repo({ ...BASE, 'src/lib/real.ts': 'export const r = 1;\n', 'src/lib/real2.ts': 'export const r = 2;\n', 'src/lib/t.test.ts': "import { r } from './link';\nvoid r;\n" }).commit();
    symlinkSync('real.ts', join(r.dir, 'src/lib/link.ts'));
    r.commit();
    r.remove('src/lib/link.ts');
    symlinkSync('real2.ts', join(r.dir, 'src/lib/link.ts'));
    r.write(bumpOther);
    expect(sel(await affectedTests(r.dir, r.ctx().config, 'HEAD'))).toEqual([true, 'NO_OWNER']);
  });
});

describe('CI-02 code the import graph cannot see is traced by its static prefix', () => {
  const PLUGINS = { 'src/plugins/p1.ts': 'export default 1;\n', 'src/lib/load.test.ts': "await import('../plugins/' + name);\n" };

  it('CI-02 a plugin loaded by a computed path selects the test that loads it, beside another change', async () => {
    const out = await run(PLUGINS, { 'src/plugins/p1.ts': 'export default 2;\n', ...bumpOther });
    expect([out.all, out.tests, out.edges.find((e) => e.test === 'src/lib/load.test.ts')?.kind]).toEqual([false, ['src/lib/load.test.ts', 'src/lib/o.test.ts'], 'mention']);
  });

  it('CI-02 a plugin outside the static prefix is not selected by that test', async () => {
    const out = await run({ ...PLUGINS, 'src/lib/loose.ts': 'export default 1;\n' }, { 'src/lib/loose.ts': 'export default 2;\n', ...bumpOther });
    expect(sel(out)).toEqual([true, 'NO_OWNER']);
  });

  it('CI-02 a test that reads build output is selected by a source change, beside another change', async () => {
    const out = await run({ 'dist/a.js': 'export const a = 1;\n', 'src/lib/built.test.ts': "import { a } from '../../dist/a.js';\nvoid a;\n" }, { 'src/lib/a.ts': 'export const a = 3;\n', ...bumpOther });
    expect([out.all, out.tests.includes('src/lib/built.test.ts')]).toEqual([false, true]);
  });
});

describe('CI-02 a local workspace package is traced, never carved out as external', () => {
  const WS = {
    'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'], dependencies: { '@w/lib': '*' } }),
    'packages/lib/package.json': '{"name":"@w/lib","main":"dist/index.js"}\n', 'packages/lib/src/index.ts': 'export const l = 1;\n',
    'packages/other/package.json': '{"name":"@w/other"}\n', 'packages/other/src/o.ts': 'export const o = 1;\n',
    'app/a.test.ts': "import { l } from '@w/lib';\nvoid l;\n", 'app/o.test.ts': "import { o } from '../packages/other/src/o';\nvoid o;\n",
  };

  it('CI-02 a change inside the package selects the tests that import it by name', async () => {
    const out = await run(WS, { 'packages/lib/src/index.ts': 'export const l = 2;\n', 'packages/other/src/o.ts': 'export const o = 2;\n' });
    expect([out.all, out.tests.filter((t) => t.startsWith('app/'))]).toEqual([false, ['app/a.test.ts', 'app/o.test.ts']]);
  });

  it('CI-02 a workspace: dependency that cannot be traced selects all with UNRESOLVED_IMPORT', async () => {
    const out = await run({ 'package.json': JSON.stringify({ dependencies: { ghost: 'workspace:*' } }), 'src/lib/g.test.ts': "import 'ghost';\n" }, bumpOther);
    expect(sel(out)).toEqual([true, 'UNRESOLVED_IMPORT']);
  });
});

describe('CI-02 a doc change selects the tests that read docs by folder', () => {
  it('CI-02 a test that lists the docs folder is selected by a docs change', async () => {
    const out = await run({ 'docs/guide.md': '# a\n', 'src/lib/docs.test.ts': "readdirSync('docs');\n" }, { 'docs/guide.md': '# b\n' });
    expect([out.all, out.code ?? null, out.tests]).toEqual([false, 'DOCS_ONLY', ['src/lib/docs.test.ts']]);
  });
});
