import { describe, expect, it } from 'vitest';
import { depcruiseRules } from '../src/scan/importers/depcruise.js';
import { repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const RULE = "{ name: 'no-ui-to-db', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }";
const cfg = (options: string, rules = RULE) => `module.exports = {\n  forbidden: [\n    ${rules},\n  ],\n  options: {\n${options}\n  },\n};\n`;
const SRC = { 'src/ui/a.ts': 'export {};\n', 'src/db/b.ts': 'export {};\n' };
const scan = (config: string, extra: Record<string, string> = {}) => depcruiseRules.run(ctxFor(repo({ ...SRC, ...extra, '.dependency-cruiser.js': config })));
const reasons = (out: ReturnType<typeof scan>) => (out.skipped ?? []).map((s) => s.reason);
const frag = (out: ReturnType<typeof scan>, i = 0) => {
  const p = out.proposals[i];
  if (p?.kind !== 'architecture.forbidden') throw new Error('no forbidden proposal');
  return p.fragment;
};

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 imports the boundary rule from a config shaped like the one dependency-cruiser --init writes (doNotFollow node_modules, exclude dist and coverage)', () => {
    const out = scan(cfg("    doNotFollow: { path: 'node_modules' },\n    exclude: { path: '(dist|coverage)' },\n    tsPreCompilationDeps: true,"));
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).toMatchObject({ name: 'dependency-cruiser:no-ui-to-db', from: ['src/ui/**'], to: ['src/db/**'] });
    expect(frag(out)).not.toHaveProperty('except');
    expect(out.proposals[0].detail).not.toContain('listed as exceptions');
    expect(out.skipped ?? []).toEqual([]);
  });

  it('SCAN-02 imports a rule when an anchored exclude names folders that hold none of its importing files', () => {
    const out = scan(cfg("    exclude: '^(dist|coverage|src/legacy)/',"), { 'src/legacy/old.ts': 'export {};\n' });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
  });

  it('SCAN-02 adds the excluded files that the rule would otherwise block to its except list and says so', () => {
    const out = scan(cfg("    exclude: ['^src/ui/generated/'],"), { 'src/ui/generated/g.ts': 'export {};\n' });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out).except).toEqual(['src/ui/generated/**']);
    expect(out.proposals[0].detail).toContain('Files dependency-cruiser leaves out (src/ui/generated/**) are listed as exceptions');
  });

  it('SCAN-02 exempts only the importing side for doNotFollow and merges it with the rule\'s own pathNot', () => {
    const rule = "{ name: 'r', severity: 'error', from: { pathNot: '^src/ui/admin/' }, to: { path: '^src/db/' } }";
    const out = scan(cfg("    doNotFollow: { path: 'generated' },", rule), { 'src/ui/generated/g.ts': 'export {};\n', 'src/ui/admin/x.ts': 'export {};\n' });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out).except).toEqual(['src/ui/admin/**', '**/*generated*', '**/*generated*/**']);
  });

  it('SCAN-02 does not let doNotFollow touch the protected side', () => {
    const out = scan(cfg("    doNotFollow: '^src/db/old/',"), { 'src/db/old/x.ts': 'export {};\n' });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
  });

  it('SCAN-02 skips a rule whose protected files are excluded, because Guardrails cannot exempt that side', () => {
    const out = scan(cfg("    exclude: '^src/db/old/',"), { 'src/db/old/x.ts': 'export {};\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('some files it protects are excluded there')]);
  });

  it('SCAN-02 skips every rule of a config whose exclude has no exact glob form, and names the pattern problem', () => {
    const out = scan(cfg("    exclude: '^src/[a-z]+/old',"));
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('"exclude": the pattern uses a character class')]);
  });

  it.each([
    ['exclude', 'exclude: /legacy/'],
    ['doNotFollow', "doNotFollow: { path: 'x', dependencyTypes: ['npm'] }"],
    ['includeOnly', "includeOnly: 'src/.*'"],
    ['exclude listed twice', "exclude: 'a', doNotFollow: 'b',\n    exclude: 'c'"],
  ])('SCAN-02 skips the whole config when %s cannot be read exactly', (_label, opts) => {
    const out = scan(cfg(`    ${opts},`));
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('cannot translate exactly')]);
  });

  it('SCAN-02 ignores a reporter filter named exclude, which says nothing about what was checked', () => {
    const out = scan(cfg("    reporterOptions: { dot: { filters: { exclude: { path: 'src/.*' } } } },"));
    expect(out.proposals).toHaveLength(1);
  });

  it('SCAN-02 imports a rule when every file it covers sits inside includeOnly, and skips it when some do not', () => {
    const inside = scan(cfg("    includeOnly: '^src/',"));
    expect(inside.proposals).toHaveLength(1);
    const all = "{ name: 'all', severity: 'error', from: {}, to: { path: '^src/db/' } }";
    const out = scan(cfg("    includeOnly: '^src/',", all), { 'tools/build.ts': 'export {};\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('outside its includeOnly setting')]);
  });

  it('SCAN-02 names an unnamed rule by what it says, so reordering rules keeps every name and a named rule keeps its name', () => {
    const a = "{ severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }";
    const b = "{ severity: 'error', from: { path: '^src/a/' }, to: { path: '^src/b/' } }";
    const named = "{ name: 'keep-me', severity: 'error', from: { path: '^src/x/' }, to: { path: '^src/y/' } }";
    const names = (rules: string) => scan(cfg('', rules)).proposals.map((p) => (p.kind === 'architecture.forbidden' ? p.fragment.name : '')).sort();
    expect(names(`${a},\n    ${b},\n    ${named}`)).toEqual(names(`${named},\n    ${b},\n    ${a}`));
    const got = names(`${a},\n    ${b},\n    ${named}`);
    expect(got.filter((n) => /^dependency-cruiser:[0-9a-f]{8}$/.test(n))).toHaveLength(2);
    expect(got).toContain('dependency-cruiser:keep-me');
    expect(got).toContain('dependency-cruiser:18729312');
  });

  it('SCAN-02 lists an anchored exclude as an exception even when its folder does not exist yet', () => {
    const out = scan(cfg("    exclude: '^src/ui/generated/',"));
    expect(frag(out).except).toEqual(['src/ui/generated/**']);
  });

  it('SCAN-02 skips a rule whose protected folder is excluded even when that folder is absent today', () => {
    const out = scan(cfg("    exclude: '^src/db/generated/',"));
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('some files it protects are excluded there')]);
  });

  it('SCAN-02 skips the config when an exclude ends a list of names with $ outside a group, but reads the grouped form', () => {
    const bad = scan(cfg("    exclude: 'gen|zzz$',"), { 'src/ui/gen/g.ts': 'export {};' });
    expect(bad.proposals).toEqual([]);
    expect(reasons(bad)).toEqual([expect.stringContaining('"$" after a list of names')]);
    const good = scan(cfg("    exclude: '(gen|zzz)$',"), { 'src/ui/gen': 'export {};' });
    expect(good.proposals).toHaveLength(1);
  });
});
