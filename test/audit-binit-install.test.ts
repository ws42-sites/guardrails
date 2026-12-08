import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { init, type InitNotes } from '../src/init.js';
import { ownVersion } from '../src/init-install.js';
import { doctor, finishInit } from '../src/summary.js';
import { fresh } from './helpers/fresh-repo.js';
import { markInstalled } from './helpers/installed.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const PKG = '@ws42ca/guardrails';
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const QUOTE = String.fromCharCode(34);
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const json = (dir: string, file: string) => JSON.parse(read(dir, file)) as Record<string, any>;
const project = (extra: Record<string, string> = {}, pkg: object = { name: 'demo', version: '1.0.0', devDependencies: { vitest: '^2.0.0' } }) => ({
  'package.json': `${JSON.stringify(pkg, null, 2)}${LF}`,
  'src/a.ts': `export const a = 1;${LF}`,
  'src/a.test.ts': `import { expect, it } from 'vitest';${LF}it('INIT-01 adds', () => { expect(1).toBe(1); });${LF}`,
  ...extra,
});

describe('INIT-01 init declares the package so hooks, MCP and CI have something to run', () => {
  it('INIT-01 adds an exact devDependency, keeps the owner formatting, and does nothing on a second run', () => {
    const lines = ['{', `${TAB}"name": "demo",`, `${TAB}"devDependencies": {`, `${TAB}${TAB}"vitest": "^2.0.0"`, `${TAB}}`, '}', ''];
    const dir = fresh({ ...project(), 'package.json': lines.join(CR + LF) });
    const res = init({ cwd: dir, owner: '@o' });
    const after = read(dir, 'package.json');
    const pkg = json(dir, 'package.json');
    expect([res.written.includes('package.json'), pkg.devDependencies[PKG], pkg.devDependencies.vitest]).toEqual([true, ownVersion(), '^2.0.0']);
    expect([after.includes(`${TAB}${TAB}"${PKG}": "${ownVersion()}"`), after.replaceAll(CR + LF, '').includes(LF), after.startsWith(`{${CR}${LF}${TAB}"name"`)]).toEqual([true, false, true]);
    expect(init({ cwd: dir, owner: '@o' }).written).toEqual([]);
  });

  it('INIT-01 adds a devDependencies block when the file has none, and leaves a repo with no package.json alone', () => {
    const dir = fresh(project({}, { name: 'demo' }));
    init({ cwd: dir, owner: '@o' });
    expect(json(dir, 'package.json')).toEqual({ name: 'demo', devDependencies: { [PKG]: ownVersion() } });
    const bare = fresh({ 'main.py': `print(1)${LF}` });
    expect(init({ cwd: bare, owner: '@o' }).written.includes('package.json')).toBe(false);
  });

  it('INIT-01 writes hook, MCP and CI commands that cannot resolve to an unrelated package named guardrails', () => {
    const dir = fresh(project());
    init({ cwd: dir, owner: '@o' });
    const files = ['.claude/settings.json', '.codex/hooks.json', '.codex/config.toml', '.agents/hooks.json', '.agents/mcp_config.json', '.gemini/settings.json', '.mcp.json', '.github/workflows/guardrails.yml'];
    const bare = files.filter((f) => /npx (--no-install )?(-y )?guardrails/.test(read(dir, f)));
    expect({
      bare,
      claude: json(dir, '.claude/settings.json').hooks.PreToolUse[0].hooks[0].command,
      codex: json(dir, '.codex/hooks.json').hooks.PreToolUse[0].hooks[0].command,
      mcp: json(dir, '.mcp.json').mcpServers.guardrails.args,
    }).toEqual({
      bare: [],
      claude: expect.stringContaining(`require.resolve(${QUOTE}${PKG}${QUOTE}`),
      codex: `npx --no-install -p ${PKG} guardrails hook-guard --agent codex`,
      mcp: ['--no-install', '-p', PKG, 'guardrails-mcp'],
    });
  });

  it('INIT-01 replaces hook and MCP entries written by an earlier init instead of leaving both', () => {
    const legacy = { hooks: { PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: 'npx --no-install guardrails hook-guard --agent claude', timeout: 10 }] }] } };
    const old = { mcpServers: { guardrails: { command: 'npx', args: ['--no-install', 'guardrails-mcp'] } } };
    const dir = fresh(project({ '.claude/settings.json': JSON.stringify(legacy), '.mcp.json': JSON.stringify(old) }));
    init({ cwd: dir, owner: '@o' });
    const commands = (json(dir, '.claude/settings.json').hooks.PreToolUse as { hooks: { command: string }[] }[]).flatMap((g) => g.hooks.map((h) => h.command));
    expect([commands.length, commands.some((c) => c.includes('npx --no-install guardrails')), json(dir, '.mcp.json').mcpServers.guardrails.args]).toEqual([1, false, ['--no-install', '-p', PKG, 'guardrails-mcp']]);
  });

  it('INIT-01 keeps hooks the owner wrote themselves when it replaces the old guardrails entry', () => {
    const mine = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-own-hook' }] }] } };
    const dir = fresh(project({ '.claude/settings.json': JSON.stringify(mine) }));
    init({ cwd: dir, owner: '@o' });
    const commands = (json(dir, '.claude/settings.json').hooks.PreToolUse as { hooks: { command: string }[] }[]).flatMap((g) => g.hooks.map((h) => h.command));
    expect([commands.includes('my-own-hook'), commands.length]).toEqual([true, 2]);
  });
});

describe('LOCK-01 the Claude hook sees every tool that can write', () => {
  it('LOCK-01 matches the PowerShell tool as well as Bash and the editors', () => {
    const dir = fresh(project());
    init({ cwd: dir, owner: '@o' });
    const matcher = json(dir, '.claude/settings.json').hooks.PreToolUse[0].matcher as string;
    expect(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'].filter((t) => !matcher.split('|').includes(t))).toEqual([]);
  });
});

describe('INIT-02 the summary only says Ready once the package is installed', () => {
  const finish = async (files: Record<string, string>, install = false) => {
    const dir = fresh(files);
    const notes: InitNotes = { remedies: [] };
    init({ cwd: dir, owner: '@o', notes });
    if (install) markInstalled(dir);
    return { dir, done: await finishInit({ cwd: dir, knip: false, detection: notes.detection, remedies: notes.remedies }) };
  };

  it('INIT-02 names the exact install command first, using the repo package manager', async () => {
    const npm = await finish(project());
    const pnpm = await finish(project({ 'pnpm-lock.yaml': `lockfileVersion: 9${LF}` }));
    const none = await finish({ 'main.py': `print(1)${LF}` });
    expect([npm.done.lines.at(-1), npm.done.ok, npm.done.remedies[0]]).toEqual([expect.stringMatching(/^Not ready: Run "npm install"/), false, expect.stringContaining('Run "npm install"')]);
    expect(pnpm.done.lines.at(-1)).toContain('Run "pnpm install"');
    expect(none.done.lines.at(-1)).toContain(`Run "npm install -D -E ${PKG}"`);
  });

  it('INIT-02 says Ready after the install, and doctor reports the missing install too', async () => {
    const ready = await finish(project(), true);
    expect([ready.done.lines.at(-1), ready.done.ok]).toEqual(['Ready: commit these files.', true]);
    const dir = fresh(project());
    const report = await doctor({ cwd: dir, knip: false });
    expect([report.ok, report.lines.join(LF).includes('Ready: commit')]).toEqual([false, false]);
  });
});
