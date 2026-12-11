import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditSuite, isSuiteTest, readSuiteBaseline } from '../src/test-suite.js';
import { listFiles } from '../src/util.js';
import { snippet } from './helpers/snippets.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const ON = { ...BASE_CONFIG, testSuite: { enabled: true, maxLines: 20 } };

describe('SUITE-01 ordinary folder names do not hide tests from the audit', () => {
  it('SUITE-01 audits tests under legacy, archive, vendor and out, and still skips node_modules and dist', () => {
    const cfg = repo({}, ON).ctx().config;
    const seen = ['test/legacy/a.test.ts', 'test/archive/a.test.ts', 'test/vendor/a.test.ts', 'test/out/a.test.ts'].map((p) => isSuiteTest(cfg, p));
    const skipped = ['node_modules/x/a.test.ts', 'dist/a.test.ts'].map((p) => isSuiteTest(cfg, p));
    expect([seen, skipped]).toEqual([[true, true, true, true], [false, false]]);
    const r = repo({ 'test/archive/slow.test.ts': snippet('le2-sleep-test') }, ON);
    const a = auditSuite(r.dir, r.ctx().config, listFiles(r.dir));
    expect(Object.keys(a.counts).filter((k) => k.endsWith('test/archive/slow.test.ts')).length).toBeGreaterThan(0);
  });
});

describe('SUITE-02 a malformed baseline names its file', () => {
  it('SUITE-02 throws an error that names the baseline file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guardrails-le2-'));
    try {
      mkdirSync(join(dir, '.guardrails'));
      writeFileSync(join(dir, '.guardrails/test-suite-baseline.json'), '{ "version": 1, }');
      expect(() => readSuiteBaseline(dir, '.guardrails/test-suite-baseline.json')).toThrow(/test-suite-baseline\.json is not valid JSON/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
