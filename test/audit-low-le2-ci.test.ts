import { describe, expect, it } from 'vitest';
import { checkCi } from '../src/checks/ci.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { run } from '../src/runner.js';

const ON = { ...BASE_CONFIG, ci: { enabled: true } };
const nightly = (yml: string) => checkCi(repo({ '.github/workflows/nightly.yml': yml }, ON).ctx()).violations.filter((v) => v.fingerprint && v.message.startsWith('no scheduled')).length;
const job = (extra: string, step: string) => `on:${NL}  schedule:${NL}    - cron: "0 7 * * *"${NL}jobs:${NL}  t:${NL}${extra}    steps:${NL}${step}`;
const NL = String.fromCharCode(10);

describe('CI-01 nightly detection', () => {
  it('CI-01 counts pnpm, yarn and jest nightly runs, and ignores a nightly job that is switched off or allowed to fail', () => {
    for (const cmd of ['pnpm test', 'yarn test', 'npx jest --ci', 'pnpm run test:full'])
      expect([cmd, nightly(job('', `      - run: ${cmd}${NL}`))]).toEqual([cmd, 0]);
    expect(nightly(job(`    if: false${NL}`, `      - run: npm test${NL}`))).toBe(1);
    expect(nightly(job('', `      - run: npm test${NL}        continue-on-error: true${NL}`))).toBe(1);
    expect(nightly(job('', `      - if: false${NL}        run: npm test${NL}`))).toBe(1);
    expect(nightly(job('', `      - run: npm test${NL}`))).toBe(0);
  });
});

describe('CI-01 a broken package.json is reported by name', () => {
  it('CI-01 names the broken file in the error, and the run reports it instead of crashing', async () => {
    const r = repo({ 'package.json': '{ "scripts": { "deploy": "x", } }' }, ON);
    // checkCi keeps throwing a SyntaxError (the CI-03 contract), now naming the file.
    expect(() => checkCi(r.ctx())).toThrow(/package\.json is not valid JSON/);
    const rep = await run({ cwd: r.dir, knip: false, only: ['ci'] });
    expect(rep.findings.filter((f) => f.rule === 'CHECK-1').map((f) => [f.file, f.message.includes('package.json is not valid JSON')])).toEqual([['(ci)', true]]);
  });
});
