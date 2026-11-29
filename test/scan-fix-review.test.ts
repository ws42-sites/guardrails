import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isStale, scanRepo, serialise, digestOf, writeScan } from '../src/scan/index.js';
import { scanSummary } from '../src/scan/cli.js';
import { explainText, reviewJson, reviewText } from '../src/scan/review.js';
import { PROPOSALS_FORMAT, stamp, type Draft, type ScanFile } from '../src/scan/schema.js';
import { confirm, reviewed } from './helpers/scan-confirm.js';
import { journeyDraft, lockDraft } from './helpers/scan-core.js';
import { projectWithProposal } from './helpers/scan-cli.js';

const D = 'b'.repeat(64);
const fileOf = (drafts: Draft[]): ScanFile =>
  ({ format: PROPOSALS_FORMAT, revision: 'x', partial: false, notes: [], skipped: [], proposals: drafts.map(stamp) }) as ScanFile;

describe('SCAN-04 review shows proposals in plain words, grouped by trust, with evidence and the exact confirm command', () => {
  it('SCAN-04 prints a recommended command only when something is recommended', () => {
    const none = fileOf([lockDraft('.eslintrc.json')]);
    expect(reviewText(none, D)).not.toContain('To turn on the recommended items');
    expect(reviewText(none, D)).toContain('To pick specific ones by ID');
    expect(reviewJson(none, D).commands.recommended).toBeNull();
    const some = fileOf([{ ...lockDraft('.eslintrc.json'), recommended: true }]);
    expect(reviewText(some, D)).toContain(`npx guardrails confirm --accept recommended --digest ${D}`);
    expect(reviewJson(some, D).commands.recommended).toContain('--accept recommended');
  });

  it('SCAN-04 the scan summary mentions hidden guesses only when there are some', () => {
    const guess = { ...lockDraft('.eslintrc.json'), source: 'inferred' as const };
    expect(scanSummary(fileOf([lockDraft('.eslintrc.json')]))).not.toContain('hidden');
    expect(scanSummary(fileOf([lockDraft('.eslintrc.json'), guess]))).toContain('(1 guess hidden)');
  });

  it('SCAN-04 explain shows a journey exactly as confirm will write it', async () => {
    const { r, file, digest, producers } = reviewed([journeyDraft('CUJ-XY')]);
    const text = explainText(file, file.proposals[0].id);
    const shown = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)).journeys.items['CUJ-XY'];
    await confirm(r.dir, { accept: [file.proposals[0].id], digest, producers });
    const written = JSON.parse(readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8')).journeys.items['CUJ-XY'];
    expect(shown).toEqual(written);
  });
});

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 does not call a list saved with --all stale when it only differs by rejected items', async () => {
    const r = projectWithProposal();
    const first = scanRepo(r.dir);
    const { digest } = writeScan(r.dir, first);
    await confirm(r.dir, { accept: [], reject: [first.proposals[0].id], digest });
    const saved = writeScan(r.dir, scanRepo(r.dir, { all: true })).digest;
    expect(digestOf(serialise(scanRepo(r.dir)))).not.toBe(saved);
    expect(isStale(r.dir, saved)).toBe(false);
    expect(isStale(r.dir, 'f'.repeat(64))).toBe(true);
  });
});
