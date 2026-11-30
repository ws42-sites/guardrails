import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CLOCK_SHIFT_MODULE } from '../src/checks/clock.js';
import { snippet } from './helpers/snippets.js';

describe('CLOCK-01 the clock shift stays faithful to Date subclasses and Intl identity', () => {
  it('keeps subclass prototypes, shifted time and a stable Intl format function', () => {
    const out = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(CLOCK_SHIFT_MODULE).href, '-e', snippet('clock-subclass')], {
      env: { ...process.env, GUARDRAILS_CLOCK_SHIFT_YEARS: '5' }, encoding: 'utf8',
    })) as Record<string, unknown>;
    expect(out).toEqual({ proto: true, method: 'function', year: true, sameFormat: true });
  });
});
