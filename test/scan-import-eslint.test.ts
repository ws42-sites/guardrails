import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eslintRules } from '../src/scan/importers/eslint.js';
import { proposalSchema, stamp } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { BIDI, ESC, ctxFor } from './helpers/scan-import.js';

const rc = (rule: string, zones: string, extra = '') => `{\n  "rules": {\n    "${rule}": ["error", { "zones": [${zones}]${extra} }]\n  }\n}\n`;
const ZONE = '{ "target": "./src/ui", "from": "./src/db", "message": "UI must not read the database" }';
const scan = (files: Record<string, string>) => eslintRules.run(ctxFor(repo(files)));
const reasons = (out: ReturnType<typeof scan>) => (out.skipped ?? []).map((s) => s.reason);
const frag = (out: ReturnType<typeof scan>, i = 0) => {
  const p = out.proposals[i];
  if (p?.kind !== 'architecture.forbidden') throw new Error('no forbidden proposal');
  return p.fragment;
};

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 imports a no-restricted-paths zone as a forbidden rule with a valid proposal', () => {
    const out = scan({ '.eslintrc.json': rc('import/no-restricted-paths', ZONE) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).toEqual({
      name: 'eslint:no-restricted-paths:0a566290',
      from: ['src/ui', 'src/ui/**'],
      to: ['src/db', 'src/db/**'],
      message: 'UI must not read the database (from .eslintrc.json line 3)',
    });
    expect(out.proposals[0]).toMatchObject({
      source: 'imported',
      confidence: 'high',
      recommended: true,
      tool: 'eslint',
      title: 'Block imports from src/ui, src/ui/** to src/db, src/db/** (ESLint import/no-restricted-paths zone).',
      evidence: [{ path: '.eslintrc.json', line: 3, endLine: 3 }],
    });
    expect(proposalSchema.safeParse(stamp(out.proposals[0])).success).toBe(true);
  });

  it('SCAN-02 reads a flat config with numeric severity, import-x, array paths, globs and a relative basePath', () => {
    const cfg = `export default [\n  { rules: { 'import-x/no-restricted-paths': [2, { basePath: './pkg/', zones: [\n    { target: ['./a', 'b/**/*.ts'], from: 'c/' },\n    { target: 'd', from: 'e' },\n  ] }] } },\n];\n`;
    const out = scan({ 'eslint.config.mjs': cfg });
    expect(out.proposals.map((p) => p.kind === 'architecture.forbidden' && p.fragment)).toMatchObject([
      { name: 'eslint:no-restricted-paths:942460a6', from: ['pkg/a', 'pkg/a/**', 'pkg/b/**/*.ts'], to: ['pkg/c', 'pkg/c/**'] },
      { name: 'eslint:no-restricted-paths:c372d29f', from: ['pkg/d', 'pkg/d/**'], to: ['pkg/e', 'pkg/e/**'] },
    ]);
    expect(out.proposals[1].evidence[0].line).toBe(4);
  });

  it('SCAN-02 imports from package.json eslintConfig and from a JS legacy config', () => {
    const pkg = JSON.stringify({ name: 'x', eslintConfig: { rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/a', from: 'src/b' }] }] } } }, null, 2);
    const js = `module.exports = { rules: { 'import/no-restricted-paths': 'error' } };\n`;
    const out = scan({ 'package.json': pkg, '.eslintrc.js': js });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out).message).toContain('(from package.json line');
  });

  it.each([
    ['warn', '"warn"', 'set to warn'],
    ['1', '1', 'set to warn'],
  ])('SCAN-02 keeps a %s zone rule in ESLint as a warning', (_l, sev, why) => {
    const out = scan({ '.eslintrc.json': `{ "rules": { "import/no-restricted-paths": [${sev}, { "zones": [${ZONE}] }] } }` });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining(why)]);
  });

  it('SCAN-02 imports from package.json that has its own files field', () => {
    const pkg = JSON.stringify({ name: 'x', files: ['dist'], eslintConfig: { rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/a', from: 'src/b' }] }] } } }, null, 2);
    const out = scan({ 'package.json': pkg });
    expect(out.proposals).toHaveLength(1);
    expect(out.skipped ?? []).toEqual([]);
  });

  it('SCAN-02 ignores a rule that is off', () => {
    const out = scan({ '.eslintrc.json': `{ "rules": { "import/no-restricted-paths": ["off", { "zones": [${ZONE}] }], "import-x/no-restricted-paths": 0 } }` });
    expect([out.proposals, out.skipped]).toEqual([[], []]);
  });

  it.each([
    ['an except list', '{ "target": "a", "from": "b", "except": ["./b/ok"] }', 'means allowed imports'],
    ['an absolute path', '{ "target": "/abs/a", "from": "b" }', 'absolute'],
    ['a windows path', '{ "target": "C:/a", "from": "b" }', 'absolute'],
    ['a ".." path', '{ "target": "../a", "from": "b" }', '".."'],
    ['a negated path', '{ "target": "a", "from": "!b" }', 'negated'],
    ['an unknown zone key', '{ "target": "a", "from": "b", "importNames": ["x"] }', '"importNames"'],
    ['no from', '{ "target": "a" }', 'not plain text'],
  ])('SCAN-02 skips a zone with %s', (_l, zone, why) => {
    const out = scan({ '.eslintrc.json': rc('import/no-restricted-paths', `${zone}, ${ZONE}`) });
    expect(out.proposals).toHaveLength(1);
    expect(reasons(out)).toEqual([expect.stringContaining(why)]);
    expect(out.skipped?.[0].evidence.line).toBe(3);
  });

  it('SCAN-02 skips every zone when basePath is absolute', () => {
    const out = scan({ '.eslintrc.json': rc('import/no-restricted-paths', ZONE, ', "basePath": "/srv/app"') });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('basePath')]);
  });

  it.each(['no-restricted-imports', '@nx/enforce-module-boundaries', 'boundaries/element-types'])('SCAN-02 lists %s as enforced by ESLint itself', (rule) => {
    const out = scan({ '.eslintrc.json': `{ "rules": { "${rule}": ["error", { "patterns": ["../*"] }] } }` });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([`ESLint enforces ${rule} itself; Guardrails proposes locking the ESLint config instead.`]);
  });

  it('SCAN-02 lists YAML and non-JSON .eslintrc files as not read yet', () => {
    const out = scan({ '.eslintrc.yml': 'rules:\n  import/no-restricted-paths: error\n', '.eslintrc': 'rules:\n  semi: error\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('YAML ESLint configs are not read yet'), expect.stringContaining('YAML ESLint configs are not read yet')]);
  });

  it('SCAN-02 lists a nested config with an import rule as skipped', () => {
    const out = scan({ 'packages/a/.eslintrc.json': rc('import/no-restricted-paths', ZONE), 'packages/b/.eslintrc.json': '{ "rules": { "semi": "error" } }' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('below the project root')]);
  });

  it('SCAN-02 does not import a rule that a files or ignores scope narrows', () => {
    const legacy = `{ "overrides": [ { "files": ["src/**"], "rules": { "import/no-restricted-paths": ["error", { "zones": [${ZONE}] }] } } ] }`;
    const flat = `export default [{ ignores: ['x/**'], rules: { 'import/no-restricted-paths': ['error', { zones: [] }] } }];\n`;
    const out = scan({ '.eslintrc.json': legacy, 'eslint.config.js': flat });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toHaveLength(2);
    expect(reasons(out)[0]).toContain('applies only to some files');
  });

  it('SCAN-02 lists a malformed config as skipped and does not crash (ESLint)', () => {
    const out = scan({ 'eslint.config.js': 'export default [ { rules: ', '.eslintrc.json': '{ "rules": ' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toHaveLength(2);
    expect(reasons(out)[1]).toContain('could not be read as plain data');
  });

  it('SCAN-02 imports the literal zones and lists the rest when a zone is not plain data', () => {
    const cfg = `const here = 'src/x';\nexport default [{ rules: { 'import/no-restricted-paths': ['error', { zones: [\n  { target: 'a', from: 'b' },\n  { target: here, from: 'c' },\n  ...more,\n  makeZone(),\n] }] } }];\n`;
    const out = scan({ 'eslint.config.js': cfg });
    expect(out.proposals).toHaveLength(1);
    expect(reasons(out)).toEqual([
      expect.stringContaining('a zone path is not plain text'),
      expect.stringContaining('uses a spread'),
      expect.stringContaining('uses a function call'),
    ]);
  });

  it('SCAN-02 reads a config without running it (ESLint)', () => {
    const r = repo();
    const marker = join(r.dir, 'pwned.txt');
    const cfg = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');\nprocess.exit(1);\nmodule.exports = [{ rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'a', from: 'b' }] }] } }];\n`;
    r.write({ 'eslint.config.cjs': cfg });
    const out = eslintRules.run(ctxFor(r));
    expect(existsSync(marker)).toBe(false);
    expect(out.proposals).toHaveLength(1);
  });

  it('SCAN-02 does not read a symlinked config (ESLint)', () => {
    const r = repo({ 'real.json': rc('import/no-restricted-paths', ZONE) });
    let linked = true;
    try {
      symlinkSync(join(r.dir, 'real.json'), join(r.dir, '.eslintrc.json'));
    } catch {
      linked = false; // No link rights on this machine: the config is simply absent, which must also yield nothing.
    }
    const out = eslintRules.run(ctxFor(r));
    expect(out.proposals).toEqual([]);
    expect(linked ? out.partial : true).toBe(true);
  });

  it('SCAN-02 strips terminal escapes and bidi overrides from the zone message', () => {
    const dirty = `${ESC}[31mred${ESC}[0m ${BIDI}evil\nnext`;
    const zone = `{ "target": "a", "from": "b", "message": ${JSON.stringify(dirty)} }`;
    const out = scan({ '.eslintrc.json': rc('import/no-restricted-paths', zone) });
    expect(frag(out).message).toBe('red evil next (from .eslintrc.json line 3)');
    expect(JSON.stringify(out)).not.toContain(ESC);
    expect(JSON.stringify(out)).not.toContain(BIDI);
  });

  it('SCAN-02 gives the same output on every run (ESLint)', () => {
    const r = repo({ '.eslintrc.json': rc('import/no-restricted-paths', `${ZONE}, { "target": "c", "from": "d" }`), '.eslintrc.yml': 'a: 1\n' });
    expect(JSON.stringify(eslintRules.run(ctxFor(r)))).toBe(JSON.stringify(eslintRules.run(ctxFor(r))));
  });
});
