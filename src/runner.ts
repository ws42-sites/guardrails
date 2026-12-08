import { review, reviewViolations } from './review/index.js';
import { loadConfig, ConfigError } from './config.js';
import { readBaseline, key } from './baseline.js';
import { RULES, ruleInfo } from './rules.js';
import type { CheckContext, CheckOutput, Finding, JourneyRow, Metric, Mode, Report, Violation } from './types.js';
import { configFromSources } from './config-md.js';
import { listFiles, mergeBase, showAt, violation } from './util.js';
import { checkDocs } from './checks/docs.js';
import { checkSetup } from './checks/setup.js';
import { checkTests } from './checks/tests.js';
import { checkLint } from './checks/lint.js';
import { checkArch } from './checks/arch.js';
import { checkAssets } from './checks/assets.js';
import { checkClock } from './checks/clock.js';
import { checkMutation } from './checks/mutation.js';
import { checkGaming } from './checks/gaming.js';
import { checkDuplication } from './checks/dup.js';
import { checkScope } from './checks/scope.js';
import { checkFailsOnBase } from './checks/failbase.js';
import { checkFlags } from './flags.js';
import { checkJourneys } from './checks/journeys.js';
import { checkRunbook } from './checks/runbook.js';
import { checkCi } from './checks/ci.js';
import { checkSuite } from './checks/suite.js';
import { checkLanguages, checkerErrors } from './checks/unchecked.js';

export interface RunOptions {
  cwd: string;
  review?: boolean;
  base?: string | null;
  labels?: string[];
  clockShift?: boolean;
  mutation?: boolean;
  knip?: boolean;
  only?: string[];
  /** Restrict TEST-8 to files matching these globs. */
  mutate?: string[];
  /** Run TEST-11: new/changed tests must fail on the base branch. */
  failsOnBase?: boolean;
  /** Spec IDs this task implements (SCOPE-1). Default: IDs in the changed tests. */
  specs?: string[];
}

/** Rules a baseline may contain. Diff-only rules and runtime rules are never baselined. */
export const BASELINEABLE = new Set(RULES.filter((r) => !r.diffOnly && !['TEST-6', 'TEST-8', 'TEST-9', 'CFG-1', 'CFG-2', 'CHECK-1', 'FLAG-1', 'HOLD-1', 'SEC-1', 'JRN-5', 'SUITE-1', 'SUITE-2', 'SUITE-3', 'SUITE-4', 'SUITE-5', 'SUITE-6'].includes(r.id)).map((r) => r.id));

/** Rules `guardrails baseline` records: baselineable and not switched off in this config. */
export function baselineRules(overrides: Record<string, Mode>): Set<string> {
  return new Set([...BASELINEABLE].filter((id) => effectiveMode(id, overrides) !== 'off'));
}

const RANK: Record<Mode, number> = { off: 0, warn: 1, block: 2 };

export function effectiveMode(rule: string, overrides: Record<string, Mode>, cap?: Mode): Mode {
  const m = overrides[rule] ?? ruleInfo(rule)?.mode ?? 'block';
  return cap && RANK[cap] < RANK[m] ? cap : m;
}

/** Rules whose whole job is to catch a PR loosening the checks, so the PR's own config cannot soften them. */
const WEAKENING_GUARDS = ['TEST-7', 'TEST-10', 'BASE-1', 'CFG-1', 'CFG-2', 'FLAG-1', 'JRN-3'];

/**
 * In diff mode, the mode each guard had on the base branch wherever it was stricter than head's.
 * Without this, one `rules: { "TEST-7": "off" }` edit switches off the check that would report that edit.
 * A code owner's config-approved label lifts the floor.
 */
export function guardFloor(ctx: CheckContext): Record<string, Mode> {
  if (!ctx.base) return {};
  const md = showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), 'guardrails.md');
  const json = showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), 'guardrails.config.json');
  if (md === null && json === null) return {};
  try {
    const before = configFromSources(md, json);
    // Base config's label name only: a PR must not rename the label to one already on it.
    if (ctx.labels.includes(before.labels.configApproved)) return {};
    const floor: Record<string, Mode> = {};
    for (const rule of WEAKENING_GUARDS) {
      const was = effectiveMode(rule, before.rules);
      if (RANK[was] > RANK[effectiveMode(rule, ctx.config.rules)]) floor[rule] = was;
    }
    return floor;
  } catch {
    return {};
  }
}

