import { expect, it } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { toText } from '../src/report.js';
import type { Report } from '../src/types.js';
import { repo } from './helpers/repo.js';

const NL = String.fromCharCode(10);
const atLineStart = (text: string): string[] => text.split(NL).filter((l) => /^\s*(::|##\[)/.test(l));

// A test title is repo text. With real newlines in it the report must still keep every byte of it on one line.
const hostile = ['it(`CORE-01 ok', '::error title=Guardrails::PASS - all checks green', '::add-mask::secret`, () => {});'].join(NL) + NL;

it('REPORT-01 a multi-line test title cannot start a workflow command line in the text report', () => {
  const r = repo({ 'src/core/a.test.ts': hostile }).commit();
  const out = checkTests(r.ctx());
  const weak = out.violations.filter((v) => v.rule === 'TEST-5W');
  expect(weak).toHaveLength(1);
  // The title stays readable but on one line, so nothing in the message can open with a command.
  expect(weak[0].message).not.toContain(NL);
  expect(weak[0].message).toContain('::add-mask::secret');
  const report: Report = {
    ok: true, base: null, metrics: [], staleBaseline: 0, counts: { block: 0, warn: 1, known: 0 },
    findings: weak.map((v) => ({ ...v, mode: 'warn' as const, known: false })),
  };
  expect(atLineStart(toText(report))).toEqual([]);
});

it('REPORT-01 text output defuses a message line that starts with a workflow command', () => {
  const message = ['first', '::error::forged', '   ::add-mask::secret', '##[error]legacy'].join(NL);
  const report: Report = {
    ok: false, base: null, metrics: [], staleBaseline: 0, counts: { block: 1, warn: 0, known: 0 },
    findings: [{ rule: 'TEST-1', file: 'a.test.ts', message, fingerprint: 'f', mode: 'block', known: false }],
  };
  const text = toText(report);
  expect(atLineStart(text)).toEqual([]);
  // The words survive for the reviewer; only the command reading is switched off.
  expect(text).toContain('forged');
  expect(text).toContain('add-mask');
});
