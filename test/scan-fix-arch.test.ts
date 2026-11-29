import { describe, expect, it } from 'vitest';
import { checkArch } from '../src/checks/arch.js';
import { depcruiseRules } from '../src/scan/importers/depcruise.js';
import { eslintRules } from '../src/scan/importers/eslint.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const NL = String.fromCharCode(10);
const lines = (...l: string[]) => l.join(NL) + NL;

describe('ARCH-01 import boundaries come from config (dependency-cruiser)', () => {
  it('ARCH-01 reports an imported rule under its whole name, so two rules on one file and target stay apart', async () => {
    const r = repo({
      'src/db/store.ts': 'export const store = 1;' + NL,
      'src/ui/page.ts': lines("import { store } from '../db/store';", 'export const page = store;'),
    }, {
      ...BASE_CONFIG,
      architecture: {
        forbidden: [
          { name: 'dependency-cruiser:no-ui-to-db', from: ['src/ui/**'], to: ['src/db/**'], message: 'First.' },
          { name: 'dependency-cruiser:no-page-to-store', from: ['src/ui/page.ts'], to: ['src/db/store.ts'], message: 'Second.' },
        ],
      },
    });
    const v = (await checkArch(r.ctx())).violations;
    expect(v.map((x) => x.message).sort()).toEqual([
      'imports src/db/store.ts, crossing boundary "dependency-cruiser:no-page-to-store". Second.',
      'imports src/db/store.ts, crossing boundary "dependency-cruiser:no-ui-to-db". First.',
    ]);
    expect(new Set(v.map((x) => x.fingerprint)).size).toBe(2);
  }, 60_000);
});

const wrap = (rule: string, extra = '') => lines('module.exports = {', extra + '  forbidden: [', rule, '  ],', '};');
const RULE = "    { name: 'a', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }";

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it.each([
    ['exclude', "  options: { exclude: 'src/.*legacy' }," + NL],
    ['doNotFollow', "  options: { doNotFollow: { path: '^src/[a-z]+/' } }," + NL],
  ])('SCAN-02 skips a dependency-cruiser config that leaves files out through %s that has no exact glob form', (_k, extra) => {
    const out = depcruiseRules.run(ctxFor(repo({ '.dependency-cruiser.js': wrap(RULE, extra) })));
    expect(out.proposals).toHaveLength(0);
    expect(out.skipped?.[0].reason).toContain('leaves some files out of dependency-cruiser');
  });

  it('SCAN-02 imports the same dependency-cruiser rule when nothing is left out', () => {
    expect(depcruiseRules.run(ctxFor(repo({ '.dependency-cruiser.js': wrap(RULE) }))).proposals).toHaveLength(1);
  });

  const zone = (t: string, f: string) => `{ target: '${t}', from: '${f}' }`;
  const flat = (...entries: string[]) => lines('export default [', entries.join(',' + NL), '];');
  const imp = (z: string) => `  { rules: { 'import/no-restricted-paths': ['error', { zones: [${z}] }] } }`;

  it('SCAN-02 skips ESLint zones when a global ignores entry has no exact glob form', () => {
    const files = { 'eslint.config.js': flat("  { ignores: ['!src/keep'] }", imp(zone('src/ui', 'src/db'))) };
    const out = eslintRules.run(ctxFor(repo(files)));
    expect(out.proposals).toHaveLength(0);
    expect(out.skipped?.[0].reason).toContain('exempts some files from ESLint');
  });

  it('SCAN-02 skips ESLint zones in a legacy config when .eslintignore has no exact glob form', () => {
    const body = JSON.stringify({ rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: 'src/ui', from: 'src/db' }] }] } });
    const out = eslintRules.run(ctxFor(repo({ '.eslintrc.json': body, '.eslintignore': '!src/keep' + NL })));
    expect(out.proposals).toHaveLength(0);
    expect(out.skipped?.[0].reason).toContain('exempts some files from ESLint');
  });

});
