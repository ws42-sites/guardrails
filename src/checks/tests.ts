import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { configFromSources } from '../config-md.js';
import type { CheckContext, CheckOutput, Metric, Tier, Violation } from '../types.js';
import { inventory, matcherRank, type TestCase } from '../inventory.js';
import {
  diffAgainst, filesAt, isHelperFile, isProductFile, isTestFile, lineCount, listFiles, matchesAny,
  isSafeRef, mergeBase, readText, showAt, tierOf, violation,
} from '../util.js';
import { ruleInfo } from '../rules.js';
import { TAG_HINT, bridgedLanguage, readBridged, readBridgedAt, type Bridged } from '../ropeline.js';
import { LEGACY_LABELS, hasLabel } from '../labels.js';
import { testRunnerChanges } from './runner-config.js';
import { scriptChainChanges } from './runner-scripts.js';
import { ratchetChanges } from '../misses.js';

const dedupeChanges = (cs: { file: string; what: string }[]): { file: string; what: string }[] =>
  cs.filter((c, i) => cs.findIndex((o) => o.file === c.file && o.what === c.what) === i);

export interface SpecRow {
  id: string;
  tier: Tier;
  behaviour: string;
  tests: { file: string; title: string; line: number }[];
}

export interface TestIndex {
  byFile: Record<string, TestCase[]>;
  parseErrors: Record<string, string>;
  /** Rust, Python and Go test files read through ropeline, with their language. */
  bridged?: Record<string, Bridged>;
  /** Bridged files whose counts may be short, with why. */
  partial?: Record<string, string>;
  /** Bridged candidates ropeline never read; their base versions are not compared. */
  bridgeUnread?: string[];
  /** Why ropeline could not read the tests (reported by CHECK-1). */
  bridgeError?: string;
}

/**
 * Parsing is the dear part of a check, and tests, lint and journeys each index the same files. The cache is keyed by
 * a hash of the source, so an edited file always re-parses and a stale entry is impossible.
 */
const parsed = new Map<string, ReturnType<typeof inventory>>();
function parseOnce(text: string, idPattern: string, file: string): ReturnType<typeof inventory> {
  const key = `${file}\0${idPattern}\0${createHash('sha1').update(text).digest('hex')}`;
  let inv = parsed.get(key);
  if (!inv) {
    if (parsed.size >= 5000) parsed.clear();
    inv = inventory(text, idPattern, file);
    parsed.set(key, inv);
  }
  return inv;
}

/**
 * Every file's text at `ref` from one `git cat-file --batch`, not one git process each (about 40 ms apiece).
 * Files git cannot return are left out, as showAt() returns null for them.
 */
function readManyAt(cwd: string, ref: string, files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  // A name with a newline cannot be sent on the line-based batch input, so it keeps the one-at-a-time path.
  const batched = files.filter((f) => !f.includes('\n'));
  for (const f of files) if (f.includes('\n')) { const t = showAt(cwd, ref, f); if (t !== null) out.set(f, t); }
  if (!batched.length || !isSafeRef(ref)) return out;
  let buf: Buffer;
  try {
    buf = execFileSync('git', ['cat-file', '--batch'], { cwd, input: batched.map((f) => `${ref}:${f}\n`).join(''), maxBuffer: 1 << 30 });
  } catch {
    for (const f of batched) { const t = showAt(cwd, ref, f); if (t !== null) out.set(f, t); }
    return out;
  }
  let at = 0;
  for (const f of batched) {
    const end = buf.indexOf(0x0a, at);
    if (end < 0) break;
    const header = buf.subarray(at, end).toString('utf8').split(' ');
    at = end + 1;
    if (header[header.length - 1] === 'missing' || header[1] !== 'blob') continue;
    const size = Number(header[2]);
    out.set(f, buf.subarray(at, at + size).toString('utf8'));
    at += size + 1;
  }
  return out;
}

/** Titles come from the repo: keep a newline in one from starting a fresh line (and a CI workflow command) in a report. */
const shown = (title: string): string => title.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');

