import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// Name matches are a labelled "mention" tier; data files are owned by the tests that name them or share their package folder.

const PKG = { 'package.json': '{"name":"app"}\n' };
const kinds = (a: Awaited<ReturnType<typeof affectedTests>>) => a.edges.map((e) => `${e.test} ${e.kind} ${e.path}`).sort();

describe('CI-02 a test whose text names a changed file is a mention, not an import', () => {
  it('CI-02 a 5-character file name is matched (the floor is 4, it was 6)', async () => {
    const r = repo({ ...PKG, 'engine/io.go': 'package io\n', 'src/lib/t.test.ts': "run('io.go');\n", 'src/lib/u.test.ts': "run('other');\n" }).commit();
    r.write({ 'engine/io.go': 'package io // v2\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, kinds(out)]).toEqual([false, ['src/lib/t.test.ts mention engine/io.go']]);
  });

  it('CI-02 the stem alone is matched, and so is the full relative path of a short name', async () => {
    const r = repo({ ...PKG, 'engine/parser.rs': 'fn p() {}\n', 'a/b.c': 'int b;\n', 'src/lib/s.test.ts': "expect(parser).toBeDefined();\n", 'src/lib/p.test.ts': "read('a/b.c');\n", 'src/lib/n.test.ts': "read('b');\n" }).commit();
    r.write({ 'engine/parser.rs': 'fn p() { 1; }\n', 'a/b.c': 'int b = 1;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect(kinds(out)).toEqual(['src/lib/p.test.ts mention a/b.c', 'src/lib/s.test.ts mention engine/parser.rs']);
  });

  it('CI-02 an import beats a mention when a test does both', async () => {
    const r = repo({ ...PKG, 'src/lib/helper.ts': 'export const h = 1;\n', 'src/lib/h.test.ts': "import { h } from './helper';\nvoid h; // helper.ts\n" }).commit();
    r.write({ 'src/lib/helper.ts': 'export const h = 2;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect(kinds(out)).toEqual(['src/lib/h.test.ts import src/lib/helper.ts']);
  });
});

describe('CI-02 data files select the tests that name them or share their package folder', () => {
  const FILES = {
    ...PKG,
    'packages/api/package.json': '{"name":"api"}\n', 'packages/api/fixtures/seed.sql': 'select 1;\n', 'packages/api/src/x.test.ts': "export const x = 1;\n",
    'packages/web/package.json': '{"name":"web"}\n', 'packages/web/src/y.test.ts': "export const y = 1;\n",
    'src/lib/fmt.test.ts': "export const f = 1;\n", 'src/lib/other.test.ts': "export const o = 1;\n", 'src/lib/__snapshots__/fmt.test.ts.snap': 'exports[`a`] = `1`;\n',
    'src/core/z.test.ts': "export const z = 1;\n",
    'test/users.test.ts': "load('users.json');\n", 'test/fixtures/users.json': '[]\n',
  };

  it('CI-02 a fixture is owned by the tests of its own package, not by another package', async () => {
    const r = repo(FILES).commit().write({ 'packages/api/fixtures/seed.sql': 'select 2;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, kinds(out)]).toEqual([false, ['packages/api/src/x.test.ts package packages/api/fixtures/seed.sql']]);
  });

  it('CI-02 a snapshot selects the tests next to it, and a named fixture selects the test that names it', async () => {
    const r = repo(FILES).commit().write({ 'src/lib/__snapshots__/fmt.test.ts.snap': 'exports[`a`] = `2`;\n', 'test/fixtures/users.json': '[1]\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, kinds(out)]).toEqual([false, [
      'src/lib/fmt.test.ts package src/lib/__snapshots__/fmt.test.ts.snap', 'src/lib/other.test.ts package src/lib/__snapshots__/fmt.test.ts.snap', 'test/users.test.ts mention test/fixtures/users.json',
    ]]);
  });

  it('CI-02 a data file no test owns selects all with NO_OWNER', async () => {
    const r = repo({ ...PKG, 'tests/a.test.ts': "export const a = 1;\n", 'src/templates/welcome.txt': 'hi\n' }).commit().write({ 'src/templates/welcome.txt': 'hello\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code]).toEqual([true, 'NO_OWNER']);
  });

  it('CI-02 ci.dataGlobs decides what counts as data', async () => {
    const files = { ...PKG, 'tests/a.test.ts': "export const a = 1;\n", 'golden/out.bin': 'one\n' };
    const plain = repo(files).commit().write({ 'golden/out.bin': 'two\n' });
    const custom = repo(files, { ...BASE_CONFIG, ci: { dataGlobs: ['golden/**'] } }).commit().write({ 'golden/out.bin': 'two\n' });
    const [a, b] = [await affectedTests(plain.dir, plain.ctx().config, 'HEAD'), await affectedTests(custom.dir, custom.ctx().config, 'HEAD')];
    expect([a.files[0].class, a.code, b.files[0].class, b.code]).toEqual(['unknown', 'NO_OWNER', 'data', 'NO_OWNER']);
  });
});
