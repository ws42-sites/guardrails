import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_FILE, CONFIG_MD, loadConfig, type GuardrailsConfig } from '../config.js';
import { listFiles, matchesAny } from '../util.js';
import { holdRoot, readRepoText, safeWrite, sanitise } from './evidence.js';
import { PRODUCERS } from './producers.js';
import {
  CONFIRMATIONS_FILE, PROPOSALS_FILE, PROPOSALS_FORMAT, canonicalJson, identityOf, proposalSchema, scanFileSchema, sha256, skippedSchema, stamp,
  type Producer, type Proposal, type ScanFile, type Skipped,
} from './schema.js';

const SOURCE_ORDER = { imported: 0, observed: 1, inferred: 2 } as const;
const MAX_PROPOSALS = 500;
const MAX_SKIPPED = 200;
const MAX_NOTES = 50;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (xs: string[]) => canonicalJson([...xs].sort());

export function gitRevision(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Proposal ids a human already accepted or rejected, so a rescan does not ask again. */
export function decided(cwd: string): { accepted: Set<string>; rejected: Set<string>; rejectedKeys: Set<string> } {
  // rejectedKeys is what a rejected proposal was about (its identity), so a nearby edit that changes its id does not bring it back.
  const out = { accepted: new Set<string>(), rejected: new Set<string>(), rejectedKeys: new Set<string>() };
  const text = readRepoText(cwd, CONFIRMATIONS_FILE);
  for (const line of (text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as { accepted?: { id?: unknown }[]; rejected?: unknown[]; rejectedKeys?: unknown[] };
      for (const a of e.accepted ?? []) if (typeof a?.id === 'string') out.accepted.add(a.id);
      for (const r of e.rejected ?? []) if (typeof r === 'string') out.rejected.add(r);
      for (const r of e.rejectedKeys ?? []) if (typeof r === 'string') out.rejectedKeys.add(r);
    } catch {
      // A damaged line hides nothing: at worst a decided proposal is asked about again.
    }
  }
  return out;
}

/** True when the config already holds what the proposal would add. */
export function inConfig(cfg: GuardrailsConfig, p: Proposal): boolean {
  switch (p.kind) {
    case 'spec':
      return Object.hasOwn(cfg.specs.items, p.fragment.id);
    case 'journey':
      return Object.hasOwn(cfg.journeys.items, p.fragment.id);
    case 'lock.path':
      return cfg.lock.paths.includes(p.fragment.path) || matchesAny(p.fragment.path, cfg.lock.paths);
    case 'tier':
      return (['T1', 'T2', 'T3'] as const).some((t) => cfg.tiers[t].includes(p.fragment.glob));
    case 'architecture.forbidden': {
      const f = p.fragment;
      // Same from/to is the same boundary. A name alone is not: a rule edited in its source tool keeps its name, and the change must be offered again.
      return cfg.architecture.forbidden.some((r) => sorted(r.from) === sorted(f.from) && sorted(r.to) === sorted(f.to));
    }
  }
}

/** Is the saved list out of date? A list saved with --all is judged against an --all scan, so rejected items do not look like change. */
export function isStale(cwd: string, savedDigest: string, opts: ScanOptions = {}): boolean {
  if (digestOf(serialise(scanRepo(cwd, opts))) === savedDigest) return false;
  // Only a rejected proposal can make an --all scan differ from the default one, so skip the second scan when none exists.
  if (!hasRejections(cwd)) return true;
  return digestOf(serialise(scanRepo(cwd, { ...opts, all: true }))) !== savedDigest;
}

/** isStale for a long-lived server: the same answer, but the event loop gets a turn between producers. */
export async function isStaleAsync(cwd: string, savedDigest: string, opts: ScanOptions = {}): Promise<boolean> {
  if (digestOf(serialise(await scanRepoAsync(cwd, opts))) === savedDigest) return false;
  if (!hasRejections(cwd)) return true;
  return digestOf(serialise(await scanRepoAsync(cwd, { ...opts, all: true }))) !== savedDigest;
}

function hasRejections(cwd: string): boolean {
  const d = decided(cwd);
  return d.rejected.size > 0 || d.rejectedKeys.size > 0;
}

/** True when the project has guardrails.md but no guardrails.config.json: confirm only writes the JSON, so it cannot add anything there. */
export const mdOnly = (cwd: string): boolean => existsSync(join(cwd, CONFIG_MD)) && !existsSync(join(cwd, CONFIG_FILE));

export interface ScanOptions {
  /** Include proposals a human rejected before. */
  all?: boolean;
  producers?: Producer[];
}

/** Run every producer over the repo. Reads only; writes nothing. */
export function scanRepo(cwd: string, opts: ScanOptions = {}): ScanFile {
  const steps = scanSteps(cwd, opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** The same scan for the MCP server: the event loop gets a turn between producers, so pings and cancellations are answered mid-scan. */
export async function scanRepoAsync(cwd: string, opts: ScanOptions = {}): Promise<ScanFile> {
  const steps = scanSteps(cwd, opts);
  try {
    let step = steps.next();
    while (!step.done) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      step = steps.next();
    }
    return step.value;
  } finally {
    steps.return(undefined as never);
  }
}

// One body for both drivers; it yields after the file listing and after each producer.
function* scanSteps(cwd: string, opts: ScanOptions): Generator<void, ScanFile> {
  // The repo root is resolved once per scan, not once per file read.
  const release = holdRoot(cwd);
  try {
    return yield* scanBody(cwd, opts);
  } finally {
    release();
  }
}

function* scanBody(cwd: string, opts: ScanOptions): Generator<void, ScanFile> {
  const config = loadConfig(cwd);
  const ctx = { cwd, config, files: listFiles(cwd), revision: gitRevision(cwd) };
  const seen = decided(cwd);
  yield;
  const byId = new Map<string, Proposal>();
  const skipped: Skipped[] = [];
  const notes: string[] = [];
  let partial = false;
  if (mdOnly(cwd)) notes.push(`This project has ${CONFIG_MD} but no ${CONFIG_FILE}, and confirm only writes ${CONFIG_FILE}. To use these proposals, add the rules you accept to ${CONFIG_MD} by hand, or create ${CONFIG_FILE} first.`);
  for (const producer of opts.producers ?? PRODUCERS) {
    yield;
    try {
      const r = producer.run(ctx);
      for (const d of r.proposals) {
        const p = stamp(d);
        // A producer bug must surface here as a note, not later when a human confirms.
        const ok = proposalSchema.safeParse(p);
        if (!ok.success) {
          partial = true;
          notes.push(sanitise(`${producer.name} built an invalid proposal (${ok.error.issues[0]?.path.join('.')}: ${ok.error.issues[0]?.message}); it was dropped.`, 300));
        } else if (!byId.has(p.id)) byId.set(p.id, p);
      }
      for (const raw of r.skipped ?? []) {
        // Same rule as drafts: one bad entry becomes a note, never a crash at the final parse.
        const ok = skippedSchema.safeParse({ ...raw, tool: sanitise(String(raw?.tool ?? ''), 60), reason: sanitise(String(raw?.reason ?? ''), 300) });
        if (ok.success) skipped.push(ok.data);
        else {
          partial = true;
          notes.push(sanitise(`${producer.name} reported an unreadable rule that could not be shown (${ok.error.issues[0]?.path.join('.')}: ${ok.error.issues[0]?.message}); it was dropped.`, 300));
        }
      }
      notes.push(...(r.notes ?? []).map((n) => sanitise(n, 300)).filter(Boolean));
      partial ||= !!r.partial;
    } catch (e) {
      partial = true;
      notes.push(sanitise(`${producer.name} failed: ${e instanceof Error ? e.message : String(e)}`, 300));
    }
  }
  const proposals = [...byId.values()]
    .filter((p) => !inConfig(config, p) && !seen.accepted.has(p.id) && (opts.all || !(seen.rejected.has(p.id) || seen.rejectedKeys.has(identityOf(p)))))
    .sort((a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || cmp(a.kind, b.kind) || cmp(a.id, b.id));
  const cut = (n: number, max: number, what: string) => {
    if (n <= max) return;
    partial = true;
    // First, so the notes cap can never hide that the scan was cut short.
    notes.unshift(`${n - max} more ${what} were found than fit in one scan; confirm these, then scan again.`);
  };
  cut(proposals.length, MAX_PROPOSALS, 'proposals');
  cut(skipped.length, MAX_SKIPPED, 'unreadable rules');
  return scanFileSchema.parse({
    format: PROPOSALS_FORMAT,
    revision: ctx.revision,
    partial,
    notes: notes.slice(0, MAX_NOTES),
    proposals: proposals.slice(0, MAX_PROPOSALS),
    skipped: skipped.slice(0, MAX_SKIPPED),
  });
}

/** Exactly the bytes written to disk; the digest a human confirms is over these. */
export const serialise = (file: ScanFile): string => `${JSON.stringify(file, null, 2)}\n`;
export const digestOf = (text: string): string => sha256(text);

/** Same content, same digest: two scans of an unchanged repo agree. */
export const sameProposal = (a: Proposal, b: Proposal): boolean => canonicalJson(a) === canonicalJson(b);

export function writeScan(cwd: string, file: ScanFile): { path: string; digest: string } {
  const text = serialise(file);
  // The proposals file is a local review cache: keep it out of commits and so out of every check.
  const ignore = '.guardrails/.gitignore';
  const current = readRepoText(cwd, ignore);
  // Never replace an ignore file we could not read (a link, or oversized): that would drop the owner's entries.
  if (current === null && existsSync(join(cwd, ignore))) throw new Error(`${ignore} is not a plain file under 1 MB; fix it, then run "npx guardrails scan" again.`);
  const body = current ?? '';
  if (!body.split(/\r?\n/).includes('proposals.json'))
    safeWrite(cwd, ignore, `${body}${body && !body.endsWith('\n') ? '\n' : ''}proposals.json\n`);
  safeWrite(cwd, PROPOSALS_FILE, text);
  return { path: PROPOSALS_FILE, digest: digestOf(text) };
}

export function readScan(cwd: string): { file: ScanFile; text: string; digest: string } | null {
  if (!existsSync(join(cwd, PROPOSALS_FILE))) return null;
  const text = readRepoText(cwd, PROPOSALS_FILE);
  if (text === null) throw new Error(`${PROPOSALS_FILE} is not a plain file under 1 MB. Delete it and run "npx guardrails scan" again.`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${PROPOSALS_FILE} is not valid JSON. Run "npx guardrails scan" again.`);
  }
  const parsed = scanFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${PROPOSALS_FILE} is not a valid ${PROPOSALS_FORMAT} file. Run "npx guardrails scan" again.`);
  return { file: parsed.data, text, digest: digestOf(text) };
}