export function indexTests(ctx: CheckContext, files = listFiles(ctx.cwd)): TestIndex {
  const byFile: Record<string, TestCase[]> = {};
  const parseErrors: Record<string, string> = {};
  for (const f of files.filter((x) => isTestFile(ctx.config, x))) {
    const inv = parseOnce(readText(ctx.cwd, f), ctx.config.specs.idPattern, f);
    byFile[f] = inv.tests;
    if (inv.parseError) parseErrors[f] = inv.parseError;
  }
  const bridged = readBridged(ctx.cwd, ctx.config, files);
  if (bridged && 'error' in bridged) return { byFile, parseErrors, bridgeError: bridged.error };
  if (bridged) Object.assign(byFile, bridged.byFile);
  return { byFile, parseErrors, ...(bridged ? { bridged: bridged.language, partial: bridged.partial, bridgeUnread: bridged.unread } : {}) };
}

export function specMatrix(ctx: CheckContext, index = indexTests(ctx)): SpecRow[] {
  return Object.entries(ctx.config.specs.items).map(([id, s]) => ({
    id,
    tier: s.tier,
    behaviour: s.behaviour,
    tests: Object.entries(index.byFile).flatMap(([file, ts]) =>
      // A disabled test proves nothing, so it does not credit its spec.
      ts.filter((t) => t.specId === id && !t.skipped).map((t) => ({ file, title: t.title, line: t.line }))),
  }));
}

const MOCK_ONLY = /^(not\.)?(toHaveBeenCalled|toHaveBeenCalledTimes|toHaveBeenCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toHaveBeenCalledOnce)$/;
const TAUTOLOGY = (m: string): boolean => /@expect\((true|1)\)$/.test(m) || /^(toBeDefined|toBeTruthy|not\.toThrow|not\.toBeUndefined|not\.toBeNull)(@|$)/.test(m);
/** TEST-5W heuristics: only flag when EVERY assertion in the test is weak. */
export function weakness(t: TestCase): string | null {
  if (t.expects === 0) return 'no expect() calls. Assert the observable result.';
  if (t.matchers.every((m) => MOCK_ONLY.test(m.split('@')[0]))) return 'only asserts that a mock was called. Also assert the result the caller sees.';
  if (t.matchers.every(TAUTOLOGY)) return `only tautological assertions (${[...new Set(t.matchers.map((m) => m.split('@')[0]))].join(', ')}). Assert the exact value.`;
  return null;
}

const strength = (ms: string[]): number => ms.reduce((s, m) => s + matcherRank(m), 0);
const TIER_RANK: Record<Tier, number> = { T1: 3, T2: 2, T3: 1 };
const codeLines = (lines: string[]): number =>
  lines.filter((l) => l.trim() && !/^\s*(\/\/|\/\*|\*)/.test(l)).length;

