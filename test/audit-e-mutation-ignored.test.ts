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

import { checkMutation } from '../src/checks/mutation.js';
import { installStryker, mutConfig } from './helpers/mut-mutation.js';
import { repo } from './helpers/repo.js';

const report = (mutants: { status: string }[]) => JSON.stringify({ files: { 'src/core/a.ts': { mutants } } });
const project = (src = 'export const a = 1;\n') => {
  const r = repo({ 'src/core/a.ts': src }, mutConfig({ break: 80 }));
  installStryker(r.dir);
  mkdirSync(join(r.dir, 'node_modules', '.cache', 'guardrails'), { recursive: true });
  return r;
};

describe('MUT-01 a file whose mutants are all ignored is not a passing file', () => {
  beforeEach(() => {
    state.report = '';
  });

  it('MUT-01 blocks a disable-all file whose mutants are all Ignored, but not a plain file with no mutants', () => {
    const r = project('// Stryker disable all\nexport const a = 1;\n');
    state.report = report([{ status: 'Ignored' }, { status: 'Ignored' }]);
    const out = checkMutation(r.ctx(null));
    expect(out.violations.map((v) => [v.rule, v.file])).toEqual([['TEST-8', 'src/core/a.ts']]);
    expect(out.violations[0].message).toContain('Stryker disable');
    const plain = project();
    state.report = report([]);
    expect(checkMutation(plain.ctx(null)).violations).toEqual([]);
  });

  it('MUT-01 blocks a Stryker disable comment in a target file even when other mutants are scored', () => {
    const r = project('// Stryker disable all\nexport const a = 1;\n');
    state.report = report([{ status: 'Killed' }, { status: 'Killed' }, { status: 'Ignored' }]);
    const out = checkMutation(r.ctx(null));
    expect(out.violations.map((v) => v.file)).toEqual(['src/core/a.ts']);
    expect(out.violations[0].message).toContain('Stryker disable');
  });
});
