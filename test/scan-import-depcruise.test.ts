import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { depcruiseRules } from '../src/scan/importers/depcruise.js';
import { proposalSchema, stamp } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { BIDI, ESC, ctxFor } from './helpers/scan-import.js';

const wrap = (...rules: string[]) => `module.exports = {\n  forbidden: [\n${rules.join(',\n')}\n  ],\n};\n`;
const OK = `    { name: 'no-ui-db', comment: 'UI must not touch the database', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }`;
const scan = (files: Record<string, string>, extra: object = {}) => depcruiseRules.run(ctxFor(repo(files), extra));
const reasons = (out: ReturnType<typeof scan>) => (out.skipped ?? []).map((s) => s.reason);

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 imports an error-level rule with its message, evidence and a valid proposal', () => {
    const out = scan({ '.dependency-cruiser.js': wrap(OK) });
    expect(out.proposals).toHaveLength(1);
    const [p] = out.proposals;
    expect(p).toMatchObject({
      kind: 'architecture.forbidden',
      source: 'imported',
      confidence: 'high',
      recommended: true,
      tool: 'dependency-cruiser',
      title: 'Block imports from src/ui/** to src/db/** (dependency-cruiser rule "no-ui-db").',
      fragment: { name: 'dependency-cruiser:no-ui-db', from: ['src/ui/**'], to: ['src/db/**'], message: 'UI must not touch the database (from .dependency-cruiser.js line 3)' },
      evidence: [{ path: '.dependency-cruiser.js', line: 3, endLine: 3 }],
    });
    expect(p.detail).toContain('never applies boundaries to tests');
    expect(proposalSchema.safeParse(stamp(p)).success).toBe(true);
  });

  it('SCAN-02 cites the rule object lines when a rule spans several lines', () => {
    const rule = "    {\n      name: 'a',\n      severity: 'error',\n      from: { path: '^src/a/' },\n      to: { path: '^src/b/' },\n    }";
    const out = scan({ '.dependency-cruiser.js': wrap(rule) });
    expect(out.proposals[0].evidence[0]).toMatchObject({ line: 3, endLine: 8 });
  });

  it('SCAN-02 treats an empty from as everything and from.pathNot as the exempt importers', () => {
    const out = scan({
      '.dependency-cruiser.js': wrap(
        "    { name: 'all', severity: 'error', from: {}, to: { path: '^src/secret/' } }",
        "    { name: 'most', severity: 'error', from: { pathNot: '^src/(admin|ops)/' }, to: { path: '^src/secret/' } }",
      ),
    });
    const frags = out.proposals.map((p) => p.fragment);
    expect(frags[0]).toMatchObject({ from: ['**'], to: ['src/secret/**'] });
    expect(frags[1]).toMatchObject({ from: ['**'], except: ['src/admin/**', 'src/ops/**'] });
  });

  it('SCAN-02 imports from the three file formats, including JSONC with comments and trailing commas', () => {
    const json = '{ "forbidden": [ { "name": "j", "severity": "error", "from": { "path": "^a/" }, "to": { "path": "^b/" } } ] }';
    const jsonc = '// header\n{\n  /* rules */\n  "forbidden": [\n    { "name": "c", "severity": "error", "from": { "path": "^a/" }, "to": { "path": "^c/", }, },\n  ],\n}\n';
    const esm = "export default {\n  forbidden: [{ name: 'm', severity: 'error', from: { path: '^a/' }, to: { path: '^d/' } }],\n} satisfies object;\n";
    const out = scan({ '.dependency-cruiser.json': json, '.dependency-cruiser.jsonc': jsonc, '.dependency-cruiser.mjs': esm });
    expect(out.proposals.map((p) => p.fragment)).toMatchObject([
      { name: 'dependency-cruiser:j', to: ['b/**'] },
      { name: 'dependency-cruiser:c', to: ['c/**'] },
      { name: 'dependency-cruiser:m', to: ['d/**'] },
    ]);
    expect(out.proposals[1].evidence[0].line).toBe(5);
  });

  it.each([
    ['warn', "{ name: 'n', severity: 'warn', from: {}, to: { path: '^a/' } }", 'severity is not "error"'],
    ['info', "{ name: 'n', severity: 'info', from: {}, to: { path: '^a/' } }", 'severity is not "error"'],
    ['ignore', "{ name: 'n', severity: 'ignore', from: {}, to: { path: '^a/' } }", 'severity is not "error"'],
    ['unset (the default is warn)', "{ name: 'n', from: {}, to: { path: '^a/' } }", 'severity is not set'],
  ])('SCAN-02 keeps a %s severity rule in dependency-cruiser', (_label, rule, why) => {
    const out = scan({ '.dependency-cruiser.js': wrap(rule) });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining(why)]);
  });

  it.each([
    ['circular', "to: { circular: true }", '"circular"'],
    ['dependencyTypes', "to: { path: '^a/', dependencyTypes: ['npm'] }", '"dependencyTypes"'],
    ['orphan', "from: { orphan: true }, to: { path: '^a/' }", '"orphan"'],
    ['reachable', "to: { path: '^a/', reachable: false }", '"reachable"'],
    ['couldNotResolve', "to: { couldNotResolve: true }", '"couldNotResolve"'],
    ['to.pathNot', "to: { path: '^a/', pathNot: '^a/ok/' }", '"pathNot"'],
    ['via', "to: { path: '^a/', via: { path: '^x/' } }", '"via"'],
    ['license', "to: { license: ['GPL'] }", '"license"'],
    ['a rule-level scope', "scope: 'folder', to: { path: '^a/' }", '"scope"'],
  ])('SCAN-02 skips a rule that uses %s and names it', (_label, body, why) => {
    const out = scan({ '.dependency-cruiser.js': wrap(`    { name: 'n', severity: 'error', from: {}, ${body} }`) });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining(why)]);
  });

  it('SCAN-02 skips a rule whose regex has no exact glob form and says why', () => {
    const out = scan({ '.dependency-cruiser.js': wrap("    { name: 'n', severity: 'error', from: {}, to: { path: '^src/[a-z]+/' } }") });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('"to.path": the pattern uses a character class')]);
  });

  it('SCAN-02 lists an extends preset and a nested config as skipped, not imported', () => {
    const out = scan({
      '.dependency-cruiser.js': `module.exports = { extends: 'dependency-cruiser/configs/recommended', forbidden: [] };\n`,
      'packages/web/.dependency-cruiser.js': wrap(OK),
    });
    expect(out.proposals).toEqual([]);
    expect(reasons(out).sort()).toEqual([expect.stringContaining('extends a preset'), expect.stringContaining('not at the project root')].sort());
  });

  it('SCAN-02 imports the literal rules and lists the others when one rule is not plain data', () => {
    const body = `const base = [];\nmodule.exports = { forbidden: [\n${OK},\n  makeRule('x'),\n  ...base,\n  { name: 'm', severity: 'error', from: { path: someVar }, to: { path: '^z/' } },\n  { name: 'sp', severity: 'error', ...extra, from: {}, to: { path: '^z/' } },\n] };\n`;
    const out = scan({ '.dependency-cruiser.js': body });
    expect(out.proposals).toHaveLength(1);
    expect(reasons(out)).toEqual([
      expect.stringContaining('uses a function call'),
      expect.stringContaining('uses a spread'),
      expect.stringContaining('"from.path" is not a plain pattern'),
      expect.stringContaining('uses a spread'),
    ]);
  });

  it('SCAN-02 lists a malformed config as skipped and does not crash (dependency-cruiser)', () => {
    const out = scan({ '.dependency-cruiser.js': 'module.exports = { forbidden: [ { name: ', '.dependency-cruiser.json': '{ "forbidden": [ ' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toHaveLength(2);
    expect(reasons(out)[0]).toContain('could not be read as plain data');
  });

  it('SCAN-02 lists a rules list that is not plain data as skipped', () => {
    const out = scan({ '.dependency-cruiser.js': 'module.exports = { forbidden: buildRules() };\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('uses a function call')]);
  });

  it('SCAN-02 reads a config without running it (dependency-cruiser)', () => {
    const r = repo();
    const marker = join(r.dir, 'pwned.txt');
    r.write({ '.dependency-cruiser.js': `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');\nprocess.exit(1);\n${wrap(OK)}` });
    const out = depcruiseRules.run(ctxFor(r));
    expect(existsSync(marker)).toBe(false);
    expect(out.proposals).toHaveLength(1);
  });

  it('SCAN-02 does not read a symlinked config (dependency-cruiser)', () => {
    const r = repo({ 'real.js': wrap(OK) });
    let linked = true;
    try {
      symlinkSync(join(r.dir, 'real.js'), join(r.dir, '.dependency-cruiser.js'));
    } catch {
      linked = false; // Windows without link rights: the file is simply absent, which must also yield nothing.
    }
    const out = depcruiseRules.run(ctxFor(r));
    expect(out.proposals).toEqual([]);
    expect(linked ? out.partial : true).toBe(true);
  });

  it('SCAN-02 strips terminal escapes and bidi overrides from the comment and the rule name', () => {
    const dirty = `${ESC}[31mred${ESC}[0m ${BIDI}evil\nnext line`;
    const rule = `    { name: ${JSON.stringify(`bad${ESC}[2Jname`)}, comment: ${JSON.stringify(dirty)}, severity: 'error', from: {}, to: { path: '^a/' } }`;
    const [p] = scan({ '.dependency-cruiser.js': wrap(rule) }).proposals;
    expect(p.kind === 'architecture.forbidden' && p.fragment.message).toBe('red evil next line (from .dependency-cruiser.js line 3)');
    expect(p.title).toBe('Block imports from ** to a/** (dependency-cruiser rule "badname").');
    expect(JSON.stringify(p)).not.toContain(ESC);
    expect(JSON.stringify(p)).not.toContain(BIDI);
    expect(p.kind === 'architecture.forbidden' && p.fragment.name).toBe('dependency-cruiser:bad-2Jname');
  });

  it('SCAN-02 gives the same output on every run (dependency-cruiser)', () => {
    const r = repo({ '.dependency-cruiser.js': wrap(OK, "    { name: 'b', severity: 'error', from: {}, to: { path: '^b/' } }") });
    const a = depcruiseRules.run(ctxFor(r));
    const b = depcruiseRules.run(ctxFor(r));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