/** TEST-1, TEST-2, TEST-4 (always) and TEST-3, TEST-7, BASE-1 (diff mode). */
export function checkTests(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const cfg = ctx.config;
  const v: Violation[] = [];
  const metrics: Metric[] = [];
  const index = indexTests(ctx, files);
  const specs = cfg.specs.items;

  for (const [file, err] of Object.entries(index.parseErrors))
    v.push(violation('TEST-1', file, `could not parse test file: ${err}`, 'parse'));
  // A grammar that recovered still found tests, so a partial read warns instead of blocking.
  for (const [file, why] of Object.entries(index.partial ?? {})) {
    const x = violation('TEST-1', file, `read only partly: ${why}, so its test counts may be short.`, 'partial');
    x.maxMode = 'warn';
    v.push(x);
  }
  if (index.bridgeError) metrics.push({ name: 'ropeline', value: 'error', detail: index.bridgeError });

  let total = 0;
  for (const [file, tests] of Object.entries(index.byFile)) {
    total += tests.length;
    for (const t of tests) {
      if (t.malformedId) {
        v.push(violation('TEST-1', file, `"${shown(t.title)}": "${t.malformedId}" does not match ${cfg.specs.idPattern}.`, `malformed:${t.title}`, t.line));
      } else if (!t.specId) {
        const lang = index.bridged?.[file];
        const hint = lang ? `${TAG_HINT[lang]}, using an ID from guardrails.config.json specs.items.` : 'Start the title (or its describe) with an ID from guardrails.config.json specs.items, e.g. "REVIEW-03 ...".';
        const x = violation('TEST-1', file, `"${shown(t.title)}" has no spec ID. ${hint}`, `missing:${t.title}`, t.line);
        x.maxMode = 'warn';
        v.push(x);
      } else if (!specs[t.specId]) {
        v.push(violation('TEST-1', file, `"${shown(t.title)}" uses ${t.specId}, which is not in specs.items. Add the behaviour to the spec block first (a code owner reviews it).`, `unknown:${t.specId}:${t.title}`, t.line));
      }
    }
    const lang = index.bridged?.[file];
    // A Go test that only runs t.Run subtests asserts through them, so it is not weak.
    const parents = new Set(tests.filter((t) => tests.some((c) => c.title.startsWith(`${t.title}/`) || c.title.startsWith(`${t.title}::`))));
    for (const t of tests) {
      // Other languages' matcher names mean nothing to the JS heuristics; only "no assertion at all" carries over.
      const weak = lang
        ? (t.expects === 0 && !parents.has(t) ? 'no assertions found. Assert the observable result.'
          : t.matchers.length && t.matchers.every((m) => m === 'assert@const') ? 'only asserts constants (assert True). Assert the observable result.' : null)
        : weakness(t);
      // TEST-5 for the bridged languages: ropeline sees what the JS lint rules cannot.
      if (lang && (t.skipped || t.focused))
        v.push(violation('TEST-5', file, `"${shown(t.title)}" is ${t.focused ? 'focused' : 'skipped or compiled out'}, so it does not run. Remove the ignore/skip/cfg, or delete the test.`, `${t.focused ? 'focus' : 'skip'}:${t.title}`, t.line));
      if (weak) v.push(violation('TEST-5W', file, `"${shown(t.title)}": ${weak}`, `weak:${t.title}`, t.line));
    }
    // Rust keeps unit tests inside product files, so the test-file cap applies only under tests/.
    if (lang === 'rust' && !file.split('/').includes('tests')) continue;
    const n = lineCount(readText(ctx.cwd, file));
    if (n > cfg.tests.maxFileLines)
      v.push(violation('TEST-4', file, `${n} lines (cap ${cfg.tests.maxFileLines}). Split by behaviour or use it.each.`, 'size'));
  }
  metrics.push({ name: 'tests', value: total });
  const viaRopeline = Object.entries(index.bridged ?? {}).reduce<Record<string, number>>((n, [f, lang]) => ({ ...n, [lang]: (n[lang] ?? 0) + (index.byFile[f]?.length ?? 0) }), {});
  if (Object.keys(viaRopeline).length) metrics.push({ name: 'tests.ropeline', value: Object.values(viaRopeline).reduce((a, b) => a + b, 0), detail: Object.entries(viaRopeline).map(([l, n]) => `${l} ${n}`).join(', ') });

  const matrix = specMatrix(ctx, index);
  for (const row of matrix) {
    if (row.tests.length === 0 && row.tier !== 'T3' && !cfg.holdout?.specs.includes(row.id)) {
      const x = violation('TEST-2', 'guardrails.config.json', `${row.id} (${row.tier}) "${row.behaviour}" has no test.`, row.id);
      if (row.tier === 'T2') x.maxMode = 'warn';
      v.push(x);
    }
    if (row.tests.length > cfg.specs.maxTestsPerId)
      v.push(violation('TEST-4', row.tests[0].file, `${row.id} has ${row.tests.length} tests (cap ${cfg.specs.maxTestsPerId}). That is padding; merge into it.each.`, `perid:${row.id}`));
  }
  metrics.push({ name: 'specs', value: matrix.length, detail: `${matrix.filter((r) => r.tests.length).length} with tests` });

  if (ctx.base) diffChecks(ctx, index, files, v, metrics);
  return { violations: v, metrics };
}

