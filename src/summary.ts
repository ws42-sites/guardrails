import { detect, type Detection } from './detect.js';
import { baselineRules, collect, run } from './runner.js';
import { loadConfig } from './config.js';
import { ratchet, readBaseline, writeBaseline } from './baseline.js';
import { ruleInfo } from './rules.js';
import type { Finding, Report } from './types.js';

export interface Summary {
  ok: boolean;
  lines: string[];
  /** One plain sentence per thing still blocking, in the order a person should do them. */
  remedies: string[];
}

const RUNNER_NAME: Record<string, string> = { vitest: 'Vitest', jest: 'Jest', mocha: 'Mocha', node: 'node:test' };

/** What detection found and why, one line per decided field, so nobody has to wonder where a setting came from. */
export function describeDetection(d: Detection): string[] {
  const why = (k: string) => (d.evidence[k] ? ` (${d.evidence[k]})` : '');
  return [
    `Languages: ${d.stacks.length ? d.stacks.join(', ') : 'none recognised'}${why('stacks')}`,
    `Test runner: ${d.jsRunner ? RUNNER_NAME[d.jsRunner] : 'none found'}${why('jsRunner')}`,
    `Source folders: ${d.sourceRoots.join(', ')}${why('sourceRoots')}`,
    `Base branch: ${d.baseBranch}${why('baseBranch')}`,
    d.owner || !d.ownerSuggestion
      ? `Owner: ${d.owner ?? 'unknown (will use @OWNER until you set one)'}${why('owner')}`
      : `Owner not set; suggested ${d.ownerSuggestion} (from git remote). Run guardrails init --owner ${d.ownerSuggestion} to confirm.`,
  ];
}

const metric = (r: Report, name: string) => r.metrics.find((m) => m.name === name);

/** A crashed checker names a command line and temp paths in its message; say what it means for a person instead. */
function gapText(f: Finding): string {
  if (f.file === '(knip)') return 'Unused-file check (ARCH-3) could not run; re-run with --no-knip to skip it.';
  const crashed = /^\((.+)\)$/.exec(f.file)?.[1];
  return crashed && f.message.includes('crashed') ? `The ${crashed} check could not run, so part of the project was not checked.` : f.message;
}

/** The plain fix for one blocking finding: a stated remedy wins, then the rule's own one-line fix. */
function remedyFor(f: Finding, remedies: string[], suggestion: string | null): string {
  if (f.rule === 'TEST-9' && remedies.length) return remedies[0];
  if (f.rule === 'CFG-2' && f.message.includes('@OWNER placeholder')) return `Put your GitHub handle in .github/CODEOWNERS (or run guardrails init --owner ${suggestion ?? '@you'}).`;
  return ruleInfo(f.rule)?.fix ?? f.message;
}

/**
 * Plain-language outcome of a run: what is protected, what is not, and what to do next. `remedies` are
 * edits init could not make safely (TEST-9 wiring in a config it would not guess at).
 */
export function summarize(report: Report, detection: Detection | undefined, opts: { groups: string[]; remedies?: string[] }): Summary {
  const remedies = opts.remedies ?? [];
  const live = report.findings.filter((f) => !f.known);
  const tests = Number(metric(report, 'tests')?.value ?? 0);
  const viaRopeline = metric(report, 'tests.ropeline');
  const specs = metric(report, 'specs');
  const lines: string[] = ['What is protected'];
  lines.push(`- ${tests} test${tests === 1 ? '' : 's'} found${viaRopeline ? `, ${viaRopeline.value} of them read through ropeline (${viaRopeline.detail})` : ''}.`);
  lines.push(`- ${specs ? `${specs.value} spec${specs.value === 1 ? '' : 's'} defined (${specs.detail})` : 'no specs defined yet: add them to guardrails.config.json'}.`);
  lines.push(`- Checks that ran: ${opts.groups.join(', ')}.`);

  const gaps = live.filter((f) => f.rule === 'CHECK-1').map((f) => `- ${gapText(f)}`);
  const runner = detection?.jsRunner;
  if (runner === 'mocha' || runner === 'node') gaps.push(`- The rule that every test must assert (TEST-9) does not apply to ${RUNNER_NAME[runner]}.`);
  lines.push('', 'What is NOT protected', ...(gaps.length ? gaps : ['- Nothing known.']));

  const blocking = live.filter((f) => f.mode === 'block');
  const fixes = [...new Set(blocking.map((f) => remedyFor(f, remedies, detection?.owner ? null : detection?.ownerSuggestion ?? null)))];
  const warnings = live.filter((f) => f.mode === 'warn' && f.rule !== 'CHECK-1').length;
  if (warnings) lines.push('', `${warnings} other warning${warnings === 1 ? '' : 's'}: run "guardrails check" to see them.`);
  lines.push('', report.ok ? 'Ready: commit these files.' : `To finish: ${fixes.join(' ')}`);
  return { ok: report.ok, lines, remedies: fixes };
}

const groupsRan = (cwd: string): string[] => {
  const groups = ['docs', 'architecture', 'tests'];
  try {
    const c = loadConfig(cwd);
    if (c.ci.enabled) groups.push('CI');
    if (c.runbook.enabled) groups.push('runbook');
    if (c.testSuite.enabled) groups.push('test-suite audit');
  } catch { /* a broken config is reported by the run itself */ }
  return groups;
};

export interface FinishOptions {
  cwd: string;
  detection?: Detection;
  remedies?: string[];
  /** Run knip for ARCH-3. Slow; tests turn it off. */
  knip?: boolean;
  /** Record today's findings as the baseline first. Skipped on its own for agents. */
  baseline?: boolean;
}

export interface Finished extends Summary { report: Report; baselined: boolean; notes: string[] }

/** guardrails doctor: the same summary on any repo, with nothing written. */
export async function doctor(opts: { cwd: string; knip?: boolean }): Promise<Finished & { detection: Detection }> {
  const detection = detect(opts.cwd);
  const report = await run({ cwd: opts.cwd, base: null, knip: opts.knip !== false });
  return { ...summarize(report, detection, { groups: groupsRan(opts.cwd) }), report, baselined: false, notes: [], detection };
}

/** After init writes: record the baseline (never as an agent), run every check and explain the outcome. */
export async function finishInit(opts: FinishOptions): Promise<Finished> {
  const notes: string[] = [];
  let baselined = false;
  const knip = opts.knip !== false;
  if (opts.baseline !== false) {
    if (process.env.GUARDRAILS_AGENT) notes.push('Baseline skipped: an agent must never create it. A person should run "guardrails baseline" and commit the result.');
    else {
      try {
        const config = loadConfig(opts.cwd);
        const { violations } = await collect({ cwd: opts.cwd, base: null, knip, clockShift: false, mutation: false });
        const old = readBaseline(opts.cwd, config.baselineFile);
        const first = old.entries.length === 0;
        writeBaseline(opts.cwd, config.baselineFile, ratchet(old, violations, first, baselineRules(config.rules)).baseline);
        baselined = true;
      } catch (e) {
        notes.push(`Baseline not written: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  const report = await run({ cwd: opts.cwd, base: null, knip });
  const summary = summarize(report, opts.detection, { groups: groupsRan(opts.cwd), remedies: opts.remedies });
  return { ...summary, report, baselined, notes };
}
