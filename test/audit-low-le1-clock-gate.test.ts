import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { CLOCK_SHIFT_MODULE, checkClock } from '../src/checks/clock.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const PROBE = `
const year = (s) => Number(String(s));
console.log(JSON.stringify({
  date: new Date().getFullYear(),
  intl: year(new Intl.DateTimeFormat('en', { year: 'numeric' }).format()),
  parts: year(new Intl.DateTimeFormat('en', { year: 'numeric' }).formatToParts().map((p) => p.value).join('')),
  ctorIsDate: Date.prototype.constructor === Date,
  explicit: new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'UTC' }).format(0),
}));`;

describe('CLOCK-01 the clock shift also moves Intl and cannot be undone through the prototype', () => {
  it('shifts argument-less Intl formatting and keeps Date.prototype.constructor on the shifted Date', () => {
    const out = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(CLOCK_SHIFT_MODULE).href, '-e', PROBE], {
      env: { ...process.env, GUARDRAILS_CLOCK_SHIFT_YEARS: '5' }, encoding: 'utf8',
    })) as { date: number; intl: number; parts: number; ctorIsDate: boolean; explicit: string };
    expect([out.intl, out.parts, out.ctorIsDate, out.explicit]).toEqual([out.date, out.date, true, '1970']);
  });
});

describe('CLOCK-02 checkClock does not claim a shifted pass it never applied, and names TEST-6 on a broken report', () => {
  it('reports not-applicable for a command that is not Node-based', () => {
    const r = repo({}, { ...BASE_CONFIG, tests: { command: 'echo all-green' } });
    expect((checkClock(r.ctx()).metrics ?? []).map((m) => m.value)).toEqual(['not-applicable']);
  });

  it('throws a TEST-6 message when the vitest JSON is truncated', () => {
    const script = "import fs from 'node:fs';\nconst a = process.argv.find((x) => x.startsWith('--outputFile='));\nfs.writeFileSync(a.slice(13), '{broken');\nprocess.exit(1);\n";
    const r = repo({ 'fake-vitest.mjs': script }, { ...BASE_CONFIG, tests: { command: 'node fake-vitest.mjs' } });
    let caught: unknown;
    try { checkClock(r.ctx()); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(SyntaxError);
    expect((caught as Error).message).toContain('TEST-6');
  });
});
