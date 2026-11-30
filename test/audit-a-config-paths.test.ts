import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeBaseline } from '../src/baseline.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { addFlag } from '../src/flags.js';
import { repo } from './helpers/repo.js';

const BS = String.fromCharCode(92);
const made: string[] = [];
afterEach(() => {
  while (made.length) rmSync(made.pop() as string, { recursive: true, force: true });
});
const outsideDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-outside-'));
  made.push(dir);
  return dir;
};

/** { 'a.b': v } -> { a: { b: v } } */
const nested = (key: string, value: string) => key.split('.').reduceRight<unknown>((inner, part) => ({ [part]: inner }), value) as Record<string, unknown>;

const FILE_SETTINGS = ['flagsFile', 'baselineFile', 'testSuite.baselineFile', 'evaluation.ledgerFile', 'feedback.logFile', 'provenance.out', 'journeys.dataFile', 'journeys.resultsFile', 'holdout.target', 'holdout.path', 'runbook.file', 'docs.agentFile'];

describe('CFG-01 file settings must name a path inside the repository', () => {
  it('CFG-01 a setting that points outside the repo is rejected for every file key', () => {
    const rejected: string[] = [];
    for (const key of FILE_SETTINGS)
      for (const bad of ['../escaped.json', '/etc/escaped.json', `C:${BS}escaped.json`, `..${BS}escaped.json`, 'a/../../escaped.json', '.', '']) {
        try {
          parseConfig({ version: 1, ...nested(key, bad) });
        } catch (error) {
          if (error instanceof ConfigError) rejected.push(`${key}=${bad}`);
        }
      }
    expect(rejected.length).toBe(FILE_SETTINGS.length * 7);
    const ok = parseConfig({ version: 1, flagsFile: '.guardrails/other-flags.json', provenance: { out: 'out/provenance.json' } });
    expect([ok.flagsFile, ok.provenance.out]).toEqual(['.guardrails/other-flags.json', 'out/provenance.json']);
  });
});

describe('FLAG-01 the flags file can never be written outside the repository', () => {
  it('FLAG-01 a flags file outside the repo is refused and nothing is written', () => {
    const r = repo();
    const outside = outsideDir();
    const escape = join('..', outside.split(/[\\/]/).slice(-1)[0]);
    const input = { specId: 'CORE-01', file: 'a.ts', reason: 'the test and the spec disagree' };
    expect(() => addFlag(r.dir, join(escape, 'flags.json'), input)).toThrow(/inside the repository|outside the repository/);
    expect(existsSync(join(outside, 'flags.json'))).toBe(false);
    expect(addFlag(r.dir, '.guardrails/flags.json', input).id).toBe('F1');
  });

  it('FLAG-01 a folder inside the repo that links outside it is refused too', () => {
    const r = repo();
    const outside = outsideDir();
    mkdirSync(join(r.dir, 'data'));
    symlinkSync(outside, join(r.dir, 'data', 'out'), 'junction');
    const input = { specId: 'CORE-01', file: 'a.ts', reason: 'the test and the spec disagree' };
    expect(() => addFlag(r.dir, 'data/out/flags.json', input)).toThrow('outside the repository');
    expect(existsSync(join(outside, 'flags.json'))).toBe(false);
  });
});

describe('BASE-01 the baseline can never be written outside the repository', () => {
  it('BASE-01 a baseline file outside the repo is refused and a normal one is written', () => {
    const r = repo();
    const outside = outsideDir();
    const escaped = join('..', outside.split(/[\\/]/).slice(-1)[0], 'baseline.json');
    expect(() => writeBaseline(r.dir, escaped, { version: 1, entries: [] })).toThrow(/inside the repository/);
    expect(existsSync(join(outside, 'baseline.json'))).toBe(false);
    writeBaseline(r.dir, '.guardrails/baseline.json', { version: 1, entries: [] });
    expect(JSON.parse(readFileSync(join(r.dir, '.guardrails/baseline.json'), 'utf8'))).toEqual({ version: 1, entries: [] });
  });
});
