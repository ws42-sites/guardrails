import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { affectedTests, changedFiles, readInputs } from './affected.js';
import { classify } from './affected-rules.js';
import { readFlags } from './flags.js';
import { UNREAD_EXT } from './languages.js';
import { isE2eFile, isHelperFile, isProductFile, isTestFile, listFiles, matchesAny, readText } from './util.js';

export interface Skip { group: string; reason: string }

/** What `check --changed` does: which groups sit out, and which files lint covers (null = all of them). */
export interface ChangedPlan {
  /** False when gating is off and every group runs; `note` says why. */
  active: boolean;
  note?: string;
  changed: string[];
  skipped: Skip[];
  lintFiles: string[] | null;
  /** The merge base the change list was measured from (reported, so a reader can see what "changed" means). */
  mergeBase?: string;
  /** Not a reason to stop, but a reader should know: for example, the base is HEAD so only uncommitted work counts. */
  warn?: string;
}

/** Groups that only look at a known set of inputs. Everything else (arch, gaming, scope, failbase, mutation, tests) is never narrowed. */
export const GATED_GROUPS = ['docs', 'runbook', 'ci', 'suite', 'setup', 'flags', 'journeys', 'languages'] as const;
type Gated = (typeof GATED_GROUPS)[number];

const DOC_EXT = /\.(md|mdx|markdown|mdown|mkd|txt|rst|adoc|asciidoc|org|textile)$/i;
const LINT_CONFIG = /(^|\/)(\.eslintrc[^/]*|\.eslintignore|eslint\.config\.[^/]+)$/;
const SETUP_LIKE = /(^|\/)([^/]*setup[^/]*|\.mocharc[^/]*|CODEOWNERS|[^/]*\.config\.[^/]+)$/i;
const RUNBOOK_LIKE = /(runbook|deploy|rollback|smoke|secrets?|release)/i;
const UNREAD = new Set(Object.keys(UNREAD_EXT));
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

const isDocLike = (cfg: GuardrailsConfig, f: string): boolean =>
  DOC_EXT.test(f) || cfg.docs.extensions.includes(extname(f).toLowerCase()) || matchesAny(f, cfg.docs.disguise) || matchesAny(f, cfg.docs.allow)
  || matchesAny(f, cfg.docs.runtime) || cfg.docs.pointerFiles.includes(f) || f === cfg.docs.agentFile || f in cfg.docs.requiredLinks;
const isTestish = (cfg: GuardrailsConfig, f: string): boolean => isTestFile(cfg, f) || isE2eFile(cfg, f) || isHelperFile(cfg, f);

/** A doc names a changed non-doc file by path or by a base name of 4+ characters. Looser than needed on purpose: it can only cause a run. */
function docMentioning(cwd: string, cfg: GuardrailsConfig, changed: string[]): string | null {
  const things = changed.filter((c) => !isDocLike(cfg, c));
  if (!things.length) return null;
  for (const doc of listFiles(cwd).filter((f) => isDocLike(cfg, f) && existsSync(join(cwd, f)))) {
    let text: string;
    try { text = readText(cwd, doc); } catch { continue; }
    const hit = things.find((c) => text.includes(c) || (basename(c).length >= 4 && text.includes(basename(c))));
    if (hit) return `${doc} mentions ${hit}`;
  }
  return null;
}

/** Why the group must run, or null when nothing it reads changed. */
type Reason = (cwd: string, cfg: GuardrailsConfig, changed: string[]) => string | null;
const first = (changed: string[], test: (f: string) => boolean, what: string): string | null => {
  const f = changed.find(test);
  return f === undefined ? null : `${f} changed (${what})`;
};

/** A changed file whose base name appears in a vitest, jest or package.json config. Loose on purpose: it can only cause a run. */
function namedByRunnerConfig(cwd: string, changed: string[]): string | null {
  const configs = listFiles(cwd).filter((f) => f === 'package.json' || /(^|\/)(vitest|vite|jest)[^/]*$/.test(f));
  for (const c of configs) {
    let text: string;
    try { text = readText(cwd, c); } catch { continue; }
    const hit = changed.find((f) => !isDocExt(f) && f !== c && text.includes(basename(f)));
    if (hit) return `${hit} changed (named in ${c}, so it may be a test setup file)`;
  }
  return null;
}
const isDocExt = (f: string): boolean => DOC_EXT.test(f);

