import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ownerDir, SELECTION_SCHEMA, stableJson } from './affected-rules.js';
import { joinInside } from './safe-path.js';
import type { Nightly } from './nightly.js';

export const MISSES_SCHEMA = 'guardrails.misses/1';
export const LEARNED_SCHEMA = 'guardrails.learned-edges/1';
const DAY = 86_400_000;
export const MISS_WINDOW_DAYS = 30;
/** The package key for tests that sit at the repository root. */
export const ROOT_PACKAGE = '.';
export const MISS_REASON = 'no edge from the changed files reached this test, so the selection skipped it';

/** One test that failed in a nightly although the selection for an earlier change had left it out. */
export interface Miss { test: string; proofHash: string; base: string; head: string; reason: string; changed: string[]; recordedAt: string }
export interface MissLedger { schema: typeof MISSES_SCHEMA; misses: Miss[] }
export interface LearnedEdge { test: string; from: string[] }
export interface RunAll { package: string; runAllUntil: string }
export interface LearnedEdges { schema: typeof LEARNED_SCHEMA; edges: LearnedEdge[]; runAll: RunAll[] }

// Everything read here is untrusted: proofs come from CI artifacts, the two ratchet files from a repo.
const MAX_PROOF_BYTES = 20 * 1024 * 1024;
const MAX_PROOF_FILES = 5000;
const MAX_LEDGER_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_PATHS = 5000;
const MAX_STR = 1024;

const isStr = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_STR && !x.includes('\0');
const isIso = (x: unknown): x is string => typeof x === 'string' && x.length <= 40 && !Number.isNaN(Date.parse(x));
const isHex = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{40,64}$/i.test(x);
const isPaths = (x: unknown): x is string[] => Array.isArray(x) && x.length <= MAX_PATHS && x.every(isStr);
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (xs: string[]): string[] => [...new Set(xs)].sort(cmp);

function parseRaw(raw: string | null | undefined): Record<string, unknown> | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > MAX_LEDGER_BYTES) return null;
  try { return obj(JSON.parse(raw)); } catch { return null; }
}

/**
 * Text of a guardrails.misses/1 file. Absent (null or undefined) is an empty ledger; a file that is present but
 * unreadable, oversized or the wrong shape is null, which callers must treat as untrustworthy. Never throws.
 */
export function readMisses(raw: string | null | undefined): MissLedger | null {
  const d = parseRaw(raw);
  if (d === undefined) return { schema: MISSES_SCHEMA, misses: [] };
  if (!d || d.schema !== MISSES_SCHEMA || !Array.isArray(d.misses) || d.misses.length > MAX_ENTRIES) return null;
  const misses: Miss[] = [];
  for (const m of d.misses) {
    const o = obj(m);
    if (!o || !isStr(o.test) || !isHex(o.proofHash) || !isStr(o.base) || !isHex(o.head) || !isStr(o.reason) || !isPaths(o.changed) || !isIso(o.recordedAt)) return null;
    misses.push({ test: o.test, proofHash: o.proofHash, base: o.base, head: o.head, reason: o.reason, changed: o.changed, recordedAt: o.recordedAt });
  }
  return { schema: MISSES_SCHEMA, misses };
}

/** Text of a guardrails.learned-edges/1 file; same rules as readMisses. */
export function readLearnedEdges(raw: string | null | undefined): LearnedEdges | null {
  const d = parseRaw(raw);
  if (d === undefined) return { schema: LEARNED_SCHEMA, edges: [], runAll: [] };
  if (!d || d.schema !== LEARNED_SCHEMA || !Array.isArray(d.edges) || !Array.isArray(d.runAll) || d.edges.length > MAX_ENTRIES || d.runAll.length > MAX_ENTRIES) return null;
  const edges: LearnedEdge[] = [];
  for (const e of d.edges) {
    const o = obj(e);
    if (!o || !isStr(o.test) || !isPaths(o.from)) return null;
    edges.push({ test: o.test, from: o.from });
  }
  const runAll: RunAll[] = [];
  for (const r of d.runAll) {
    const o = obj(r);
    if (!o || !isStr(o.package) || !isIso(o.runAllUntil)) return null;
    runAll.push({ package: o.package, runAllUntil: o.runAllUntil });
  }
  return { schema: LEARNED_SCHEMA, edges, runAll };
}

