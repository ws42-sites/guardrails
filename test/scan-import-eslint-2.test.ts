import { describe, expect, it } from 'vitest';
import { eslintRules } from '../src/scan/importers/eslint.js';
import { repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const zoneCfg = (target: string) => `{\n  "rules": {\n    "import/no-restricted-paths": ["error", { "zones": [{ "target": "${target}", "from": "src/db" }] }]\n  }\n}\n`;
const scan = (files: Record<string, string>) => eslintRules.run(ctxFor(repo(files)));
const reasons = (out: ReturnType<typeof scan>) => (out.skipped ?? []).map((s) => s.reason);

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it.each(['src/[ab]/ui', 'src/ui/[!x]*', 'src/!(a)/ui', 'src/a,b', 'src/{a..c}', 'src/{a,b'])('SCAN-02 skips the zone path %s because Guardrails reads its glob differently', (target) => {
    const out = scan({ '.eslintrc.json': zoneCfg(target) });
    expect(out.proposals).toHaveLength(0);
    expect(reasons(out)).toEqual(['This zone stays in ESLint: it uses glob syntax Guardrails cannot translate exactly.']);
  });

  it.each(['src/**/ui', 'src/*.ts', 'src/{a,b}/ui', 'src/ui?', 'src/(app)/ui'])('SCAN-02 keeps the zone path %s, which means the same in Guardrails', (target) => {
    const out = scan({ '.eslintrc.json': zoneCfg(target) });
    expect(out.proposals).toHaveLength(1);
    expect(reasons(out)).toEqual([]);
  });

  it('SCAN-02 imports nothing for a rule set more than once with different severities in one config', () => {
    const cfg = `export default [\n  { rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'a', from: 'b' }] }] } },\n  { rules: { 'import/no-restricted-paths': 'off' } },\n];\n`;
    const out = scan({ 'eslint.config.js': cfg });
    expect(out.proposals).toHaveLength(0);
    expect(reasons(out)).toEqual(Array(2).fill('import/no-restricted-paths is set more than once in this config; Guardrails cannot tell which setting wins.'));
  });

  it('SCAN-02 imports a rule repeated with identical settings once, and judges each rule key on its own', () => {
    const same = "['error', { zones: [{ target: 'a', from: 'b' }] }]";
    const cfg = `export default [\n  { rules: { 'import/no-restricted-paths': ${same} } },\n  { rules: { 'import/no-restricted-paths': ${same}, 'no-restricted-imports': 'error' } },\n  { rules: { 'no-restricted-imports': 'off' } },\n];\n`;
    const out = scan({ 'eslint.config.js': cfg });
    expect(out.proposals).toHaveLength(1);
    expect(reasons(out)).toHaveLength(2);
    expect(reasons(out).every((r) => r.startsWith('no-restricted-imports is set more than once'))).toBe(true);
  });

  it('SCAN-02 imports no zones when the same rule is set twice with the same severity but different zones', () => {
    const entry = (t: string) => `  { rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: '${t}', from: 'z' }] }] } }`;
    const out = scan({ 'eslint.config.js': `export default [\n${entry('a')},\n${entry('c')},\n];\n` });
    expect(out.proposals).toHaveLength(0);
    expect(reasons(out)).toEqual(Array(2).fill('import/no-restricted-paths is set more than once in this config; Guardrails cannot tell which setting wins.'));
  });

  it('SCAN-02 names a zone by its content, so reordering zones keeps every name', () => {
    const names = (zones: string[]) => {
      const cfg = `{ "rules": { "import/no-restricted-paths": ["error", { "zones": [${zones.join(', ')}] }] } }`;
      return scan({ '.eslintrc.json': cfg }).proposals.map((p) => (p.kind === 'architecture.forbidden' ? p.fragment.name : '')).sort();
    };
    const a = '{ "target": "a", "from": "b" }';
    const c = '{ "target": "c", "from": "d" }';
    expect(names([a, c])).toEqual(names([c, a]));
    expect(new Set(names([a, c])).size).toBe(2);
  });
});
