import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { testSpecs } from '../src/scan/producers/specs.js';
import type { ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

const ctxOf = (r: Repo, files?: string[]): ScanContext => ({ cwd: r.dir, config: parseConfig(BASE_CONFIG), files: files ?? listFiles(r.dir), revision: 'test' });
const body = '() => { expect(1).toBe(1); }';
const suite = (name: string, tests: string[]) => [`import { describe, it, expect } from 'vitest';`, `describe(${JSON.stringify(name)}, () => {`, ...tests.map((t) => `  it(${JSON.stringify(t)}, ${body});`), '});', ''].join('\n');
const flat = (titles: string[]) => [`import { it, expect } from 'vitest';`, ...titles.map((t) => `it(${JSON.stringify(t)}, ${body});`), ''].join('\n');
const spec = (p: { fragment: unknown }) => p.fragment as { id: string; tier: string; behaviour: string };

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 proposes an unknown ID with its behaviour from the describe, and skips IDs already in the config', () => {
    const r = repo({
      'src/lib/fmt.test.ts': [
        `import { describe, it, expect } from 'vitest';`,
        `describe('NEWX-01 Formats prices with two decimals', () => {`,
        `  it('rounds half up', ${body});`,
        `  it('pads zeros', ${body});`,
        '});',
        `describe('LIB-01 formats text', () => { it('known spec', ${body}); });`,
        '',
      ].join('\n'),
    });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals).toHaveLength(1);
    const p = out.proposals[0];
    expect(spec(p)).toEqual({ id: 'NEWX-01', tier: 'T2', behaviour: 'Formats prices with two decimals' });
    expect([p.kind, p.source, p.confidence, p.recommended, p.tool]).toEqual(['spec', 'observed', 'high', true, 'test titles']);
    expect(p.title).toBe('Add spec NEWX-01 (tier T2): "Formats prices with two decimals". 2 tests already use it.');
    expect(p.detail).toContain('T2 is a safe default');
    expect(p.detail).toContain('T1');
    expect(p.evidence.map((e) => [e.path, e.line])).toEqual([['src/lib/fmt.test.ts', 2]]);
    expect(out.partial).toBeUndefined();
  });

  it('SCAN-03 falls back to the test title remainder, then to a plain sentence when the remainder is too short', () => {
    const dash = String.fromCharCode(0x2014);
    const r = repo({
      'src/lib/a.test.ts': flat(['[ONE-01]: adds items', 'TWO-01 - removes items', `FOUR-04 ${dash} clears the cart`, 'THR-01 ab']),
    });
    const got = Object.fromEntries(testSpecs.run(ctxOf(r)).proposals.map((p) => [spec(p).id, spec(p).behaviour]));
    expect(got).toEqual({
      'ONE-01': 'adds items',
      'TWO-01': 'removes items',
      'FOUR-04': 'clears the cart',
      'THR-01': 'Behaviour covered by tests tagged THR-01',
    });
  });

  it('SCAN-03 prefers a describe that opens with the ID over an earlier test title', () => {
    const r = repo({
      'src/lib/a.test.ts': flat(['PRE-01 raw test title']),
      'src/lib/b.test.ts': suite('PRE-01 Describe wording wins', ['PRE-01 another test title']),
    });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals.map((p) => spec(p).behaviour)).toEqual(['Describe wording wins']);
    expect(out.proposals[0].title).toContain('2 tests already use it.');
  });

  it('SCAN-03 never proposes a CUJ ID as a spec', () => {
    const r = repo({ 'src/lib/a.test.ts': flat(['CUJ-LOGIN user logs in', 'REAL-01 stays a spec']) });
    expect(testSpecs.run(ctxOf(r)).proposals.map((p) => spec(p).id)).toEqual(['REAL-01']);
  });

  it('SCAN-03 leaves untagged and malformed titles alone and ignores e2e and fixture files', () => {
    const r = repo({
      'src/lib/a.test.ts': flat(['no id here', 'bad-1 lowercase id']),
      'e2e/flow.spec.ts': flat(['E2EID-01 belongs to journeys']),
      'src/fixtures/x.test.ts': flat(['FIXT-01 sample data']),
    });
    expect(testSpecs.run(ctxOf(r)).proposals).toEqual([]);
  });

  it('SCAN-03 caps evidence at three locations and counts every test', () => {
    const titles = ['CAP-01 one', 'CAP-01 two', 'CAP-01 three', 'CAP-01 four', 'CAP-01 five'];
    const r = repo({ 'src/lib/a.test.ts': flat(titles) });
    const p = testSpecs.run(ctxOf(r)).proposals[0];
    expect(p.evidence.map((e) => e.line)).toEqual([2, 3, 4]);
    expect(p.title).toContain('5 tests already use it.');
    expect(spec(p).behaviour).toBe('one');
  });

  it('SCAN-03 strips terminal escapes and bidi overrides from titles it shows', () => {
    const esc = String.fromCharCode(27);
    const rlo = String.fromCharCode(0x202e);
    const r = repo({ 'src/lib/a.test.ts': flat([`MAL-01 ${esc}[31mred${esc}[0m ${rlo}evil end`]) });
    const p = testSpecs.run(ctxOf(r)).proposals[0];
    expect(spec(p).behaviour).toBe('red evil end');
    const shown = [p.title, spec(p).behaviour, p.evidence[0].excerpt].join('');
    expect([esc, rlo].map((c) => shown.includes(c))).toEqual([false, false]);
  });

  it('SCAN-03 gives the same proposals whatever order the files arrive in', () => {
    const r = repo({
      'src/lib/a.test.ts': flat(['ORD-01 first', 'ORD-02 second']),
      'src/lib/b.test.ts': flat(['ORD-01 again', 'ORD-03 third']),
    });
    const files = listFiles(r.dir);
    const a = testSpecs.run(ctxOf(r, files));
    const b = testSpecs.run(ctxOf(r, [...files].reverse()));
    expect(a.proposals.map((p) => spec(p).id)).toEqual(['ORD-01', 'ORD-02', 'ORD-03']);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });
});
