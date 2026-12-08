import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfirmError, selectIds } from '../src/scan/confirm.js';
import { digestOf, scanRepo, serialise } from '../src/scan/index.js';
import { stamp } from '../src/scan/schema.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { confirm, readText, reviewed } from './helpers/scan-confirm.js';
import { fake, ids, lockDraft, specDraft } from './helpers/scan-core.js';

const CFG = 'guardrails.config.json';
const LOG = '.guardrails/confirmations.jsonl';
const D = [specDraft('AA-01', { recommended: true }), specDraft('BB-02'), specDraft('CC-03', { recommended: true })];
const [A1, B2, C3] = ids(D);

describe('CONFIRM-01 confirm is human-only, bound to the reviewed digest, and accepts only what a fresh scan reproduces', () => {
  it('CONFIRM-01 refuses an agent and writes nothing', async () => {
    const { r, digest } = reviewed(D);
    const before = readText(r.dir, CFG);
    await expect(confirm(r.dir, { accept: [A1], digest, env: { GUARDRAILS_AGENT: 'claude-code' } })).rejects.toThrow(/humans only/);
    await expect(confirm(r.dir, { accept: [A1], digest, env: { GUARDRAILS_AGENT: 'claude-code' } })).rejects.toBeInstanceOf(ConfirmError);
    expect([readText(r.dir, CFG), readText(r.dir, LOG)]).toEqual([before, null]);
  });

  it('CONFIRM-01 refuses a wrong, short or stale digest, and takes the right one in any case', async () => {
    const { r, digest, producers } = reviewed(D);
    const mismatch = /changed after they were reviewed/;
    await expect(confirm(r.dir, { accept: [A1], digest: '0'.repeat(64) })).rejects.toThrow(mismatch);
    await expect(confirm(r.dir, { accept: [A1], digest: digest.slice(0, 12) })).rejects.toThrow(mismatch);
    expect(readText(r.dir, LOG)).toBeNull();
    const res = await confirm(r.dir, { accept: [A1], digest: digest.toUpperCase(), producers });
    expect(res.accepted.map((p) => p.id)).toEqual([A1]);
  });

  it('CONFIRM-01 says to scan first when there is no proposals file', async () => {
    const bare = repo().commit();
    await expect(confirm(bare.dir, { accept: ['recommended'], digest: 'a'.repeat(64) })).rejects.toThrow('No proposals yet. Run npx guardrails scan, then npx guardrails proposals.');
    expect(readText(bare.dir, LOG)).toBeNull();
  });

  it('CONFIRM-01 rejects an unknown id by name, an id in both lists, and an empty request', async () => {
    const { r, digest } = reviewed(D);
    await expect(confirm(r.dir, { accept: ['p-000000000000'], digest })).rejects.toThrow('p-000000000000 is not one of the reviewed proposals');
    await expect(confirm(r.dir, { accept: [A1], reject: [A1], digest })).rejects.toThrow(`${A1} is in both`);
    await expect(confirm(r.dir, { accept: [], digest })).rejects.toThrow('Nothing to confirm');
    expect(readText(r.dir, LOG)).toBeNull();
  });

  it('CONFIRM-01 recommended means the pre-ticked proposals only, deduped and in file order', async () => {
    const { r, file, digest, producers } = reviewed([...D, specDraft('DD-04', { source: 'inferred' })]);
    expect(selectIds(file, ['recommended', B2, B2])).toEqual(file.proposals.filter((p) => p.recommended || p.id === B2).map((p) => p.id));
    expect(selectIds(file, ['recommended']).includes(B2)).toBe(false);
    const res = await confirm(r.dir, { accept: ['recommended'], digest, producers });
    expect(res.accepted.map((p) => p.id).sort()).toEqual([A1, C3].sort());
  });

  it('CONFIRM-01 refuses a forged proposal that has a valid id and a matching digest but no reproduction', async () => {
    const { r, file, producers } = reviewed(D);
    const forged = stamp(specDraft('EVIL-01', { recommended: true }));
    const bad = { ...file, proposals: [...file.proposals, forged] };
    writeFileSync(join(r.dir, '.guardrails/proposals.json'), serialise(bad));
    const before = readText(r.dir, CFG);
    await expect(confirm(r.dir, { accept: [forged.id], digest: digestOf(serialise(bad)), producers })).rejects.toThrow(`${forged.id} no longer matches the project`);
    expect([readText(r.dir, CFG), readText(r.dir, LOG)]).toEqual([before, null]);
  });

  it('CONFIRM-01 refuses a proposal whose evidence hash was tampered with', async () => {
    const { r, file, producers } = reviewed(D);
    const tampered = { ...file, proposals: file.proposals.map((p) => (p.id === A1 ? { ...p, evidence: [{ ...p.evidence[0], hash: 'f'.repeat(64) }] } : p)) };
    writeFileSync(join(r.dir, '.guardrails/proposals.json'), serialise(tampered));
    await expect(confirm(r.dir, { accept: [A1], digest: digestOf(serialise(tampered)), producers })).rejects.toThrow('no longer matches the project');
    expect(readText(r.dir, LOG)).toBeNull();
  });

  it('CONFIRM-01 refuses a proposal the repo no longer produces', async () => {
    let drafts = [specDraft('AA-01'), lockDraft('docs/**')];
    const live = { name: 'live', run: () => ({ proposals: drafts }) };
    const { r, digest, file } = reviewed([], BASE_CONFIG, {}, [live]);
    expect(file.proposals).toHaveLength(2);
    drafts = [lockDraft('docs/**')];
    const before = readText(r.dir, CFG);
    await expect(confirm(r.dir, { accept: [A1], digest, producers: [live] })).rejects.toThrow('no longer matches the project');
    expect(readText(r.dir, CFG)).toBe(before);
    expect(scanRepo(r.dir, { producers: [fake('x', drafts)] }).proposals).toHaveLength(1);
  });
});