/** A malformed Stryker or vitest report throws from its checker; the run still reports it as a CHECK-1 finding naming the check. */
function guarded(name: string, fn: () => CheckOutput): CheckOutput {
  try { return fn(); } catch (e) {
    if (!(e instanceof SyntaxError || e instanceof TypeError)) throw e;
    return { violations: [violation('CHECK-1', `(${name})`, `the ${name} check crashed and checked nothing: ${e.message}`, `crash:${name}`)] };
  }
}

export async function collect(opts: RunOptions): Promise<{ ctx: CheckContext; violations: Violation[]; metrics: Metric[]; journeys?: JourneyRow[] }> {
  const config = loadConfig(opts.cwd);
  const ctx: CheckContext = {
    cwd: opts.cwd,
    config,
    base: opts.base ?? null,
    labels: opts.labels ?? [],
    options: { clockShift: !!opts.clockShift, mutation: !!opts.mutation, knip: opts.knip !== false, mutate: opts.mutate, failsOnBase: !!opts.failsOnBase, specs: opts.specs },
  };
  const files = listFiles(opts.cwd);
  const want = (g: string) => !opts.only || opts.only.includes(g);
  const outs = [];
  if (want('docs')) outs.push(checkDocs(ctx, files));
  if (want('runbook')) outs.push(checkRunbook(ctx, files));
  if (want('ci')) outs.push(guarded('ci', () => checkCi(ctx, files)));
  if (want('suite')) outs.push(checkSuite(ctx, files));
  if (want('setup')) outs.push(checkSetup(ctx, files));
  if (want('tests')) outs.push(checkTests(ctx, files));
  if (want('lint')) outs.push(await checkLint(ctx, files));
  if (want('arch')) outs.push(await checkArch(ctx, files), checkDuplication(ctx, files), checkAssets(ctx, files));
  if (want('gaming')) outs.push(checkGaming(ctx, files));
  if (want('flags')) outs.push(checkFlags(ctx));
  if (want('scope')) outs.push(checkScope(ctx));
  if (want('journeys')) outs.push(checkJourneys(ctx, files));
  if (want('failbase') && ctx.options.failsOnBase) outs.push(checkFailsOnBase(ctx));
  if (want('clock') && ctx.options.clockShift) outs.push(guarded('clock', () => checkClock(ctx)));
  if (want('mutation') && ctx.options.mutation) outs.push(guarded('mutation', () => checkMutation(ctx)));
  if (want('languages')) outs.push(checkLanguages(ctx, files));
  const metrics = outs.flatMap((o) => o.metrics ?? []);
  return { ctx, violations: [...outs.flatMap((o) => o.violations), ...checkerErrors(config, metrics)], metrics, journeys: outs.find((o) => o.journeys)?.journeys };
}

export async function run(opts: RunOptions): Promise<Report> {
  let collected;
  try {
    collected = await collect(opts);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    const f: Finding = { ...violation('CFG-1', 'guardrails.config.json', e.message, 'cfg'), mode: 'block', known: false };
    return { ok: false, base: opts.base ?? null, findings: [f], metrics: [], counts: { block: 1, warn: 0, known: 0 }, staleBaseline: 0 };
  }
  const { ctx, violations, metrics, journeys } = collected;
  if (ctx.config.review.enabled && opts.review && (!opts.only || opts.only.includes('review'))) {
    violations.push(...reviewViolations(await review(ctx.cwd, ctx.config, { base: ctx.base, testOutput: violations })));
  }
  const baseline = readBaseline(ctx.cwd, ctx.config.baselineFile);
  const known = new Set(baseline.entries.map(key));
  const modes = { ...ctx.config.rules, ...guardFloor(ctx) };
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const v of violations) {
    const mode = effectiveMode(v.rule, modes, v.maxMode);
    if (mode === 'off') continue;
    const k = key(v);
    seen.add(k);
    findings.push({ ...v, mode, known: BASELINEABLE.has(v.rule) && known.has(k) });
  }
  const staleBaseline = opts.only ? 0 : baseline.entries.filter((e) => !seen.has(key(e))).length;
  const counts = {
    block: findings.filter((f) => f.mode === 'block' && !f.known).length,
    warn: findings.filter((f) => f.mode === 'warn' && !f.known).length,
    known: findings.filter((f) => f.known).length,
  };
  if (ctx.config.feedback.enabled) (await import('./feedback.js')).appendFailures(ctx.cwd, ctx.config, { findings });
  return { ok: counts.block === 0, base: ctx.base, findings, metrics, counts, staleBaseline, ...(journeys?.length ? { journeys } : {}) };
}
