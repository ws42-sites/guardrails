import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ code: 0, report: null as string | null }));

vi.mock('../src/checks/run.js', () => ({
  runCommand: (_cmd: string, cwd: string) => {
    if (state.report !== null) writeFileSync(join(cwd, 'node_modules', '.cache', 'guardrails', 'mutation.json'), state.report);
    return { code: state.code, stdout: '', stderr: 'boom' };
  },
}));

import { checkMutation, strykerConfig } from '../src/checks/mutation.js';
import { installStryker, mutConfig } from './helpers/mut-mutation.js';
import { repo } from './helpers/repo.js';

const full = (file: string) => JSON.stringify({ files: { [file]: { mutants: [{ status: 'Killed' }, { status: 'Killed' }] } } });
const project = (file = 'src/core/a.ts') => {
  const r = repo({ [file]: 'export const a = 1;\n' }, mutConfig({ break: 80 }));
  installStryker(r.dir);
  return r;
};

describe('MUT-01 a crashed or silent Stryker run never passes on an old or forged report', () => {
  beforeEach(() => {
    state.code = 0;
    state.report = null;
  });

  it('MUT-01 ignores a report left by an earlier run when Stryker exits non-zero without writing one', () => {
    const r = project();
    mkdirSync(join(r.dir, 'node_modules', '.cache', 'guardrails'), { recursive: true });
    writeFileSync(join(r.dir, 'node_modules', '.cache', 'guardrails', 'mutation.json'), full('src/core/a.ts'));
    state.code = 1;
    const out = checkMutation(r.ctx(null));
    expect(out.violations.map((v) => v.file)).toEqual(['(mutation)']);
  });

  it('MUT-01 blocks when Stryker exits non-zero even though it wrote a passing report', () => {
    const r = project();
    state.code = 1;
    state.report = full('src/core/a.ts');
    const out = checkMutation(r.ctx(null));
    expect(out.violations.map((v) => v.rule)).toEqual(['TEST-8']);
    expect(out.violations[0].message).toContain('code 1');
  });
});

describe('MUT-01 changed mutation-tier files that Stryker did not score', () => {
  it('MUT-01 blocks a target that is missing from the report, and the empty report passes nothing', () => {
    const r = project();
    state.code = 0;
    state.report = '{"files":{}}';
    const out = checkMutation(r.ctx(null));
    expect(out.violations.map((v) => [v.rule, v.file])).toEqual([['TEST-8', 'src/core/a.ts']]);
    expect(out.violations[0].message).toContain('not scored');
  });

  it('MUT-01 escapes glob metacharacters so a Next.js [id] route is matched literally', () => {
    const r = project('src/core/[id]/page.ts');
    const conf = strykerConfig(r.ctx(null), ['src/core/[id]/page.ts', 'src/core/a(b).ts'], 'c');
    expect(conf.mutate).toEqual(['src/core/[[]id]/page.ts', 'src/core/a(b).ts']);
    expect(existsSync(join(r.dir, 'src/core/[id]/page.ts'))).toBe(true);
    const page = join(r.dir, 'src/core/[id]/page.ts');
    expect(readFileSync(page, 'utf8')).toContain('a = 1');
  });
});
