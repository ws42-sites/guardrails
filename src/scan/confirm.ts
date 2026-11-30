import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { key, readBaseline, writeBaseline, type BaselineEntry } from '../baseline.js';
import { CONFIG_FILE, CONFIG_MD, loadConfig, type GuardrailsConfig } from '../config.js';
import { configFromSources } from '../config-md.js';
import { assertHuman, currentUser } from '../journeys.js';
import { BASELINEABLE, collect, effectiveMode } from '../runner.js';
import type { Violation } from '../types.js';
import { readRepoText, safeWrite } from './evidence.js';
import { inConfig, readScan, sameProposal, scanRepo } from './index.js';
import { CONFIRMATIONS_FILE, SCAN_PRODUCER, canonicalJson, identityOf, sha256, type Producer, type Proposal, type ScanFile } from './schema.js';

export class ConfirmError extends Error {}

export interface ConfirmOptions {
  accept: string[];
  reject?: string[];
  digest: string;
  by?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  producers?: Producer[];
}
export interface ConfirmResult {
  accepted: Proposal[];
  alreadyPresent: string[];
  rejected: string[];
  baselined: number;
  baselineError?: string;
  configChanged: boolean;
  by: string;
  logFile: string;
}

/** 'recommended' is every pre-ticked proposal; anything else must be an exact id from the reviewed file. */
export function selectIds(file: ScanFile, tokens: string[]): string[] {
  const known = new Set(file.proposals.map((p) => p.id));
  const wanted = new Set<string>();
  for (const t of tokens) {
    if (t === 'recommended') {
      for (const p of file.proposals) if (p.recommended && p.source !== 'inferred') wanted.add(p.id);
    } else if (known.has(t)) wanted.add(t);
    else throw new ConfirmError(`${t} is not one of the reviewed proposals. Run npx guardrails proposals to see the current ids.`);
  }
  return file.proposals.filter((p) => wanted.has(p.id)).map((p) => p.id);
}

// Raw config JSON is edited as plain data so every key the owner wrote survives untouched.
type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const addUnique = (list: string[], v: string) => (list.includes(v) ? list : [...list, v]);

// Arrays in guardrails.config.json replace the same arrays in guardrails.md, so seed them from the effective config
// (md included) the first time the JSON takes over one; otherwise one added entry would drop the owner's own.
function merge(raw: Raw, p: Proposal, current: GuardrailsConfig): void {
  switch (p.kind) {
    case 'lock.path': {
      raw.lock ??= {};
      // Absent means "the built-in locks"; start from them so one added path never drops the defaults.
      raw.lock.paths = addUnique(raw.lock.paths ?? current.lock.paths, p.fragment.path);
      return;
    }
    case 'tier': {
      const t = p.fragment.tier;
      raw.tiers ??= {};
      raw.tiers[t] = addUnique(raw.tiers[t] ?? current.tiers[t], p.fragment.glob);
      return;
    }
    case 'architecture.forbidden': {
      raw.architecture ??= {};
      const list: Raw[] = (raw.architecture.forbidden ??= current.architecture.forbidden.map((r) => ({ ...r })));
      const { except, ...rest } = p.fragment;
      // Names come from list positions in the other tool, so a taken name can be a different rule. Keep both, never drop one.
      const taken = list.some((r) => r?.name === rest.name);
      const name = taken ? `${rest.name}~${sha256(canonicalJson({ from: rest.from, to: rest.to, except })).slice(0, 6)}` : rest.name;
      list.push(except ? { ...rest, name, except } : { ...rest, name });
      return;
    }
    case 'spec': {
      raw.specs ??= {};
      raw.specs.items ??= {};
      if (!Object.hasOwn(raw.specs.items, p.fragment.id)) raw.specs.items[p.fragment.id] = { tier: p.fragment.tier, behaviour: p.fragment.behaviour };
      return;
    }
    case 'journey': {
      raw.journeys ??= {};
      raw.journeys.items ??= {};
      const { id, ...j } = p.fragment;
      if (Object.hasOwn(raw.journeys.items, id)) return;
      // Always unapproved: only `guardrails journeys approve` makes a journey count.
      raw.journeys.items[id] = {
        ...j,
        approved: false,
        provenance: 'inferred',
        source: { by: SCAN_PRODUCER, inputs: [...new Set(p.evidence.map((e) => e.path))] },
      };
    }
  }
}

