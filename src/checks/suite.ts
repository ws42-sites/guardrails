import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { listFiles, mergeBase, showAt, violation } from '../util.js';
import { KINDS, auditSuite, readSuiteBaseline, regressions, type SuiteBaseline } from '../test-suite.js';
import { LEGACY_LABELS, hasLabel } from '../labels.js';

/** SUITE-1..5: findings above the committed baseline block. SUITE-6 (diff mode): the baseline only shrinks. */
export function checkSuite(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const ts = ctx.config.testSuite;
  if (!ts.enabled) return { violations: [] };
  const audit = auditSuite(ctx.cwd, ctx.config, files);
  let baseline: SuiteBaseline | null;
  try { baseline = readSuiteBaseline(ctx.cwd, ts.baselineFile); }
  catch (e) { return { violations: [violation('CFG-1', ts.baselineFile, (e as Error).message, 'badjson')] }; }
  const v: Violation[] = regressions(audit, baseline).map((r) => violation(KINDS[r.kind].rule, r.file, r.message, r.key));
  if (!baseline && v.length) v.unshift(violation('SUITE-6', ts.baselineFile, `no test-suite baseline. Run "guardrails check-tests --update-baseline" and commit ${ts.baselineFile}.`, 'missing'));
  if (ctx.base && baseline) {
    const raw = showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), ts.baselineFile);
    if (raw && !hasLabel(ctx.labels, ctx.config.labels.rebaseline, LEGACY_LABELS.baseline)) {
      let before: SuiteBaseline;
      try { before = JSON.parse(raw) as SuiteBaseline; }
      catch { return { violations: [...v, violation('CFG-1', ts.baselineFile, `${ts.baselineFile} on the base branch is not valid JSON, so growth cannot be compared. Repair it on the base branch.`, 'badjson-base')] }; }
      // Entry by entry: byKind totals hide per-file growth and offsetting swaps, and the stored totals can be hand-edited.
      const up = (a: Record<string, number> | undefined, b: Record<string, number> | undefined, label: string) =>
        Object.entries(a ?? {}).filter(([k, n]) => n > (b?.[k] ?? 0)).map(([k, n]) => `${label} ${k} ${b?.[k] ?? 0} -> ${n}`);
      const kinds = up(baseline.byKind, before.byKind, 'kind').map((x) => x.replace('kind ', ''));
      // Kind totals first (the familiar message); per-entry growth catches what totals hide.
      const grew = kinds.length ? kinds : [
        ...up(baseline.counts, before.counts, 'count'),
        ...up(baseline.oversize, before.oversize, 'oversize'),
        ...(baseline.maxLines > before.maxLines ? [`maxLines ${before.maxLines} -> ${baseline.maxLines}`] : []),
      ];
      if (grew.length) v.push(violation('SUITE-6', ts.baselineFile, `test-suite baseline grew (${grew.join(', ')}). Fix the new findings instead, or have a code owner add the "${ctx.config.labels.rebaseline}" label, which approves letting the test-suite baseline grow.`, `grew:${grew.join(',')}`));
    }
  }
  const t = audit.totals;
  return { violations: v, metrics: [{ name: 'suite.ratio', value: t.ratio, detail: `${t.testLines} test lines / ${t.productLines} product lines in ${t.testFiles} test files` }] };
}
