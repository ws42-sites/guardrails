import { describe, expect, it } from 'vitest';
import { readBaseline } from '../src/baseline.js';
import { depcruiseRules } from '../src/scan/importers/depcruise.js';
import { run } from '../src/runner.js';
import { confirm, readText, reviewed } from './helpers/scan-confirm.js';
import { BASE_CONFIG } from './helpers/repo.js';

const RULE = { forbidden: [{ name: 'no-ui-db', comment: 'UI must not touch the database', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }] };
const FILES = {
  '.dependency-cruiser.json': JSON.stringify(RULE),
  'src/db/store.ts': 'export const store = 1;\n',
  'src/ui/old.ts': "import { store } from '../db/store';\nexport const old = store;\n",
};
const arch = (dir: string) => run({ cwd: dir, base: null, only: ['arch'], knip: false });

describe('CONFIRM-02 confirm adds without overwriting, validates the config, baselines imported rules and logs every decision', () => {
  it('CONFIRM-02 baselines the imported rule\'s old violations, so they are known and only a new one blocks', async () => {
    const { r, file, digest, producers } = reviewed([], BASE_CONFIG, FILES, [depcruiseRules]);
    const rule = file.proposals.find((p) => p.kind === 'architecture.forbidden');
    expect(rule?.source).toBe('imported');
    // Not enforced until a human confirms it.
    expect((await arch(r.dir)).counts.block).toBe(0);

    const res = await confirm(r.dir, { accept: [rule?.id ?? ''], digest, producers });
    expect([res.baselined, res.baselineError, res.configChanged]).toEqual([1, undefined, true]);
    const after = await arch(r.dir);
    expect([after.counts.block, after.counts.known]).toEqual([0, 1]);

    r.write({ 'src/ui/fresh.ts': "import { store } from '../db/store';\nexport const fresh = store;\n" });
    const again = await arch(r.dir);
    expect([again.counts.block, again.counts.known]).toEqual([1, 1]);
    expect(again.findings.find((f) => !f.known)?.file).toBe('src/ui/fresh.ts');
  }, 60_000);

  it('CONFIRM-02 keeps existing baseline entries and adds nothing when the rule has no existing violations', async () => {
    const files = { ...FILES, '.guardrails/baseline.json': JSON.stringify({ version: 1, entries: [{ rule: 'DOCS-1', file: 'x.md', fingerprint: 'abc' }] }) };
    const clean = { ...files, 'src/ui/old.ts': 'export const old = 1;\n' };
    const { r, file, digest, producers } = reviewed([], BASE_CONFIG, clean, [depcruiseRules]);
    const rule = file.proposals.find((p) => p.kind === 'architecture.forbidden');
    const before = readText(r.dir, '.guardrails/baseline.json');
    const res = await confirm(r.dir, { accept: [rule?.id ?? ''], digest, producers });
    expect(res.baselined).toBe(0);
    expect(readText(r.dir, '.guardrails/baseline.json')).toBe(before);
    expect(readBaseline(r.dir, '.guardrails/baseline.json').entries).toHaveLength(1);
  }, 60_000);

  it('CONFIRM-02 does not baseline when ARCH-1 is switched off', async () => {
    const off = { ...BASE_CONFIG, rules: { 'ARCH-1': 'off' } };
    const { r, file, digest, producers } = reviewed([], off, FILES, [depcruiseRules]);
    const rule = file.proposals.find((p) => p.kind === 'architecture.forbidden');
    const res = await confirm(r.dir, { accept: [rule?.id ?? ''], digest, producers });
    expect([res.baselined, readText(r.dir, '.guardrails/baseline.json')]).toEqual([0, null]);
  });
});
