import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ report: '' }));

vi.mock('../src/checks/run.js', () => ({
  runCommand: (_cmd: string, cwd: string) => {
    writeFileSync(join(cwd, 'node_modules', '.cache', 'guardrails', 'mutation.json'), state.report);
    return { code: 0, stdout: '', stderr: '' };
  },
}));

import { checkMutation, strykerConfig } from '../src/checks/mutation.js';
import { checkTests, compareConfigs } from '../src/checks/tests.js';
import { parseConfig } from '../src/config.js';
import { installStryker, mutConfig, plainCtx } from './helpers/mut-mutation.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

type Mutant = { status: string; statusReason?: string };
const SKIP = 'Static mutant (and "ignoreStatic" was enabled)';
const report = (mutants: Mutant[]) => JSON.stringify({ files: { 'src/core/a.ts': { mutants } } });
const project = () => {
  const r = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, mutConfig({ break: 50 }));
  installStryker(r.dir);
  mkdirSync(join(r.dir, 'node_modules', '.cache', 'guardrails'), { recursive: true });
  return r;
};

describe('MUT-01 mutation.ignoreStatic narrows static mutants and reports the skipped ones', () => {
  beforeEach(() => {
    state.report = '';
  });

  it.each<{ label: string; mutation: Record<string, unknown>; extra: Record<string, unknown> }>([
    { label: 'on adds ignoreStatic and pins perTest coverage', mutation: { ignoreStatic: true }, extra: { ignoreStatic: true, coverageAnalysis: 'perTest' } },
    { label: 'off adds nothing', mutation: { ignoreStatic: false }, extra: {} },
    { label: 'unset adds nothing', mutation: {}, extra: {} },
  ])('MUT-01 strykerConfig with ignoreStatic $label', ({ mutation, extra }) => {
    const config = strykerConfig(plainCtx({}, mutation), ['src/core/a.ts'], 'cache');
    expect({ ignoreStatic: config.ignoreStatic, coverageAnalysis: config.coverageAnalysis }).toEqual({ ignoreStatic: undefined, coverageAnalysis: undefined, ...extra });
    expect(config.mutator).toEqual({ excludedMutations: [] });
  });

  it('MUT-01 parseConfig defaults mutation.ignoreStatic to false and refuses a non-boolean', () => {
    expect(parseConfig(mutConfig()).mutation.ignoreStatic).toBe(false);
    expect(parseConfig(mutConfig({ ignoreStatic: true })).mutation.ignoreStatic).toBe(true);
    expect(() => parseConfig(mutConfig({ ignoreStatic: 'true' }))).toThrow();
  });

  it.each<{ label: string; mutants: Mutant[]; detail: string; blocked: boolean }>([
    {
      label: 'counts skipped static mutants beside the score, which leaves them out',
      mutants: [{ status: 'Killed' }, { status: 'Timeout' }, { status: 'Survived' }, { status: 'Ignored', statusReason: SKIP }, { status: 'Ignored', statusReason: SKIP }],
      detail: 'src/core/a.ts: 66.7% (2/3, 2 static skipped)',
      blocked: false,
    },
    {
      label: 'does not count an Ignored mutant skipped for another reason',
      mutants: [{ status: 'Killed' }, { status: 'Ignored', statusReason: 'Ignored because of excluded mutation "StringLiteral"' }, { status: 'Ignored' }],
      detail: 'src/core/a.ts: 100.0% (1/1)',
      blocked: false,
    },
    {
      label: 'counts only a reason that starts with "Static mutant", and only on Ignored ones',
      mutants: [{ status: 'Killed', statusReason: SKIP }, { status: 'Survived' }, { status: 'NoCoverage' }, { status: 'Ignored', statusReason: `Not a ${SKIP}` }, { status: 'Ignored', statusReason: SKIP }],
      detail: 'src/core/a.ts: 33.3% (1/3, 1 static skipped)',
      blocked: true,
    },
    {
      label: 'lists a file whose mutants were all skipped as not scored, without blocking it',
      mutants: [{ status: 'Ignored', statusReason: SKIP }, { status: 'Ignored', statusReason: SKIP }, { status: 'Ignored' }],
      detail: 'src/core/a.ts: not scored (2 static skipped)',
      blocked: false,
    },
  ])('MUT-01 checkMutation $label', ({ mutants, detail, blocked }) => {
    state.report = report(mutants);
    const out = checkMutation(project().ctx(null));
    expect(out.metrics?.[0]?.detail).toBe(detail);
    expect(out.violations.map((v) => v.rule)).toEqual(blocked ? ['TEST-8'] : []);
  });
});

describe('DIFF-03 turning mutation.ignoreStatic on is config weakening', () => {
  const SET = ['mutation.ignoreStatic: set (static mutants no longer run the full suite)'];

  it.each<{ label: string; before: Record<string, unknown>; after: Record<string, unknown>; expected: string[] }>([
    { label: 'false to true', before: { mutation: { ignoreStatic: false } }, after: { mutation: { ignoreStatic: true } }, expected: SET },
    { label: 'absent to true', before: { mutation: { break: 70 } }, after: { mutation: { break: 70, ignoreStatic: true } }, expected: SET },
    { label: 'a new mutation block with it on', before: {}, after: { mutation: { ignoreStatic: true } }, expected: SET },
    { label: 'true to false (tightening)', before: { mutation: { ignoreStatic: true } }, after: { mutation: { ignoreStatic: false } }, expected: [] },
    { label: 'true left on', before: { mutation: { ignoreStatic: true } }, after: { mutation: { ignoreStatic: true } }, expected: [] },
    { label: 'a same-named key outside mutation', before: { review: { ignoreStatic: false } }, after: { review: { ignoreStatic: true } }, expected: [] },
    { label: 'a key that only ends in mutation', before: {}, after: { xmutation: { ignoreStatic: true } }, expected: [] },
    { label: 'a longer key that only starts with ignoreStatic', before: {}, after: { mutation: { ignoreStaticOld: true } }, expected: [] },
  ])('DIFF-03 compareConfigs on ignoreStatic: $label', ({ before, after, expected }) => {
    expect(compareConfigs(before, after)).toEqual(expected);
  });

  it('DIFF-03 a PR that turns ignoreStatic on blocks under TEST-7 until a code owner adds the config-approved label', () => {
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n' }).commit();
    r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, mutation: { ...(BASE_CONFIG as { mutation?: object }).mutation, ignoreStatic: true } }) });
    const weakening = (labels: string[]) => checkTests(r.ctx('main', labels)).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.message);
    expect(weakening([])).toEqual([expect.stringContaining('mutation.ignoreStatic: set (static mutants no longer run the full suite)')]);
    expect(weakening(['guardrails:config-approved'])).toEqual([]);
  });
});
