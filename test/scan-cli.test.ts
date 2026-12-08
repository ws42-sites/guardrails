import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROPOSALS_FILE } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { invoke, projectWithProposal } from './helpers/scan-cli.js';

describe('SCAN-04 review shows proposals in plain words, grouped by trust, with evidence and the exact confirm command', () => {
  it('SCAN-04 scan prints one summary line and the next step, and writes the proposals cache', async () => {
    const r = projectWithProposal();
    const out = await invoke(['scan', '--cwd', r.dir]);
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(/^Found 1 proposal: \d+ recommended, \d+ not ticked\.\n/);
    expect(out.stdout).toContain('Next: npx guardrails proposals (or ask your agent to review them with you)');
    expect(existsSync(join(r.dir, PROPOSALS_FILE))).toBe(true);
  });

  it('SCAN-04 scan --json prints the review document with the digest of the file on disk', async () => {
    const r = projectWithProposal();
    const out = await invoke(['scan', '--json', '--cwd', r.dir]);
    const json = JSON.parse(out.stdout);
    expect([out.status, json.items.length, json.humanOnly, json.digest]).toEqual([0, 1, true, expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(json.commands.recommended).toContain(`--digest ${json.digest}`);
  });

  it('SCAN-04 scan without a config says what to do and exits 1', async () => {
    const r = repo({}, {});
    r.remove('guardrails.config.json');
    const out = await invoke(['scan', '--cwd', r.dir]);
    expect([out.status, out.stdout, out.stderr]).toEqual([1, '', expect.stringContaining('Run "guardrails init" first.')]);
  });

  it('SCAN-04 proposals with no proposals file exits 1 and says to scan first', async () => {
    const out = await invoke(['proposals', '--cwd', projectWithProposal().dir]);
    expect([out.status, out.stdout, out.stderr]).toEqual([1, '', 'No proposals yet. Run npx guardrails scan first.\n']);
  });

  it('SCAN-04 proposals prints the evidence and the exact confirm command, and proposals --json matches the file digest', async () => {
    const r = projectWithProposal();
    await invoke(['scan', '--cwd', r.dir]);
    const text = await invoke(['proposals', '--cwd', r.dir]);
    const json = JSON.parse((await invoke(['proposals', '--json', '--cwd', r.dir])).stdout);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain('src/lib/fmt.test.ts line 2');
    expect(text.stdout).toContain(`npx guardrails confirm --accept ${json.items[0].id} --digest ${json.digest}`);
    expect(text.stdout).toContain('Only a person can run confirm.');
  });

  it('SCAN-04 proposals --explain shows what accepting would add, and an unknown ID exits 1', async () => {
    const r = projectWithProposal();
    await invoke(['scan', '--cwd', r.dir]);
    const id = JSON.parse((await invoke(['proposals', '--json', '--cwd', r.dir])).stdout).items[0].id;
    const ok = await invoke(['proposals', '--explain', id, '--cwd', r.dir]);
    const bad = await invoke(['proposals', '--explain', 'p-000000000000', '--cwd', r.dir]);
    expect([ok.status, ok.stdout.includes('NEWX-01'), ok.stdout.includes('If accepted:')]).toEqual([0, true, true]);
    expect([bad.status, bad.stderr]).toEqual([1, 'No proposal with ID p-000000000000. Run "npx guardrails proposals" to see the current list.\n']);
  });

  it('SCAN-04 review keeps its old meaning and still runs the independent reviewer', async () => {
    const r = projectWithProposal();
    const out = await invoke(['review', '--format', 'json', '--cwd', r.dir]);
    expect(JSON.parse(out.stdout)).toHaveProperty('verdict');
  });

  it('SCAN-04 proposals --help and confirm --help print their own usage, including --by', async () => {
    const proposals = await invoke(['proposals', '--help']);
    const confirmHelp = await invoke(['confirm', '--help']);
    expect([proposals.status, proposals.stdout]).toEqual([0, expect.stringContaining('Usage: guardrails proposals')]);
    expect(proposals.stdout).toContain('--explain <id>');
    expect([confirmHelp.status, confirmHelp.stdout]).toEqual([0, expect.stringContaining('[--by <name>]')]);
    expect(confirmHelp.stdout).not.toContain('Usage: guardrails proposals');
  });

  it('SCAN-04 scan and proposals write nothing but the proposals cache and its ignore file', async () => {
    const r = projectWithProposal();
    const before = readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8');
    await invoke(['scan', '--cwd', r.dir]);
    await invoke(['proposals', '--cwd', r.dir]);
    expect(readFileSync(resolve(r.dir, 'guardrails.config.json'), 'utf8')).toBe(before);
    expect(existsSync(join(r.dir, '.guardrails/confirmations.jsonl'))).toBe(false);
  });
});
