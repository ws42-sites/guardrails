import { review, reviewViolations } from './review/index.js';
import { loadConfig, ConfigError } from './config.js';
import { readBaseline, key } from './baseline.js';
import { RULES, ruleInfo } from './rules.js';
import type { CheckContext, CheckOutput, Finding, JourneyRow, Metric, Mode, Report, Violation } from './types.js';
import { configFromSources } from './config-md.js';
import { git, isSafeRef, listFiles, mergeBase, showAt, violation } from './util.js';
import { DEPTH_LABEL, type Depth } from './depth.js';
import { planChanged, type ChangedPlan } from './changed.js';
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
  /** --depth: dev (changes against HEAD), merge (against the base), release (everything, ignoring base and changed). */
  depth?: Depth;
  /** --changed: leave out groups whose inputs did not change. Needs a base; release depth ignores it. */
  changed?: boolean;
  /** The environment the depth rules read (CI detection). Defaults to process.env; tests pass {} to stay independent of the machine. */
  env?: NodeJS.ProcessEnv;
}

const resolves = (cwd: string, ref: string): boolean => { if (!isSafeRef(ref)) return false; try { git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; } };

/**
 * The base a depth diffs against: HEAD for dev, the given or default base for a gated merge run. Release keeps a base
 * that was given: it adds groups and tests, and must never switch off a rule that reads the diff (TEST-7, SUITE-6, DOC-2...).
 * It only ignores the base for gating and selection.
 */
function baseFor(opts: RunOptions, baseBranch: string, env: NodeJS.ProcessEnv): { base: string | null; gate: boolean; note?: string } {
  if (opts.depth === 'release') return { base: opts.base ?? null, gate: false };
  const gate = opts.depth === 'dev' || !!opts.changed;
  // Dev compares with HEAD, which on a CI checkout is the commit under test: nothing would look changed. Run everything there.
  if (opts.depth === 'dev' && env.GITHUB_ACTIONS === 'true') return { base: opts.base ?? null, gate: false, note: 'dev depth is for a local working tree; in CI every group runs (use merge depth to gate a pull request)' };
  if (opts.depth === 'dev') return resolves(opts.cwd, 'HEAD') ? { base: 'HEAD', gate } : { base: null, gate: false, note: 'there is no commit to compare with, so every group runs' };
  if (opts.base && gate && !resolves(opts.cwd, opts.base)) throw new Error(`the base "${opts.base}" was not found, so --changed cannot tell what changed. Fetch it, or pass a base that exists (--base).`);
  if (opts.base || !gate) return { base: opts.base ?? null, gate };
  const fallback = `origin/${baseBranch}`;
  return resolves(opts.cwd, fallback) ? { base: fallback, gate } : { base: null, gate: false, note: `the base ${fallback} was not found (pass --base), so every group runs` };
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

export interface Collected { ctx: CheckContext; violations: Violation[]; metrics: Metric[]; journeys?: JourneyRow[]; plan?: ChangedPlan; ran: string[]; gateNote?: string }

export async function collect(opts: RunOptions): Promise<Collected> {
  const config = loadConfig(opts.cwd);
  const env = opts.env ?? process.env;
  const picked = baseFor(opts, config.baseBranch, env);
  const plan = picked.gate && picked.base ? await planChanged(opts.cwd, config, picked.base, env, opts.depth === 'dev') : undefined;
  const ctx: CheckContext = {
    cwd: opts.cwd,
    config,
    base: picked.base,
    labels: opts.labels ?? [],
    options: { clockShift: !!opts.clockShift, mutation: !!opts.mutation, knip: opts.knip !== false, mutate: opts.mutate, failsOnBase: !!opts.failsOnBase, specs: opts.specs },
  };
  const files = listFiles(opts.cwd);
  const ran: string[] = [];
  const left = new Set(plan?.active ? plan.skipped.map((s) => s.group) : []);
  const want = (g: string) => {
    const yes = (!opts.only || opts.only.includes(g)) && !left.has(g);
    if (yes) ran.push(g);
    return yes;
  };
  const outs = [];
  if (want('docs')) outs.push(checkDocs(ctx, files));
  if (want('runbook')) outs.push(checkRunbook(ctx, files));
  if (want('ci')) outs.push(guarded('ci', () => checkCi(ctx, files)));
  if (want('suite')) outs.push(checkSuite(ctx, files));
  if (want('setup')) outs.push(checkSetup(ctx, files));
  if (want('tests')) outs.push(checkTests(ctx, files));
  if (want('lint')) outs.push(await checkLint(ctx, plan?.active && plan.lintFiles ? plan.lintFiles : files));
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
  return { ctx, violations: [...outs.flatMap((o) => o.violations), ...checkerErrors(config, metrics)], metrics, journeys: outs.find((o) => o.journeys)?.journeys, plan, ran, gateNote: picked.note };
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
  const { ctx, violations, metrics, journeys, plan, ran, gateNote } = collected;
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
  // A group left out reported nothing, so its baseline entries would all look fixed.
  const staleBaseline = opts.only || plan?.active ? 0 : baseline.entries.filter((e) => !seen.has(key(e))).length;
  const counts = {
    block: findings.filter((f) => f.mode === 'block' && !f.known).length,
    warn: findings.filter((f) => f.mode === 'warn' && !f.known).length,
    known: findings.filter((f) => f.known).length,
  };
  if (ctx.config.feedback.enabled) (await import('./feedback.js')).appendFailures(ctx.cwd, ctx.config, { findings });
  const shaped = opts.depth === 'dev' || opts.depth === 'release' || !!opts.changed;
  const name = opts.depth ?? 'merge';
  const note = plan?.note ?? gateNote;
  const gating = opts.depth !== 'release' && (opts.depth === 'dev' || !!opts.changed);
  // A partial run cannot show findings a full run would, so it must not read as a plain pass.
  const partial = !!plan?.active && (plan.skipped.length > 0 || plan.lintFiles !== null);
  // Only groups that really ran: failbase, clock and mutation are opt-in and want() does not know that.
  const off = new Set([...(ctx.options.failsOnBase ? [] : ['failbase']), ...(ctx.options.clockShift ? [] : ['clock']), ...(ctx.options.mutation ? [] : ['mutation'])]);
  return {
    ok: counts.block === 0, base: ctx.base, findings, metrics, counts, staleBaseline, ...(journeys?.length ? { journeys } : {}),
    ...(shaped ? { depth: { depth: name, label: DEPTH_LABEL[name], gated: !!plan?.active, base: ctx.base, ...(plan?.mergeBase ? { mergeBase: plan.mergeBase } : {}), ...(note ? { note } : {}), ...(plan?.warn ? { warn: plan.warn } : {}) } } : {}),
    ...(partial ? { partial: true } : {}),
    // Lint that ran on a subset is not "skipped", but it is not complete either: name it.
    ...(plan?.active && plan.lintFiles?.length ? { narrowed: ['lint'] } : {}),
    ...(gating ? { skipped: plan?.active ? plan.skipped : [], ran: [...new Set(ran.filter((g) => !off.has(g)))] } : {}),
  };
}
