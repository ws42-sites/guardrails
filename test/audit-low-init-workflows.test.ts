import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init } from '../src/init.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => { vi.stubEnv('GUARDRAILS_AGENT', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const LF = String.fromCharCode(10);
const lines = (text: string) => text.split(/\r?\n/);
const generated = () => {
  const dir = fresh({ 'package.json': `{"name":"demo","version":"1.0.0"}${LF}`, 'package-lock.json': '{}' });
  init({ cwd: dir, owner: '@o' });
  return lines(readFileSync(join(dir, '.github/workflows/guardrails.yml'), 'utf8'));
};
const CLI = /node node_modules\/@ws42ca\/guardrails\/dist\/cli\.js (check|report) /;

describe('INIT-01 the generated workflow runs the full check once', () => {
  it('INIT-01 saves one JSON run, renders it from the file and exits with the saved code', () => {
    const text = generated();
    const runs = text.filter((l) => CLI.test(l) && !l.includes('--only mutation'));
    const full = runs.filter((l) => !l.includes('--report guardrails-report.json'));
    expect({
      full: full.length,
      fullIsJsonCheck: full.every((l) => /check --format json \$ARGS/.test(l)),
      rendered: runs.length - full.length,
      exits: text.some((l) => l.trim() === 'exit $rc'),
    }).toEqual({ full: 1, fullIsJsonCheck: true, rendered: 2, exits: true });
  });
});

describe('INIT-01 the generated mutation job never puts the base ref into shell text', () => {
  it('INIT-01 passes the base ref through env and quotes it', () => {
    const text = generated();
    const mutation = text.filter((l) => l.includes('--only mutation'));
    expect({
      inlined: mutation.filter((l) => l.includes('github.base_ref')).length,
      quoted: mutation.length > 0 && mutation.every((l) => l.includes('"origin/$BASE_REF"')),
      env: text.some((l) => l.trim() === 'BASE_REF: ${{ github.base_ref }}'),
    }).toEqual({ inlined: 0, quoted: true, env: true });
  });
});

describe('CI-01 the sharded full-suite template builds its matrix from the shards input', () => {
  it('CI-01 has no fixed shard list and a plan job that feeds the matrix and SHARDS from one value', () => {
    const text = readFileSync(join(import.meta.dirname, '..', 'template/.github/workflows/full-suite-sharded.yml'), 'utf8');
    expect({
      fixedList: /shard:\s*\[\s*1\s*,/.test(text),
      fromJson: text.includes('shard: ${{ fromJSON(needs.plan.outputs.shards) }}'),
      needsPlan: /needs: plan/.test(text),
      sameInput: text.split('SHARDS: ${{ inputs.shards || 4 }}').length - 1 >= 2,
      validates: text.includes('seq -s, 1 "$SHARDS"'),
    }).toEqual({ fixedList: false, fromJson: true, needsPlan: true, sameInput: true, validates: true });
  });
});