/** Paths that differ from `ref` in the working tree, read with -z so no name is quoted or altered. */
function changedPaths(cwd: string, ref: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', ref, '--'], { cwd, encoding: 'utf8', maxBuffer: 128 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    // Unknown means nothing may be assumed unchanged: every base file is read.
    return null;
  }
}

function diffChecks(ctx: CheckContext, index: TestIndex, files: string[], v: Violation[], metrics: Metric[]): void {
  const cfg = ctx.config;
  const base = ctx.base as string;
  const mb = mergeBase(ctx.cwd, base);
  const diff = diffAgainst(ctx.cwd, base);

  // ---- TEST-3 budget, per tier, fixtures excluded ----
  const prod: Record<Tier, number> = { T1: 0, T2: 0, T3: 0 };
  const test: Record<Tier, number> = { T1: 0, T2: 0, T3: 0 };
  for (const [file, d] of Object.entries(diff)) {
    if (matchesAny(file, cfg.fixtures.globs)) continue;
    if (isTestFile(cfg, file) || isHelperFile(cfg, file)) {
      const ids = (index.byFile[file] ?? []).map((t) => t.specId).filter((x): x is string => !!x);
      const tiers = ids.map((id) => cfg.specs.items[id]?.tier).filter((t): t is Tier => !!t);
      const tier = tiers.sort((a, b) => TIER_RANK[b] - TIER_RANK[a])[0] ?? 'T2';
      test[tier] += codeLines(d.added);
    } else if (isProductFile(cfg, file)) {
      prod[tierOf(cfg, file)] += codeLines(d.added);
    }
  }
  for (const t of ['T1', 'T2', 'T3'] as Tier[]) {
    if (!test[t] && !prod[t]) continue;
    const budget = cfg.tests.budget[t];
    if (prod[t] === 0) {
      metrics.push({ name: `budget.${t}`, value: 'test-only', detail: `${test[t]} test lines, 0 product lines` });
      continue;
    }
    const ratio = test[t] / prod[t];
    metrics.push({ name: `budget.${t}`, value: Number(ratio.toFixed(2)), detail: `${test[t]} test / ${prod[t]} product lines, budget ${budget}` });
    if (ratio > budget)
      v.push(violation('TEST-3', '(diff)', `${t} test lines are ${ratio.toFixed(2)}x product lines (budget ${budget}): ${test[t]} test vs ${prod[t]} product.`, `budget:${t}`));
  }

  // ---- TEST-7 weakening ----
  const reduceOk = hasLabel(ctx.labels, cfg.tests.testsRemovedLabel, LEGACY_LABELS.testsRemoved);
  const baseTests: Record<string, TestCase[]> = {};
  // A file the diff does not list is byte-identical on base, so head's parse stands in for it. Only the rest is read,
  // all in one batch.
  const atBase = filesAt(ctx.cwd, mb);
  const baseFiles = atBase.filter((x) => isTestFile(cfg, x));
  // The changed set comes from NUL-separated names: diff headers add a trailing tab to a path with a space, so
  // keying on them would call that file unchanged and hide its weakening.
  const changed = changedPaths(ctx.cwd, mb);
  const unchanged = (f: string): boolean => !!changed && !changed.has(f) && !(f in diff) && !!index.byFile[f] && !index.bridged?.[f] && !index.parseErrors[f];
  for (const f of baseFiles) if (unchanged(f)) baseTests[f] = index.byFile[f];
  for (const [f, src] of readManyAt(ctx.cwd, mb, baseFiles.filter((f) => !unchanged(f))))
    if (src) baseTests[f] = parseOnce(src, cfg.specs.idPattern, f).tests;
  // Compare bridged tests only when head could read them too, or every one would look deleted.
  // With no Rust, Python or Go file in the diff, every one is byte-identical on base, so head's read stands in for
  // the base read (a copy of each file into a temp folder and a second run of the binary). Unknown changes read.
  const bridgedInDiff = !changed || [...changed, ...Object.keys(diff)].some((f) => bridgedLanguage(f));
  const bridgedBase = index.bridgeError || !bridgedInDiff ? null : readBridgedAt(ctx.cwd, cfg, mb);
  const bridgedFiles = new Set<string>();
  if (bridgedBase && 'error' in bridgedBase) metrics.push({ name: 'ropeline', value: 'error', detail: bridgedBase.error });
  else if (bridgedBase) {
    // A file head could not read (it grew past the size cap, say) would otherwise look emptied.
    const unreadNow = new Set(index.bridgeUnread ?? []);
    for (const [f, ts] of Object.entries(bridgedBase.byFile)) if (!unreadNow.has(f)) baseTests[f] = ts;
    for (const f of Object.keys(bridgedBase.language)) bridgedFiles.add(f);
  } else if (!index.bridgeError && !bridgedInDiff) {
    // Only files that exist on base count as base tests: a new untracked file has none.
    const onBase = new Set(atBase);
    for (const [f, lang] of Object.entries(index.bridged ?? {})) {
      if (!lang || !onBase.has(f)) continue;
      bridgedFiles.add(f);
      if (index.byFile[f]) baseTests[f] = index.byFile[f];
    }
  }
  const headByTitle = new Map<string, { file: string; test: TestCase }[]>();
  for (const [file, ts] of Object.entries(index.byFile)) for (const test of ts) headByTitle.set(test.title, [...(headByTitle.get(test.title) ?? []), { file, test }]);
  // Python, Rust and Go names are often generic (test_init), so a bridged test counts as moved only
  // if a test with the same title and the same source exists elsewhere.
  const headKeys = new Set(Object.values(index.byFile).flat().map((t) => `${t.title}\0${t.hash}`));
  // Why head's version of a base test is weaker (fewer assertions, looser matchers), or null.
  const weaker = (file: string, bt: TestCase, ht: TestCase): string | null => {
    if (ht.skipped && !bt.skipped) return 'is now skipped or compiled out. Restore it.';
    if (ht.cases !== undefined && bt.cases !== undefined && ht.cases < bt.cases) return `lost ${bt.cases - ht.cases} of ${bt.cases} data row(s). Restore them.`;
    // Dropping the literal (slice, filter, a variable, a tagged template) hides how many rows run, so the
    // loss cannot be ruled out. The code owner can approve it with the existing label.
    if (bt.cases !== undefined && ht.cases === undefined && ht.each) return `data table is no longer a literal (was ${bt.cases} row(s)), so lost coverage cannot be ruled out. Keep the rows inline.`;
    if (ht.expects < bt.expects) return `lost ${bt.expects - ht.expects} ${index.bridged?.[file] ? 'assertion(s)' : 'expect() call(s)'}. Restore them.`;
    if (strength(ht.matchers) < strength(bt.matchers)) return `loosened a matcher (${bt.matchers.join(', ')} -> ${ht.matchers.join(', ')}). Keep the stricter matcher.`;
    return null;
  };
  const deleted: string[] = [];
  let baseCount = 0;
  for (const [file, tests] of Object.entries(baseTests)) {
    baseCount += tests.length;
    const head = index.byFile[file] ?? [];
    const nth = new Map<string, number>();
    for (const bt of tests) {
      const n = nth.get(bt.title) ?? 0;
      nth.set(bt.title, n + 1);
      const ht = head.filter((x) => x.title === bt.title)[n];
      if (!ht) {
        if (bridgedFiles.has(file)) {
          if (!headKeys.has(`${bt.title}\0${bt.hash}`)) deleted.push(`${file}: ${bt.title}`);
          continue;
        }
        // Moving a test to another file must not shed assertions or loosen matchers on the way.
        const elsewhere = headByTitle.get(bt.title) ?? [];
        if (!elsewhere.length) deleted.push(`${file}: ${bt.title}`);
        else if (!elsewhere.some((e) => !weaker(e.file, bt, e.test))) {
          const best = elsewhere.reduce((a, b) => (b.test.expects > a.test.expects ? b : a));
          v.push(violation('TEST-7', best.file, `"${shown(bt.title)}" moved from ${file} and ${weaker(best.file, bt, best.test)}`, `moved:${bt.title}`, best.test.line));
        }
        continue;
      }
      const why = weaker(file, bt, ht);
      if (why) v.push(violation('TEST-7', file, `"${shown(bt.title)}" ${why}`, why.startsWith('lost') ? `expects:${bt.title}` : `matcher:${bt.title}`, ht.line));
    }
  }
  // A file ropeline read on base but cannot read now (padded past its size cap, moved under a dot-folder)
  // would otherwise drop out of every comparison, so it counts as emptied.
  if (bridgedBase && !('error' in bridgedBase) && !reduceOk)
    for (const f of index.bridgeUnread ?? [])
      if (bridgedBase.byFile[f]?.length)
        v.push(violation('TEST-7', f, `its ${bridgedBase.byFile[f].length} base test(s) can no longer be read (over 1 MB, or in a dot-folder), so weakening cannot be compared. Shrink the file, or have a code owner add the "${cfg.tests.testsRemovedLabel}" label.`, `unread:${f}`));
  const headCount = Object.values(index.byFile).reduce((n, t) => n + t.length, 0);
  metrics.push({ name: 'tests.vsBase', value: headCount - baseCount, detail: `${baseCount} on base, ${headCount} now` });
  if (headCount < baseCount)
    v.push(violation('TEST-10', '(diff)', `test count dropped by ${baseCount - headCount} (${baseCount} on base, ${headCount} now).`, 'drop'));
  if (deleted.length) {
    metrics.push({ name: 'tests.deletedFromBase', value: deleted.length, detail: deleted.slice(0, 50).join('\n') });
    if (!reduceOk)
      for (const d of deleted)
        v.push(violation('TEST-7', d.split(': ')[0], `deleted base test "${shown(d.slice(d.indexOf(': ') + 2))}". Deleting base tests needs a code owner to add the "${cfg.tests.testsRemovedLabel}" label, which approves removing tests.`, `deleted:${d}`));
  }

  configWeakening(ctx, mb, v, files);
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const MODE_RANK: Record<string, number> = { off: 0, warn: 1, block: 2 };
/** Keys where a bigger number is looser. Everything else numeric: smaller is looser. */
const LOOSER_WHEN_BIGGER = /(^|\.)(budget\.T\d|maxFileLines|maxTestsPerId|maxLines\.[^.]+|timeoutMinutes|maxPercent|minLines|minTokens|maxProductLines|propertyTimeLimitMs|cacheHours|runbook\.maxLines|testSuite\.maxLines|ci\.selection\.(maxFraction|minTests))$/;
const LOOSER_WHEN_LIST_GROWS = /(^|\.)(deps\.allow|docs\.allow|docs\.ignore|runbook\.allowDocs|allowIn|except|fixtures\.devOnly|excludedMutations|mutation\.exclude|cliEntries|testEnvAllow|holdout\.specs|testSuite\.exclude|coverage\.acknowledged)$/;
const LOOSER_WHEN_LIST_SHRINKS = /(^|\.)(tiers\.T1|tiers\.T2|mutation\.tiers|forbidden|restrictedStrings|singletons|sourceRoots|tests\.globs|docs\.extensions|docs\.disguise|docs\.pointerFiles|lock\.paths|ci\.dataGlobs|ci\.globalFiles)$/;

export function compareConfigs(before: Json, after: Json, path = ''): string[] {
  const out: string[] = [];
  if (typeof after === 'boolean' && (before === undefined || typeof before === 'boolean')) {
    if (/(^|\.)(enabled|specTests)$/.test(path) && before !== false && after === false) out.push(`${path}: disabled`);
    if (/\.regressionGuard$/.test(path) && after && !before) out.push(`${path}: set (tests may pass on base)`);
    return out;
  }
  if (typeof before === 'number' && typeof after === 'number') {
    // 0 turns the stale-nightly rule off, so it is the loosest value even though it is the smallest.
    if (path === 'ci.nightly.maxAgeDays') { if (before !== 0 && (after === 0 || after > before)) out.push(`${path}: ${before} -> ${after}`); return out; }
    if (LOOSER_WHEN_BIGGER.test(path) ? after > before : after < before) out.push(`${path}: ${before} -> ${after}`);
    return out;
  }
  if (typeof before === 'string' && typeof after === 'string' && path.startsWith('rules.')) {
    if ((MODE_RANK[after] ?? 2) < (MODE_RANK[before] ?? 2)) out.push(`${path}: ${before} -> ${after}`);
    return out;
  }
  // Moving a ratchet file leaves the old one behind, so the new one starts empty.
  if (/^ci\.misses\.(file|learnedEdges)$/.test(path) && typeof before === 'string' && typeof after === 'string') {
    if (after !== before) out.push(`${path}: ${before} -> ${after}`);
    return out;
  }
  if (path.startsWith('specs.items.') && path.endsWith('.tier') && typeof before === 'string' && typeof after === 'string') {
    if (after > before) out.push(`${path}: ${before} -> ${after}`);
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const b = new Set(before.map((x) => JSON.stringify(x)));
    const a = new Set(after.map((x) => JSON.stringify(x)));
    if (LOOSER_WHEN_LIST_GROWS.test(path)) for (const x of a) if (!b.has(x)) out.push(`${path}: added ${x}`);
    if (LOOSER_WHEN_LIST_SHRINKS.test(path)) for (const x of b) if (!a.has(x)) out.push(`${path}: removed ${x}`);
    return out;
  }
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    for (const k of Object.keys(before)) {
      const p = path ? `${path}.${k}` : k;
      if (k in after) { if (path !== 'journeys.items') out.push(...compareConfigs(before[k], after[k], p)); }
      else if (path !== 'specs.items' && path !== 'journeys.items' && path !== 'rules' && k !== '$schema') out.push(`${p}: removed`);
    }
    for (const k of Object.keys(after)) {
      // Adopting the runbook standard (absent = disabled) can only tighten.
      if (k in before || path === 'rules' || path.startsWith('journeys.items') || (path === '' && (k === 'runbook' || k === 'testSuite'))) continue;
      const p = path ? `${path}.${k}` : k;
      const x = after[k];
      if (typeof x === 'boolean') out.push(...compareConfigs(undefined as unknown as Json, x, p));
      else if (Array.isArray(x)) out.push(...compareConfigs([], x, p));
      else if (x && typeof x === 'object') out.push(...compareConfigs({}, x, p));
    }
    if (path === 'rules')
      for (const k of Object.keys(after))
        if (!(k in before) && (MODE_RANK[String(after[k])] ?? 2) < (MODE_RANK[ruleInfo(k)?.mode ?? 'block'] ?? 2))
          out.push(`rules.${k}: set to ${String(after[k])}`);
  }
  return out;
}

