import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GuardrailsConfig } from '../config.js';

// Scan proposals are advisory: checks never read them, and only `guardrails confirm` (human-only) turns them into config.
export const PROPOSALS_FORMAT = 'guardrails.proposals/1';
export const PROPOSALS_FILE = '.guardrails/proposals.json';
export const CONFIRMATIONS_FILE = '.guardrails/confirmations.jsonl';
/** Recorded as a scanned journey's source.by, so it stays an untrusted, inferred draft. */
export const SCAN_PRODUCER = 'guardrails scan';

const text = (max: number) => z.string().min(1).max(max);
const glob = text(300);
const tier = z.enum(['T1', 'T2', 'T3']);

export const evidenceSchema = z
  .object({
    path: text(512),
    line: z.number().int().positive(),
    endLine: z.number().int().positive(),
    /** sha256 of the cited lines, CR stripped and joined with \n. */
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    /** Sanitised first cited line, for display only. */
    excerpt: z.string().max(240),
  })
  .strict()
  .refine((e) => e.endLine >= e.line, 'endLine is before line');

const common = {
  id: z.string().regex(/^p-[0-9a-f]{12}$/),
  source: z.enum(['imported', 'observed', 'inferred']),
  confidence: z.enum(['high', 'medium', 'low']),
  /** Pre-ticked: included by `confirm --accept recommended`. Never true for inferred proposals. */
  recommended: z.boolean(),
  /** The tool or signal that produced it, e.g. "dependency-cruiser", "CODEOWNERS", "test titles". */
  tool: text(60),
  /** One plain sentence written by Guardrails; repo text inside it is sanitised. */
  title: text(300),
  detail: z.string().max(600).optional(),
  evidence: z.array(evidenceSchema).min(1).max(5),
};

const forbiddenFragment = z
  .object({ name: text(120), from: z.array(glob).min(1), to: z.array(glob).min(1), except: z.array(glob).min(1).optional(), message: text(300) })
  .strict();
const journeyFragment = z
  .object({
    id: text(40),
    title: z.string().min(10).max(300),
    priority: z.enum(['P0', 'P1', 'P2']),
    steps: z.array(z.string().min(3).max(300)).min(1).max(20),
    specs: z.array(text(40)).max(20),
    routes: z.array(text(300)).max(20),
  })
  .strict();

const proposalUnion = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('architecture.forbidden'), fragment: forbiddenFragment }).strict(),
  z.object({ ...common, kind: z.literal('lock.path'), fragment: z.object({ path: glob }).strict() }).strict(),
  z.object({ ...common, kind: z.literal('tier'), fragment: z.object({ tier, glob }).strict() }).strict(),
  z.object({ ...common, kind: z.literal('spec'), fragment: z.object({ id: text(40), tier, behaviour: z.string().min(3).max(300) }).strict() }).strict(),
  z.object({ ...common, kind: z.literal('journey'), fragment: journeyFragment }).strict(),
]);

export const proposalSchema = proposalUnion.superRefine((p, ctx) => {
  if (p.source === 'inferred' && p.recommended) ctx.addIssue({ code: 'custom', path: ['recommended'], message: 'inferred proposals are never pre-ticked' });
  if (p.id !== proposalId(p.kind, p.fragment)) ctx.addIssue({ code: 'custom', path: ['id'], message: 'id does not match the proposal content' });
});

export const skippedSchema = z
  .object({
    tool: text(60),
    /** Why it did not become a proposal, in plain words. */
    reason: text(300),
    evidence: evidenceSchema,
  })
  .strict();

export const scanFileSchema = z
  .object({
    format: z.literal(PROPOSALS_FORMAT),
    revision: text(64),
    partial: z.boolean(),
    notes: z.array(text(300)).max(50),
    proposals: z.array(proposalSchema).max(500),
    skipped: z.array(skippedSchema).max(200),
  })
  .strict();

export type Evidence = z.infer<typeof evidenceSchema>;
export type Proposal = z.infer<typeof proposalUnion>;
export type ProposalKind = Proposal['kind'];
export type Skipped = z.infer<typeof skippedSchema>;
export type ScanFile = z.infer<typeof scanFileSchema>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A proposal before its content id is stamped. Producers return these. */
export type Draft = DistributiveOmit<Proposal, 'id'>;

export interface ScanContext {
  cwd: string;
  config: GuardrailsConfig;
  /** git ls-files -co --exclude-standard, as util.listFiles returns it. */
  files: string[];
  revision: string;
}
export interface ProducerResult {
  proposals: Draft[];
  skipped?: Skipped[];
  notes?: string[];
  /** Set when recall is reduced (a file was unreadable, a format is not supported yet). */
  partial?: boolean;
}
export interface Producer {
  name: string;
  run(ctx: ScanContext): ProducerResult;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}
/** Key-sorted JSON, so equal content always serialises, and hashes, identically. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
/** Content id: the same rule always gets the same id, and any edit to the fragment changes it. */
export const proposalId = (kind: string, fragment: unknown): string => `p-${sha256(canonicalJson({ kind, fragment })).slice(0, 12)}`;
export const stamp = (d: Draft): Proposal => ({ ...d, id: proposalId(d.kind, d.fragment) }) as Proposal;

/**
 * What a proposal is about, with the incidental text (line numbers, titles, step lists) left out, so a person's decision
 * survives a nearby edit. A boundary is its from/to; everything else is its own id, path or glob.
 */
export function identityOf(p: Proposal): string {
  switch (p.kind) {
    case 'architecture.forbidden':
      return `architecture.forbidden:${sha256(canonicalJson({ from: [...p.fragment.from].sort(), to: [...p.fragment.to].sort() })).slice(0, 16)}`;
    case 'spec':
    case 'journey':
      return `${p.kind}:${p.fragment.id}`;
    case 'lock.path':
      return `lock.path:${p.fragment.path}`;
    case 'tier':
      return `tier:${p.fragment.tier}:${p.fragment.glob}`;
  }
}
