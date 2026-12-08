import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { git, isAlwaysSkipped, isE2eFile, isSafeRef, isSkippedPath, isTestFile, listFiles, matchesAny, mergeBase, readText } from './util.js';
import { classify, ownerDir, stableJson, type FileClass, type ReasonCode } from './affected-rules.js';
import { importGraph } from './affected-graph.js';
import { dynamicPrefixes } from './affected-dynamic.js';
import { mergeContext, type MergeInfo, type MergeOptions } from './affected-nightly.js';

export type { ReasonCode, FileClass } from './affected-rules.js';
/** How a test was tied to the change. "mention" is a name match, not a proven import. */
export type EdgeKind = 'changed' | 'import' | 'mention' | 'package' | 'journey' | 'nightly-failure' | 'learned';
export interface Edge { test: string; kind: EdgeKind; path: string }
export interface ClassifiedFile { path: string; class: FileClass; deleted: boolean }
export interface SelectionInputs { base: string; mergeBase: string | null; head: string | null; configSha256: string }
export interface Affected {
  all: boolean; reason?: string; code?: ReasonCode; changed: string[]; tests: string[]; e2e: string[];
  edges: Edge[]; files: ClassifiedFile[]; inputs: SelectionInputs; totals: { tests: number; e2e: number };
  /** Merge depth only: the nightly, the time and the learned edges this selection used. */
  merge?: MergeInfo;
}

/** A selector that hangs must not hang CI: after this long it gives up and runs everything. */
export const SELECTOR_TIMEOUT_MS = 300_000;

