import { describe, expect, it } from 'vitest';
import { explainText } from '../src/scan/review.js';
import { stamp } from '../src/scan/schema.js';
import { forbiddenDraft, journeyDraft, lockDraft, specDraft, tierDraft } from './helpers/scan-core.js';
import { ev, fileOf } from './helpers/scan-review.js';

const drafts = [
  { ...forbiddenDraft('no-ui-to-db', ['src/ui/**'], ['src/db/**']), source: 'imported' as const, recommended: true, tool: 'dependency-cruiser' },
  lockDraft('.eslintrc.json'),
  tierDraft('src/ui/**'),
  specDraft('NEWX-01'),
  { ...journeyDraft('CUJ-SIGNIN'), evidence: [ev('e2e/a.spec.ts', 3, 'first'), ev('e2e/a.spec.ts', 9, 'second')] },
];
const file = fileOf(drafts);
const idOf = (i: number) => stamp(drafts[i]).id;

describe('SCAN-04 review shows proposals in plain words, grouped by trust, with evidence and the exact confirm command', () => {
  it('SCAN-04 explains each kind with the config fragment it would add', () => {
    const expected: [number, string, string][] = [
      [0, 'must not depend on', '"forbidden"'],
      [1, 'locks this path', '"paths"'],
      [2, 'tier T3', '"tiers"'],
      [3, 'registers the behaviour NEWX-01', '"specs"'],
      [4, 'Journeys always land unapproved', '"approved": false'],
    ];
    for (const [i, words, json] of expected) {
      const t = explainText(file, idOf(i));
      expect(t).toContain(words);
      expect(t).toContain(json);
      expect(t).toContain('Evidence:');
    }
  });

  it('SCAN-04 lists every evidence entry and names the human-only journey approval', () => {
    const t = explainText(file, idOf(4));
    expect(t).toContain('e2e/a.spec.ts line 3: "first"');
    expect(t).toContain('e2e/a.spec.ts line 9: "second"');
    expect(t).toContain('guardrails journeys approve');
  });

  it('SCAN-04 says why an item is ticked or not, with confidence and source in plain words', () => {
    const imp = explainText(file, idOf(0));
    expect(imp).toContain('Ticked: confirm --accept recommended includes it.');
    expect(imp).toContain('Confidence is high, and the source is dependency-cruiser.');
    expect(imp).toContain('a person already wrote in another tool');
    const obs = explainText(file, idOf(1));
    expect(obs).toContain('Not ticked: you have to pick it by ID.');
    expect(obs).toContain('a fact Guardrails saw');
  });

  it('SCAN-04 throws a plain error for an unknown id', () => {
    expect(() => explainText(file, 'p-000000000000')).toThrow('No proposal with ID p-000000000000. Run "npx guardrails proposals" to see the current list.');
  });
});
