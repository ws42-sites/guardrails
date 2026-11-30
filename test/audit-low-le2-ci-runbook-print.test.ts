import { describe, expect, it } from 'vitest';
import { checkRunbook } from '../src/checks/runbook.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const NL = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const ON = { ...BASE_CONFIG, runbook: { enabled: true, na: { rollback: 'Pages keeps no versions we can promote' } } };
const SCRIPTS = { deploy: 'wrangler deploy', 'deploy:preview': 'wrangler versions upload', smoke: 'node smoke.mjs', 'secrets:check': 'node secrets.mjs' };
const GOOD = ['# Runbook', '## Deploy', BT + 'npm run deploy' + BT, '## Rollback', 'n/a: see runbook.na', '## Smoke', BT + 'npm run smoke' + BT, '## Secrets rotation', BT + 'npm run secrets:check' + BT, '## Incident first steps', '1. ' + BT + 'npm run smoke' + BT, ''].join(NL);
const rules = (step: string) => {
  const yml = ['jobs:', '  d:', '    steps:', step, ''].join(NL);
  const files = { 'RUNBOOK.md': GOOD, 'package.json': JSON.stringify({ scripts: SCRIPTS }), '.github/workflows/d.yml': yml };
  return checkRunbook(repo(files, ON).ctx()).violations.map((v) => v.rule + ':' + (v.line ?? ''));
};

describe('RUN-02 echo with command substitution still runs the deploy', () => {
  it('RUN-02 flags a deploy hidden in echo substitution but still skips a plain echo', () => {
    expect(rules('      - run: echo $(npx wrangler deploy)')).toEqual(['RUN-3:4', 'RUN-3:4']);
    expect(rules('      - run: echo ' + BT + 'npm run deploy' + BT)).toEqual(['RUN-3:4']);
    expect(rules('      - run: echo "npm run deploy"')).toEqual([]);
  });
});
