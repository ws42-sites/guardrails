import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { affectedTests, releaseSelection, RELEASE_BASE, type Affected, type EdgeKind } from './affected.js';
import type { ReasonCode } from './affected-rules.js';
import type { MergeInfo } from './affected-nightly.js';
import { SELECTION_SCHEMA, stableJson } from './affected-rules.js';

export { SELECTION_SCHEMA };

interface ProofTest { path: string; edge: { kind: EdgeKind; path: string } | null }
export interface SelectionProof {
  schema: typeof SELECTION_SCHEMA; version: string;
  base: string; mergeBase: string | null; head: string | null; configSha256: string;
  files: { path: string; class: string; deleted: boolean }[];
  decision: 'selected' | 'all'; reason: ReasonCode | null; reasonText: string | null;
  tests: ProofTest[]; e2e: ProofTest[];
  counts: { changed: number; tests: number; e2e: number; suiteTests: number; suiteE2e: number };
  /** Merge depth only: the nightly, the time used and the learned edges applied. Absent keeps older proofs byte-identical. */
  merge?: MergeInfo;
  hash: string;
}

const version = (): string => (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const sha = (body: unknown): string => createHash('sha256').update(stableJson(body)).digest('hex');

/** The machine-readable record of one selection. Same inputs always give the same hash: nothing in it is a timestamp. */
export function buildProof(a: Affected): SelectionProof {
  const edgeOf = new Map(a.edges.map((e) => [e.test, { kind: e.kind, path: e.path }]));
  const row = (path: string): ProofTest => ({ path, edge: edgeOf.get(path) ?? null });
  const body = {
    schema: SELECTION_SCHEMA as typeof SELECTION_SCHEMA, version: version(),
    base: a.inputs.base, mergeBase: a.inputs.mergeBase, head: a.inputs.head, configSha256: a.inputs.configSha256,
    files: [...a.files].sort((x, y) => (x.path < y.path ? -1 : 1)),
    decision: a.all ? 'all' as const : 'selected' as const, reason: a.code ?? null, reasonText: a.reason ?? null,
    tests: a.tests.map(row), e2e: a.e2e.map(row),
    counts: { changed: a.changed.length, tests: a.tests.length, e2e: a.e2e.length, suiteTests: a.totals.tests, suiteE2e: a.totals.e2e },
    ...(a.merge ? { merge: a.merge } : {}),
  };
  return { ...body, hash: sha(body) };
}

const WHY: Record<ReasonCode, string> = {
  BASE_UNRESOLVED: 'the base commit could not be found (missing branch, or a shallow clone), so the change cannot be measured',
  GLOBAL_FILE: 'a file that affects every test changed (a lockfile, package.json or a test config)',
  UNRESOLVED_IMPORT: 'an import could not be followed, so it is unknown which tests use the changed code',
  DELETED_SOURCE: 'a source file was deleted, so what used it cannot be traced',
  NO_OWNER: 'a changed file is in a language without an import graph, or is a data file, and no test names it',
  EMPTY_SELECTION: 'source changed but no test was linked to it',
  ABOVE_THRESHOLD: 'the change reaches most of the suite, so running it all is safer and nearly as fast',
  SELECTOR_ERROR: 'the selector failed or timed out, so it fell back to everything',
  DOCS_ONLY: 'only documentation changed',
  RELEASE_DEPTH: 'release depth runs everything, whatever changed',
  NIGHTLY_STALE: 'the last nightly cannot vouch for the base (missing, too old, unrelated history or not trustworthy), so everything runs',
  MISS_RATCHET: 'a package that missed tests before runs in full for a while, or the miss records cannot be read',
};

const HOW: Record<EdgeKind, string> = {
  changed: 'changed itself', import: 'imports', mention: 'mentions', package: 'shares a package folder with', journey: 'covers a journey touched by',
  'nightly-failure': 'failed in the last nightly', learned: 'learned from a past miss',
};

/** One plain line per selected test, or one line saying why everything runs. */
export function explainLines(a: Affected, e2e = false): string[] {
  if (a.all) return [`all tests run: ${WHY[a.code as ReasonCode]} (${a.code}${a.reason ? `: ${a.reason}` : ''})`];
  const edgeOf = new Map(a.edges.map((e) => [e.test, e]));
  const list = e2e ? a.e2e : a.tests;
  if (!list.length) return [`no tests selected${a.code === 'DOCS_ONLY' ? `: ${WHY.DOCS_ONLY}` : ''}`];
  return list.map((t) => {
    const e = edgeOf.get(t);
    const why = !e ? 'selected' : e.kind === 'changed' || e.kind === 'nightly-failure' ? HOW[e.kind] : e.kind === 'learned' ? `${HOW.learned} (${e.path} changed)` : `${HOW[e.kind]} ${e.path} (changed)`;
    return `${t}  runs: ${why}`;
  });
}

/** Recompute from the recorded inputs and list every difference. Empty means the proof reproduces. */
export async function verifyProof(cwd: string, cfg: GuardrailsConfig, file: string, opts: { nightly?: string } = {}): Promise<string[]> {
  let rec: SelectionProof;
  try { rec = JSON.parse(readFileSync(resolve(cwd, file), 'utf8')) as SelectionProof; } catch { return [`${file}: not readable JSON`]; }
  if (rec?.schema !== SELECTION_SCHEMA) return [`${file}: schema is not ${SELECTION_SCHEMA}`];
  const diffs: string[] = [];
  const { hash, ...body } = rec;
  if (sha(body) !== hash) diffs.push('hash: the recorded hash does not match the proof content');
  // The recorded merge base is the exact commit the selection was measured from; the ref name may have moved since.
  const inside = relative(cwd, resolve(cwd, file)).replace(/\\/g, '/');
  // A release proof was never measured from a base, so it is recomputed the same way.
  // A merge-depth proof is recomputed with the time it recorded, so a nightly that has since aged out still reproduces.
  const recordedNow = rec.merge && typeof rec.merge.now === 'string' ? new Date(rec.merge.now) : null;
  if (rec.merge && (!recordedNow || Number.isNaN(recordedNow.getTime()))) return [...diffs, 'merge: the recorded time is not valid'];
  if (rec.merge?.nightly && !opts.nightly) diffs.push('merge: this proof used a nightly status; pass --nightly <file> to recompute it');
  const now = rec.base === RELEASE_BASE ? releaseSelection(cwd, cfg)
    : await affectedTests(cwd, cfg, rec.mergeBase ?? rec.base, { ignore: [inside], ...(recordedNow ? { merge: { nightly: opts.nightly, now: recordedNow } } : {}) });
  const cur = buildProof({ ...now, inputs: { ...now.inputs, base: rec.base } });
  for (const k of ['head', 'mergeBase', 'configSha256', 'decision', 'reason', 'reasonText'] as const) {
    if (cur[k] !== rec[k]) diffs.push(`${k}: recorded ${rec[k] ?? 'none'}, now ${cur[k] ?? 'none'}`);
  }
  if (stableJson(cur.merge ?? null) !== stableJson(rec.merge ?? null)) diffs.push(`merge: recorded ${stableJson(rec.merge ?? null)}, now ${stableJson(cur.merge ?? null)}`);
  const names = (x: { path: string }[] | undefined) => new Set((x ?? []).map((r) => r.path));
  const detail = (x: { path: string; edge?: unknown; class?: unknown; deleted?: unknown }[] | undefined) => new Map((x ?? []).map((r) => [r.path, stableJson(r)]));
  for (const k of ['files', 'tests', 'e2e'] as const) {
    const before = detail(rec[k]);
    const after = detail(cur[k]);
    for (const p of names(cur[k])) if (!before.has(p)) diffs.push(`${k}: ${p} is now included`);
    for (const p of names(rec[k])) if (!after.has(p)) diffs.push(`${k}: ${p} is no longer included`);
    for (const [p, v] of after) if (before.has(p) && before.get(p) !== v) diffs.push(`${k}: ${p} changed (${before.get(p)} -> ${v})`);
  }
  if (!diffs.length && cur.hash !== rec.hash) diffs.push(`hash: recorded ${rec.hash}, now ${cur.hash}`);
  return diffs;
}
