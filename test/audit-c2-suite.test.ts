import { describe, expect, it } from 'vitest';
import { checkSuite } from '../src/checks/suite.js';
import { auditSuite, toBaseline, writeSuiteBaseline } from '../src/test-suite.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

const ON = { ...BASE_CONFIG, testSuite: { enabled: true, maxLines: 20 } };
const FILE = '.guardrails/test-suite-baseline.json';
const lines = (n: number) => `it('CORE-01 a', () => { expect(1).toBe(1); });\n${'// pad\n'.repeat(n)}`;
const baselineOf = (r: ReturnType<typeof repo>) => toBaseline(auditSuite(r.dir, r.ctx().config, listFiles(r.dir)), 20);
const growth = (r: ReturnType<typeof repo>) => checkSuite(r.ctx('HEAD')).violations.filter((v) => v.rule === 'SUITE-6').map((v) => v.message.split('). ')[0] + ')');

describe('SUITE-02 the baseline only shrinks, entry by entry', () => {
  it('flags an oversize file that grows after a forced re-baseline', () => {
    const r = repo({ 'src/core/a.test.ts': lines(30) }, ON);
    writeSuiteBaseline(r.dir, FILE, baselineOf(r));
    r.commit();
    r.write({ 'src/core/a.test.ts': lines(90) });
    writeSuiteBaseline(r.dir, FILE, baselineOf(r));
    expect(growth(r)).toEqual(['test-suite baseline grew (oversize src/core/a.test.ts 31 -> 91)']);
  });

  it('flags a hand-edited per-file count even when byKind is left alone', () => {
    const r = repo({ 'src/core/a.test.ts': snippet('only-a'), 'src/core/b.test.ts': snippet('only-b') }, ON);
    writeSuiteBaseline(r.dir, FILE, baselineOf(r));
    r.commit();
    const edited = baselineOf(r);
    edited.counts['focused|src/core/a.test.ts'] = 5;
    edited.counts['focused|src/core/b.test.ts'] = 0;
    writeSuiteBaseline(r.dir, FILE, edited);
    expect(growth(r)).toEqual(['test-suite baseline grew (count focused|src/core/a.test.ts 1 -> 5)']);
  });

  it('flags a raised maxLines and passes an unchanged baseline', () => {
    const r = repo({ 'src/core/a.test.ts': lines(1) }, ON);
    writeSuiteBaseline(r.dir, FILE, baselineOf(r));
    r.commit();
    expect(growth(r)).toEqual([]);
    writeSuiteBaseline(r.dir, FILE, { ...baselineOf(r), maxLines: 900 });
    expect(growth(r)).toEqual(['test-suite baseline grew (maxLines 20 -> 900)']);
  });
});
