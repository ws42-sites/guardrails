import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseSelection, runConfirm } from '../src/scan/cli.js';
import { readScan, scanRepo, writeScan } from '../src/scan/index.js';
import { stamp, type Proposal } from '../src/scan/schema.js';
import { journeyDraft, lockDraft, specDraft } from './helpers/scan-core.js';
import { invoke, projectWithProposal } from './helpers/scan-cli.js';

const cfgText = (dir: string) => readFileSync(join(dir, 'guardrails.config.json'), 'utf8');
const scanned = async () => {
  const r = projectWithProposal();
  await invoke(['scan', '--cwd', r.dir]);
  const json = JSON.parse((await invoke(['proposals', '--json', '--cwd', r.dir])).stdout);
  return { r, digest: json.digest as string, id: json.items[0].id as string };
};

describe('CONFIRM-01 confirm is human-only, bound to the reviewed digest, and accepts only what a fresh scan reproduces', () => {
  it('CONFIRM-01 confirm refuses under GUARDRAILS_AGENT with exit 1 and leaves the config untouched', async () => {
    const { r, digest, id } = await scanned();
    const before = cfgText(r.dir);
    vi.stubEnv('GUARDRAILS_AGENT', 'claude');
    try {
      const out = await invoke(['confirm', '--accept', id, '--digest', digest, '--by', 'Josh', '--cwd', r.dir]);
      expect([out.status, out.stdout, out.stderr]).toEqual([1, '', expect.stringContaining('humans only')]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(cfgText(r.dir)).toBe(before);
    expect(existsSync(join(r.dir, '.guardrails/confirmations.jsonl'))).toBe(false);
  });

  it('CONFIRM-01 confirm --accept with the real digest adds the item and says what to commit', async () => {
    const { r, digest, id } = await scanned();
    vi.stubEnv('GUARDRAILS_AGENT', '');
    try {
      const out = await invoke(['confirm', '--accept', id, '--digest', digest, '--by', 'Josh', '--cwd', r.dir]);
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('Added to guardrails.config.json:');
      expect(out.stdout).toContain('Commit guardrails.config.json and .guardrails/confirmations.jsonl.');
      expect(out.stdout).toContain('The saved list is out of date until you run npx guardrails scan again.');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(JSON.parse(cfgText(r.dir)).specs.items['NEWX-01']).toBeDefined();
    expect(readFileSync(join(r.dir, '.guardrails/confirmations.jsonl'), 'utf8')).toContain('"by":"Josh"');
  });

  it('CONFIRM-01 confirm with a stale digest exits 1 and changes nothing', async () => {
    const { r, id } = await scanned();
    const before = cfgText(r.dir);
    const out = await invoke(['confirm', '--accept', id, '--digest', '0'.repeat(64), '--by', 'Josh', '--cwd', r.dir]);
    expect([out.status, out.stderr]).toEqual([1, expect.stringContaining('changed after they were reviewed')]);
    expect(cfgText(r.dir)).toBe(before);
  });

  it('CONFIRM-01 bare confirm without a terminal exits 1 and shows the command form', async () => {
    const { r } = await scanned();
    const out = await invoke(['confirm', '--cwd', r.dir]);
    expect([out.status, out.stdout, out.stderr]).toEqual([1, '', expect.stringContaining('npx guardrails confirm --accept <ids|recommended> --digest')]);
  });

  it('CONFIRM-01 --reject records the decision without touching the config', async () => {
    const { r, digest, id } = await scanned();
    const before = cfgText(r.dir);
    const out = await invoke(['confirm', '--reject', id, '--digest', digest, '--by', 'Josh', '--cwd', r.dir]);
    expect([out.status, out.stdout]).toEqual([0, expect.stringContaining(`Rejected (they will not be proposed again): ${id}.`)]);
    expect(cfgText(r.dir)).toBe(before);
    expect(out.stdout).toContain('Commit .guardrails/confirmations.jsonl.');
  });
});

describe('CONFIRM-01 the interactive prompt maps what a person types to the reviewed list', () => {
  const shown: Proposal[] = [{ ...specDraft('AAA-01'), recommended: true }, lockDraft('docs/x'), journeyDraft('CUJ-A')].map(stamp);
  const [a, b, c] = shown.map((p) => p.id);

  it.each([
    ['', ['recommended']],
    ['  ', ['recommended']],
    ['none', []],
    ['1', [a]],
    ['2, 3', [b, c]],
    [`${c},1,1`, [c, a]],
    ['recommended', ['recommended']],
  ])('CONFIRM-01 selection %j', (input, accept) => {
    expect(parseSelection(input, shown)).toEqual({ accept });
  });

  it.each(['4', '0', 'banana', 'p-ffffffffffff', '1,x'])('CONFIRM-01 selection %j is an error that names the problem', (input) => {
    const out = parseSelection(input, shown);
    expect('error' in out && out.error.length > 0).toBe(true);
  });

  it('CONFIRM-01 on a terminal, a typed number accepts that item against the digest just shown', async () => {
    const r = projectWithProposal();
    writeScan(r.dir, scanRepo(r.dir));
    const seen: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((v: string) => { seen.push(v); });
    vi.stubEnv('GUARDRAILS_AGENT', '');
    try {
      expect(await runConfirm(r.dir, { tty: true, by: 'Josh', ask: async () => '1' })).toBe(0);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
    expect(seen.join(' ')).toContain('NEWX-01');
    expect(readScan(r.dir)?.file.proposals.length).toBe(1);
    expect(JSON.parse(cfgText(r.dir)).specs.items['NEWX-01']).toBeDefined();
  });

  it('CONFIRM-01 on a terminal under GUARDRAILS_AGENT, the human check runs before anything is shown', async () => {
    const r = projectWithProposal();
    writeScan(r.dir, scanRepo(r.dir));
    const ask = vi.fn(async () => '');
    vi.stubEnv('GUARDRAILS_AGENT', 'codex');
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runConfirm(r.dir, { tty: true, by: 'Josh', ask })).toBe(1);
    } finally {
      err.mockRestore();
      vi.unstubAllEnvs();
    }
    expect(ask).not.toHaveBeenCalled();
  });
});
