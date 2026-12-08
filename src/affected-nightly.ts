import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { countRecentMisses, readLearnedEdges, readMisses, type LearnedEdge, type LearnedEdges } from './misses.js';
import { ownerDir } from './affected-rules.js';
import { configFromSources } from './config-md.js';
import { CONFIG_FILE, CONFIG_MD } from './config.js';
import { isOutside, MAX_INPUT_BYTES, readNightly } from './nightly.js';
import { ROOT_PACKAGE } from './misses.js';
import { showAt } from './util.js';

const DAY = 86_400_000;
/** The nightly must have run on a commit this close to the base, and must have run most of the suite. */
const MAX_COMMITS_BEHIND = 200;
const MIN_COVERAGE = 0.9;
/** CI machines disagree about the time a little; a nightly dated further ahead than this is not believed. */
const SKEW_MS = 3_600_000;

/** What a merge-depth selection used, so the proof can say it and --verify can recompute it. */
export interface MergeInfo {
  now: string;
  nightly: { sha: string; recordedAt: string } | null;
  learned: LearnedEdge[];
  missesLast30Days: number | null;
}
export interface MergeOptions { nightly?: string; now: Date }

export type MergeContext =
  | { ok: false; code: 'NIGHTLY_STALE' | 'MISS_RATCHET'; reason: string }
  | { ok: true; failing: string[]; learned: LearnedEdges };

const isAncestor = (cwd: string, commit: string, of: string): boolean => {
  try { execFileSync('git', ['merge-base', '--is-ancestor', commit, of], { cwd, stdio: 'ignore' }); return true; } catch { return false; }
};

/**
 * The nightly's text, or why it cannot be trusted. A file inside the checkout is always refused: a merged pull request
 * could have committed it, and the next one would trust it. Only a file outside the checkout (a CI artifact folder) is read.
 */
function loadNightly(cwd: string, given: string | undefined): { raw: string } | { why: string } {
  if (!given) return { why: 'no nightly status was given' };
  let abs: string;
  let root: string;
  try { abs = realpathSync(resolve(cwd, given)); root = realpathSync(cwd); } catch { return { why: `the nightly status ${given} could not be read` }; }
  if (!isOutside(relative(root, abs).replace(/\\/g, '/'))) return { why: `the nightly status ${given} is inside the repository, where a pull request could have written it; keep it outside the checkout (a CI artifact folder)` };
  try {
    const st = lstatSync(abs);
    if (!st.isFile() || st.size > MAX_INPUT_BYTES) return { why: `the nightly status ${given} is not a normal file or is too large` };
    return { raw: readFileSync(abs, 'utf8') };
  } catch { return { why: `the nightly status ${given} could not be read` }; }
}

/** Days with one decimal at most: "3 days", "2.5 days". */
const days = (ms: number): string => `${Math.round((ms / DAY) * 10) / 10} days`;

/** The settings the safety net trusts: the base commit's, never the pull request's own. Null when the base has no readable config. */
function baseSettings(cwd: string, mergeBase: string): GuardrailsConfig['ci'] | null {
  const md = showAt(cwd, mergeBase, CONFIG_MD);
  const json = showAt(cwd, mergeBase, CONFIG_FILE);
  if (md === null && json === null) return null;
  try { return configFromSources(md, json).ci; } catch { return null; }
}

const commitsBehind = (cwd: string, sha: string, base: string): number => {
  try { return Number(execFileSync('git', ['rev-list', '--count', `${sha}..${base}`], { cwd, encoding: 'utf8' }).trim()); } catch { return Number.POSITIVE_INFINITY; }
};

/**
 * The merge-depth safety net. Any doubt about the last nightly (missing, unreadable, partial, too old, not in the base
 * history, forgeable) means NIGHTLY_STALE and the caller runs everything. `ci.nightly.maxAgeDays: 0` turns that rule off:
 * the nightly is then only used to add its failing tests. The settings, learned-edges and misses files are read at the merge
 * base, so a pull request cannot delete its own ratchet.
 */