/** A selection proof, reduced to what miss-finding needs. */
export interface ProofView { hash: string; base: string; head: string; decision: 'selected' | 'all'; mergeDepth: boolean; changed: string[]; selected: Set<string> }

/** Same recipe as buildProof: the hash covers every field but itself, so an edited proof no longer matches. */
const proofHashOf = (doc: Record<string, unknown>): string => {
  const body = { ...doc };
  delete body.hash;
  return createHash('sha256').update(stableJson(body)).digest('hex');
};

function viewProof(raw: string): ProofView | null {
  let d: Record<string, unknown> | null;
  try { d = obj(JSON.parse(raw)); } catch { return null; }
  if (!d || d.schema !== SELECTION_SCHEMA || !isHex(d.hash) || d.hash !== proofHashOf(d)) return null;
  if (!isHex(d.head) || !isStr(d.base) || (d.decision !== 'selected' && d.decision !== 'all')) return null;
  if (!Array.isArray(d.files) || d.files.length > MAX_ENTRIES || !Array.isArray(d.tests) || !Array.isArray(d.e2e)) return null;
  const changed: string[] = [];
  for (const f of d.files) { const o = obj(f); if (!o || !isStr(o.path)) return null; changed.push(o.path); }
  const selected = new Set<string>();
  for (const t of [...d.tests, ...d.e2e]) { const o = obj(t); if (!o || !isStr(o.path)) return null; selected.add(o.path); }
  // Only a merge-depth proof carries the "merge" block; dev-depth selection is narrower by design, so its skips are not misses.
  return { hash: d.hash, base: d.base, head: d.head, decision: d.decision, mergeDepth: obj(d.merge) !== null, changed, selected };
}

/** Proof files from a mix of files and folders (one level deep, plain files only). Bad ones are counted, not trusted. */
export function loadProofs(cwd: string, paths: string[]): { proofs: ProofView[]; ignored: number } {
  const files: string[] = [];
  let ignored = 0;
  for (const p of paths) {
    const abs = resolve(cwd, p);
    let st;
    try { st = lstatSync(abs); } catch { ignored++; continue; }
    if (st.isDirectory()) {
      for (const n of readdirSync(abs).sort(cmp)) if (n.endsWith('.json')) files.push(join(abs, n));
    } else files.push(abs);
  }
  const seen = new Map<string, ProofView>();
  for (const f of files.slice(0, MAX_PROOF_FILES)) {
    try {
      const st = lstatSync(f);
      if (!st.isFile() || st.size > MAX_PROOF_BYTES) { ignored++; continue; }
      const v = viewProof(readFileSync(f, 'utf8'));
      if (v) seen.set(v.hash, v); else ignored++;
    } catch { ignored++; }
  }
  if (files.length > MAX_PROOF_FILES) ignored += files.length - MAX_PROOF_FILES;
  return { proofs: [...seen.values()].sort((a, b) => cmp(a.hash, b.hash)), ignored };
}

const isAncestor = (cwd: string, commit: string, of: string): boolean => {
  try { execFileSync('git', ['merge-base', '--is-ancestor', commit, of], { cwd, stdio: 'ignore' }); return true; } catch { return false; }
};

const existsAt = (cwd: string, commit: string, file: string): boolean => {
  try { execFileSync('git', ['cat-file', '-e', `${commit}:${file}`], { cwd, stdio: 'ignore' }); return true; } catch { return false; }
};

/** What findMisses left out and why, so a gap (squash merges, other depths) is visible instead of silent. */
export interface MissStats { notMergeDepth: number; outsideHistory: number; alreadyCovered: number }

/**
 * Tests that failed in the nightly although a retained merge-depth proof, for a change already in the nightly's history,
 * left them out. With `previous` (the last green nightly before this one) a proof it already covered is skipped, and a test
 * that did not exist at the proof's head cannot have been missed by it.
 */
