import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { addCommand, detect, detectPackageManager, guardrailsDeclared, guardrailsInstalled, installCommand, type Detection } from './detect.js';
import { baselineRules, collect, run } from './runner.js';
import { loadConfig } from './config.js';
import { ratchet, readBaseline, writeBaseline } from './baseline.js';
import { unreadableAgentFiles } from './init-json.js';
import { BRIDGED, bridgedLanguage, ropelineBinary } from './ropeline.js';
import { listFiles } from './util.js';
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

/** What to run when the guardrails package is not usable from this repo, or null when it is. Hooks, MCP and CI all call the installed copy, so without it nothing is enforced. */
export function installRemedy(cwd: string): string | null {
  if (guardrailsInstalled(cwd)) return null;
  // PnP has no node_modules for the hook and CI commands to call, so a plain install would not fix it.
  if (existsSync(join(cwd, '.pnp.cjs'))) return `Set "nodeLinker: node-modules" in .yarnrc.yml, then run "yarn install": Yarn Plug'n'Play has no node_modules, so the agent hooks and CI cannot run guardrails.`;
  const pm = detectPackageManager(cwd).name;
  const run = guardrailsDeclared(cwd) ? installCommand(pm) : addCommand(pm);
  return `Run "${run}": guardrails is not installed in this repo, so the agent hooks and CI cannot run it.`;
}

const metric = (r: Report, name: string) => r.metrics.find((m) => m.name === name);

/** One line per language whose tests exist in the repo but are never read, because the optional ropeline reader is not installed. */
export function unreadTestLines(cwd: string): string[] {
  if (ropelineBinary() !== null) return [];
  const counts = new Map<string, number>();
  for (const f of listFiles(cwd)) {
    const lang = bridgedLanguage(f);
    if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
  }
  return [...counts].map(([lang, n]) => `- ${n} ${BRIDGED[lang as keyof typeof BRIDGED]} ${lang === 'rust' ? 'file' : 'test file'}${n === 1 ? '' : 's'} not read: the test count above leaves them out until ropeline is installed.`);
}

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
export function summarize(report: Report, detection: Detection | undefined, opts: { groups: string[]; remedies?: string[]; install?: string | null; cwd?: string }): Summary {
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
  if (opts.cwd) gaps.push(...unreadTestLines(opts.cwd));
  // Hooks missing from a settings file init could not parse are a real gap, not "nothing to add".
  const unreadable = opts.cwd ? unreadableAgentFiles(opts.cwd) : [];
  gaps.push(...unreadable.map((f) => `- ${f} is not valid JSON, so the guardrails hooks were NOT added to it.`));
  if (detection?.evidence.sourceRoots?.startsWith('no source folder found')) gaps.push('- No source folder was found, so the code tiers match no files: set sourceRoots in guardrails.config.json.');
  const runner = detection?.jsRunner;
  if (runner === 'mocha' || runner === 'node') gaps.push(`- The rule that every test must assert (TEST-9) does not apply to ${RUNNER_NAME[runner]}.`);
  lines.push('', 'What is NOT protected', ...(gaps.length ? gaps : ['- Nothing known.']));

  const blocking = live.filter((f) => f.mode === 'block');
  const unreadableFixes = unreadable.map((f) => `Fix the JSON in ${f} (no comments or trailing commas), then run guardrails init again to add its hooks.`);
  const fixes = [...(opts.install ? [opts.install] : []), ...unreadableFixes, ...new Set(blocking.map((f) => remedyFor(f, remedies, detection?.owner ? null : detection?.ownerSuggestion ?? null)))];
  const warnings = live.filter((f) => f.mode === 'warn' && f.rule !== 'CHECK-1').length;
  if (warnings) lines.push('', `${warnings} other warning${warnings === 1 ? '' : 's'}: run "guardrails check" to see them.`);
  // "Ready" is only true when the hooks and CI have something to run.
  const ready = report.ok && !opts.install && !unreadable.length;
  const preReqs = [...(opts.install ? [opts.install] : []), ...unreadableFixes];
  lines.push('', ready ? 'Ready: commit these files.' : report.ok ? `Not ready: ${preReqs.join(' ')} Then commit these files.` : `To finish: ${fixes.join(' ')}`);
  return { ok: ready, lines, remedies: fixes };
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
  return { ...summarize(report, detection, { groups: groupsRan(opts.cwd), install: installRemedy(opts.cwd), cwd: opts.cwd }), report, baselined: false, notes: [], detection };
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
  const summary = summarize(report, opts.detection, { groups: groupsRan(opts.cwd), remedies: opts.remedies, install: installRemedy(opts.cwd), cwd: opts.cwd });
  return { ...summary, report, baselined, notes };
}
