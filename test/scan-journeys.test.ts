import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { e2eJourneys } from '../src/scan/producers/journeys.js';
import type { Draft, ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

const ctxOf = (r: Repo, config: object = BASE_CONFIG, files?: string[]): ScanContext => ({ cwd: r.dir, config: parseConfig(config), files: files ?? listFiles(r.dir), revision: 'test' });
const J = { title: 'User pays for the cart', priority: 'P1', steps: ['Pay'], specs: [], routes: [] };
const body = "async ({ page }) => { await page.goto('/'); expect(1).toBe(1); }";
const head = "import { test, expect } from '@playwright/test';";
const frag = (p: Draft) => p.fragment as { id: string; title: string; priority: string; steps: string[]; specs: string[]; routes: string[] };
const ids = (ps: Draft[]) => ps.map((p) => frag(p).id);
const plain = (titles: string[]) => [head, ...titles.map((t) => `test(${JSON.stringify(t)}, ${body});`), ''].join('\n');

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 turns a Playwright file into one unticked draft journey with steps, routes and known specs', () => {
    const r = repo({
      'e2e/checkout.spec.ts': [
        head,
        "test.describe('Checkout journey for returning customers', () => {",
        "  test('opens the cart', async ({ page }) => { await page.goto('/cart'); expect(1).toBe(1); });",
        "  test('LIB-01 formats the price', async ({ page }) => { await page.goto(\"/cart\"); expect(1).toBe(1); });",
        "  test('pays', async ({ page }) => { await page.goto(`/pay`); await page.goto(`/pay/${1}`); expect(1).toBe(1); });",
        '});',
        '',
      ].join('\n'),
    });
    const out = e2eJourneys.run(ctxOf(r));
    expect(out.proposals).toHaveLength(1);
    const p = out.proposals[0];
    expect(frag(p)).toEqual({
      id: 'CUJ-CHECKOUT',
      title: 'Checkout journey for returning customers',
      priority: 'P1',
      steps: ['opens the cart', 'LIB-01 formats the price', 'pays'],
      specs: ['LIB-01'],
      routes: ['/cart', '/pay'],
    });
    expect([p.kind, p.source, p.confidence, p.recommended, p.tool]).toEqual(['journey', 'observed', 'medium', false, 'e2e tests']);
    expect(p.title).toBe('Draft journey CUJ-CHECKOUT: "Checkout journey for returning customers" from e2e/checkout.spec.ts (3 tests). It lands unapproved; only a human approves journeys.');
    expect(p.evidence.map((e) => [e.path, e.line])).toEqual([['e2e/checkout.spec.ts', 3], ['e2e/checkout.spec.ts', 4], ['e2e/checkout.spec.ts', 5]]);
  });

  it('SCAN-03 finds e2e files by the conventional paths and leaves unit tests and fixtures out', () => {
    const one = plain(['does the thing end to end']);
    const r = repo({
      'cypress/e2e/aa.cy.ts': one,
      'tests/e2e/bb.test.ts': one,
      'web/cc.e2e.ts': one,
      'playwright/dd.spec.ts': one,
      'src/ee.cy.js': one,
      'src/lib/unit.test.ts': one,
      'e2e/fixtures/seed.spec.ts': one,
    });
    expect(ids(e2eJourneys.run(ctxOf(r)).proposals)).toEqual(['CUJ-AA', 'CUJ-BB', 'CUJ-CC', 'CUJ-DD', 'CUJ-EE']);
  });

  it('SCAN-03 reuses a CUJ ID found in the titles and skips ones already in the config', () => {
    const r = repo({ 'e2e/pay.spec.ts': plain(['CUJ-PAY pays by card', 'CUJ-PAY pays by cash']), 'e2e/old.spec.ts': plain(['CUJ-OLD still works']) });
    const config = { ...BASE_CONFIG, journeys: { items: { 'CUJ-OLD': { ...J, specs: ['CORE-01'], approved: true, approvedBy: 'josh' } } } };
    const out = e2eJourneys.run(ctxOf(r, config));
    expect(out.proposals.map((p) => [frag(p).id, frag(p).steps])).toEqual([['CUJ-PAY', ['CUJ-PAY pays by card', 'CUJ-PAY pays by cash']]]);
  });

  it('SCAN-03 makes one candidate per CUJ ID when a file names several, each with its own tests as steps', () => {
    const r = repo({ 'e2e/mixed.spec.ts': plain(['CUJ-AAA signs up', 'CUJ-BBB signs in', 'CUJ-AAA verifies email', 'untagged helper flow']) });
    const out = e2eJourneys.run(ctxOf(r));
    expect(out.proposals.map((p) => [frag(p).id, frag(p).steps])).toEqual([
      ['CUJ-AAA', ['CUJ-AAA signs up', 'CUJ-AAA verifies email']],
      ['CUJ-BBB', ['CUJ-BBB signs in']],
    ]);
  });

  it('SCAN-03 caps steps at 12 and routes at 10, in file order', () => {
    const titles = Array.from({ length: 15 }, (_, i) => `step number ${String(i + 1).padStart(2, '0')}`);
    const gotos = Array.from({ length: 14 }, (_, i) => `await page.goto('/r${i + 1}');`).join(' ');
    const r = repo({ 'e2e/big.spec.ts': [head, ...titles.map((t, i) => `test(${JSON.stringify(t)}, async ({ page }) => { ${i === 0 ? gotos : ''} expect(1).toBe(1); });`), ''].join('\n') });
    const f = frag(e2eJourneys.run(ctxOf(r)).proposals[0]);
    expect(f.steps).toHaveLength(12);
    expect(f.steps[11]).toBe('step number 12');
    expect(f.routes).toEqual(Array.from({ length: 10 }, (_, i) => `/r${i + 1}`));
  });

  it('SCAN-03 strips terminal escapes and bidi overrides from journey titles and steps', () => {
    const esc = String.fromCharCode(27);
    const rlo = String.fromCharCode(0x202e);
    const r = repo({
      'e2e/evil.spec.ts': [head, `test.describe(${JSON.stringify(`${esc}[31mEvil${esc}[0m ${rlo}journey title`)}, () => {`, `  test(${JSON.stringify(`${esc}[1mclick${esc}[0m ${rlo}here`)}, ${body});`, '});', ''].join('\n'),
    });
    const p = e2eJourneys.run(ctxOf(r)).proposals[0];
    expect([frag(p).title, frag(p).steps]).toEqual(['Evil journey title', ['click here']]);
    const shown = [p.title, p.evidence[0].excerpt].join('');
    expect([esc, rlo].map((c) => shown.includes(c))).toEqual([false, false]);
  });

  it('SCAN-03 gives identical output whatever order the files arrive in', () => {
    const r = repo({ 'e2e/alpha.spec.ts': plain(['first flow works']), 'e2e/beta.spec.ts': plain(['second flow works']) });
    const files = listFiles(r.dir);
    const a = e2eJourneys.run(ctxOf(r, BASE_CONFIG, files));
    const b = e2eJourneys.run(ctxOf(r, BASE_CONFIG, [...files].reverse()));
    expect(ids(a.proposals)).toEqual(['CUJ-ALPHA', 'CUJ-BETA']);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});