export function findMisses(cwd: string, nightly: Nightly, proofs: ProofView[], opts: { previous?: Nightly | null; stats?: MissStats } = {}): Miss[] {
  const out: Miss[] = [];
  if (!nightly.failing.length) return out;
  const stats = opts.stats ?? { notMergeDepth: 0, outsideHistory: 0, alreadyCovered: 0 };
  const reaches = new Map<string, boolean>();
  for (const p of proofs) {
    // An "all" decision ran everything, so nothing was skipped.
    if (p.decision !== 'selected') continue;
    if (!p.mergeDepth) { stats.notMergeDepth++; continue; }
    const missed = nightly.failing.filter((t) => !p.selected.has(t));
    if (!missed.length) continue;
    if (!reaches.has(p.head)) reaches.set(p.head, isAncestor(cwd, p.head, nightly.sha));
    if (!reaches.get(p.head)) { stats.outsideHistory++; continue; }
    if (opts.previous?.green && isAncestor(cwd, p.head, opts.previous.sha)) { stats.alreadyCovered++; continue; }
    for (const test of missed.filter((t) => existsAt(cwd, p.head, t)))
      out.push({ test, proofHash: p.hash, base: p.base, head: p.head, reason: MISS_REASON, changed: [...p.changed].sort(cmp), recordedAt: nightly.recordedAt });
  }
  return out.sort((a, b) => cmp(a.test + a.proofHash, b.test + b.proofHash));
}

const missKey = (m: { test: string; proofHash: string }): string => `${m.test}\0${m.proofHash}`;

/** Misses in the last 30 days, for the "Selection misses in the last 30 days: N" line. */
export const countRecentMisses = (ledger: MissLedger, now: Date): number =>
  ledger.misses.filter((m) => { const t = Date.parse(m.recordedAt); return t <= now.getTime() && t > now.getTime() - MISS_WINDOW_DAYS * DAY; }).length;

/**
 * Pure merge: only ever adds. New misses join the ledger, each adds a learned edge, and two or more misses in one package
 * folder within 30 days run that whole package until recordedAt + runAllDays.
 */
export function applyMisses(cwd: string, ledger: MissLedger, learned: LearnedEdges, found: Miss[], runAllDays: number): { ledger: MissLedger; learned: LearnedEdges; added: number } {
  const have = new Set(ledger.misses.map(missKey));
  const fresh = found.filter((m) => !have.has(missKey(m)));
  const misses = [...ledger.misses, ...fresh];

  const edges = new Map(learned.edges.map((e) => [e.test, new Set(e.from)]));
  for (const m of found) {
    const from = edges.get(m.test) ?? new Set<string>();
    for (const f of m.changed) from.add(f);
    edges.set(m.test, from);
  }

  const runAll = new Map(learned.runAll.map((r) => [r.package, r.runAllUntil]));
  // Root-level tests belong to the package ".", so they get a window too.
  const pkgOf = (test: string): string => ownerDir(cwd, test) || ROOT_PACKAGE;
  for (const pkg of new Set(found.map((m) => pkgOf(m.test)))) {
    const mine = misses.filter((m) => pkgOf(m.test) === pkg);
    for (const m of found.filter((f) => pkgOf(f.test) === pkg)) {
      const at = Date.parse(m.recordedAt);
      const near = mine.filter((o) => { const t = Date.parse(o.recordedAt); return t <= at && t > at - MISS_WINDOW_DAYS * DAY; });
      // Two different tests, not one flaky test counted twice against two proofs.
      if (new Set(near.map((o) => o.test)).size < 2) continue;
      const until = new Date(at + runAllDays * DAY).toISOString();
      const old = runAll.get(pkg);
      // Never shortens an existing window.
      if (old === undefined || Date.parse(until) > Date.parse(old)) runAll.set(pkg, until);
    }
  }
  return {
    ledger: { schema: MISSES_SCHEMA, misses: misses.sort((a, b) => cmp(a.recordedAt + missKey(a), b.recordedAt + missKey(b))) },
    learned: {
      schema: LEARNED_SCHEMA,
      edges: [...edges].map(([test, from]) => ({ test, from: sortedUnique([...from]) })).sort((a, b) => cmp(a.test, b.test)),
      runAll: [...runAll].map(([pkg, runAllUntil]) => ({ package: pkg, runAllUntil })).sort((a, b) => cmp(a.package, b.package)),
    },
    added: fresh.length,
  };
}

