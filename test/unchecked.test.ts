import { describe, expect, it, vi } from 'vitest';
import { checkerErrors } from '../src/checks/unchecked.js';
import { BASELINEABLE, run } from '../src/runner.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const crash = vi.hoisted(() => ({ arch: [] as { name: string; value: string; detail?: string }[], dup: [] as { name: string; value: string; detail?: string }[] }));
vi.mock('../src/checks/arch.js', () => ({ checkArch: async () => ({ violations: [], metrics: crash.arch }) }));
vi.mock('../src/checks/dup.js', () => ({ checkDuplication: () => ({ violations: [], metrics: crash.dup }) }));

const languages = async (files: Record<string, string>, config: object = BASE_CONFIG) => {
  const rep = await run({ cwd: repo(files, config).dir, only: ['languages'] });
  return { ok: rep.ok, counts: rep.counts, found: rep.findings.map((f) => [f.rule, f.file, f.mode, f.known]), messages: rep.findings.map((f) => f.message) };
};
const NONE = 'Guardrails reads JavaScript and TypeScript only and found none to check here, so a PASS would mean nothing ("tests: 0" does not mean there are no tests).';

describe('MODE-01 code the rules cannot read never passes silently', () => {
  it('blocks a project with nothing readable, warns when part is readable, and ignores JS/TS alone', async () => {
    const unread = await languages({ 'app/main.py': 'x = 1\n', 'app/util.py': 'y = 2\n', 'tests/test_main.py': 'def test_x(): assert True\n', 'cmd/run.go': 'package main\n' });
    expect([unread.ok, unread.counts, unread.found]).toEqual([false, { block: 2, warn: 0, known: 0 }, [['CHECK-1', 'cmd/', 'block', false], ['CHECK-1', 'app/', 'block', false]]]);
    expect(unread.messages).toEqual([`1 Go file not checked (mostly cmd/). ${NONE}`, `3 Python files not checked (mostly app/). ${NONE}`]);
    // A JS config file outside the source roots is not code the rules read.
    const configOnly = await languages({ 'main.py': 'x = 1\n', 'eslint.config.js': 'export default [];\n' });
    expect([configOnly.ok, configOnly.found]).toEqual([false, [['CHECK-1', 'main.py', 'block', false]]]);
    // A JS/TS test the rules read counts even with no product code.
    const testOnly = await languages({ 'main.py': 'x = 1\n', 'tests/main.test.ts': "it('CORE-01 adds', () => { expect(1).toBe(1) });\n" });
    expect([testOnly.ok, testOnly.found]).toEqual([true, [['CHECK-1', 'main.py', 'warn', false]]]);
    const mixed = await languages({ 'src/core/a.ts': 'export const a = 1;\n', 'crates/x/src/lib.rs': 'fn f() {}\n', 'crates/x/tests/t.rs': '#[test] fn t() {}\n', 'Lib.Java': 'class Lib {}\n' });
    expect([mixed.ok, mixed.counts, mixed.found]).toEqual([true, { block: 0, warn: 2, known: 0 }, [['CHECK-1', 'Lib.Java', 'warn', false], ['CHECK-1', 'crates/', 'warn', false]]]);
    expect(mixed.messages[1]).toBe('2 Rust files not checked (mostly crates/). Guardrails reads JavaScript and TypeScript only, so the test and spec counts leave these out.');
    const plain = await languages({ 'src/core/a.ts': 'export const a = 1;\n', 'src/core/a.test.ts': "it('CORE-01 adds', () => { expect(1).toBe(1) });\n", go: '#!/bin/sh\n', 'docs/notes.py.md': 'x\n' });
    expect([plain.ok, plain.found]).toEqual([true, []]);
  });

  it('lets a code owner lower CHECK-1 to warn or off, and never baselines it', async () => {
    const warn = await languages({ 'main.py': 'x = 1\n' }, { ...BASE_CONFIG, rules: { 'CHECK-1': 'warn' } });
    const off = await languages({ 'main.py': 'x = 1\n' }, { ...BASE_CONFIG, rules: { 'CHECK-1': 'off' } });
    expect([warn.ok, warn.counts, off.ok, off.found, BASELINEABLE.has('CHECK-1')]).toEqual([true, { block: 0, warn: 1, known: 0 }, true, [], false]);
  });
});

describe('MODE-01 a checker that crashed is reported at its rule mode, not hidden under PASS', () => {
  it('maps each crash to the rule it feeds, caps the mode there, and stays silent when that rule is off', async () => {
    const cfg = repo().ctx().config;
    const metrics = [{ name: 'knip', value: 'error', detail: 'Command failed' }, { name: 'duplication', value: 'error', detail: '' }, { name: 'failsOnBase', value: 'error', detail: 'worktree add failed' }, { name: 'mystery', value: 'error', detail: 'x' }, { name: 'tests', value: 4 }];
    expect(checkerErrors(cfg, metrics).map((v) => [v.rule, v.file, v.maxMode, v.message])).toEqual([
      ['CHECK-1', '(knip)', 'warn', 'knip crashed, so ARCH-3 (Production reachability) was not checked: Command failed'],
      ['CHECK-1', '(duplication)', 'block', 'duplication crashed, so ARCH-8 (Duplication on new code) was not checked: no detail'],
      ['CHECK-1', '(failsOnBase)', 'block', 'failsOnBase crashed, so TEST-11 (New tests fail on base) was not checked: worktree add failed'],
      ['CHECK-1', '(mystery)', 'block', 'mystery crashed, so its rule was not checked: x'],
    ]);
    const strict = repo({}, { ...BASE_CONFIG, rules: { 'ARCH-3': 'block' } }).ctx().config;
    expect(checkerErrors(strict, metrics.slice(0, 1)).map((v) => v.maxMode)).toEqual(['block']);

    crash.arch = [{ name: 'knip', value: 'error', detail: 'Command failed' }];
    crash.dup = [{ name: 'duplication', value: 'error', detail: 'jscpd exited 1' }];
    const rep = await run({ cwd: repo({ 'src/core/a.ts': 'export const a = 1;\n' }).dir, only: ['arch'] });
    expect([rep.ok, rep.findings.map((f) => [f.rule, f.file, f.mode]), rep.metrics.map((m) => m.name)]).toEqual([
      false,
      [['CHECK-1', '(knip)', 'warn'], ['CHECK-1', '(duplication)', 'block']],
      ['knip', 'duplication'],
    ]);
    const quiet = repo({ 'src/core/a.ts': 'export const a = 1;\n' }, { ...BASE_CONFIG, rules: { 'ARCH-3': 'off', 'ARCH-8': 'off' } });
    expect((await run({ cwd: quiet.dir, only: ['arch'] })).findings).toEqual([]);
  });
});
