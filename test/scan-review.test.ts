import { describe, expect, it } from 'vitest';
import { confirmCommand, numbered, reviewJson, reviewText } from '../src/scan/review.js';
import { forbiddenDraft, journeyDraft, lockDraft, specDraft, tierDraft } from './helpers/scan-core.js';
import { DIGEST, ev, fileOf } from './helpers/scan-review.js';

const imported = { source: 'imported' as const, recommended: true, tool: 'dependency-cruiser', evidence: [ev('.dependency-cruiser.js', 4, 'no-ui-to-db')] };
const mixed = () => [
  tierDraft('src/ui/**'),
  { ...specDraft('NEWX-01'), recommended: true },
  { ...forbiddenDraft('no-ui-to-db', ['src/ui/**'], ['src/db/**']), ...imported },
  { ...lockDraft('.eslintrc.json'), source: 'inferred' as const, recommended: false, confidence: 'low' as const },
  journeyDraft('CUJ-SIGNIN'),
];

describe('SCAN-04 review shows proposals in plain words, grouped by trust, with evidence and the exact confirm command', () => {
  it('SCAN-04 orders recommended first, then unticked, then inferred only when asked, and numbers from 1', () => {
    const file = fileOf(mixed());
    const kinds = (inc: boolean) => numbered(file, { includeInferred: inc }).map((p) => p.kind);
    expect(kinds(false)).toEqual(['spec', 'architecture.forbidden', 'tier', 'journey']);
    expect(kinds(true)).toEqual(['spec', 'architecture.forbidden', 'tier', 'journey', 'lock.path']);
    const j = reviewJson(file, DIGEST);
    expect(j.items.map((i) => i.n)).toEqual([1, 2, 3, 4]);
    expect(j.hiddenInferred).toBe(1);
  });

  it('SCAN-04 groups the text, quotes evidence, hides inferred with a count and ends human-only', () => {
    const text = reviewText(fileOf(mixed()), DIGEST);
    expect(text.split('\n')[0]).toBe('Guardrails found 4 things your project already has.');
    const at = (s: string) => text.indexOf(s);
    expect(at('Recommended (confirm turns these on):')).toBeGreaterThan(-1);
    expect(at('Recommended (confirm turns these on):')).toBeLessThan(at('Not ticked (pick by ID if you want them):'));
    expect(text).toContain('.dependency-cruiser.js line 4: "no-ui-to-db"');
    expect(text).toContain('1 guess was hidden');
    expect(text).not.toContain('Guesses (');
    expect(text.trimEnd().split('\n').pop()).toBe('Only a person can run confirm. Agents can show this list but cannot accept it.');
    expect(reviewText(fileOf(mixed()), DIGEST, { includeInferred: true })).toContain('Guesses (not ticked');
  });

  it('SCAN-04 carries the digest in both commands', () => {
    const file = fileOf(mixed());
    const text = reviewText(file, DIGEST);
    expect(confirmCommand(DIGEST, 'recommended')).toBe(`npx guardrails confirm --accept recommended --digest ${DIGEST}`);
    expect(text).toContain(confirmCommand(DIGEST, 'recommended'));
    const j = reviewJson(file, DIGEST);
    const pick = j.items.filter((i) => !i.recommended).slice(0, 2).map((i) => i.id);
    expect(j.commands.pickExample).toBe(confirmCommand(DIGEST, pick));
    expect(text).toContain(j.commands.pickExample);
    expect([j.humanOnly, j.digest, j.revision]).toEqual([true, DIGEST, 'rev1']);
    expect(j.instructions).toContain('You cannot accept proposals.');
  });

  it('SCAN-04 says so plainly with no proposals and still lists skipped entries, notes and partial wording', () => {
    const skipped = [{ tool: 'eslint', reason: 'This rule uses a regex we do not read yet.', evidence: ev('eslint.config.js', 9, 'x') }];
    const text = reviewText(fileOf([], { skipped, notes: ['One file was too big.'], partial: true }), DIGEST);
    expect(text.split('\n')[0]).toBe('Guardrails found nothing new to turn on.');
    expect(text).toContain('Left in their own tool (not turned into Guardrails rules):\n  eslint.config.js line 9: This rule uses a regex we do not read yet.');
    expect(text).toContain('may be incomplete');
    expect(text).toContain('One file was too big.');
    expect(text).not.toContain('npx guardrails confirm --accept');
  });

  it('SCAN-04 cleans repo-derived titles and excerpts again at render time', () => {
    const esc = String.fromCharCode(27);
    const bidi = String.fromCharCode(0x202e);
    const evil = { ...specDraft('NEWX-02'), title: `${esc}[31mAdd ${bidi}spec${esc}[0m`, evidence: [ev('a.ts', 2, `${esc}[1mhi${bidi}`)] };
    const file = fileOf([evil]);
    const text = reviewText(file, DIGEST);
    const json = JSON.stringify(reviewJson(file, DIGEST));
    for (const s of [text, json]) {
      expect(s).not.toContain(esc);
      expect(s).not.toContain(bidi);
    }
    expect(text).toContain('Add spec');
    expect(text).toContain('a.ts line 2: "hi"');
  });
});
