import { describe, expect, it } from 'vitest';
import { eslintRules } from '../src/scan/importers/eslint.js';
import { repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const RULES = "{ rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/ui', from: 'src/db' }] }] } }";
const flat = (...entries: string[]) => `export default [\n${entries.map((e) => `  ${e},`).join('\n')}\n];\n`;
const SRC = { 'src/ui/a.ts': 'export {};\n', 'src/db/b.ts': 'export {};\n' };
const scan = (files: Record<string, string>) => eslintRules.run(ctxFor(repo({ ...SRC, ...files })));
const reasons = (out: ReturnType<typeof scan>) => (out.skipped ?? []).map((s) => s.reason);
const frag = (out: ReturnType<typeof scan>) => {
  const p = out.proposals[0];
  if (p?.kind !== 'architecture.forbidden') throw new Error('no forbidden proposal');
  return p.fragment;
};
const legacy = (extra: object = {}) => JSON.stringify({ rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/ui', from: 'src/db' }] }] }, ...extra });
const GEN = { 'src/ui/gen/g.ts': 'export {};\n' };

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 imports the zone from a flat config that ignores dist and coverage, with no exceptions', () => {
    const out = scan({ 'eslint.config.js': flat("{ ignores: ['dist/**', 'coverage/**'] }", RULES) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
    expect(out.skipped ?? []).toEqual([]);
  });

  it('SCAN-02 adds ignored files that sit inside the zone to its except list and says so', () => {
    const out = scan({ ...GEN, 'eslint.config.js': flat("{ name: 'ignored', ignores: ['src/ui/gen/**', 'dist/'] }", RULES) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out).except).toEqual(['src/ui/gen/**', 'dist/**']);
    expect(out.proposals[0].detail).toContain('Files ESLint ignores (src/ui/gen/**, dist/**) are listed as exceptions');
  });

  it('SCAN-02 never lets ESLint ignores reach the protected side of a zone', () => {
    const out = scan({ 'src/db/gen/x.ts': 'export {};\n', 'eslint.config.js': flat("{ ignores: ['src/db/**'] }", RULES) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
  });

  it('SCAN-02 treats only an entry with nothing but ignores as global, not a scoped entry or a rule option', () => {
    const scoped = "{ files: ['src/**'], ignores: ['src/ui/gen/**'] }";
    const option = "{ rules: { 'some/rule': ['error', { ignores: ['src/ui/gen/**'] }] } }";
    const out = scan({ ...GEN, 'eslint.config.js': flat(scoped, option, RULES) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
  });

  it('SCAN-02 does not treat a spread entry with ignores as global, because its other keys are unknown', () => {
    const out = scan({ ...GEN, 'eslint.config.js': flat("{ ...base, ignores: ['src/ui/gen/**'] }", RULES) });
    expect(out.proposals).toHaveLength(1);
    expect(frag(out)).not.toHaveProperty('except');
  });

  it('SCAN-02 still skips a rule that a rule-bearing entry narrows with ignores', () => {
    const out = scan({ 'eslint.config.js': flat("{ ignores: ['x/**'], rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/ui', from: 'src/db' }] }] } }") });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('applies only to some files')]);
  });

  it.each([
    ['a flat negation', 'eslint.config.js', flat("{ ignores: ['dist/**', '!dist/keep'] }", RULES)],
    ['a computed flat list', 'eslint.config.js', flat('{ ignores: buildIgnores() }', RULES)],
    ['a legacy ignorePatterns negation', '.eslintrc.json', legacy({ ignorePatterns: ['!keep'] })],
    ['a nested ignorePatterns', '.eslintrc.json', legacy({ overrides: [{ files: ['*.ts'], ignorePatterns: ['x'] }] })],
  ])('SCAN-02 skips the zone when %s cannot be translated exactly', (_label, file, body) => {
    const out = scan({ [file]: body });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('cannot translate exactly')]);
  });

  it('SCAN-02 reads legacy ignorePatterns with gitignore meaning: a bare name at any depth, a rooted one from the root only', () => {
    const anywhere = scan({ ...GEN, '.eslintrc.json': legacy({ ignorePatterns: ['gen'] }) });
    expect(frag(anywhere).except).toEqual(['**/gen', '**/gen/**']);
    const rooted = scan({ ...GEN, '.eslintrc.json': legacy({ ignorePatterns: ['/gen', 'dist/'] }) });
    expect(frag(rooted)).not.toHaveProperty('except');
  });

  it('SCAN-02 reads .eslintignore lines, skipping comments and blanks, for a legacy config only', () => {
    const ignore = '# generated code\n\nsrc/ui/gen/\n';
    const out = scan({ ...GEN, '.eslintrc.json': legacy(), '.eslintignore': ignore });
    expect(frag(out).except).toEqual(['src/ui/gen/**']);
    const flatCfg = scan({ ...GEN, 'eslint.config.js': flat(RULES), '.eslintignore': ignore });
    expect(frag(flatCfg)).not.toHaveProperty('except');
  });

  it('SCAN-02 skips the zone when .eslintignore negates a pattern', () => {
    const out = scan({ '.eslintrc.json': legacy(), '.eslintignore': 'dist\n!dist/keep.ts\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('re-includes files with "!"')]);
  });

  it('SCAN-02 reads package.json eslintConfig ignorePatterns and eslintIgnore', () => {
    const rules = { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/ui', from: 'src/db' }] }] };
    const viaConfig = scan({ ...GEN, 'package.json': JSON.stringify({ name: 'x', eslintConfig: { rules, ignorePatterns: ['gen/'] } }) });
    expect(frag(viaConfig).except).toEqual(['**/gen/**']);
    const viaIgnore = scan({ ...GEN, 'package.json': JSON.stringify({ name: 'x', eslintConfig: { rules }, eslintIgnore: ['src/ui/gen'] }) });
    expect(frag(viaIgnore).except).toEqual(['src/ui/gen', 'src/ui/gen/**']);
  });

  it('SCAN-02 says plainly why a zone was not imported when ignores cannot be translated', () => {
    const out = scan({ 'eslint.config.js': flat("{ ignores: ['!x'] }", RULES) });
    expect(reasons(out)).toEqual([
      'This config exempts some files from ESLint in a way Guardrails cannot translate exactly ("!x": it re-includes files with "!"), so its zones are not imported.',
    ]);
  });

  it('SCAN-02 stays quiet about ignores in a config that has no rule to import', () => {
    const out = scan({ 'eslint.config.js': flat("{ ignores: ['!x'] }", "{ rules: { semi: 'error' } }") });
    expect([out.proposals, out.skipped]).toEqual([[], []]);
  });

  it('SCAN-02 reads the globalIgnores helper as a global ignores entry', () => {
    const out = scan({ ...GEN, 'eslint.config.js': flat("globalIgnores(['src/ui/gen/'])", RULES) });
    expect(frag(out).except).toEqual(['src/ui/gen/**']);
  });

  it('SCAN-02 skips the zone when globalIgnores is not plain data or is nested', () => {
    const computed = scan({ ...GEN, 'eslint.config.js': flat('globalIgnores(buildIgnores())', RULES) });
    expect(computed.proposals).toEqual([]);
    expect(reasons(computed)).toEqual([expect.stringContaining('cannot translate exactly')]);
    const nested = scan({ ...GEN, 'eslint.config.js': flat("{ plugins: { x: globalIgnores(['src/ui/gen/']) } }", RULES) });
    expect(nested.proposals).toEqual([]);
  });

  it('SCAN-02 exempts the whole folder tree ESLint skips when a flat ignores glob matches a folder', () => {
    const deep = { ...GEN, 'src/ui/gen/deep/h.ts': 'export {};' };
    const star = scan({ ...deep, 'eslint.config.js': flat("{ ignores: ['src/ui/gen/*'] }", RULES) });
    expect(frag(star).except).toEqual(['src/ui/gen/*', 'src/ui/gen/*/**']);
    const anywhere = scan({ ...deep, 'eslint.config.js': flat("{ ignores: ['**/gen'] }", RULES) });
    expect(frag(anywhere).except).toEqual(['**/gen', '**/gen/**']);
  });
});
