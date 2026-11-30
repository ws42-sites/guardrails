import { describe, expect, it } from 'vitest';
import { e2eJourneys } from '../src/scan/producers/journeys.js';
import { testSpecs } from '../src/scan/producers/specs.js';
import { repo } from './helpers/repo.js';
import { ctxFor } from './helpers/scan-import.js';

const e2e = (id: string) =>
  `import { test } from '@playwright/test';\ntest('${id} adds an item', async ({ page }) => { await page.goto('/cart'); });\ntest('${id} pays for it', async ({ page }) => { await page.goto('/pay'); });\n`;

describe('JOURNEY-01 a drafted journey warns up front about what would keep JRN-1 warning after approval', () => {
  it('JOURNEY-01 says when several tests carry the ID and when the e2e file is outside journeys.e2eGlobs', () => {
    const out = e2eJourneys.run(ctxFor(repo({ 'tests/e2e/checkout.spec.ts': e2e('CUJ-CHECKOUT') })));
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0].detail).toContain('2 tests in this file carry CUJ-CHECKOUT');
    expect(out.proposals[0].detail).toContain('add "tests/e2e/checkout.spec.ts" to journeys.e2eGlobs');
  });

  it('JOURNEY-01 adds no warning for one tagged test in a file the globs already cover, and only the globs warning outside them', () => {
    const one = "import { test } from '@playwright/test';\ntest('CUJ-LOGIN signs in', async ({ page }) => { await page.goto('/login'); });\n";
    const out = e2eJourneys.run(ctxFor(repo({ 'e2e/login/login.spec.ts': one })));
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0].detail).toBeUndefined();
    // Outside the globs, one tagged test earns the globs warning and nothing about several tests.
    const outside = e2eJourneys.run(ctxFor(repo({ 'tests/e2e/login.spec.ts': one })));
    expect(outside.proposals[0].detail).toContain('add "tests/e2e/login.spec.ts" to journeys.e2eGlobs');
    expect(outside.proposals[0].detail).not.toContain('carry');
  });
});

const tests = (...titles: string[]) =>
  `import { describe, it, expect } from 'vitest';\n${titles.map((t, i) => `describe('${t}', () => { it('works ${i}', () => { expect(1).toBe(1); }); });`).join('\n')}\n`;

describe('SPEC-01 test titles that only start with an ID-shaped word are not pre-ticked as specs', () => {
  it('SPEC-01 leaves SHA-256 and UTF-16 unticked, but still ticks a padded ID, a repeated ID and a known prefix', () => {
    const files = {
      'src/lib/hash.test.ts': tests('SHA-256 hashes the input', 'UTF-16 strings are encoded', 'ORD-01 totals an order', 'CORE-07 adds'),
      'src/lib/more.test.ts': tests('UTF-16 strings are decoded'),
    };
    const out = testSpecs.run(ctxFor(repo(files)));
    const ticked = Object.fromEntries(out.proposals.map((p) => [(p.fragment as { id: string }).id, p.recommended]));
    expect(ticked).toEqual({ 'SHA-256': false, 'UTF-16': true, 'ORD-01': true, 'CORE-07': true });
    const sha = out.proposals.find((p) => (p.fragment as { id: string }).id === 'SHA-256');
    expect(sha?.detail).toContain('not pre-ticked');
  });
});
