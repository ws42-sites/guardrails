import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ report: '' }));

vi.mock('../src/checks/run.js', () => ({
  runCommand: (_cmd: string, cwd: string) => {
    writeFileSync(join(cwd, 'node_modules', '.cache', 'guardrails', 'mutation.json'), state.report);
    return { code: 0, stdout: '', stderr: '' };
  },
}));

import { checkMutation } from '../src/checks/mutation.js';
import { installStryker, mutConfig } from './helpers/mut-mutation.js';
import { repo } from './helpers/repo.js';

const asked = (r: ReturnType<typeof repo>) => ({ ...r.ctx(null), options: { clockShift: false, mutation: true, knip: false } });

describe('MUT-01 an explicit --mutation run never passes when it checked nothing', () => {
  it('MUT-01 blocks with TEST-8 when Stryker is missing, and stays informational without the flag', () => {
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, mutConfig({}));
    mkdirSync(join(r.dir, 'node_modules', 'other-pkg'), { recursive: true });
    const out = checkMutation(asked(r));
    expect(out.violations.map((v) => [v.rule, v.file])).toEqual([['TEST-8', '(mutation)']]);
    expect(checkMutation(r.ctx(null)).violations).toEqual([]);
  });

  it('MUT-01 warns in the metric when the mutation tiers list no files at all', () => {
    const cfg = { ...mutConfig({}), tiers: { T1: [], T2: [], T3: [] } };
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, cfg);
    const out = checkMutation(asked(r));
    expect(out.violations).toEqual([]);
    expect(out.metrics?.[0]?.detail).toContain('enforces nothing');
  });
});

describe('MUT-01 a malformed Stryker report names the rule instead of a bare parse error', () => {
  it.each([
    { label: 'truncated JSON', report: '{"files":', type: SyntaxError },
    { label: 'empty object', report: '{}', type: TypeError },
  ])('MUT-01 $label throws a TEST-8 message of the same error class', ({ report, type }) => {
    state.report = report;
    const r = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, mutConfig({}));
    installStryker(r.dir);
    let caught: unknown;
    try { checkMutation(r.ctx(null)); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(type);
    expect((caught as Error).message).toContain('TEST-8');
  });
});