const arch1 = (vs: Violation[]) => vs.filter((v) => v.rule === 'ARCH-1');
const collectArch = async (cwd: string) => arch1((await collect({ cwd, base: null, only: ['arch'], knip: false, clockShift: false, mutation: false })).violations);

/** The one write path from proposals into guardrails.config.json. Human-only; validates everything before it writes anything. */
export async function confirmProposals(cwd: string, opts: ConfirmOptions): Promise<ConfirmResult> {
  try {
    assertHuman(opts.env ?? process.env, 'guardrails confirm');
  } catch (e) {
    throw new ConfirmError(e instanceof Error ? e.message : String(e));
  }
  const accept = opts.accept ?? [];
  const reject = opts.reject ?? [];
  if (!accept.length && !reject.length) throw new ConfirmError('Nothing to confirm. Pass --accept <ids|recommended> and/or --reject <ids>.');

  let reviewed;
  try {
    reviewed = readScan(cwd);
  } catch (e) {
    throw new ConfirmError(e instanceof Error ? e.message : String(e));
  }
  if (!reviewed) throw new ConfirmError('No proposals yet. Run npx guardrails scan, then npx guardrails proposals.');
  // The digest ties this confirm to the exact bytes the human was shown.
  if (!opts.digest) throw new ConfirmError('confirm needs the digest from npx guardrails proposals. Run npx guardrails proposals and copy the confirm command it prints.');
  if (!/^[0-9a-f]{64}$/i.test(opts.digest) || opts.digest.toLowerCase() !== reviewed.digest)
    throw new ConfirmError('The proposals changed after they were reviewed. Run npx guardrails proposals again and use the new command.');

  const acceptIds = selectIds(reviewed.file, accept);
  const rejectIds = selectIds(reviewed.file, reject);
  if (!acceptIds.length && !rejectIds.length && accept.includes('recommended'))
    throw new ConfirmError('Nothing is recommended. Pick items by ID: npx guardrails confirm --accept <id> --digest <digest>.');
  const both = acceptIds.find((id) => rejectIds.includes(id));
  if (both) throw new ConfirmError(`${both} is in both the accept and reject lists. Pick one.`);

  let current;
  let fresh;
  try {
    current = loadConfig(cwd);
    // The proposals file is only a cache anyone could edit: accept what a fresh scan of the repo reproduces, nothing else.
    fresh = scanRepo(cwd, { all: true, producers: opts.producers });
  } catch (e) {
    throw new ConfirmError(e instanceof Error ? e.message : String(e));
  }
  const freshById = new Map(fresh.proposals.map((p) => [p.id, p]));
  const toAdd: Proposal[] = [];
  const alreadyPresent: string[] = [];
  for (const p of reviewed.file.proposals.filter((x) => acceptIds.includes(x.id))) {
    if (inConfig(current, p)) alreadyPresent.push(p.id);
    else {
      const again = freshById.get(p.id);
      if (!again || !sameProposal(p, again))
        throw new ConfirmError(`${p.id} no longer matches the project (the repo changed or the proposals file was edited). Run npx guardrails scan, then npx guardrails proposals, again.`);
      toAdd.push(p);
    }
  }

  const by = currentUser(cwd, opts.by);
  if (!by) throw new ConfirmError('Pass --by <name>: confirmations record who decided.');

  const configPath = join(cwd, CONFIG_FILE);
  let rawText: string | null = null;
  if (existsSync(configPath)) {
    rawText = readRepoText(cwd, CONFIG_FILE);
    if (rawText === null) throw new ConfirmError(`${CONFIG_FILE} is not a plain file under 1 MB (a link, perhaps). Fix that, then confirm again.`);
  } else if (toAdd.length) {
    throw new ConfirmError(`Confirm writes ${CONFIG_FILE}, but this project only has ${CONFIG_MD}. Add the accepted rules to ${CONFIG_MD} by hand, or create ${CONFIG_FILE} first.`);
  }
  let logText = '';
  if (existsSync(join(cwd, CONFIRMATIONS_FILE))) {
    const t = readRepoText(cwd, CONFIRMATIONS_FILE);
    if (t === null) throw new ConfirmError(`${CONFIRMATIONS_FILE} is not a plain file under 1 MB. Fix that, then confirm again.`);
    logText = t;
  }

  let merged: Raw | null = null;
  if (rawText !== null && toAdd.length) {
    let raw: Raw;
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw new ConfirmError(`${CONFIG_FILE} is not valid JSON. Fix it, then confirm again.`);
    }
    try {
      for (const p of toAdd) merge(raw, p, current);
      // Validate what loadConfig will really see: guardrails.md underneath, the edited JSON on top.
      const md = existsSync(join(cwd, CONFIG_MD)) ? readRepoText(cwd, CONFIG_MD) : null;
      configFromSources(md, JSON.stringify(raw));
    } catch (e) {
      throw new ConfirmError(`The result would not be a valid config: ${e instanceof Error ? e.message : String(e)}\nNothing was changed.`);
    }
    merged = raw;
  }

  // Baseline needs the violations that exist before the new rules do; the rule name in a violation is lossy, so the new ones are the difference.
  const addedBoundary = toAdd.some((p) => p.kind === 'architecture.forbidden');
  const wantBaseline = addedBoundary && BASELINEABLE.has('ARCH-1') && effectiveMode('ARCH-1', current.rules) !== 'off';
  let before: Violation[] | null = null;
  let baselineError: string | undefined;
  const baselineFailed = (e: unknown) => `The new rules were saved, but their existing violations could not be baselined (${e instanceof Error ? e.message : String(e)}). Run "guardrails baseline" to record them.`;
  if (wantBaseline) {
    try {
      before = await collectArch(cwd);
    } catch (e) {
      baselineError = baselineFailed(e);
    }
  }

  let configChanged = false;
  if (merged) {
    const out = `${JSON.stringify(merged, null, 2)}\n`;
    if (canonicalJson(JSON.parse(rawText as string)) !== canonicalJson(merged)) {
      try {
        safeWrite(cwd, CONFIG_FILE, out);
      } catch (e) {
        throw new ConfirmError(e instanceof Error ? e.message : String(e));
      }
      configChanged = true;
    }
  }

  const at = (opts.now ?? (() => new Date()))().toISOString();
  const line = JSON.stringify({
    at,
    by,
    revision: reviewed.file.revision,
    digest: opts.digest.toLowerCase(),
    accepted: toAdd.map((p) => ({ id: p.id, kind: p.kind, source: p.source, tool: p.tool, fragment: p.fragment, evidence: p.evidence })),
    alreadyPresent,
    rejected: rejectIds,
    // What each rejected proposal was about, so the rejection holds when a nearby edit changes its id.
    rejectedKeys: reviewed.file.proposals.filter((p) => rejectIds.includes(p.id)).map(identityOf),
  });
  try {
    safeWrite(cwd, CONFIRMATIONS_FILE, `${logText}${logText && !logText.endsWith('\n') ? '\n' : ''}${line}\n`);
  } catch (e) {
    // The config is already saved; say so, because the decision is not in the log and a rerun will only report "already there".
    throw new ConfirmError(`${configChanged ? `${CONFIG_FILE} was updated, but ` : ''}the decision could not be logged (${e instanceof Error ? e.message : String(e)}). Fix that, then run confirm again.`);
  }

  let baselined = 0;
  if (before && configChanged) {
    try {
      const had = new Set(before.map(key));
      const added = arch1(await collectArch(cwd)).filter((v) => !had.has(key(v)));
      const file = loadConfig(cwd).baselineFile;
      const old = readBaseline(cwd, file);
      const known = new Set(old.entries.map(key));
      const entries: BaselineEntry[] = [...old.entries];
      for (const v of added) {
        if (known.has(key(v))) continue;
        known.add(key(v));
        entries.push({ rule: v.rule, file: v.file, fingerprint: v.fingerprint, message: v.message.slice(0, 160) });
        baselined++;
      }
      // Same order `ratchet` writes, so the file stays diff-friendly.
      entries.sort((a, b) => (a.rule + a.file + a.fingerprint).localeCompare(b.rule + b.file + b.fingerprint));
      if (baselined) writeBaseline(cwd, file, { version: 1, entries });
    } catch (e) {
      baselined = 0;
      baselineError = baselineFailed(e);
    }
  }

  return { accepted: toAdd, alreadyPresent, rejected: rejectIds, baselined, ...(baselineError ? { baselineError } : {}), configChanged, by, logFile: CONFIRMATIONS_FILE };
}
