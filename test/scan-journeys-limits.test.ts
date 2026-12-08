import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { e2eJourneys } from '../src/scan/producers/journeys.js';
import { proposalSchema, stamp, type Draft, type ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

const ctxOf = (r: Repo, config: object = BASE_CONFIG): ScanContext => ({ cwd: r.dir, config: parseConfig(config), files: listFiles(r.dir), revision: 'test' });
const head = "import { test, expect } from '@playwright/test';";
const body = '() => { expect(1).toBe(1); }';
const plain = (titles: string[]) => [head, ...titles.map((t) => `test(${JSON.stringify(t)}, ${body});`), ''].join('\n');
const wrapped = (top: string, test: string) => [head, `test.describe(${JSON.stringify(top)}, () => {`, `  test(${JSON.stringify(test)}, ${body});`, '});', ''].join('\n');
const frag = (p: Draft) => p.fragment as { id: string; title: string; steps: string[] };
// Every proposal must survive the same schema the scan applies, or it is silently dropped.
const valid = (ps: Draft[]): boolean[] => ps.map((p) => proposalSchema.safeParse(stamp(p)).success);
const J = { title: 'User pays for the cart', priority: 'P1', steps: ['Pay'], specs: [], routes: [] };
const withOld = { ...BASE_CONFIG, journeys: { items: { 'CUJ-OLD': { ...J, specs: ['CORE-01'], approved: true, approvedBy: 'josh' } } } };

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 keeps a proposal title inside the schema limit for a long path and a long describe title', () => {
    const r = repo({ [`e2e/${'a'.repeat(100)}.spec.ts`]: wrapped('d'.repeat(250), 'long path flow') });
    const ps = e2eJourneys.run(ctxOf(r)).proposals;
    expect(ps).toHaveLength(1);
    expect(ps[0].title.length).toBeLessThanOrEqual(300);
    expect(valid(ps)).toEqual([true]);
  });

  it('SCAN-03 counts astral characters the way the schema does, so an emoji title is not dropped', () => {
    const emoji = String.fromCodePoint(0x1f600).repeat(200);
    const r = repo({ 'e2e/emoji.spec.ts': wrapped(emoji, emoji) });
    const out = e2eJourneys.run(ctxOf(r));
    expect(out.proposals).toHaveLength(1);
    expect(frag(out.proposals[0]).title.length).toBeLessThanOrEqual(300);
    expect(frag(out.proposals[0]).steps[0].length).toBeLessThanOrEqual(300);
    expect(valid(out.proposals)).toEqual([true]);
  });

  it('SCAN-03 keeps a configured journey tests out of a new journey in the same file', () => {
    const r = repo({ 'e2e/a.spec.ts': plain(['CUJ-OLD pays', 'CUJ-NEW signs up']) });
    const ps = e2eJourneys.run(ctxOf(r, withOld)).proposals;
    expect(ps.map((p) => [frag(p).id, frag(p).steps])).toEqual([['CUJ-NEW', ['CUJ-NEW signs up']]]);
    expect(valid(ps)).toEqual([true]);
  });

  it('SCAN-03 skips a file whose describe opens with a configured CUJ ID even when its tests are untagged', () => {
    const r = repo({ 'e2e/pay.spec.ts': wrapped('CUJ-OLD Checkout flow', 'pays by card') });
    expect(e2eJourneys.run(ctxOf(r, withOld)).proposals).toEqual([]);
  });

  it('SCAN-03 proposes the describe CUJ ID when it is new and the tests are untagged', () => {
    const r = repo({ 'e2e/signup.spec.ts': wrapped('CUJ-NEW Sign up flow', 'fills the form') });
    const ps = e2eJourneys.run(ctxOf(r)).proposals;
    expect(ps.map((p) => [frag(p).id, frag(p).title, frag(p).steps])).toEqual([['CUJ-NEW', 'Sign up flow', ['fills the form']]]);
  });

  it('SCAN-03 takes the file title from code, not from a describe mentioned in a comment', () => {
    const src = [head, "// we used describe('Old commented title here', ...) before", "test.describe('Real journey title here', () => {", `  test('does it', ${body});`, '});', ''].join('\n');
    const r = repo({ 'e2e/note.spec.ts': src });
    expect(frag(e2eJourneys.run(ctxOf(r)).proposals[0]).title).toBe('Real journey title here');
  });
});