const INPUTS: Record<Gated, Reason> = {
  docs: (cwd, cfg, ch) => first(ch, (f) => isDocLike(cfg, f), 'a doc') ?? docMentioning(cwd, cfg, ch),
  runbook: (_cwd, cfg, ch) => first(ch, (f) => isDocLike(cfg, f) || matchesAny(f, cfg.runbook.workflows) || f === cfg.runbook.file || f === cfg.runbook.packageJson || /(^|\/)scripts\//.test(f) || RUNBOOK_LIKE.test(f), 'a doc, script or workflow the runbook covers'),
  ci: (_cwd, cfg, ch) => first(ch, (f) => matchesAny(f, cfg.ci.workflows) || f === cfg.runbook.packageJson || f === 'package.json', 'a workflow or the scripts'),
  suite: (_cwd, cfg, ch) => first(ch, (f) => isTestish(cfg, f) || CODE.test(f) || classify(cfg, f) === 'source' || classify(cfg, f) === 'data' || f === cfg.testSuite.baselineFile || matchesAny(f, cfg.testSuite.exclude), 'a test or product file'),
  // TEST-9 follows setupFiles to any file, whatever its name, so a changed file named in a runner config counts too.
  setup: (cwd, cfg, ch) => first(ch, (f) => isTestish(cfg, f) || SETUP_LIKE.test(f) || f === 'package.json', 'a test, setup or runner file') ?? namedByRunnerConfig(cwd, ch),
  flags: (cwd, cfg, ch) => {
    const hit = first(ch, (f) => f === cfg.flagsFile, 'the flags file');
    if (hit) return hit;
    // An open flag blocks a merge, so a flag raised earlier must keep blocking even when the file is untouched.
    try { return readFlags(cwd, cfg.flagsFile).flags.length ? `${cfg.flagsFile} holds open flags` : null; } catch { return `${cfg.flagsFile} could not be read`; }
  },
  journeys: (_cwd, cfg, ch) => {
    const routes = Object.values(cfg.journeys.items).flatMap((j) => [...j.routes, ...j.specs.flatMap((s) => cfg.specs.items[s]?.paths ?? [])]);
    return first(ch, (f) => isTestish(cfg, f) || isProductFile(cfg, f) || matchesAny(f, [...cfg.journeys.routeGlobs, ...routes]) || f === cfg.journeys.resultsFile || f === cfg.journeys.dataFile || f.startsWith('e2e/cuj/') || f.startsWith('.guardrails/'), 'a test, route, product file or the journey data the generated specs are built from');
  },
  languages: (_cwd, cfg, ch) => first(ch, (f) => UNREAD.has(extname(f).slice(1).toLowerCase()) || (CODE.test(f) && (isProductFile(cfg, f) || isTestFile(cfg, f))), 'code the language check counts'),
};

const off = (note: string, changed: string[] = []): ChangedPlan => ({ active: false, note, changed, skipped: [], lintFiles: null });

/**
 * Work out what `check --changed` may leave out. Fail-safe: no trusted merge base, an unreadable diff, or any global
 * file (the M1 core list plus ci.globalFiles) turns gating off, and every group runs. arch (with ARCH-8, ARCH-9 and
 * knip), gaming, scope, failbase, mutation and the spec matrix are never narrowed.
 */
export async function planChanged(cwd: string, cfg: GuardrailsConfig, base: string, env: NodeJS.ProcessEnv = {}, dev = false): Promise<ChangedPlan> {
  const inputs = readInputs(cwd, cfg, base);
  if (!inputs.mergeBase) return off(`no merge base with ${base} (missing ref or shallow clone), so every group runs`);
  // A base at or ahead of HEAD hides every committed change. On a pull request that is a way to dodge the gate, so refuse it there.
  const hidesCommits = !dev && inputs.mergeBase === inputs.head;
  if (hidesCommits && /^pull_request(_target)?$/.test(env.GITHUB_EVENT_NAME ?? '')) return off(`the base ${base} is HEAD or ahead of it, so committed changes would not show; every group runs`);
  let changed: string[];
  try { changed = changedFiles(cwd, inputs.mergeBase); } catch (e) { return off(`the change list could not be read (${e instanceof Error ? e.message : String(e)}), so every group runs`); }
  const global = changed.find((f) => classify(cfg, f) === 'global');
  if (global) return off(`${global} changed and can affect everything, so every group runs`, changed);

  const skipped: Skip[] = [];
  for (const g of GATED_GROUPS) if (!INPUTS[g](cwd, cfg, changed)) skipped.push({ group: g, reason: GATED_WHY[g] });

  // Lint reads each file alone, so the changed files plus the selected tests are enough; a lint config change lints all.
  let lintFiles: string[] | null = null;
  const lintConfig = changed.find((f) => LINT_CONFIG.test(f) || f.startsWith('src/eslint/') || f === 'src/checks/lint.ts');
  if (!lintConfig) {
    const lintable = changed.filter((f) => (isTestFile(cfg, f) || isProductFile(cfg, f)) && existsSync(join(cwd, f)));
    const code = changed.some((f) => ['source', 'test', 'data', 'unknown'].includes(classify(cfg, f)));
    const picked = code ? await affectedTests(cwd, cfg, base) : null;
    if (!picked?.all) {
      lintFiles = [...new Set([...lintable, ...(picked?.tests ?? []).filter((t) => existsSync(join(cwd, t)))])];
      if (!lintFiles.length) skipped.push({ group: 'lint', reason: 'no test or product file changed and no test was selected' });
    }
  }
  return { active: true, changed, skipped, lintFiles, mergeBase: inputs.mergeBase, ...(hidesCommits ? { warn: `the base ${base} is HEAD or ahead of it, so only uncommitted changes count` } : {}) };
}

const GATED_WHY: Record<Gated, string> = {
  docs: 'no doc, agent file or file a doc mentions changed',
  runbook: 'no runbook, script, deploy doc or workflow changed',
  ci: 'no workflow or package script changed',
  suite: 'no test or product file changed',
  setup: 'no test, setup, runner config or CODEOWNERS file changed',
  flags: 'the flags file is unchanged and holds no open flag',
  journeys: 'no test, route, product file or journey data changed',
  languages: 'no code in a language the rules cannot read, and no file the rules count, changed',
};
