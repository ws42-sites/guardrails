import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSelection, runConfirm, runScan } from '../src/scan/cli.js';
import { scanRepo, writeScan } from '../src/scan/index.js';
import { stamp } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { config, fake, journeyDraft, lockDraft, specDraft } from './helpers/scan-core.js';
import './helpers/scan-cli.js';

afterEach(() => vi.restoreAllMocks());

const CRUISER = "module.exports = {\n  forbidden: [\n    { name: 'no-ui-db', severity: 'error', from: { path: '^src/ui/' }, to: { path: '^src/db/' } }\n  ],\n};\n";

function captured() {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((v?: string) => { out.push(v ?? ''); });
  vi.spyOn(console, 'error').mockImplementation((v?: string) => { out.push(v ?? ''); });
  return out;
}

describe('CFGMD-01 a project with only guardrails.md is told so up front and is not handed a confirm command that cannot work', () => {
  it('CFGMD-01 the scan explains it and offers no confirm command', async () => {
    const r = repo({ '.dependency-cruiser.cjs': CRUISER, 'guardrails.md': '---\nsourceRoots: ["src"]\n---\n# Rules\n' }, config()).commit();
    r.remove('guardrails.config.json');
    const out = captured();
    expect(await runScan(r.dir, { json: true })).toBe(0);
    const json = JSON.parse(out.join('\n'));
    expect(json.items.some((i: { tool: string }) => i.tool === 'dependency-cruiser')).toBe(true);
    expect(json.notes.join(' ')).toContain('guardrails.md');
    expect(json.commands).toEqual({ recommended: null, pickExample: null });
  });
});

describe('JOURNEY-03 the confirm prompt only asks what a person can answer', () => {
  it('JOURNEY-03 skips the prompt when the list is empty, and Enter means none when nothing is ticked', async () => {
    const empty = repo({}, config()).commit();
    writeScan(empty.dir, scanRepo(empty.dir, { producers: [fake('none', [])] }));
    const ask = vi.fn(async () => '');
    const out = captured();
    expect(await runConfirm(empty.dir, { tty: true, by: 'Josh', ask })).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(out.join('\n')).toContain('Nothing to confirm');

    const unticked = repo({}, config()).commit();
    writeScan(unticked.dir, scanRepo(unticked.dir, { producers: [fake('one', [journeyDraft('CUJ-ONE')])] }));
    const prompts: string[] = [];
    const enter = async (q: string) => { prompts.push(q); return ''; };
    out.length = 0;
    expect(await runConfirm(unticked.dir, { tty: true, by: 'Josh', ask: enter })).toBe(0);
    expect(prompts[0]).toContain('Nothing is ticked');
    expect(out.join('\n')).toContain('Nothing accepted');
    expect(out.join('\n')).toContain('--reject');
  });

  it('JOURNEY-03 takes numbers separated by spaces as well as commas', () => {
    const shown = [specDraft('AAA-01'), lockDraft('docs/x'), journeyDraft('CUJ-A')].map(stamp);
    expect(parseSelection('1 3', shown)).toEqual({ accept: [shown[0].id, shown[2].id] });
    expect(parseSelection('2, 3 1', shown)).toEqual({ accept: [shown[1].id, shown[2].id, shown[0].id] });
    expect(parseSelection('', shown)).toEqual({ accept: [] });
  });
});