/** Files changed vs merge-base(base, HEAD), including uncommitted and untracked ones. */
export function changedFiles(cwd: string, base: string): string[] {
  const mb = mergeBase(cwd, base);
  // -z: git quotes a name holding a quote, backslash or tab, and the quoted text matches no extension or glob.
  const out = new Set(git(cwd, ['diff', '--name-only', '-z', '--no-renames', mb]).split('\0').filter((f) => f && !isAlwaysSkipped(f)));
  for (const f of git(cwd, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter((f) => f && !isSkippedPath(f))) out.add(f);
  return [...out];
}

const tryGit = (cwd: string, args: string[]): string | null => { try { return git(cwd, args).trim(); } catch { return null; } };

/** The merge base is null when it cannot be trusted: no common ancestor, or a shallow clone that may hide it. */
export function readInputs(cwd: string, cfg: GuardrailsConfig, base: string): SelectionInputs {
  const shallow = tryGit(cwd, ['rev-parse', '--is-shallow-repository']) === 'true';
  return {
    base, head: tryGit(cwd, ['rev-parse', 'HEAD']), mergeBase: shallow ? null : tryGit(cwd, ['merge-base', base, 'HEAD']) || null,
    configSha256: createHash('sha256').update(stableJson(cfg)).digest('hex'),
  };
}

/** Release depth: no base, no --changed, no selection. Every test runs, and the proof says why. */
export function releaseSelection(cwd: string, cfg: GuardrailsConfig): Affected {
  const inputs: SelectionInputs = { ...readInputs(cwd, cfg, RELEASE_BASE), mergeBase: null };
  return everything(cwd, cfg, inputs, [], [], 'RELEASE_DEPTH', 'release depth ignores the base and runs every test');
}
export const RELEASE_BASE = '(release)';

const RANK: Record<EdgeKind, number> = { changed: 0, import: 1, mention: 2, package: 3, journey: 4, learned: 5, 'nightly-failure': 6 };

/**
 * Tests affected by a change. Checked in order, first hit wins, and every "all" carries a reason code:
 * BASE_UNRESOLVED, GLOBAL_FILE, NIGHTLY_STALE and MISS_RATCHET (merge depth, with `opts.merge`), UNRESOLVED_IMPORT, DELETED_SOURCE,
 * NO_OWNER, EMPTY_SELECTION, ABOVE_THRESHOLD, SELECTOR_ERROR.
 * `ignore` drops repo-relative paths from the change set (a proof file that was saved inside the repo).
 * A test is selected when it, or anything it imports (via dependency-cruiser), changed; when its source names a
 * changed file (a labelled "mention", weaker than an import); or, for a data file, when it sits in the same package folder.
 */
export async function affectedTests(cwd: string, cfg: GuardrailsConfig, base: string, opts: { timeoutMs?: number; ignore?: string[]; merge?: MergeOptions } = {}): Promise<Affected> {
  if (!isSafeRef(base)) throw new Error(`invalid base ref "${base}": it must not be empty or start with "-"`);
  const inputs = readInputs(cwd, cfg, base);
  const info: MergeInfo | undefined = opts.merge ? { now: opts.merge.now.toISOString(), nightly: null, learned: [], missesLast30Days: null } : undefined;
  const withInfo = (a: Affected): Affected => (info ? { ...a, merge: info } : a);
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('selection timed out')), opts.timeoutMs ?? SELECTOR_TIMEOUT_MS); timer.unref(); });
    return withInfo(await Promise.race([select(cwd, cfg, inputs, new Set(opts.ignore ?? []), opts.merge && info ? { opts: opts.merge, info } : undefined), timeout]));
  } catch (e) {
    return withInfo(everything(cwd, cfg, inputs, [], [], 'SELECTOR_ERROR', `the selector failed (${e instanceof Error ? e.message : String(e)})`));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function suites(cwd: string, cfg: GuardrailsConfig): { tests: string[]; e2e: string[] } {
  try {
    const files = listFiles(cwd);
    return { tests: files.filter((f) => isTestFile(cfg, f) && (!cfg.ci.tests.length || matchesAny(f, cfg.ci.tests))), e2e: files.filter((f) => isE2eFile(cfg, f)) };
  } catch { return { tests: [], e2e: [] }; }
}

function everything(cwd: string, cfg: GuardrailsConfig, inputs: SelectionInputs, changed: string[], files: ClassifiedFile[], code: ReasonCode, reason: string): Affected {
  const s = suites(cwd, cfg);
  return { all: true, code, reason, changed, tests: s.tests, e2e: s.e2e, edges: [], files, inputs, totals: { tests: s.tests.length, e2e: s.e2e.length } };
}

const isSymlink = (cwd: string, f: string): boolean => { try { return lstatSync(join(cwd, f)).isSymbolicLink(); } catch { return false; } };

const GRAPH_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

async function select(cwd: string, cfg: GuardrailsConfig, inputs: SelectionInputs, ignore: Set<string>, merge?: { opts: MergeOptions; info: MergeInfo }): Promise<Affected> {
  if (!inputs.mergeBase) return everything(cwd, cfg, inputs, [], [], 'BASE_UNRESOLVED', `no merge base with ${inputs.base} (missing ref or shallow clone)`);
  const changed = changedFiles(cwd, inputs.mergeBase).filter((f) => !ignore.has(f));
  const { tests, e2e: e2eFiles } = suites(cwd, cfg);
  const files: ClassifiedFile[] = changed.map((path) => ({ path, class: classify(cfg, path), deleted: !existsSync(join(cwd, path)) }));
  const all = (code: ReasonCode, reason: string) => everything(cwd, cfg, inputs, changed, files, code, reason);
  const pick = (edges: Edge[], code?: ReasonCode): Affected => {
    const t = new Set(edges.map((e) => e.test));
    return {
      all: false, ...(code ? { code } : {}), changed, tests: tests.filter((f) => t.has(f)), e2e: e2eFiles.filter((f) => t.has(f)),
      edges: edges.filter((e) => t.has(e.test)), files, inputs, totals: { tests: tests.length, e2e: e2eFiles.length },
    };
  };

  const global = files.find((f) => f.class === 'global');
  if (global) return all('GLOBAL_FILE', `${global.path} changed`);

  // Merge depth: the last nightly must vouch for the base, its failing tests always run, and past misses add edges.
  const extra: Edge[] = [];
  if (merge) {
    const suite = new Set([...tests, ...e2eFiles]);
    const ctx = mergeContext(cwd, cfg, merge.opts, inputs.mergeBase, changed, [...suite], merge.info);
    if (!ctx.ok) return all(ctx.code, ctx.reason);
    // A failing nightly test that is not in this suite (deleted, renamed, or named in a way that maps to no file) cannot be
    // run, so it must not quietly drop out: run everything instead.
    const lost = ctx.failing.find((t) => !suite.has(t));
    if (lost) return all('NIGHTLY_STALE', `${lost} failed in the last nightly but is not a test file in this suite`);
    for (const t of ctx.failing) extra.push({ test: t, kind: 'nightly-failure', path: 'nightly' });
    for (const l of ctx.learned.edges) {
      const from = l.from.filter((f) => changed.includes(f));
      if (!suite.has(l.test) || !from.length) continue;
      extra.push({ test: l.test, kind: 'learned', path: from[0] });
      merge.info.learned.push({ test: l.test, from });
    }
  }
  const roots = [...tests, ...e2eFiles];
  if (!roots.length || !changed.length) return pick(extra);

  const graph = await importGraph(cwd, cfg, roots);
  if (graph.unresolved) return all('UNRESOLVED_IMPORT', `${graph.unresolved.source} imports ${graph.unresolved.spec}, which could not be resolved`);
  const deleted = files.find((f) => f.class === 'source' && f.deleted);
  if (deleted) return all('DELETED_SOURCE', `${deleted.path} was deleted, so what used it cannot be traced`);

  const best = new Map<string, Edge>();
  const add = (test: string, kind: EdgeKind, path: string) => {
    const old = best.get(test);
    if (!old || RANK[kind] < RANK[old.kind]) best.set(test, { test, kind, path });
  };
  // Import edges: walk the graph backwards from each changed file, so cycles are safe.
  // A change under a local workspace package also reaches every file that imports that package by name.
  const reverse = new Map<string, string[]>();
  for (const [from, tos] of graph.deps) for (const to of tos) reverse.set(to, [...(reverse.get(to) ?? []), from]);
  const via = new Map<string, string>();
  const owned = new Set<string>(); // changed files that some test is tied to: the rest have no owner
  for (const c of changed) {
    const seeds = [c, ...graph.localDeps.filter((l) => c.startsWith(`${l.dir}/`)).map((l) => l.importer)];
    const seen = new Set(seeds);
    const queue = [...seeds];
    while (queue.length) {
      const cur = queue.shift() as string;
      if (!via.has(cur)) via.set(cur, c);
      if (roots.includes(cur)) owned.add(c);
      for (const up of reverse.get(cur) ?? []) if (!seen.has(up)) { seen.add(up); queue.push(up); }
    }
  }
  for (const r of roots) {
    const c = via.get(r);
    if (c) add(r, c === r ? 'changed' : 'import', c);
  }
  // A learned edge ties its changed files to a test, so those files have an owner.
  for (const e of extra) { add(e.test, e.kind, e.path); if (e.kind === 'learned') for (const f of merge?.info.learned.find((l) => l.test === e.test)?.from ?? []) owned.add(f); }

  // Mention tier: a test whose text names a changed file by path, base name or stem (4+ characters).
  const text = new Map<string, string>();
  const read = (f: string): string => {
    if (!text.has(f)) { try { text.set(f, readText(cwd, f)); } catch { text.set(f, ''); } }
    return text.get(f) as string;
  };
  const terms = (c: string): string[] => {
    const name = c.split('/').pop() as string;
    return [...new Set([c, ...[name, name.replace(/\.[^.]+$/, '')].filter((n) => n.length >= 4)])];
  };
  for (const c of changed) {
    const ts = terms(c);
    for (const t of tests) if (t !== c && ts.some((n) => read(t).includes(n))) { add(t, 'mention', c); owned.add(c); }
  }

  // Computed import()/require() and reads of build output are invisible to the graph, so a changed source file under
  // the static prefix (or any, when nothing is known) is treated as reached by every test that can run that code.
  const dyn = new Map<string, string[]>();
  const prefixesOf = (f: string): string[] => {
    if (!dyn.has(f)) dyn.set(f, [...(graph.buildReaders.includes(f) ? [''] : []), ...(GRAPH_EXT.test(f) ? dynamicPrefixes(f, read(f)) : [])]);
    return dyn.get(f) as string[];
  };
  const traceable = files.filter((f) => f.class === 'source' || f.class === 'data' || f.class === 'unknown');
  for (const r of roots) {
    const seen = new Set([r]);
    const queue = [r];
    const prefixes = new Set<string>();
    while (queue.length) {
      const cur = queue.shift() as string;
      for (const p of prefixesOf(cur)) prefixes.add(p);
      for (const next of graph.deps.get(cur) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    for (const f of traceable) if ([...prefixes].some((p) => f.path.startsWith(p))) { add(r, 'mention', f.path); owned.add(f.path); }
  }

  // A doc is read by tests that name its folder, or that walk markdown in general (a link checker, a docs lint).
  for (const f of files.filter((x) => x.class === 'doc')) {
    const dir = dirname(f.path) === '.' ? '' : dirname(f.path);
    for (const t of tests) if ((dir && read(t).includes(dir)) || /\.md\b|markdown|readme/i.test(read(t))) add(t, 'mention', f.path);
  }

  // Data files: tests in the same package folder, and a snapshot's own test.
  for (const f of files.filter((x) => x.class === 'data')) {
    const dir = ownerDir(cwd, f.path);
    const own = f.path.replace(/(^|\/)__snapshots__\//, '$1').replace(/\.snap$/, '');
    for (const t of tests) if ((dir && t.startsWith(`${dir}/`)) || t === own) { add(t, 'package', f.path); owned.add(f.path); }
  }

  // E2E files follow the same graph, plus journeys whose routes or spec paths changed.
  const journeyIds = Object.entries(cfg.journeys.items)
    .filter(([, j]) => changed.some((c) => matchesAny(c, j.routes) || j.specs.some((s) => matchesAny(c, cfg.specs.items[s]?.paths ?? []))))
    .map(([id]) => id);
  for (const f of e2eFiles) {
    const id = journeyIds.find((j) => read(f).includes(j));
    if (id) add(f, 'journey', changed.find((c) => matchesAny(c, cfg.journeys.items[id].routes)) ?? changed[0]);
  }

  const edges = [...best.values()];
  // A changed file nothing is tied to is a blind spot (a setup file, a worker, a config or schema read at run time),
  // whatever else was selected. A symlink is never tied to anything: the graph holds its real path.
  const lost = (f: ClassifiedFile): boolean => !owned.has(f.path) || isSymlink(cwd, f.path);
  const blind = (f: ClassifiedFile): boolean => (f.class === 'data' || f.class === 'unknown' || (f.class === 'source' && !GRAPH_EXT.test(f.path))) && lost(f);
  const orphan = files.find(blind);
  if (orphan) return all('NO_OWNER', `${orphan.path} changed and no test imports or names it`);
  // A failing nightly test runs regardless, so it must not hide a change that no test is tied to.
  if (!edges.some((e) => e.kind !== 'nightly-failure') && files.some((f) => f.class === 'source' || f.class === 'data' || f.class === 'unknown')) return all('EMPTY_SELECTION', 'source changed but no test was selected');
  const loose = files.find((f) => f.class === 'source' && lost(f));
  if (loose) return all('NO_OWNER', `${loose.path} changed and no test imports or names it`);
  const total = tests.length + e2eFiles.length;
  const chosen = pick(edges);
  const share = (chosen.tests.length + chosen.e2e.length) / (total || 1);
  if (total >= cfg.ci.selection.minTests && share > cfg.ci.selection.maxFraction) {
    return all('ABOVE_THRESHOLD', `${Math.round(share * 100)}% of the suite is selected, above the ${Math.round(cfg.ci.selection.maxFraction * 100)}% limit`);
  }
  return pick(edges, files.every((f) => f.class === 'doc') ? 'DOCS_ONLY' : undefined);
}
