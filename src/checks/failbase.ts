import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CheckContext, CheckOutput, Metric, Violation } from '../types.js';
import { inventory, type TestCase } from '../inventory.js';
import { diffAgainst, git, isHelperFile, isTestFile, mergeBase, readText, showAt, violation } from '../util.js';
import { runCommand } from './run.js';
import { batchArgs, quoteArg, unsafeArg } from './exec.js';
import { LEGACY_LABELS, hasLabel } from '../labels.js';

interface Assertion { title: string; status: string }
interface VitestJson { testResults?: { name: string; assertionResults?: Assertion[] }[] }

/** Vitest reports it.each titles with values filled in; turn an inventory title into a matcher. A filled-in value can hold a newline (a file body, say), so placeholders match across lines. */
export function titleMatcher(title: string): RegExp {
  const esc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${esc.replace(/%[sdifjoO#%]|\\\$\\\{\\\}|\\\$[a-zA-Z_.]+/g, '.*')}$`, 's');
}

const slashes = (p: string): string => p.split('\\').join('/');

/** Vitest writes forward-slash names; cwd may use backslashes, short (8.3) names or another case on Windows. */
export function parseResults(file: string, cwd: string): Map<string, Assertion[]> {
  const out = new Map<string, Assertion[]>();
  if (!existsSync(file)) return out;
  const j = JSON.parse(readFileSync(file, 'utf8')) as VitestJson;
  const roots = [cwd];
  try { roots.push(realpathSync.native(cwd)); } catch { /* cwd may not exist on disk */ }
  const ci = process.platform === 'win32';
  for (const r of j.testResults ?? []) {
    const name = slashes(r.name);
    let rel = name;
    for (const root of roots.map((x) => slashes(x).replace(/\/+$/, ''))) {
      const hit = ci ? name.toLowerCase().startsWith(`${root.toLowerCase()}/`) : name.startsWith(`${root}/`);
      if (hit) {
        rel = name.slice(root.length + 1);
        break;
      }
    }
    out.set(rel, r.assertionResults ?? []);
  }
  return out;
}

/** Tests that are new, or whose source changed, versus the merge-base. */
export function changedTests(ctx: CheckContext, mb: string, files: string[]): { file: string; test: TestCase }[] {
  const out: { file: string; test: TestCase }[] = [];
  for (const f of files) {
    const head = inventory(readText(ctx.cwd, f), ctx.config.specs.idPattern, f).tests;
    const old = showAt(ctx.cwd, mb, f);
    const base = old ? inventory(old, ctx.config.specs.idPattern, f).tests : [];
    for (const t of head) {
      const b = base.find((x) => x.title === t.title);
      if (!b || b.hash !== t.hash) out.push({ file: f, test: t });
    }
  }
  return out;
}

export function unlinkDirLink(target: string): void {
  let st;
  try {
    st = lstatSync(target);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw e;
  }
  let isLink = st.isSymbolicLink();
  if (!isLink && process.platform === 'win32' && st.isDirectory()) {
    try {
      isLink = Boolean(readlinkSync(target));
    } catch {
      return;
    }
  }
  if (!isLink) return;
  try {
    unlinkSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    rmdirSync(target);
  }
}

/**
 * TEST-11: run the PR's new/changed tests against the base branch's product code. They must fail
 * there (else they prove nothing about this change) and pass on head.
 */
export function checkFailsOnBase(ctx: CheckContext): CheckOutput {
  if (!ctx.base) return { violations: [] };
  const cfg = ctx.config;
  const mb = mergeBase(ctx.cwd, ctx.base);
  const diff = diffAgainst(ctx.cwd, ctx.base);
  const testFiles = Object.entries(diff).filter(([f, d]) => d.status !== 'deleted' && isTestFile(cfg, f)).map(([f]) => f);
  const helpers = Object.entries(diff).filter(([f, d]) => d.status !== 'deleted' && isHelperFile(cfg, f)).map(([f]) => f);
  const targets = changedTests(ctx, mb, testFiles);
  if (!targets.length) return { violations: [], metrics: [{ name: 'failsOnBase', value: 'skipped', detail: 'no new or changed tests' }] };

  const tmp = mkdtempSync(join(tmpdir(), 'guardrails-base-'));
  const wt = join(tmp, 'base');
  const v: Violation[] = [];
  const metrics: Metric[] = [];
  try {
    git(ctx.cwd, ['worktree', 'add', '--detach', '--force', wt, mb]);
    if (existsSync(join(ctx.cwd, 'node_modules'))) symlinkSync(join(ctx.cwd, 'node_modules'), join(wt, 'node_modules'), 'junction');
    for (const f of [...new Set([...testFiles, ...helpers, 'guardrails.config.json', 'guardrails.md'])]) {
      if (!existsSync(join(ctx.cwd, f))) continue;
      mkdirSync(dirname(join(wt, f)), { recursive: true });
      cpSync(join(ctx.cwd, f), join(wt, f));
    }
    // File names come from the PR: quote them for the shell (never JSON.stringify) and batch them under the command-line limit.
    const refused = new Set<string>();
    const files = [...new Set(targets.map((t) => t.file))].filter((f) => {
      if (!unsafeArg(f)) return true;
      refused.add(f);
      v.push(violation('TEST-11', f, 'has a name guardrails cannot pass safely to the test command on this platform. Rename the file.', 'unsafe-name'));
      return false;
    });
    const run = (dir: string, name: string) => {
      const merged = new Map<string, Assertion[]>();
      batchArgs(files).forEach((batch, i) => {
        const out = join(tmp, i ? `${name}-${i}.json` : `${name}.json`);
        runCommand(`${cfg.tests.command} --reporter=json --outputFile=${JSON.stringify(out)} ${batch.map((f) => quoteArg(f)).join(' ')}`, dir, { GUARDRAILS_CLOCK_SHIFT_YEARS: '' });
        for (const [k, a] of parseResults(out, dir)) merged.set(k, a);
      });
      return merged;
    };
    const onBase = run(wt, 'base');
    const onHead = run(ctx.cwd, 'head');
    // Head ran but base returned nothing: a crashed or unreadable base run, which must not count as "fails on base".
    if (onBase.size === 0 && onHead.size > 0) throw new Error('the base-branch test run produced no results, so TEST-11 could not compare it');
    const characterization = hasLabel(ctx.labels, cfg.labels.characterization, LEGACY_LABELS.characterization);
    let failedOnBase = 0;
    let guards = 0;
    for (const { file, test } of targets) {
      if (refused.has(file)) continue;
      const m = titleMatcher(test.title);
      const baseRes = (onBase.get(file) ?? []).filter((a) => m.test(a.title));
      const headRes = (onHead.get(file) ?? []).filter((a) => m.test(a.title));
      const headPass = headRes.length > 0 && headRes.every((a) => a.status === 'passed');
      const basePass = baseRes.length > 0 && baseRes.every((a) => a.status === 'passed');
      if (!headPass) {
        v.push(violation('TEST-11', file, `"${test.title}" does not pass on this branch.`, `head:${test.title}`, test.line));
        continue;
      }
      if (!basePass) {
        failedOnBase++;
        continue;
      }
      const spec = test.specId ? cfg.specs.items[test.specId] : undefined;
      if (spec?.regressionGuard || characterization) {
        guards++;
        continue;
      }
      v.push(violation('TEST-11', file, `"${test.title}" already passes on ${ctx.base} without this change, so it does not test the change. Assert the new behaviour, or mark ${test.specId ?? 'the spec'} regressionGuard / have a code owner add the "${cfg.labels.characterization}" label, which approves new tests that lock in existing behaviour.`, `base:${test.title}`, test.line));
    }
    metrics.push({ name: 'failsOnBase', value: `${failedOnBase}/${targets.length}`, detail: `${failedOnBase} new/changed tests fail on base as required${guards ? `, ${guards} allowed as regression guards/characterization` : ''}` });
  } catch (e) {
    metrics.push({ name: 'failsOnBase', value: 'error', detail: (e as Error).message.split('\n')[0] });
  } finally {
    unlinkDirLink(join(wt, 'node_modules'));
    try { git(ctx.cwd, ['worktree', 'remove', '--force', wt]); } catch { /* already gone */ }
    rmSync(tmp, { recursive: true, force: true });
  }
  return { violations: v, metrics };
}
