import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { diffAgainst, isProductFile, listFiles, matchesAny, readText, tierOf, violation } from '../util.js';
import { runCommand } from './run.js';

const STRYKER_DISABLE = /(?:\/\/|\/\*)\s*Stryker\s+disable\b/i;

interface StrykerMutant { status: string; mutatorName?: string; replacement?: string; location?: { start: { line: number } } }
interface StrykerFile { mutants: StrykerMutant[] }
export interface SurvivingMutant { file: string; line: number; mutator: string; replacement: string; status: string }

export function mutationTargets(ctx: CheckContext): string[] {
  const cfg = ctx.config;
  const pool = ctx.base ? Object.entries(diffAgainst(ctx.cwd, ctx.base)).filter(([, d]) => d.status !== 'deleted').map(([f]) => f) : listFiles(ctx.cwd);
  const only = ctx.options.mutate;
  return pool.filter((f) => isProductFile(cfg, f) && cfg.mutation.tiers.includes(tierOf(cfg, f)) && existsSync(join(ctx.cwd, f)) && !matchesAny(f, cfg.mutation.exclude) && (!only || matchesAny(f, only)));
}

/** Stryker's mutate entries are minimatch globs; a real file name like src/app/[id]/page.tsx must match itself, not a character class. */
const escapeGlob = (f: string): string => f.replace(/[[*?{}]/g, (c) => `[${c}]`);

/** The Stryker config guardrails generates. Mutators are pinned by the exact Stryker version plus excludedMutations. */
export function strykerConfig(ctx: CheckContext, mutate: string[], cacheDir: string): Record<string, unknown> {
  const m = ctx.config.mutation;
  const vitestConfig = ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs'].find((f) => existsSync(join(ctx.cwd, f)));
  return {
    ...(vitestConfig ? { vitest: { configFile: vitestConfig } } : {}),
    $schema: './node_modules/@stryker-mutator/core/schema/stryker-schema.json',
    testRunner: 'vitest',
    plugins: ['@stryker-mutator/vitest-runner'],
    mutate: mutate.map(escapeGlob),
    mutator: { excludedMutations: m.excludedMutations },
    reporters: ['json', 'clear-text'],
    jsonReporter: { fileName: join(cacheDir, 'mutation.json') },
    incremental: true,
    incrementalFile: join(cacheDir, 'stryker-incremental.json'),
    thresholds: { high: 90, low: m.break, break: null },
    timeoutMS: 60_000,
    concurrency: 2,
    // Not under node_modules: Vite/esbuild ignore tsconfig for files there (breaks JSX).
    tempDirName: '.stryker-tmp',
    cleanTempDir: true,
  };
}

type StrykerRun = { json: { files: Record<string, StrykerFile> } } | { error: string; code: number; crashed?: boolean } | { skipped: string; detail?: string };

/** Run Stryker on targets. GUARDRAILS_MUTATION=1 lets a project's vitest config drop slow suites. */
function runStryker(ctx: CheckContext, targets: string[]): StrykerRun {
  if (!targets.length) return { skipped: 'skipped', detail: 'no mutation-tier files changed' };
  if (!existsSync(join(ctx.cwd, 'node_modules/@stryker-mutator/core')))
    return { skipped: 'not installed', detail: 'npm i -D -E @stryker-mutator/core @stryker-mutator/vitest-runner' };
  const cacheDir = join('node_modules', '.cache', 'guardrails');
  mkdirSync(join(ctx.cwd, cacheDir), { recursive: true });
  const confPath = join(cacheDir, 'stryker.config.json');
  writeFileSync(join(ctx.cwd, confPath), JSON.stringify(strykerConfig(ctx, targets, cacheDir), null, 2));
  const report = join(ctx.cwd, cacheDir, 'mutation.json');
  // A report from an earlier run (or one committed to the repo) must never stand in for this run's result.
  rmSync(report, { force: true });
  const r = runCommand(`npx stryker run ${JSON.stringify(confPath)}`, ctx.cwd, { GUARDRAILS_MUTATION: '1' }, ctx.config.mutation.timeoutMinutes * 60_000);
  const tail = (r.stderr || r.stdout).split('\n').slice(-3).join(' ');
  if (!existsSync(report)) return { error: tail, code: r.code };
  // Stryker is run with thresholds.break null, so a non-zero exit means it crashed or timed out, whatever it left behind.
  if (r.code !== 0) return { error: tail, code: r.code, crashed: true };
  return { json: readReport(report) };
}

/** A truncated or shape-less report must say which rule and file it broke, not surface as a bare JSON error. The error classes stay SyntaxError/TypeError. */
function readReport(report: string): { files: Record<string, StrykerFile> } {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(report, 'utf8'));
  } catch (e) {
    throw new SyntaxError(`TEST-8 (mutation): the Stryker report is malformed or truncated, so no mutation score can be trusted (${(e as Error).message}).`);
  }
  const files = (json as { files?: unknown } | null)?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files))
    throw new TypeError('TEST-8 (mutation): the Stryker report has no "files" object, so no mutation score can be trusted.');
  return json as { files: Record<string, StrykerFile> };
}

