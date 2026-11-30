import { describe, expect, it } from 'vitest';
import { checkRunbook } from '../src/checks/runbook.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const NL = String.fromCharCode(10);
const ON = { ...BASE_CONFIG, runbook: { enabled: true, na: { rollback: 'Pages keeps no versions we can promote' } } };
const SCRIPTS = { deploy: 'wrangler deploy', 'deploy:preview': 'wrangler versions upload', smoke: 'node smoke.mjs', 'secrets:check': 'node secrets.mjs' };
const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
const GOOD = ['# Runbook', '## Deploy', '`npm run deploy`', '## Rollback', 'n/a: see runbook.na', '## Smoke', '`npm run smoke`', '## Secrets rotation', '`npm run secrets:check`', '## Incident first steps', '1. `npm run smoke`', ''].join(NL);
const rules = (files: Record<string, string>) => checkRunbook(repo(files, ON).ctx()).violations.map((v) => `${v.rule}:${v.line ?? ''}`);
const wf = (...steps: string[]) => ['jobs:', '  d:', '    steps:', ...steps, ''].join(NL);

describe('RUN-01 a runbook cannot be satisfied by comments or no-op scripts', () => {
  it('RUN-01 ignores commands inside HTML comments and prose, and rejects stub scripts', () => {
    const hidden = GOOD.replace('`npm run deploy`', '<!-- npm run deploy -->').replace('`npm run secrets:check`', 'Run npm run secrets:check yourself');
    expect(rules({ 'RUNBOOK.md': hidden, 'package.json': pkg(SCRIPTS) })).toEqual(['RUN-1:2', 'RUN-1:8']);
    const stubs = { ...SCRIPTS, smoke: 'true', 'secrets:check': 'exit 0' };
    expect(rules({ 'RUNBOOK.md': GOOD, 'package.json': pkg(stubs) })).toEqual(['RUN-2:', 'RUN-2:']);
  });
});

describe('RUN-02 deploy workflows need a real smoke step', () => {
  it('RUN-02 does not count an echoed, disabled or non-blocking smoke step', () => {
    const base = { 'RUNBOOK.md': GOOD, 'package.json': pkg(SCRIPTS) };
    const deploy = '      - run: npm run deploy';
    const bad = [
      wf(deploy, '      - run: echo "npm run smoke"'),
      wf(deploy, '      - if: false', '        run: npm run smoke'),
      wf(deploy, '      - run: npm run smoke', '        continue-on-error: true'),
    ];
    for (const yml of bad) expect(rules({ ...base, '.github/workflows/d.yml': yml })).toEqual(['RUN-3:4']);
    expect(rules({ ...base, '.github/workflows/d.yml': wf(deploy, '      - run: npm run smoke') })).toEqual([]);
  });

  it('RUN-02 sees deploys through other package managers and other deploy tools', () => {
    const base = { 'RUNBOOK.md': GOOD, 'package.json': pkg(SCRIPTS) };
    expect(rules({ ...base, '.github/workflows/d.yml': wf('      - run: pnpm run deploy') })).toEqual(['RUN-3:4']);
    expect(rules({ ...base, '.github/workflows/d.yml': wf('      - run: kubectl apply -f k8s/') })).toEqual(['RUN-3:4', 'RUN-3:4']);
    expect(rules({ ...base, '.github/workflows/d.yml': wf('      - run: npx wrangler@3 deploy') })).toEqual(['RUN-3:4', 'RUN-3:4']);
  });
});
