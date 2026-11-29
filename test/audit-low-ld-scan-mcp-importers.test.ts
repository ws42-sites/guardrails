import { describe, expect, it } from 'vitest';
import { depcruiseRules } from '../src/scan/importers/depcruise.js';
import { eslintRules } from '../src/scan/importers/eslint.js';
import { repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const rule = "    { name: 'no-ui-db', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }";
const cruiser = (options: string) => `module.exports = {\n  options: {\n${options}\n  },\n  forbidden: [\n${rule}\n  ],\n};\n`;
const cruise = (files: Record<string, string>) => depcruiseRules.run(ctxFor(repo(files)));
const lint = (files: Record<string, string>) => eslintRules.run(ctxFor(repo(files)));
const reasons = (out: { skipped?: { reason: string }[] }) => (out.skipped ?? []).map((s) => s.reason);

const zone = (scope: string) =>
  `export default [\n  {\n    ${scope}\n    rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: './src/ui', from: './src/db' }] }] },\n  },\n];\n`;

describe('ARCH-01 imported boundaries keep their rules when the config uses common patterns, and say plainly when they cannot', () => {
  it('ARCH-01 reads a hand-written (^|/)name(/|$) exclude, and names the line of one it cannot read', () => {
    const ok = cruise({ '.dependency-cruiser.cjs': cruiser("    exclude: { path: '(^|/)(dist|coverage)(/|$)' },"), 'src/ui/a.ts': 'export {};\n' });
    expect(ok.proposals).toHaveLength(1);
    expect(reasons(ok)).toEqual([]);

    const bad = cruise({ '.dependency-cruiser.cjs': cruiser("    exclude: { path: '(^|/)d[i]st(/|$)' },") });
    expect(bad.proposals).toEqual([]);
    expect(reasons(bad)[0]).toContain('line 3');
  });

  it('ARCH-01 reads a **/*.ts files scope when every source file is TypeScript, but not when other source files would be left out', () => {
    const ts = { 'src/ui/a.ts': 'export {};\n', 'src/db/b.ts': 'export {};\n' };
    const all = lint({ 'eslint.config.js': zone("files: ['**/*.ts'],"), ...ts });
    expect([all.proposals.length, reasons(all)]).toEqual([1, []]);
    const some = lint({ 'eslint.config.js': zone("files: ['**/*.ts'],"), ...ts, 'src/ui/c.js': 'export {};\n' });
    expect(some.proposals).toEqual([]);
    expect(reasons(some)[0]).toContain('applies only to some files');
  });

  it('ARCH-01 lists a config that only has allowed rules as left alone', () => {
    const out = cruise({ '.dependency-cruiser.json': JSON.stringify({ allowed: [{ from: {}, to: {} }] }, null, 2) });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('"allowed" rules')]);
  });

  it('ARCH-01 skips a zone whose target ESLint ignores completely, and keeps one where some files are still linted', () => {
    const ignored = "export default [\n  { ignores: ['src/legacy/**'] },\n  { rules: { 'import/no-restricted-paths': ['error', { zones: [{ target: './src/legacy', from: './src/db' }] }] } },\n];\n";
    const out = lint({ 'eslint.config.js': ignored, 'src/legacy/a.ts': 'export {};\n', 'src/db/x.ts': 'export {};\n' });
    expect(out.proposals).toEqual([]);
    expect(reasons(out)).toEqual([expect.stringContaining('ESLint ignores all of these files')]);
    const partly = ignored.replace("'src/legacy/**'", "'src/legacy/gen/**'");
    const mixed = lint({ 'eslint.config.js': partly, 'src/legacy/a.ts': 'export {};', 'src/legacy/gen/b.ts': 'export {};' });
    expect(mixed.proposals).toHaveLength(1);
  });
});