const THRESHOLD_FILES = /^(vitest|vite|stryker)\.conf(ig)?\.(ts|js|mjs|cjs|json|mts)$|^stryker\.conf\.(js|json)$/;
const thresholdNumbers = (src: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const m of src.matchAll(/["']?(break|high|low|lines|branches|functions|statements|perFile)["']?\s*:\s*(\d+(?:\.\d+)?)/g)) out[m[1]] = Number(m[2]);
  return out;
};

function configWeakening(ctx: CheckContext, mb: string, v: Violation[], files: string[]): void {
  const configFiles = ['guardrails.md', 'guardrails.config.json'];
  const before = configFiles.map((f) => showAt(ctx.cwd, mb, f));
  const after = configFiles.map((f) => { try { return readText(ctx.cwd, f); } catch { return null; } });
  if (before.some((s) => s !== null)) {
    try {
      const changes = compareConfigs(configFromSources(before[0], before[1]) as unknown as Json, configFromSources(after[0], after[1]) as unknown as Json);
      const approved = ctx.labels.includes(ctx.config.labels.configApproved);
      for (const file of configFiles.filter((_, i) => before[i] !== after[i]))
        for (const c of changes)
          if (!approved) v.push(violation('TEST-7', file, `config loosened: ${c}. Lowering a threshold counts as weakening; a code owner must add the "${ctx.config.labels.configApproved}" label, which approves loosening ${file}.`, `cfg:${c}`));
    } catch {}
  }
  // Only once a config exists on base: the adoption PR wires up the runner for the first time.
  if (before.some((s) => s !== null) && !ctx.labels.includes(ctx.config.labels.configApproved))
    for (const c of dedupeChanges([...testRunnerChanges(ctx, mb), ...scriptChainChanges(ctx, mb)]))
      v.push(violation('TEST-7', c.file, `test runner loosened: ${c.what}. Changing what the test job runs can make it pass while running nothing; a code owner must add the "${ctx.config.labels.configApproved}" label, which approves it.`, `runner:${c.file}:${c.what}`));
  for (const f of files.filter((x) => THRESHOLD_FILES.test(x))) {
    const old = showAt(ctx.cwd, mb, f);
    if (!old) continue;
    const a = thresholdNumbers(old);
    const b = thresholdNumbers(readText(ctx.cwd, f));
    for (const [k, n] of Object.entries(a))
      if (k in b && b[k] < n) v.push(violation('TEST-7', f, `threshold ${k} lowered ${n} -> ${b[k]}.`, `thr:${k}`));
  }
  // The misses ledger and learned edges are ratchets: they may only grow. Read at the base paths, so moving the file does not dodge this.
  if (before.some((s) => s !== null) && !ctx.labels.includes(ctx.config.labels.configApproved)) {
    try {
      const m = configFromSources(before[0], before[1]).ci.misses;
      const read = (f: string): string | null => { try { return readText(ctx.cwd, f); } catch { return null; } };
      for (const c of ratchetChanges({ misses: m.file, learned: m.learnedEdges }, (f) => showAt(ctx.cwd, mb, f), read))
        v.push(violation('TEST-7', c.file, `ratchet file loosened: ${c.what}. Selection misses are only ever added; a code owner must add the "${ctx.config.labels.configApproved}" label, which approves removing them.`, `ratchet:${c.file}:${c.what}`));
    } catch {}
  }
  const bl = ctx.config.baselineFile;
  const oldBl = showAt(ctx.cwd, mb, bl);
  const newBl = (() => { try { return readText(ctx.cwd, bl); } catch { return null; } })();
  // The adoption PR (no guardrails config on base yet) records the initial baseline; growth after that needs the label.
  if (newBl && before.some((s) => s !== null)) {
    const keys = (s: string | null) => new Set<string>(s ? (JSON.parse(s).entries ?? []).map((e: { rule: string; fingerprint: string }) => `${e.rule}:${e.fingerprint}`) : []);
    const o = keys(oldBl);
    const added = [...keys(newBl)].filter((k) => !o.has(k));
    if (added.length && !hasLabel(ctx.labels, ctx.config.labels.rebaseline, LEGACY_LABELS.baseline))
      v.push(violation('BASE-1', bl, `baseline grew by ${added.length} entr${added.length === 1 ? 'y' : 'ies'}. Fix the new violations instead, or have a code owner add the "${ctx.config.labels.rebaseline}" label, which approves letting the baseline grow.`, `grew:${added.sort().join(',')}`));
  }
}
