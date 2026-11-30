import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { scanRepo } from '../src/scan/index.js';
import { BASE_CONFIG } from './helpers/repo.js';
import { configJson, confirm, readText, reviewed } from './helpers/scan-confirm.js';
import { fake, forbiddenDraft, ids, journeyDraft, linkFile, lockDraft, specDraft, tierDraft } from './helpers/scan-core.js';

const CFG = 'guardrails.config.json';
const LOG = '.guardrails/confirmations.jsonl';
const edit = (dir: string, f: (c: Record<string, any>) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = configJson(dir);
  f(c);
  writeFileSync(join(dir, CFG), `${JSON.stringify(c, null, 2)}\n`);
};

describe('CONFIRM-02 confirm adds without overwriting, validates the config, baselines imported rules and logs every decision', () => {
  it('CONFIRM-02 adds a spec, a tier glob and a boundary, and leaves an empty except out', async () => {
    const drafts = [specDraft('NEW-01'), tierDraft('src/x/**'), forbiddenDraft('no-ui-db', ['src/ui/**'], ['src/db/**'])];
    const { r, digest, producers } = reviewed(drafts);
    const res = await confirm(r.dir, { accept: ids(drafts), digest, producers });
    expect(res.configChanged).toBe(true);
    const c = configJson(r.dir);
    expect(c.specs.items['NEW-01']).toEqual({ tier: 'T2', behaviour: 'NEW-01 behaves' });
    expect(c.specs.items['CORE-01']).toEqual(BASE_CONFIG.specs.items['CORE-01']);
    expect(c.tiers).toEqual({ T1: ['src/core/**'], T2: ['src/lib/**'], T3: ['src/x/**'] });
    expect(c.architecture.forbidden).toEqual([{ name: 'no-ui-db', from: ['src/ui/**'], to: ['src/db/**'], message: 'no' }]);
  });

  it('CONFIRM-02 adding a lock path keeps every default lock path in force', async () => {
    const drafts = [lockDraft('docs/**')];
    const { r, digest, producers } = reviewed(drafts);
    const before = loadConfig(r.dir).lock.paths;
    await confirm(r.dir, { accept: ids(drafts), digest, producers });
    const after = loadConfig(r.dir).lock.paths;
    expect(after).toEqual([...before, 'docs/**']);
    expect(after).toContain('.github/CODEOWNERS');
  });

  it('CONFIRM-02 never overwrites an existing spec, and a replay is a no-op that goes to alreadyPresent', async () => {
    const drafts = [specDraft('NEW-01')];
    const { r, digest, producers } = reviewed(drafts);
    const [id] = ids(drafts);
    edit(r.dir, (c) => { c.specs.items['NEW-01'] = { tier: 'T1', behaviour: 'the owner wrote this' }; });
    const before = readText(r.dir, CFG);
    const res = await confirm(r.dir, { accept: [id], digest, producers });
    expect([res.accepted, res.alreadyPresent, res.configChanged]).toEqual([[], [id], false]);
    expect(readText(r.dir, CFG)).toBe(before);
    expect((await confirm(r.dir, { accept: [id], digest, producers })).alreadyPresent).toEqual([id]);
    expect(readText(r.dir, CFG)).toBe(before);
  });

  it('CONFIRM-02 adds a journey unapproved and inferred, and never touches an approved or client-provided one', async () => {
    const drafts = [journeyDraft('CUJ-ONE'), journeyDraft('CUJ-TWO'), journeyDraft('CUJ-THREE')];
    const { r, digest, producers } = reviewed(drafts);
    const [one, two, three] = ids(drafts);
    const own = { title: 'Owner wrote this journey', priority: 'P0', steps: ['go there'], specs: [], routes: [] };
    edit(r.dir, (c) => {
      c.journeys = { items: { 'CUJ-TWO': { ...own, approved: true, approvedBy: 'Josh' }, 'CUJ-THREE': { ...own, provenance: 'client-provided' } } };
    });
    const res = await confirm(r.dir, { accept: [one, two, three], digest, producers });
    expect([res.accepted.map((p) => p.id), [...res.alreadyPresent].sort()]).toEqual([[one], [two, three].sort()]);
    const items = configJson(r.dir).journeys.items;
    expect(items['CUJ-ONE']).toMatchObject({ approved: false, provenance: 'inferred', source: { by: 'guardrails scan', inputs: ['a.ts'] }, priority: 'P1' });
    expect(items['CUJ-TWO']).toEqual({ ...own, approved: true, approvedBy: 'Josh' });
    expect(items['CUJ-THREE']).toEqual({ ...own, provenance: 'client-provided' });
  });

  it('CONFIRM-02 writes nothing when the merged config would be invalid', async () => {
    const drafts = [specDraft('NEW-01'), specDraft('bad id here')];
    const { r, digest, producers } = reviewed(drafts);
    const before = readText(r.dir, CFG);
    await expect(confirm(r.dir, { accept: ids(drafts), digest, producers })).rejects.toThrow('would not be a valid config');
    expect([readText(r.dir, CFG), readText(r.dir, LOG)]).toEqual([before, null]);
  });

  it('CONFIRM-02 refuses a symlinked guardrails.config.json and changes nothing', async () => {
    const drafts = [specDraft('NEW-01')];
    const { r, digest, producers } = reviewed(drafts);
    const out = join(tmpdir(), `guardrails-confirm-${process.pid}`);
    mkdirSync(out, { recursive: true });
    const target = join(out, 'real.json');
    writeFileSync(target, readFileSync(join(r.dir, CFG)));
    rmSync(join(r.dir, CFG));
    const link = linkFile(target, join(r.dir, CFG));
    // Without symlink rights (Windows, no developer mode) the attack cannot be built; then there is nothing to refuse.
    if (!link.made) return expect(link.code).toMatch(/EPERM|EACCES|UNKNOWN/);
    await expect(confirm(r.dir, { accept: ids(drafts), digest, producers })).rejects.toThrow('not a plain file');
    expect(JSON.parse(readFileSync(target, 'utf8')).specs.items['NEW-01']).toBeUndefined();
    expect(readText(r.dir, LOG)).toBeNull();
  });

  it('CONFIRM-02 logs every decision with who, when, revision, digest and the evidence', async () => {
    const drafts = [specDraft('NEW-01'), specDraft('OLD-02'), specDraft('NO-03')];
    const { r, file, digest, producers } = reviewed(drafts);
    const [a, b, c] = ids(drafts);
    edit(r.dir, (cfg) => { cfg.specs.items['OLD-02'] = { tier: 'T3', behaviour: 'already here' }; });
    await confirm(r.dir, { accept: [a, b], reject: [c], digest, producers, by: 'Pat' });
    await confirm(r.dir, { accept: [a], digest, producers, by: 'Pat' });
    const lines = (readText(r.dir, LOG) ?? '').trim().split('\n').map((l) => JSON.parse(l));
    const first = file.proposals.find((p) => p.id === a);
    expect(lines).toHaveLength(2);
    expect(Object.keys(lines[0]).sort()).toEqual(['accepted', 'alreadyPresent', 'at', 'by', 'digest', 'rejected', 'rejectedKeys', 'revision']);
    expect(lines[0]).toMatchObject({ at: '2026-01-02T03:04:05.000Z', by: 'Pat', revision: file.revision, digest, alreadyPresent: [b], rejected: [c] });
    expect(lines[0].accepted).toEqual([{ id: a, kind: 'spec', source: 'observed', tool: 'fake', fragment: first?.fragment, evidence: first?.evidence }]);
    expect(lines[1]).toMatchObject({ accepted: [], alreadyPresent: [a] });
  });

  it('CONFIRM-02 a reject-only run is logged and hides those ids from the next scan', async () => {
    const drafts = [specDraft('NEW-01'), specDraft('NO-03')];
    const { r, digest, producers } = reviewed(drafts);
    const [a, c] = ids(drafts);
    const before = readText(r.dir, CFG);
    const res = await confirm(r.dir, { accept: [], reject: [c], digest, producers });
    expect([res.rejected, res.accepted, res.configChanged, readText(r.dir, CFG)]).toEqual([[c], [], false, before]);
    expect(readText(r.dir, LOG)).toContain(c);
    const next = (all: boolean) => scanRepo(r.dir, { all, producers: [fake('fake', drafts)] }).proposals.map((p) => p.id);
    expect(next(false)).toEqual([a]);
    expect(next(true).sort()).toEqual([a, c].sort());
  });
});
