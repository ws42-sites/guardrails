import { describe, expect, it, vi } from 'vitest';
import { runJourneys, scaffoldJourneys } from '../src/cuj-commands.js';
import { runCommand } from '../src/checks/run.js';
import { draftJourneys, redactSecrets, uploadNotice } from '../src/journeys.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

vi.mock('../src/checks/run.js', () => ({ runCommand: vi.fn() }));

describe('CUJ-10 a journey named by --ids that cannot run fails the step instead of passing it', () => {
  it('CUJ-10 exits 2 for a named journey with no run steps, and still runs one that has steps', () => {
    const run = [{ goto: '/' }];
    const r = repo({ 'node_modules/@playwright/test/package.json': '{"main":"index.js"}', 'node_modules/@playwright/test/index.js': '' }, {
      version: 1, journeys: { resultsFile: 'results.json', items: {
        'CUJ-HAND': { title: 'Visitor contacts business', priority: 'P0', steps: ['Open contact'], provenance: 'client-provided' },
        'CUJ-AUTO': { title: 'Visitor contacts business', priority: 'P0', steps: ['Open contact'], run, provenance: 'client-provided' },
      } },
    });
    scaffoldJourneys(r.dir);
    vi.mocked(runCommand).mockImplementation(() => {
      r.write({ 'results.json': '{"suites":[{"specs":[{"title":"CUJ-AUTO contact","ok":true}]}]}' });
      return { code: 0, stdout: '', stderr: '' };
    });
    const out = runJourneys(r.dir, r.ctx().config, { baseUrl: 'http://localhost:3000', ids: ['CUJ-HAND'] });
    expect([out.code, out.lines[0]]).toEqual([2, expect.stringContaining('CUJ-HAND has no run steps')]);
    expect(runJourneys(r.dir, r.ctx().config, { baseUrl: 'http://localhost:3000', ids: ['CUJ-AUTO'] }).code).toBe(0);
  });
});

describe('JOURNEY-05 journeys draft checks the caller and asks before it uploads docs', () => {
  const site = (extra: Record<string, string> = {}) => repo({ 'src/pages/contact.tsx': 'x', 'README.md': '# Bakery site', ...extra }, { ...BASE_CONFIG, sourceRoots: ['src'] });
  const reply = { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"journeys":[]}' }] } }] }) };

  it('JOURNEY-05 refuses an agent before any network call', async () => {
    const calls: string[] = [];
    const spy = async (url: string) => { calls.push(url); return reply; };
    await expect(draftJourneys(site().dir, { env: { GEMINI_API_KEY: 'k', GUARDRAILS_AGENT: 'claude' }, fetch: spy })).rejects.toThrow(/humans only/);
    expect(calls).toEqual([]);
  });

  it('JOURNEY-05 sends no docs when the caller has not opted in, and names what a model call would upload', async () => {
    const calls: string[] = [];
    const spy = async (url: string) => { calls.push(url); return reply; };
    const r = site();
    const res = await draftJourneys(r.dir, { env: { GEMINI_API_KEY: 'k' }, fetch: spy, upload: false });
    expect([calls, res.via, Object.keys(res.drafts)]).toEqual([[], expect.stringContaining('not uploaded'), ['CUJ-CONTACT']]);
    expect(uploadNotice(res.context, { GEMINI_API_KEY: 'k' })).toContain('generativelanguage.googleapis.com');
    expect(uploadNotice(res.context, { GEMINI_API_KEY: 'k' })).toContain('README.md');
    expect(uploadNotice(res.context, {})).toBeNull();
  });

  it('JOURNEY-05 uploads only brief-style docs with secrets redacted', async () => {
    let body = '';
    const spy = async (_url: string, init: { body: string }) => { body = init.body; return reply; };
    const r = site({
      'README.md': '# Bakery site\nDB password: hunter2-PROD-SECRET\nAWS_SECRET_ACCESS_KEY=abcd1234\n',
      'docs/ops/runbook.md': 'RUNBOOK-ONLY-TEXT',
      'docs/design-notes.md': 'Design: order flow',
    });
    await draftJourneys(r.dir, { env: { GEMINI_API_KEY: 'k' }, fetch: spy });
    expect(body).toContain('Bakery site');
    expect(body).toContain('order flow');
    for (const leaked of ['hunter2-PROD-SECRET', 'abcd1234', 'RUNBOOK-ONLY-TEXT']) expect(body).not.toContain(leaked);
    expect(redactSecrets('token: abc\nsk-abcdefghijklmnopqrstuvwxyz\nkeep me')).toBe('token: [redacted]\n[redacted]\nkeep me');
  });
});
