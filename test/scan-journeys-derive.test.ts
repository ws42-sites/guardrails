import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { e2eJourneys } from '../src/scan/producers/journeys.js';
import type { Draft, ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

const ctxOf = (r: Repo, config: object = BASE_CONFIG): ScanContext => ({ cwd: r.dir, config: parseConfig(config), files: listFiles(r.dir), revision: 'test' });
const one = ["import { test, expect } from '@playwright/test';", "test('does the thing end to end', async () => { expect(1).toBe(1); });", ''].join('\n');
const frag = (p: Draft) => p.fragment as { id: string; title: string };
const byFile = (r: Repo, config?: object) => Object.fromEntries(e2eJourneys.run(ctxOf(r, config)).proposals.map((p) => [p.evidence[0].path, frag(p).id]));

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 derives CUJ-<STEM> from the file name without the spec, test, cy or e2e suffix', () => {
    const r = repo({
      'e2e/user.profile.spec.ts': one,
      'e2e/Sign-Up_flow.test.ts': one,
      'e2e/a.spec.ts': one,
      'e2e/a-very-long-checkout-flow-name.spec.ts': one,
    });
    expect(byFile(r)).toEqual({
      'e2e/user.profile.spec.ts': 'CUJ-USERPROFILE',
      'e2e/Sign-Up_flow.test.ts': 'CUJ-SIGNUPFLOW',
      'e2e/a.spec.ts': 'CUJ-AX',
      'e2e/a-very-long-checkout-flow-name.spec.ts': 'CUJ-AVERYLONGCHECKOU',
    });
  });

  it('SCAN-03 dedupes derived IDs with a numeric suffix that stays inside the length limit', () => {
    const long = 'abcdefghijklmnopqrst';
    const r = repo({ [`e2e/one/${long}.spec.ts`]: one, [`e2e/two/${long}.spec.ts`]: one, 'e2e/a/login.spec.ts': one, 'e2e/b/login.spec.ts': one, 'e2e/c/login.spec.ts': one });
    const got = byFile(r);
    expect(Object.values(got).sort()).toEqual(['CUJ-ABCDEFGHIJKLMNO2', 'CUJ-ABCDEFGHIJKLMNOP', 'CUJ-LOGIN', 'CUJ-LOGIN2', 'CUJ-LOGIN3']);
    expect(got[`e2e/one/${long}.spec.ts`]).toBe('CUJ-ABCDEFGHIJKLMNOP');
    expect(got['e2e/a/login.spec.ts']).toBe('CUJ-LOGIN');
    expect(got['e2e/c/login.spec.ts']).toBe('CUJ-LOGIN3');
  });

  it('SCAN-03 avoids an ID a configured journey already uses', () => {
    const r = repo({ 'e2e/login.spec.ts': one });
    const config = { ...BASE_CONFIG, journeys: { items: { 'CUJ-LOGIN': { title: 'User signs in to the app', priority: 'P1', steps: ['Sign in'], specs: [], routes: [] } } } };
    expect(byFile(r, config)).toEqual({ 'e2e/login.spec.ts': 'CUJ-LOGIN2' });
  });

  it('SCAN-03 skips a derived ID that does not fit a custom journey pattern', () => {
    const r = repo({ 'e2e/login.spec.ts': one });
    const config = { ...BASE_CONFIG, journeys: { idPattern: '^JRN-[0-9]+$' } };
    expect(e2eJourneys.run(ctxOf(r, config)).proposals).toEqual([]);
  });

  it('SCAN-03 falls back to a flow sentence when the describe is shorter than ten characters', () => {
    const src = (d: string) => ["import { test, expect } from '@playwright/test';", `test.describe(${JSON.stringify(d)}, () => {`, "  test('signs the user up', async () => { expect(1).toBe(1); });", '});', ''].join('\n');
    const r = repo({ 'e2e/sign-up.spec.ts': src('Auth'), 'e2e/pricing.spec.ts': src('Pricing page') });
    const titles = Object.fromEntries(e2eJourneys.run(ctxOf(r)).proposals.map((p) => [frag(p).id, frag(p).title]));
    expect(titles).toEqual({ 'CUJ-PRICING': 'Pricing page', 'CUJ-SIGNUP': 'User completes the sign up flow' });
  });

  it('SCAN-03 only notes Go and Python e2e files, without proposing from them or marking the scan partial', () => {
    const r = repo({ 'e2e/test_flow.py': 'def test_flow():\n    assert True\n', 'e2e/flow_test.go': 'package e2e\n', 'e2e/ok.spec.ts': one });
    const out = e2eJourneys.run(ctxOf(r));
    expect(out.proposals.map((p) => frag(p).id)).toEqual(['CUJ-OK']);
    expect(out.notes).toEqual(['Go and Python e2e tests were found but are not read yet, so no journeys are proposed from them.']);
    expect(out.partial).toBeUndefined();
  });

  it('SCAN-03 proposes nothing for e2e helpers that hold no tests', () => {
    const r = repo({ 'e2e/helpers.ts': 'export const wait = () => 1;\n' });
    const out = e2eJourneys.run(ctxOf(r));
    expect([out.proposals, out.notes, out.partial]).toEqual([[], undefined, undefined]);
  });
});