/** Surviving / uncovered mutants for changed (or given) files, for guardrails_mutants. Always recomputed. */
export function survivingMutants(ctx: CheckContext): { mutants: SurvivingMutant[]; note?: string } {
  const targets = mutationTargets(ctx);
  const r = runStryker(ctx, targets);
  if ('skipped' in r) return { mutants: [], note: `${r.skipped}${r.detail ? `: ${r.detail}` : ''}` };
  if ('error' in r) return { mutants: [], note: `Stryker failed (exit ${r.code}): ${r.error}` };
  const out: SurvivingMutant[] = [];
  for (const [file, f] of Object.entries(r.json.files).filter(([file]) => targets.includes(file.replace(`${ctx.cwd}/`, ''))))
    for (const m of f.mutants)
      if (m.status === 'Survived' || m.status === 'NoCoverage')
        out.push({ file: file.replace(`${ctx.cwd}/`, ''), line: m.location?.start.line ?? 0, mutator: m.mutatorName ?? '?', replacement: m.replacement ?? '', status: m.status });
  return { mutants: out };
}

/** TEST-8: Stryker on mutation-tier files (changed ones in diff mode). */
export function checkMutation(ctx: CheckContext): CheckOutput {
  const targets = mutationTargets(ctx);
  const r = runStryker(ctx, targets);
  if ('skipped' in r) {
    // --mutation was asked for, so a missing Stryker must not look like a pass. Without the flag the metric stays informational.
    if (ctx.options.mutation && r.skipped === 'not installed')
      return { violations: [violation('TEST-8', '(mutation)', `mutation testing was requested for ${targets.length} file(s) but Stryker is not installed. ${r.detail}`, 'notinstalled')], metrics: [{ name: 'mutation', value: r.skipped, detail: r.detail }] };
    const noTierFiles = ctx.config.mutation.tiers.every((t) => !ctx.config.tiers[t as 'T1' | 'T2']?.length);
    const detail = ctx.options.mutation && !targets.length && noTierFiles
      ? `${r.detail}; mutation.tiers (${ctx.config.mutation.tiers.join(', ')}) list no files in tiers, so mutation testing enforces nothing`
      : r.detail;
    return { violations: [], metrics: [{ name: 'mutation', value: r.skipped, detail }] };
  }
  if ('error' in r) return { violations: [violation('TEST-8', '(mutation)', r.crashed ? `Stryker exited with code ${r.code}, so its report cannot be trusted: ${r.error}` : `Stryker did not produce a report (exit ${r.code}): ${r.error}`, r.crashed ? 'crashed' : 'noreport')] };
  const json = r.json;
  const v: Violation[] = [];
  let detected = 0;
  let valid = 0;
  const perFile: string[] = [];
  // The incremental JSON report can carry files from earlier runs; score only this run's targets.
  for (const [file, f] of Object.entries(json.files).filter(([file]) => targets.includes(file.replace(`${ctx.cwd}/`, '')))) {
    const k = f.mutants.filter((x) => x.status === 'Killed' || x.status === 'Timeout').length;
    const n = f.mutants.filter((x) => ['Killed', 'Timeout', 'Survived', 'NoCoverage'].includes(x.status)).length;
    detected += k;
    valid += n;
    const rel = file.replace(`${ctx.cwd}/`, '');
    // A comment that tells Stryker to skip mutants hides them from the score, so a file that uses one proves nothing. (A file Stryker reports as all Ignored with no comment stays quiet: locked MUT-01 tests pin that.)
    if (STRYKER_DISABLE.test(readText(ctx.cwd, rel)))
      v.push(violation('TEST-8', rel, 'contains a "Stryker disable" comment, which hides mutants from the score. Remove it and kill the mutants with real assertions.', 'disabled'));
    if (!n) continue;
    const score = (100 * k) / n;
    perFile.push(`${rel}: ${score.toFixed(1)}% (${k}/${n})`);
    if (score < ctx.config.mutation.break)
      v.push(violation('TEST-8', rel, `mutation score ${score.toFixed(1)}% is below ${ctx.config.mutation.break}% (${n - k} surviving/uncovered of ${n}). Add assertions that kill them.`, 'score'));
  }
  // A changed target that never reached the report was not tested at all, so it must not pass by omission.
  const scored = new Set(Object.keys(json.files).map((file) => file.replace(`${ctx.cwd}/`, '')));
  for (const t of targets)
    if (!scored.has(t)) v.push(violation('TEST-8', t, 'was not scored: Stryker did not report it. Check the file is covered by the test runner and Stryker can match its path.', 'unscored'));
  const total = valid ? Number(((100 * detected) / valid).toFixed(1)) : 0;
  return { violations: v, metrics: [{ name: 'mutation', value: total, detail: perFile.join('\n') }] };
}
