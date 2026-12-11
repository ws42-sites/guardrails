import { describe, expect, it } from 'vitest';
import { inConfig, scanRepo } from '../src/scan/index.js';
import { stamp } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { EVIDENCE, config, fake, forbiddenDraft, ids, journeyDraft, lockDraft, specDraft, tierDraft } from './helpers/scan-core.js';

const scan = (r: { dir: string }, drafts: Parameters<typeof fake>[1], opts: { all?: boolean } = {}) => scanRepo(r.dir, { ...opts, producers: [fake('fake', drafts)] });
const idsOf = (f: { proposals: { id: string }[] }) => f.proposals.map((p) => p.id);

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 scanRepo sorts imported, then observed, then inferred, then kind, then id', () => {
    const r = repo().commit();
    const drafts = [
      specDraft('Z-9', { source: 'inferred' }),
      tierDraft('src/x/**'),
      specDraft('B-2'),
      lockDraft('docs/**'),
      specDraft('A-1'),
      journeyDraft('CUJ-ONE'),
      specDraft('M-5', { source: 'imported' }),
      forbiddenDraft('no-ui', ['src/a/**'], ['src/b/**']),
    ];
    const f = scan(r, drafts);
    expect(f.proposals.map((p) => `${p.source}:${p.kind}`)).toEqual([
      'imported:spec', 'observed:architecture.forbidden', 'observed:journey', 'observed:lock.path', 'observed:spec', 'observed:spec', 'observed:tier', 'inferred:spec',
    ]);
    const specs = f.proposals.filter((p) => p.source === 'observed' && p.kind === 'spec').map((p) => p.id);
    expect(specs).toEqual([...specs].sort());
    expect(idsOf(scan(r, [...drafts].reverse()))).toEqual(idsOf(f));
  });

  it('SCAN-01 scanRepo dedupes by id, keeping the first producer result', () => {
    const r = repo().commit();
    const f = scanRepo(r.dir, { producers: [fake('one', [specDraft('A-1', { title: 'First.' })]), fake('two', [specDraft('A-1', { title: 'Second.' }), specDraft('A-1')])] });
    expect(f.proposals).toHaveLength(1);
    expect(f.proposals[0]?.title).toBe('First.');
  });

  it('SCAN-01 scanRepo drops what the config already holds, for each kind', () => {
    const cfg = config({
      lock: { paths: ['docs/**'] },
      architecture: { forbidden: [{ name: 'no-ui', from: ['src/core/**'], to: ['src/ui/**'] }] },
      tiers: { T1: ['src/core/**'], T2: ['src/lib/**'], T3: ['src/gen/**'] },
      journeys: { items: { 'CUJ-ONE': { title: 'A user signs in and out', priority: 'P1', steps: ['open', 'sign in'] } } },
    });
    const r = repo({}, cfg).commit();
    const held = [
      specDraft('CORE-01'), lockDraft('docs/**'), lockDraft('docs/guide.md'), tierDraft('src/gen/**'), journeyDraft('CUJ-ONE'),
      forbiddenDraft('other-name', ['src/core/**'], ['src/ui/**']),
    ];
    const fresh = [specDraft('NEW-1'), lockDraft('notes/**'), tierDraft('src/new/**'), journeyDraft('CUJ-TWO'), forbiddenDraft('fresh', ['src/p/**'], ['src/q/**'])];
    expect(scan(r, held).proposals).toEqual([]);
    expect(idsOf(scan(r, [...held, ...fresh])).sort()).toEqual(ids(fresh).sort());
    // A name alone no longer counts as held: the same name over different boundaries is a changed rule and is offered again.
    const renamedBoundary = forbiddenDraft('no-ui', ['src/x/**'], ['src/y/**']);
    expect(idsOf(scan(r, [renamedBoundary]))).toEqual(ids([renamedBoundary]));
  });

  it('SCAN-01 inConfig compares architecture globs regardless of order', () => {
    const r = repo({}, config({ architecture: { forbidden: [{ from: ['b/**', 'a/**'], to: ['c/**'] }] } })).commit();
    const cfg = r.ctx().config;
    expect(inConfig(cfg, stamp(forbiddenDraft('x', ['a/**', 'b/**'], ['c/**'])))).toBe(true);
    expect(inConfig(cfg, stamp(forbiddenDraft('x', ['a/**'], ['c/**'])))).toBe(false);
  });

  it('SCAN-01 scanRepo hides accepted and rejected proposals, and all brings rejected ones back', () => {
    const [a, b, c] = [specDraft('A-1'), specDraft('B-2'), specDraft('C-3')];
    const [ida, idb, idc] = ids([a, b, c]);
    const log = `${JSON.stringify({ accepted: [{ id: ida }], rejected: [idb] })}\n`;
    const r = repo({ '.guardrails/confirmations.jsonl': log }).commit();
    expect(idsOf(scan(r, [a, b, c]))).toEqual([idc]);
    expect(idsOf(scan(r, [a, b, c], { all: true })).sort()).toEqual([idb, idc].sort());
  });

  it('SCAN-01 scanRepo ignores a damaged confirmations line and keeps the good ones', () => {
    const [a, b] = [specDraft('A-1'), specDraft('B-2')];
    const log = ['{ not json', '', JSON.stringify({ rejected: [ids([a])[0]] }), '[1,2', JSON.stringify({ accepted: [{ id: 7 }], rejected: [9, null] })].join('\n');
    const r = repo({ '.guardrails/confirmations.jsonl': log }).commit();
    const f = scan(r, [a, b]);
    expect(idsOf(f)).toEqual(ids([b]));
    expect(f.partial).toBe(false);
  });

  it('SCAN-01 scanRepo turns an invalid draft into a note and a partial scan, keeping valid ones', () => {
    const r = repo().commit();
    const f = scan(r, [specDraft('A-1', { title: 'x'.repeat(400) }), specDraft('B-2'), specDraft('C-3', { source: 'inferred', recommended: true })]);
    expect(f.partial).toBe(true);
    expect(idsOf(f)).toEqual(ids([specDraft('B-2')]));
    expect(f.notes).toHaveLength(2);
    expect(f.notes[0]).toContain('fake built an invalid proposal');
  });

  it('SCAN-01 scanRepo turns a throwing producer into a note and keeps the other producers', () => {
    const r = repo().commit();
    const boom = {
      name: 'boom',
      run: () => {
        throw new Error('kaboom');
      },
    };
    const f = scanRepo(r.dir, { producers: [boom, fake('fine', [specDraft('A-1')])] });
    expect(f.partial).toBe(true);
    expect(f.notes).toEqual(['boom failed: kaboom']);
    expect(f.proposals).toHaveLength(1);
  });

  it('SCAN-01 scanRepo sanitises producer notes and carries skipped entries and partial through', () => {
    const r = repo().commit();
    const esc = String.fromCharCode(27);
    const noisy = fake('noisy', [], { notes: [`careful${esc}[31m red`, ''], partial: true, skipped: [{ tool: 't', reason: 'unreadable', evidence: EVIDENCE }] });
    const f = scanRepo(r.dir, { producers: [noisy] });
    expect(f.notes).toEqual(['careful red']);
    expect(f.partial).toBe(true);
    expect(f.skipped).toHaveLength(1);
  });

  it('SCAN-01 scanRepo caps proposals at 500 and adds a note', () => {
    const r = repo().commit();
    const many = Array.from({ length: 503 }, (_, i) => specDraft(`N-${String(i).padStart(4, '0')}`));
    const f = scan(r, many);
    expect(f.proposals).toHaveLength(500);
    expect(f.partial).toBe(true);
    expect(f.notes).toContain('3 more proposals were found than fit in one scan; confirm these, then scan again.');
    expect(idsOf(f)).toEqual([...idsOf(f)].sort());
  });

  it('SCAN-01 scanRepo caps skipped entries at 200 and adds a note', () => {
    const r = repo().commit();
    const skipped = Array.from({ length: 205 }, (_, i) => ({ tool: 't', reason: `r${i}`, evidence: EVIDENCE }));
    const f = scanRepo(r.dir, { producers: [fake('many', [], { skipped })] });
    expect(f.skipped).toHaveLength(200);
    expect(f.partial).toBe(true);
    expect(f.notes.join(' ')).toContain('5 more unreadable rules');
  });
  it('SCAN-01 scanRepo turns an invalid skipped entry into a note instead of crashing', () => {
    const r = repo().commit();
    const good = { tool: 't', reason: 'unreadable', evidence: EVIDENCE };
    const bad = [
      { tool: 't', reason: '', evidence: EVIDENCE },
      { tool: 't', reason: 'ok', evidence: { ...EVIDENCE, excerpt: 'x'.repeat(300) } },
      { tool: 't', reason: 'ok', evidence: { path: 'a.ts' } },
    ];
    const f = scanRepo(r.dir, { producers: [fake('messy', [], { skipped: [...bad, good] })] });
    expect(f.skipped).toEqual([good]);
    expect(f.partial).toBe(true);
    expect(f.notes.filter((n) => n.includes('messy reported an unreadable rule'))).toHaveLength(3);
  });

  it('SCAN-01 scanRepo shortens and sanitises a long skipped reason', () => {
    const r = repo().commit();
    const reason = `${'r'.repeat(400)}`;
    const f = scanRepo(r.dir, { producers: [fake('long', [], { skipped: [{ tool: 't', reason, evidence: EVIDENCE }] })] });
    expect(f.skipped[0]?.reason).toHaveLength(300);
  });
});
