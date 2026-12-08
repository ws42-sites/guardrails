import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { listFiles, matchesAny, readText, violation } from '../util.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inDeadStep } from './workflow-steps.js';

/** A test command that runs the whole suite (no change scoping). */
const FULL_TEST = /(\b(npm|pnpm|yarn|bun) (run (-s |--silent )?)?test(:ci|:full|:all)?|\bvitest run|\bplaywright test|\bnode --test|(?<![\w:./@-])jest)(?=\s|$|["'])/;
// Whole words only: "unrelated" or "unaffected" in a command is not scoping. --grep, --since and --last-failed stay because the CI-01 mutant tests pin them.
const SCOPED =/--changed|--onlyChanged|--findRelatedTests|--related|(?<!\w)related(?!\w)|--only-changed|(?<!\w)affected(?!\w)|test:changed|verify:changed|--grep|--since|--last-failed/;
/** A runner given named test files (no glob) runs a focused set, not the whole suite. */
const NAMED = /(vitest run|playwright test|node --test)\b(?!.*\*).*\s\S+\.(test|spec)\.[cm]?[jt]sx?\b/;
const GUARDED = /if:.*(schedule|workflow_dispatch|event_name\s*!=\s*'pull_request'|github\.event_name\s*==\s*'push'|refs\/heads\/main)/;

/** CI-1: PRs run only affected tests; the full suite runs nightly and before deploy. */
export function checkCi(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const ci = ctx.config.ci;
  if (!ci.enabled) return { violations: [] };
  const v: Violation[] = [];
  let nightly = false;
  for (const f of files.filter((x) => matchesAny(x, ci.workflows))) {
    const text = readText(ctx.cwd, f);
    const lines = text.split('\n');
    const onPr = /^\s*pull_request(_target)?\s*:?/m.test(text);
    const scheduled = /^\s*schedule\s*:/m.test(text);
    lines.forEach((l, i) => {
      const code = l.replace(/(^|\s)#.*$/, '');
      if (!FULL_TEST.test(code) || SCOPED.test(code) || NAMED.test(code)) return;
      // A dead step (if: false, continue-on-error) is not a nightly run.
      if (scheduled && !inDeadStep(lines, i)) nightly = true;
      const guarded = lines.slice(Math.max(0, i - 6), i).some((p) => GUARDED.test(p));
      if (onPr && !guarded) v.push(violation('CI-1', f, `runs the full suite on every PR ("${code.trim().slice(0, 60)}"). Run affected tests (npm run test:changed) on PRs and the full suite nightly.`, `full:${code.trim()}`, i + 1));
    });
  }
  if (!nightly && !ci.na.nightly) v.push(violation('CI-1', '.github/workflows', 'no scheduled (nightly) workflow runs the full suite. Add one that runs npm run test:full on a cron, or set ci.na.nightly with the reason.', 'nightly'));

  const pkgPath = join(ctx.cwd, ctx.config.runbook.packageJson);
  let scripts: Record<string, string> = {};
  if (existsSync(pkgPath)) {
    try { scripts = JSON.parse(readText(ctx.cwd, ctx.config.runbook.packageJson)).scripts ?? {}; } catch (e) {
      // Still a SyntaxError (checkCi's contract), but naming the broken file; the runner reports it as CHECK-1.
      throw new SyntaxError(`${ctx.config.runbook.packageJson} is not valid JSON (${(e as Error).message}). Fix it so CI-1 can read the scripts.`);
    }
  }
  for (const s of ['deploy', 'deploy:preview'] as const) {
    if (ctx.config.runbook.na[s] || ci.na.preDeploy || !(s in scripts)) continue;
    const pre = scripts[`pre${s}`] ?? '';
    if (!FULL_TEST.test(pre) || SCOPED.test(pre)) v.push(violation('CI-1', ctx.config.runbook.packageJson, `"${s}" has no full-suite safety net. Add "pre${s}": "npm run test:full" (npm runs it before ${s}).`, `pre:${s}`));
  }
  return { violations: v };
}
