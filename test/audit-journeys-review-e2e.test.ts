import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkJourneys } from '../src/checks/journeys.js';
import { addDrafts, draftJourneys } from '../src/journeys.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const J = { title: 'User signs in and sees the pipeline', priority: 'P0', steps: ['Sign in', 'See pipeline'], specs: ['CORE-01'], routes: ['/login'], approved: true, approvedBy: 'josh' };
const setup = (e2e: string, extra: object = {}, more: Record<string, string> = {}) =>
  repo({ 'e2e/x.spec.ts': e2e, 'src/core/a.test.ts': "it('CORE-01 a', () => { expect(1).toBe(1) });\n", ...more }, { ...BASE_CONFIG, journeys: { items: { 'CUJ-SIGNIN': J }, ...extra } });
const jrn1 = (r: ReturnType<typeof setup>) => checkJourneys(r.ctx()).violations.filter((v) => v.rule === 'JRN-1').map((v) => v.message.split('. ')[0]);
const MISSING = 'CUJ-SIGNIN (P0) "User signs in and sees the pipeline" has no e2e test titled with its ID in e2e/**/*.spec.ts, e2e/**/*.test.ts.';

describe('JOURNEY-01 a comment, a string or a skipped test is not the journey test', () => {
  it('JOURNEY-01 counts a real test and ignores comments, strings, skip and fixme', () => {
    const real = "import { test } from '@playwright/test';\ntest('CUJ-SIGNIN signs in', async () => {});\n";
    const fake = [
      "// test('CUJ-SIGNIN signs in', async () => {});",
      "/* test('CUJ-SIGNIN signs in', async () => {}); */",
      "const s = \"test('CUJ-SIGNIN signs in', () => {})\";",
      // Fixture text: a skipped e2e test must not count as the journey's test.
      "test.skip('CUJ-SIGNIN signs in', async () => { expect(1).toBe(1); });",
      "test.fixme('CUJ-SIGNIN signs in', async () => {});",
    ];
    expect(jrn1(setup(real))).toEqual([]);
    for (const src of fake) expect(jrn1(setup(src + '\n'))).toEqual([MISSING]);
  });

  it('JOURNEY-01 reports a journey whose only spec was skipped in the Playwright report as failed', () => {
    const report = (status: string, ok: boolean) => JSON.stringify({ suites: [{ title: 'x.spec.ts', specs: [{ title: 'CUJ-SIGNIN signs in', ok, tests: [{ status, results: [{ status }] }] }] }] });
    const src = "test('CUJ-SIGNIN signs in', async () => {});\n";
    expect(jrn1(setup(src, { resultsFile: 'pw.json' }, { 'pw.json': report('expected', true) }))).toEqual([]);
    expect(jrn1(setup(src, { resultsFile: 'pw.json' }, { 'pw.json': report('skipped', true) }))).toEqual(['CUJ-SIGNIN e2e test failed in pw.json.']);
  });
});

describe('JOURNEY-05 a rejected draft never leaves the config broken', () => {
  const strict = { ...BASE_CONFIG, journeys: { idPattern: '^J-[0-9]{2}$' } };
  it('JOURNEY-05 drafts only IDs the repo pattern accepts and leaves the config file untouched on a rejected edit', async () => {
    const r = repo({ 'src/server.ts': "app.get('/contact', h);\n" }, strict);
    const before = readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8');
    const res = await draftJourneys(r.dir, { env: {}, dryRun: true });
    expect(Object.keys(res.drafts)).toEqual([]);
    const draft = { title: 'User opens /contact and completes it', priority: 'P0' as const, steps: ['Open', 'Done'], specs: [], routes: ['/contact'], approved: false as const };
    expect(() => addDrafts(r.dir, { 'CUJ-CONTACT': draft })).toThrow(/idPattern|match/);
    expect(readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8')).toBe(before);
    expect(addDrafts(r.dir, { 'J-01': draft })).toEqual(['J-01']);
  });
});
