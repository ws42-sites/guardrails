import { describe, expect, it, vi } from 'vitest';
import { checkSetup } from '../src/checks/setup.js';
import { checkSuite } from '../src/checks/suite.js';
import { collect, run } from '../src/runner.js';
import { BASE_CONFIG, PROJECT_FILES, repo } from './helpers/repo.js';

vi.mock('../src/checks/mutation.js', async (orig) => ({ ...(await orig<object>()), checkMutation: () => { throw new SyntaxError('Unexpected end of JSON input'); } }));
vi.mock('../src/checks/clock.js', async (orig) => ({ ...(await orig<object>()), checkClock: () => { throw new TypeError('Cannot convert undefined or null to object'); } }));

const LF = String.fromCharCode(10);
const ALL = (o: string) => ['/guardrails.config.json', '/.github/', '/.guardrails/'].map((p) => `${p} ${o}`).join(LF) + LF;
const cfg2 = (line: string) => checkSetup(repo({ ...PROJECT_FILES, '.github/CODEOWNERS': line }, BASE_CONFIG).ctx()).violations.filter((v) => v.rule === 'CFG-2');

describe('SETUP-02 CODEOWNERS owners must be ones GitHub honours', () => {
  it('SETUP-02 rejects an owner that is not @user, @org/team or an email, and names it', () => {
    const bad = cfg2(ALL('josh'));
    const good = ['@josh', '@acme/core-team', 'josh@example.com', 'josh @josh'].map((o) => cfg2(ALL(o)));
    expect([bad.length > 0, bad.some((v) => v.message.includes('josh')), good]).toEqual([true, true, [[], [], [], []]]);
  });
});

describe('SUITE-02 a malformed suite baseline is a CFG-1 finding naming the file', () => {
  it('SUITE-02 checkSuite reports CFG-1 instead of throwing', () => {
    const r = repo({ '.guardrails/test-suite-baseline.json': '{ "version": 1, }' }, { ...BASE_CONFIG, testSuite: { enabled: true, maxLines: 20 } });
    const out = checkSuite(r.ctx());
    expect(out.violations.map((v) => [v.rule, v.file, v.message.includes('test-suite-baseline.json')])).toEqual([['CFG-1', '.guardrails/test-suite-baseline.json', true]]);
  });
});

describe('CLOCK-01 a crashed mutation or clock check becomes a CHECK-1 finding', () => {
  it('CLOCK-01 a SyntaxError from the mutation check is reported, not thrown', async () => {
    const r = repo(PROJECT_FILES, BASE_CONFIG);
    const out = await collect({ cwd: r.dir, only: ['mutation'], mutation: true });
    expect(out.violations.map((v) => [v.rule, v.file])).toEqual([['CHECK-1', '(mutation)']]);
  });

  it('CLOCK-01 a TypeError from the clock check is reported and the run still finishes', async () => {
    const r = repo(PROJECT_FILES, BASE_CONFIG);
    const report = await run({ cwd: r.dir, only: ['clock'], clockShift: true });
    expect([report.ok, report.findings.map((f) => [f.rule, f.mode])]).toEqual([false, [['CHECK-1', 'block']]]);
  });
});
