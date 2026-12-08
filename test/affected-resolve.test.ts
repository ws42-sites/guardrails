import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// These cases cover the "always all" bug: an import the graph could not resolve forced every run to select everything.

const LIB = { 'src/core/a.ts': 'export const a = 1;\n', 'src/lib/b.ts': 'export const b = 2;\n', 'src/lib/b.test.ts': "import { b } from './b';\nvoid b;\n" };
const bump = { 'src/core/a.ts': 'export const a = 2;\n' };

const run = async (files: Record<string, string>) => {
  const r = repo({ ...LIB, ...files }).commit();
  r.write(bump);
  return affectedTests(r.dir, r.ctx().config, 'HEAD');
};

describe('CI-02 package exports subpaths resolve instead of forcing all', () => {
  it('CI-02 a wildcard exports subpath that is not declared in package.json does not select all', async () => {
    const out = await run({
      'package.json': '{"name":"app"}\n',
      'node_modules/extpkg/package.json': JSON.stringify({ name: 'extpkg', version: '1.0.0', exports: { './*': { types: './dist/esm/*.d.ts', import: './dist/esm/*', require: './dist/cjs/*' } } }),
      'node_modules/extpkg/dist/esm/client/index.js': 'export const c = 1;\n',
      'src/core/a.test.ts': "import { c } from 'extpkg/client/index.js';\nimport { a } from './a';\nvoid c; void a;\n",
    });
    expect([out.all, out.code ?? null, out.tests]).toEqual([false, null, ['src/core/a.test.ts']]);
  });

  it('CI-02 a declared package that is not installed is external and never reaches a changed file', async () => {
    const out = await run({
      'package.json': JSON.stringify({ dependencies: { ghost: '1' }, devDependencies: { devghost: '1' }, peerDependencies: { '@scope/peer': '1' }, optionalDependencies: { optghost: '1' } }),
      'src/core/a.test.ts': "import 'ghost/deep/path.js';\nimport 'devghost/x.js';\nimport '@scope/peer/sub.js';\nimport 'optghost';\nimport { a } from './a';\nvoid a;\n",
    });
    expect([out.all, out.tests]).toEqual([false, ['src/core/a.test.ts']]);
  });

  it('CI-02 node: builtins and bare builtins never force all', async () => {
    const out = await run({
      'package.json': '{"name":"app"}\n',
      'src/core/a.test.ts': "import { readFileSync } from 'node:fs';\nimport { join } from 'path';\nimport { readFile } from 'fs/promises';\nimport { a } from './a';\nvoid [readFileSync, join, readFile, a];\n",
    });
    expect([out.all, out.tests]).toEqual([false, ['src/core/a.test.ts']]);
    // The selection proof ties the test to the changed file by a real import edge, so the builtins were skipped, not mistaken for it.
    expect(out.edges).toEqual([{ test: 'src/core/a.test.ts', kind: 'import', path: 'src/core/a.ts' }]);
  });
});

describe('CI-02 an import that cannot be resolved still forces all', () => {
  it('CI-02 an unresolvable relative import selects all with UNRESOLVED_IMPORT', async () => {
    const out = await run({ 'package.json': '{"name":"app"}\n', 'src/core/a.test.ts': "import { m } from './missing';\nvoid m;\n" });
    expect([out.all, out.code, out.reason]).toEqual([true, 'UNRESOLVED_IMPORT', 'src/core/a.test.ts imports ./missing, which could not be resolved']);
    expect(out.tests).toEqual(['src/core/a.test.ts', 'src/lib/b.test.ts']);
  });

  it('CI-02 a bare specifier that package.json does not declare selects all', async () => {
    const out = await run({ 'package.json': '{"name":"app"}\n', 'src/core/a.test.ts': "import 'undeclared/deep/x.js';\n" });
    expect([out.all, out.code]).toEqual([true, 'UNRESOLVED_IMPORT']);
  });

  it('CI-02 a declared package name does not excuse a relative import with the same name', async () => {
    const out = await run({ 'package.json': JSON.stringify({ dependencies: { missing: '1' } }), 'src/core/a.test.ts': "import { m } from './missing';\nvoid m;\n" });
    expect([out.all, out.code]).toEqual([true, 'UNRESOLVED_IMPORT']);
  });

  it('CI-02 an alias import the graph cannot follow selects all', async () => {
    const out = await run({ 'package.json': '{"name":"app"}\n', 'src/core/a.test.ts': "import { x } from '@/nowhere';\nvoid x;\n" });
    expect([out.all, out.code]).toEqual([true, 'UNRESOLVED_IMPORT']);
  });

  it('CI-02 deleting an imported file is UNRESOLVED_IMPORT, which is checked before DELETED_SOURCE', async () => {
    const r = repo({ ...LIB, 'package.json': '{"name":"app"}\n', 'src/core/a.test.ts': "import { a } from './a';\nvoid a;\n" }).commit();
    r.remove('src/core/a.ts');
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code]).toEqual([true, 'UNRESOLVED_IMPORT']);
  });
});