export function mergeContext(cwd: string, cfg: GuardrailsConfig, opts: MergeOptions, mergeBase: string, changed: string[], suite: string[], info: MergeInfo): MergeContext {
  // Settings come from the base commit. A pull request that loosens them (age limit off or longer, ratchet files moved) runs everything.
  const base = baseSettings(cwd, mergeBase);
  if (!base) return { ok: false, code: 'MISS_RATCHET', reason: 'the base commit has no readable Guardrails config, so the nightly and miss settings cannot be trusted' };
  const was = base.nightly.maxAgeDays;
  const wants = cfg.ci.nightly.maxAgeDays;
  if ((was > 0 && (wants === 0 || wants > was)) || cfg.ci.misses.file !== base.misses.file || cfg.ci.misses.learnedEdges !== base.misses.learnedEdges)
    return { ok: false, code: 'MISS_RATCHET', reason: 'this change loosens ci.nightly or ci.misses compared with the base commit' };
  const maxAge = was > 0 && wants > 0 ? Math.min(was, wants) : Math.max(was, wants);
  const enforce = maxAge > 0;
  let failing: string[] = [];
  const loaded = loadNightly(cwd, opts.nightly);
  const bad = (why: string): MergeContext | null => (enforce ? { ok: false, code: 'NIGHTLY_STALE', reason: why } : null);
  const verdict = ((): MergeContext | null => {
    if ('why' in loaded) return bad(loaded.why);
    const n = readNightly(loaded.raw);
    if (!n) return bad('the nightly status is not a valid guardrails.nightly/1 file');
    if (!isAncestor(cwd, n.sha, mergeBase)) return bad('the nightly ran on a commit that is not in the base history of this branch');
    if (enforce) {
      if (n.partial) return bad('the last nightly was partial (a size cap was hit)');
      if (!n.green && !n.failing.length) return bad('the last nightly did not pass and names no failing test');
      const age = opts.now.getTime() - Date.parse(n.recordedAt);
      if (age < -SKEW_MS) return bad('the last nightly is dated in the future');
      if (age > maxAge * DAY) return bad(`the last ${n.green ? 'green ' : ''}nightly is ${days(age)} old (the limit is ${maxAge})`);
      // A re-run of an old commit stamped today, or a nightly that ran one shard, must not vouch for the suite.
      const behind = commitsBehind(cwd, n.sha, mergeBase);
      if (behind > MAX_COMMITS_BEHIND) return bad(`the last nightly ran ${Number.isFinite(behind) ? behind : 'too many'} commits before the base (the limit is ${MAX_COMMITS_BEHIND})`);
      const ran = suite.filter((t) => n.files[t] !== undefined || changed.includes(t)).length;
      if (suite.length && ran / suite.length < MIN_COVERAGE) return bad(`the last nightly ran ${ran} of ${suite.length} test files, which is not enough to vouch for the suite`);
    }
    info.nightly = { sha: n.sha, recordedAt: n.recordedAt };
    failing = n.failing;
    return null;
  })();
  if (verdict) return verdict;

  const learned = readLearnedEdges(showAt(cwd, mergeBase, base.misses.learnedEdges));
  const ledger = readMisses(showAt(cwd, mergeBase, base.misses.file));
  if (!learned) return { ok: false, code: 'MISS_RATCHET', reason: `${base.misses.learnedEdges} in the base commit is not a valid learned-edges file` };
  if (!ledger) return { ok: false, code: 'MISS_RATCHET', reason: `${base.misses.file} in the base commit is not a valid misses file` };
  info.missesLast30Days = countRecentMisses(ledger, opts.now);

  // A package that missed twice runs in full until its window closes.
  for (const w of learned.runAll) {
    if (!(Date.parse(w.runAllUntil) > opts.now.getTime()) || !w.package) continue;
    const hit = changed.find((f) => (w.package === ROOT_PACKAGE ? ownerDir(cwd, f) === '' : f === w.package || f.startsWith(`${w.package}/`)));
    if (hit) return { ok: false, code: 'MISS_RATCHET', reason: `${hit} is in ${w.package}, which missed tests recently and runs in full until ${w.runAllUntil.slice(0, 10)}` };
  }
  return { ok: true, failing, learned };
}
