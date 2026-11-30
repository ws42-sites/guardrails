import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { init } from '../src/init.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => { vi.stubEnv('GUARDRAILS_AGENT', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const PKG = '{"name":"demo","version":"1.0.0"}\n';
const owners = (dir: string, f = '.github/CODEOWNERS') => readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/));

async function cli(args: string[]): Promise<string[]> {
  vi.resetModules();
  const original = process.argv;
  process.argv = ['node', 'guardrails', ...args];
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((v?: string) => { out.push(String(v ?? '')); });
  try {
    const { main } = await import('../src/cli-main.js');
    await main();
    return out;
  } finally {
    process.argv = original;
    log.mockRestore();
  }
}

it('INIT-01 init prints the install step before the scan hint, and the hint names the scoped package', async () => {
  const dir = fresh({ 'package.json': PKG });
  const lines = await cli(['init', '--cwd', dir, '--owner', '@o', '--no-knip']);
  const next = lines.filter((l) => /^(Next|Then):/.test(l));
  expect(next.length).toBe(2);
  expect(next[0]).toMatch(/^Next: Run ".*install.*"/);
  expect(next[1]).toBe('Then: run npx -p @ws42ca/guardrails guardrails scan to find rules and journeys your project already has.');
  expect(lines.some((l) => /npx guardrails scan/.test(l))).toBe(false);
}, 60_000);

it('INIT-01 --no-check also puts the install step first', async () => {
  const dir = fresh({ 'package.json': PKG });
  const lines = await cli(['init', '--cwd', dir, '--owner', '@o', '--no-check']);
  const next = lines.filter((l) => /^(Next|Then):/.test(l));
  expect(next.map((l) => l.split(':')[0])).toEqual(['Next', 'Then']);
  expect(next[0]).toContain('install');
});

it('INIT-01 the default lock covers a root or docs CODEOWNERS that init may merge into', () => {
  expect(parseConfig({ version: 1 }).lock.paths).toEqual(expect.arrayContaining(['CODEOWNERS', 'docs/CODEOWNERS']));
});

it('INIT-01 generated CODEOWNERS gives a human owner to the lock-floor paths init writes', () => {
  const dir = fresh({ 'package.json': PKG });
  init({ cwd: dir, owner: '@josh' });
  const rows = owners(dir);
  expect(rows).toEqual(expect.arrayContaining([['/.mcp.json', '@josh'], ['/.codex/', '@josh']]));
  expect(rows.some((r) => r[0] === '/.claude/settings.local.json')).toBe(false);
  expect(readFileSync(join(dir, '.github/CODEOWNERS'), 'utf8')).toContain('/guardrails.config.json        @josh');
});

it('INIT-01 an existing settings.local.json gets a human owner too, and a merged root CODEOWNERS gains the floor lines', () => {
  const dir = fresh({ 'package.json': PKG, '.claude/settings.local.json': '{}\n', CODEOWNERS: '* @team\n' });
  init({ cwd: dir, owner: '@josh' });
  const rows = owners(dir, 'CODEOWNERS');
  expect(rows).toEqual(expect.arrayContaining([['/.claude/settings.local.json', '@josh'], ['/.mcp.json', '@josh'], ['/.codex/', '@josh']]));
});
