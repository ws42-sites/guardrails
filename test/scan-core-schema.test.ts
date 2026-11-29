import { describe, expect, it } from 'vitest';
import { PROPOSALS_FORMAT, canonicalJson, proposalId, proposalSchema, scanFileSchema, stamp } from '../src/scan/schema.js';
import { EVIDENCE, journeyDraft, lockDraft, specDraft } from './helpers/scan-core.js';

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 proposalId is stable across key order', () => {
    const a = proposalId('spec', { id: 'X-1', tier: 'T1', behaviour: 'b' });
    const b = proposalId('spec', { behaviour: 'b', tier: 'T1', id: 'X-1' });
    expect(a).toBe(b);
    expect(a).toMatch(/^p-[0-9a-f]{12}$/);
    expect(canonicalJson({ b: [{ z: 1, a: 2 }], a: 1 })).toBe('{"a":1,"b":[{"a":2,"z":1}]}');
  });

  it('SCAN-01 proposalId changes when any fragment field or the kind changes', () => {
    const f = { id: 'X-1', tier: 'T1', behaviour: 'b' };
    const base = proposalId('spec', f);
    expect(proposalId('spec', { ...f, id: 'X-2' })).not.toBe(base);
    expect(proposalId('spec', { ...f, tier: 'T2' })).not.toBe(base);
    expect(proposalId('spec', { ...f, behaviour: 'c' })).not.toBe(base);
    expect(proposalId('tier', f)).not.toBe(base);
  });

  it('SCAN-01 stamp gives a draft the id its content hashes to, and the stamped proposal validates', () => {
    const p = stamp(specDraft('X-1'));
    expect(p.id).toBe(proposalId('spec', p.fragment));
    expect(proposalSchema.safeParse(p).success).toBe(true);
    expect(proposalSchema.safeParse(stamp(journeyDraft('CUJ-ONE'))).success).toBe(true);
  });

  it('SCAN-01 proposalSchema rejects an id that does not match its content', () => {
    const p = stamp(lockDraft('docs/**'));
    const r = proposalSchema.safeParse({ ...p, fragment: { path: 'other/**' } });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('id does not match');
    expect(proposalSchema.safeParse({ ...p, id: 'p-000000000000' }).success).toBe(false);
  });

  it('SCAN-01 proposalSchema rejects an inferred proposal that is pre-ticked', () => {
    const inferred = stamp(specDraft('X-1', { source: 'inferred', recommended: true }));
    const r = proposalSchema.safeParse(inferred);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('never pre-ticked');
    expect(proposalSchema.safeParse(stamp(specDraft('X-1', { source: 'inferred', recommended: false }))).success).toBe(true);
  });

  it('SCAN-01 proposalSchema rejects extra keys on the proposal, fragment and evidence', () => {
    const p = stamp(lockDraft('docs/**'));
    expect(proposalSchema.safeParse({ ...p, bonus: 1 }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...p, fragment: { path: 'docs/**', extra: 1 } }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...p, evidence: [{ ...EVIDENCE, extra: 1 }] }).success).toBe(false);
  });

  it('SCAN-01 proposalSchema rejects over-long text and bad evidence', () => {
    const long = stamp(specDraft('X-1', { title: 'x'.repeat(301) }));
    expect(proposalSchema.safeParse(long).success).toBe(false);
    const wideBehaviour = stamp({ ...specDraft('X-1'), fragment: { id: 'X-1', tier: 'T1', behaviour: 'b'.repeat(301) } } as never);
    expect(proposalSchema.safeParse(wideBehaviour).success).toBe(false);
    const p = stamp(lockDraft('docs/**'));
    expect(proposalSchema.safeParse({ ...p, evidence: [] }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...p, evidence: [{ ...EVIDENCE, line: 5, endLine: 2 }] }).success).toBe(false);
    expect(proposalSchema.safeParse({ ...p, evidence: [{ ...EVIDENCE, hash: 'nothex' }] }).success).toBe(false);
  });

  it('SCAN-01 scanFileSchema rejects a wrong format and accepts the current one', () => {
    const file = { format: PROPOSALS_FORMAT, revision: 'abc', partial: false, notes: [], proposals: [], skipped: [] };
    expect(scanFileSchema.safeParse(file).success).toBe(true);
    expect(scanFileSchema.safeParse({ ...file, format: 'guardrails.proposals/2' }).success).toBe(false);
    expect(scanFileSchema.safeParse({ ...file, extra: true }).success).toBe(false);
  });
});
