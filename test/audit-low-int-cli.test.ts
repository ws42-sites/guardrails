import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fresh } from './helpers/fresh-repo.js';
import { BASE_CONFIG, PROJECT_FILES, repo } from './helpers/repo.js';

beforeEach(() => { vi.stubEnv('GUARDRAILS_AGENT', ''); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function invoke(args: string[]) {
  vi.resetModules();
  const original = process.argv;
  process.argv = ['node', 'guardrails', ...args];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((value: string) => { stdout.push(String(value)); });
  const error = vi.spyOn(console, 'error').mockImplementation((value: string) => { stderr.push(String(value)); });
  let restoreExit: (() => void) | undefined;
  const exited = new Promise<number>((done) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => { done(Number(code)); return undefined as never; });
    restoreExit = () => exit.mockRestore();
  });
  try {
    await import('../src/cli.js');
    return { status: await exited, stdout, stderr: stderr.join(String.fromCharCode(10)) };
  } finally {
    process.argv = original;
    log.mockRestore();
    error.mockRestore();
    restoreExit?.();
  }
}

const reply = { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"journeys":[]}' }] } }] }) };
const site = () => repo({ 'src/pages/contact.tsx': 'x', 'README.md': '# Bakery site' }, { ...BASE_CONFIG, sourceRoots: ['src'] });
const text = (out: { stdout: string[] }) => out.stdout.join(String.fromCharCode(10));
const flagged = (out: { stdout: string[] }) => out.stdout.join(String.fromCharCode(10)).split(String.fromCharCode(10)).some((l) => l.includes('.claude/settings.json') && /not valid JSON/.test(l));

describe('JOURNEY-05 the CLI sends docs to a model only with --llm', () => {
  it('JOURNEY-05 journeys draft without --llm makes no model call even with an API key set', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'k');
    const fetchSpy = vi.fn(async () => reply);
    vi.stubGlobal('fetch', fetchSpy);
    const out = await invoke(['journeys', 'draft', '--cwd', site().dir]);
    expect([fetchSpy.mock.calls.length, out.status, text(out)]).toEqual([0, 0, expect.stringContaining('not uploaded')]);
  });

  it('JOURNEY-05 journeys draft --llm prints what is uploaded and where before it calls the model', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'k');
    const fetchSpy = vi.fn(async () => reply);
    vi.stubGlobal('fetch', fetchSpy);
    const out = await invoke(['journeys', 'draft', '--llm', '--cwd', site().dir]);
    const notice = out.stdout.findIndex((l) => l.includes('generativelanguage.googleapis.com') && l.includes('README.md'));
    expect([out.status, fetchSpy.mock.calls.length, notice]).toEqual([0, 1, 0]);
  });

  it('JOURNEY-05 journeys draft --llm refuses an agent before any model call', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'k');
    vi.stubEnv('GUARDRAILS_AGENT', 'claude');
    const fetchSpy = vi.fn(async () => reply);
    vi.stubGlobal('fetch', fetchSpy);
    const out = await invoke(['journeys', 'draft', '--llm', '--cwd', site().dir]);
    expect([fetchSpy.mock.calls.length, out.status === 0, /humans only/.test(out.stderr)]).toEqual([0, false, true]);
  });

  it('JOURNEY-06 journeys draft --dry-run stays free with --llm and a key set', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'k');
    const fetchSpy = vi.fn(async () => reply);
    vi.stubGlobal('fetch', fetchSpy);
    const out = await invoke(['journeys', 'draft', '--dry-run', '--llm', '--cwd', site().dir]);
    expect([fetchSpy.mock.calls.length, out.status, text(out)]).toEqual([0, 0, expect.stringContaining('no model call')]);
  });
});

describe('INIT-01 init says which agent settings files it could not edit', () => {
  const files = () => ({ 'package.json': '{"name":"demo","version":"1.0.0"}', '.claude/settings.json': '{ "permissions": {}, }' });

  it('INIT-01 the dry run prints the unreadable file and lists it in JSON', async () => {
    const dir = fresh(files());
    const shown = await invoke(['init', '--dry-run', '--owner', '@o', '--cwd', dir]);
    const json = await invoke(['init', '--dry-run', '--owner', '@o', '--format', 'json', '--cwd', dir]);
    expect([flagged(shown), JSON.parse(text(json)).unreadable]).toEqual([true, ['.claude/settings.json']]);
  });

  it('INIT-01 the --no-check path prints the unreadable file and lists it in JSON', async () => {
    const shown = await invoke(['init', '--no-check', '--owner', '@o', '--cwd', fresh(files())]);
    const json = await invoke(['init', '--no-check', '--owner', '@o', '--format', 'json', '--cwd', fresh(files())]);
    expect([flagged(shown), JSON.parse(text(json)).unreadable]).toEqual([true, ['.claude/settings.json']]);
  });
});

describe('CLOCK-01 doctor says when mutation testing is not enforced', () => {
  const NOT_ENFORCED = /Mutation testing is NOT enforced/;
  const say = async (dir: string) => text(await invoke(['doctor', '--no-knip', '--cwd', dir]));

  it('CLOCK-01 stays quiet only when a mutation tier has files and Stryker is installed', async () => {
    const empty = repo(PROJECT_FILES, { ...BASE_CONFIG, tiers: { T1: [], T2: [], T3: [] } });
    const noStryker = repo(PROJECT_FILES, BASE_CONFIG);
    const ready = repo({ ...PROJECT_FILES, 'node_modules/@stryker-mutator/core/package.json': '{}' }, BASE_CONFIG);
    expect([NOT_ENFORCED.test(await say(empty.dir)), NOT_ENFORCED.test(await say(noStryker.dir)), NOT_ENFORCED.test(await say(ready.dir))]).toEqual([true, true, false]);
  }, 90_000);

  it('CLOCK-01 JSON output carries the same line', async () => {
    const empty = repo(PROJECT_FILES, { ...BASE_CONFIG, tiers: { T1: [], T2: [], T3: [] } });
    const json = JSON.parse(text(await invoke(['doctor', '--no-knip', '--format', 'json', '--cwd', empty.dir])));
    expect(json.summary.some((l: string) => NOT_ENFORCED.test(l))).toBe(true);
  }, 90_000);
});