/** Reads a ratchet file from the working tree: absent is empty, present but unreadable is an error (never overwritten). */
export function readRatchetFile<T>(cwd: string, file: string, read: (raw: string | null) => T | null): T {
  const p = joinInside(cwd, file);
  const parsed = read(existsSync(p) ? readFileSync(p, 'utf8') : null);
  if (parsed === null) throw new Error(`${file} exists but is not a valid file of its kind; fix or restore it, Guardrails will not overwrite it`);
  return parsed;
}

export function writeRatchetFile(cwd: string, file: string, body: MissLedger | LearnedEdges): void {
  const p = joinInside(cwd, file);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(body, null, 2)}\n`);
}

// ---- ratchet: the two files may only grow ----

const short = (xs: string[]): string => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? `, and ${xs.length - 3} more` : ''}`;

/** What a change took out of the misses ledger. Empty means it only grew (or stayed). */
export function ledgerLoosening(before: MissLedger, after: MissLedger | null): string[] {
  if (!after) return ['the file was deleted or can no longer be read'];
  // The whole record is compared: rewriting a date to push a miss out of the 30-day count is as loose as deleting it.
  const kept = new Map(after.misses.map((m) => [missKey(m), stableJson(m)]));
  const gone = before.misses.filter((m) => kept.get(missKey(m)) === undefined).map((m) => m.test);
  const edited = before.misses.filter((m) => kept.has(missKey(m)) && kept.get(missKey(m)) !== stableJson(m)).map((m) => m.test);
  return [
    ...(gone.length ? [`removed ${gone.length} miss record(s): ${short(sortedUnique(gone))}`] : []),
    ...(edited.length ? [`changed ${edited.length} miss record(s): ${short(sortedUnique(edited))}`] : []),
  ];
}

/** What a change took out of the learned edges: dropped edges, shrunk source lists, dropped or shortened run-all windows. */
export function learnedLoosening(before: LearnedEdges, after: LearnedEdges | null): string[] {
  if (!after) return ['the file was deleted or can no longer be read'];
  const out: string[] = [];
  const edges = new Map(after.edges.map((e) => [e.test, new Set(e.from)]));
  const dropped = before.edges.filter((e) => !edges.has(e.test)).map((e) => e.test);
  if (dropped.length) out.push(`removed ${dropped.length} learned edge(s): ${short(sortedUnique(dropped))}`);
  for (const e of before.edges) {
    const now = edges.get(e.test);
    const lost = now ? e.from.filter((f) => !now.has(f)) : [];
    if (lost.length) out.push(`${e.test}: removed ${lost.length} source file(s) from its learned edge: ${short(sortedUnique(lost))}`);
  }
  const windows = new Map(after.runAll.map((r) => [r.package, r.runAllUntil]));
  for (const r of before.runAll) {
    const now = windows.get(r.package);
    if (now === undefined) out.push(`removed the run-everything window for ${r.package}`);
    else if (Date.parse(now) < Date.parse(r.runAllUntil)) out.push(`${r.package}: run-everything window ends earlier (${r.runAllUntil} -> ${now})`);
  }
  return out;
}

/** Both files at once, for the weakening check. Files absent on base have nothing to protect. An unreadable base copy is skipped. */
export function ratchetChanges(files: { misses: string; learned: string }, base: (f: string) => string | null, head: (f: string) => string | null): { file: string; what: string }[] {
  const out: { file: string; what: string }[] = [];
  const bm = base(files.misses);
  const bl = base(files.learned);
  const m = bm === null ? null : readMisses(bm);
  const l = bl === null ? null : readLearnedEdges(bl);
  const hm = head(files.misses);
  const hl = head(files.learned);
  if (m) for (const what of ledgerLoosening(m, hm === null ? null : readMisses(hm))) out.push({ file: files.misses, what });
  if (l) for (const what of learnedLoosening(l, hl === null ? null : readLearnedEdges(hl))) out.push({ file: files.learned, what });
  return out;
}
