import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import type { Violation } from './types.js';
import { globToRegex, violation } from './util.js';
import { runCommand } from './checks/run.js';
import { batchArgs, quoteArg, unsafeArg } from './checks/exec.js';
import { joinInside } from './safe-path.js';

function walk(dir: string, root = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '.git') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p, root));
    else out.push(relative(root, p).split('\\').join('/'));
  }
  return out;
}

/**
 * HOLD-1: tests the building agent never saw. They live in a separate private checkout and only
 * run at the PR gate. Only titles and pass/fail are reported, never test source.
 */
export function runHoldout(cwd: string, cfg: GuardrailsConfig, dir: string): { violations: Violation[]; ran: number } {
  const h = cfg.holdout;
  if (!h) return { violations: [violation('HOLD-1', 'guardrails.config.json', 'holdout is not configured.', 'nocfg')], ran: 0 };
  let src = dir;
  try { if (h.path) src = joinInside(dir, h.path); } // holdout.path must stay inside the private checkout, even through a link
  catch (e) { return { violations: [violation('HOLD-1', 'guardrails.config.json', `holdout.path is unsafe: ${(e as Error).message}`, 'unsafepath')], ran: 0 }; }
  if (!existsSync(src)) return { violations: [violation('HOLD-1', '(holdout)', `holdout checkout not found at ${src}.`, 'missing')], ran: 0 };
  const isTest = (f: string) => cfg.tests.globs.some((g) => globToRegex(g).test(f) || globToRegex(g).test(`x/${f}`));
  const files = walk(src);
  const tests = files.filter(isTest);
  let target: string;
  try { target = joinInside(cwd, h.target); }
  catch (e) { return { violations: [violation('HOLD-1', 'guardrails.config.json', `holdout.target is unsafe: ${(e as Error).message}`, 'unsafetarget')], ran: 0 }; }
  // The run deletes the target twice, so it may only ever delete a folder this run created. Anything already
  // there (source, .git, a stale copy) is left alone and the owner is told, because a config can name any path.
  if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0))
    return { violations: [violation('HOLD-1', 'guardrails.config.json', `holdout.target "${h.target}" already exists and is not empty; Guardrails only deletes a folder it created. Point it at a new folder or remove it yourself.`, 'targetexists')], ran: 0 };
  for (const f of files) {
    mkdirSync(dirname(join(target, f)), { recursive: true });
    cpSync(join(src, f), join(target, f));
  }
  const tmp = mkdtempSync(join(tmpdir(), 'guardrails-holdout-'));
  const v: Violation[] = [];
  try {
    // File names come from the holdout checkout, so they are quoted for the shell, never spliced in raw.
    const named = tests.map((f) => `${h.target}/${f}`);
    for (const f of named.filter((x) => unsafeArg(x))) v.push(violation('HOLD-1', '(holdout)', `a holdout test name cannot be passed to the test command safely: ${JSON.stringify(f).slice(0, 80)}. Rename it.`, `unsafe:${f}`));
    const rel = named.filter((x) => !unsafeArg(x));
    if (!rel.length) return { violations: [...v, violation('HOLD-1', '(holdout)', 'no holdout tests found.', 'empty')], ran: 0 };
    let ran = 0;
    let n = 0;
    for (const batch of batchArgs(rel)) {
      const out = join(tmp, `r${n++}.json`);
      const r = runCommand(`${cfg.tests.command} --reporter=json --outputFile=${quoteArg(out)} ${batch.map((f) => quoteArg(f)).join(' ')}`, cwd, { GUARDRAILS_CLOCK_SHIFT_YEARS: '' });
      if (!existsSync(out)) return { violations: [...v, violation('HOLD-1', '(holdout)', `holdout run produced no report (exit ${r.code}).`, 'noreport')], ran: 0 };
      const j = JSON.parse(readFileSync(out, 'utf8')) as { testResults?: { assertionResults?: { title: string; fullName?: string; status: string }[] }[] };
      for (const res of j.testResults ?? [])
        for (const a of res.assertionResults ?? []) {
          ran++;
          const name = (a.fullName ?? a.title).trim();
          if (a.status !== 'passed' && a.status !== 'skipped' && a.status !== 'pending')
            v.push(violation('HOLD-1', '(holdout)', `hidden test failed: "${name}". Re-read the spec; the hidden tests check the behaviour, not your tests.`, `fail:${name}`));
        }
    }
    if (ran === 0) v.push(violation('HOLD-1', '(holdout)', 'no holdout tests ran.', 'none'));
    return { violations: v, ran };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
}
