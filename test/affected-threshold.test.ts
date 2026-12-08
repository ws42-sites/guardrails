import { describe, expect, it } from 'vitest';
import { affectedTests } from '../src/affected.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

// CI-02: guardrails affected selects tests whose import graph reaches, or whose source names, a changed file; global files select all.
// The share check only applies once a suite is big enough, so small suites are never pushed to "all".

const suite = (n: number, importers: number): Record<string, string> => {
  const files: Record<string, string> = { 'package.json': '{"name":"app"}\n', 'src/lib/shared.ts': 'export const s = 1;\n' };
  for (let i = 0; i < n; i++) {
    const id = String(i).padStart(2, '0');
    files[`src/lib/t${id}.test.ts`] = i < importers ? "import { s } from './shared';\nvoid s;\n" : `export const v${id} = ${i};\n`;
  }
  return files;
};
const touch = { 'src/lib/shared.ts': 'export const s = 2;\n' };

describe('CI-02 a selection above the share limit selects all with ABOVE_THRESHOLD', () => {
  it('CI-02 15 of 20 tests (75%) is above the default 60% limit', async () => {
    const r = repo(suite(20, 15)).commit().write(touch);
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code, out.tests.length]).toEqual([true, 'ABOVE_THRESHOLD', 20]);
  });

  it('CI-02 10 of 20 tests (50%) stays a selection', async () => {
    const r = repo(suite(20, 10)).commit().write(touch);
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.tests.length]).toEqual([false, 10]);
    expect([out.code ?? null, out.edges.length, out.totals]).toEqual([null, 10, { tests: 20, e2e: 0 }]);
  });

  it('CI-02 the limit is strict: exactly 50% passes at maxFraction 0.5 and trips at 0.4', async () => {
    const at = async (maxFraction: number) => {
      const r = repo(suite(20, 10), { ...BASE_CONFIG, ci: { selection: { maxFraction } } }).commit().write(touch);
      return affectedTests(r.dir, r.ctx().config, 'HEAD');
    };
    const edge = await at(0.5);
    const over = await at(0.4);
    expect([edge.all, edge.tests.length, edge.totals.tests, over.all, over.code]).toEqual([false, 10, 20, true, 'ABOVE_THRESHOLD']);
    expect(over.reason).toBe('50% of the suite is selected, above the 40% limit');
  });

  it('CI-02 a suite under ci.selection.minTests never trips the limit', async () => {
    const r = repo(suite(19, 19)).commit().write(touch);
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.tests.length]).toEqual([false, 19]);
    // Lowering minTests to the suite size turns the same 100% selection into ABOVE_THRESHOLD, so the floor is what spared it.
    const floor = repo(suite(19, 19), { ...BASE_CONFIG, ci: { selection: { minTests: 19 } } }).commit().write(touch);
    const lowered = await affectedTests(floor.dir, floor.ctx().config, 'HEAD');
    expect([lowered.all, lowered.code]).toEqual([true, 'ABOVE_THRESHOLD']);
  });

  it('CI-02 ci.selection.maxFraction and minTests are read from the config', async () => {
    const r = repo(suite(5, 2), { ...BASE_CONFIG, ci: { selection: { maxFraction: 0.2, minTests: 5 } } }).commit().write(touch);
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code]).toEqual([true, 'ABOVE_THRESHOLD']);
    const loose = repo(suite(5, 2), { ...BASE_CONFIG, ci: { selection: { maxFraction: 1, minTests: 0 } } }).commit().write(touch);
    expect((await affectedTests(loose.dir, loose.ctx().config, 'HEAD')).all).toBe(false);
  });
});

describe('CI-02 docs-only changes and changed tests', () => {
  it('CI-02 a docs-only change may select nothing and says DOCS_ONLY', async () => {
    const r = repo(suite(3, 3)).commit().write({ 'README.md': '# changed\n', 'docs/guide.md': 'more\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.code, out.tests]).toEqual([false, 'DOCS_ONLY', []]);
  });

  it('CI-02 a new test and an edited test always run, even when nothing they import changed', async () => {
    const r = repo(suite(3, 0)).commit().write({ 'src/lib/fresh.test.ts': 'export const f = 1;\n', 'src/lib/t01.test.ts': 'export const v01 = 99;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, [...out.tests].sort(), out.edges.map((e) => `${e.test} ${e.kind}`).sort()]).toEqual([false, ['src/lib/fresh.test.ts', 'src/lib/t01.test.ts'], ['src/lib/fresh.test.ts changed', 'src/lib/t01.test.ts changed']]);
  });

  it('CI-02 a changed file the graph reaches only through a cycle still selects its tests', async () => {
    const r = repo({ 'package.json': '{"name":"app"}\n', 'src/lib/x.ts': "import './y';\nexport const x = 1;\n", 'src/lib/y.ts': "import './x';\nexport const y = 1;\n", 'src/lib/c.test.ts': "import './x';\n" }).commit();
    r.write({ 'src/lib/y.ts': "import './x';\nexport const y = 2;\n" });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect([out.all, out.tests]).toEqual([false, ['src/lib/c.test.ts']]);
    expect(out.edges).toEqual([{ test: 'src/lib/c.test.ts', kind: 'import', path: 'src/lib/y.ts' }]);
  });
});
