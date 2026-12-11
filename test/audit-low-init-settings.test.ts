import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init } from '../src/init.js';
import { fresh } from './helpers/fresh-repo.js';
import { finishInstalled } from './helpers/installed.js';

beforeEach(() => { vi.stubEnv('GUARDRAILS_AGENT', ''); });
afterEach(() => { vi.unstubAllEnvs(); });

const LF = String.fromCharCode(10);
const BOM = String.fromCharCode(0xfeff);
const PKG = `{"name":"demo","version":"1.0.0"}${LF}`;
const SETTINGS = '.claude/settings.json';
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
const repo = (settings: string) => fresh({ 'package.json': PKG, 'src/a.ts': `export const a = 1;${LF}`, [SETTINGS]: settings });

describe('INIT-01 init merges hooks into a settings file saved with a BOM', () => {
  it('INIT-01 adds the hooks, keeps the permissions and keeps the BOM', () => {
    const dir = repo(`${BOM}{"permissions":{"allow":["Bash(ls)"]}}${LF}`);
    const res = init({ cwd: dir, owner: '@o' });
    const text = read(dir, SETTINGS);
    const parsed = JSON.parse(text.slice(1)) as { permissions: unknown; hooks?: unknown };
    expect({ bom: text.startsWith(BOM), permissions: parsed.permissions, hooks: parsed.hooks !== undefined, skipped: res.skipped.includes(SETTINGS), merged: res.merged?.includes(SETTINGS) }).toEqual({
      bom: true,
      permissions: { allow: ['Bash(ls)'] },
      hooks: true,
      skipped: false,
      merged: true,
    });
  });
});

describe('INIT-01 a settings file init cannot parse is reported, never called nothing to add', () => {
  const COMMENTED = `{ // mine${LF}  "permissions": {}${LF}}${LF}`;

  it('INIT-01 lists the file as unreadable, leaves it alone and does not skip it quietly', () => {
    const dir = repo(COMMENTED);
    const res = init({ cwd: dir, owner: '@o' });
    expect({ unreadable: res.unreadable, skipped: res.skipped.includes(SETTINGS), untouched: read(dir, SETTINGS) === COMMENTED }).toEqual({ unreadable: [SETTINGS], skipped: false, untouched: true });
  });

  it('INIT-01 the summary says the hooks are missing and is not Ready', async () => {
    const dir = repo(COMMENTED);
    init({ cwd: dir, owner: '@o' });
    const done = await finishInstalled({ cwd: dir, knip: false });
    expect({ ok: done.ok, gap: done.lines.some((l) => l.includes(SETTINGS) && l.includes('NOT added')), last: done.lines.at(-1)?.startsWith('Ready') }).toEqual({ ok: false, gap: true, last: false });
  }, 60_000);
});

describe('INIT-01 --owner must be a value GitHub accepts', () => {
  const dry = (owner: string) => init({ cwd: fresh({ 'package.json': PKG }), owner, dryRun: true });

  it('INIT-01 rejects a bare name, a spaced value, a newline and an empty value, and accepts a handle, a team and an email', () => {
    const bad = ['josh', 'a b', '@a b', `@o${LF}/src @x`, ''];
    const results = bad.map((owner) => {
      try {
        dry(owner);
        return 'accepted';
      } catch (e) {
        return (e as Error).message.startsWith('--owner must be');
      }
    });
    const good = ['@josh', '@acme/core-team', 'josh@example.com'].map((owner) => dry(owner).written.includes('.github/CODEOWNERS'));
    expect({ results, good }).toEqual({ results: bad.map(() => true), good: [true, true, true] });
  });
});

describe('INIT-01 the generated CODEOWNERS gives the hook files a human owner', () => {
  it('INIT-01 lists the Claude, Gemini and Antigravity hook files', () => {
    const dir = fresh({ 'package.json': PKG });
    init({ cwd: dir, owner: '@josh' });
    const rows = read(dir, '.github/CODEOWNERS').split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/));
    expect(rows).toEqual(expect.arrayContaining([['/.claude/settings.json', '@josh'], ['/.gemini/settings.json', '@josh'], ['/.agents/hooks.json', '@josh']]));
  });
});
