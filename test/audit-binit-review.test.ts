import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { guardrailsInstalled } from '../src/detect.js';
import { guard } from '../src/hook.js';
import { init, type InitNotes } from '../src/init.js';
import { finishInit } from '../src/summary.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const PKG = '@ws42ca/guardrails';
const LF = String.fromCharCode(10);
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const project = (extra: Record<string, string> = {}) => ({
  'package.json': `${JSON.stringify({ name: 'demo', version: '1.0.0', devDependencies: { vitest: '^2.0.0' } }, null, 2)}${LF}`,
  'src/a.ts': `export const a = 1;${LF}`,
  ...extra,
});
const put = (dir: string, file: string, body: string) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), body);
};

describe('LOCK-02 a CODEOWNERS file that init merges into is locked like the .github one', () => {
  it('LOCK-02 locks a root or docs CODEOWNERS and the hook refuses an agent edit to it', () => {
    for (const where of ['CODEOWNERS', 'docs/CODEOWNERS']) {
      const dir = fresh(project({ [where]: `* @someone${LF}` }));
      init({ cwd: dir, owner: '@o' });
      const paths = loadConfig(dir).lock.paths;
      expect([where, paths.includes(where), paths.includes('.github/workflows/**')]).toEqual([where, true, true]);
      const res = guard({ tool_name: 'Write', tool_input: { file_path: where } }, { CLAUDE_PROJECT_DIR: dir });
      expect([where, res.allow]).toEqual([where, false]);
    }
  });
});

describe('INIT-01 a rerun swaps the legacy Codex MCP entry for the scoped one', () => {
  const LEGACY = `[mcp_servers.guardrails]${LF}command = "npx"${LF}args = ["--no-install", "guardrails-mcp"]${LF}`;
  it('INIT-01 rewrites the bare guardrails-mcp args in .codex/config.toml and leaves a hand-written entry alone', () => {
    const dir = fresh(project({ '.codex/config.toml': LEGACY }));
    init({ cwd: dir, owner: '@o' });
    const toml = read(dir, '.codex/config.toml');
    expect([toml.includes('"--no-install", "guardrails-mcp"'), toml.includes(`"-p", "${PKG}", "guardrails-mcp"`), toml.match(/\[mcp_servers\.guardrails\]/g)?.length]).toEqual([false, true, 1]);
    const mine = fresh(project({ '.codex/config.toml': `[mcp_servers.guardrails]${LF}command = "mine"${LF}args = ["--no-install", "guardrails-mcp"]${LF}` }));
    init({ cwd: mine, owner: '@o' });
    expect(read(mine, '.codex/config.toml')).toContain('command = "mine"');
    expect(read(mine, '.codex/config.toml')).toContain('args = ["--no-install", "guardrails-mcp"]');
  });
});

describe('LOCK-01 the Claude hook finds the package the way the install check does, and fails closed', () => {
  const command = (dir: string) => (JSON.parse(read(dir, '.claude/settings.json')) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } }).hooks.PreToolUse[0].hooks[0].command;
  // Runs the generated command with sh; the shim is plain node, so this exercises exactly what Claude Code runs.
  const run = (cmd: string, cwd: string, env: Record<string, string>) => spawnSync('sh', ['-c', cmd], { cwd, env: { ...process.env, ...env }, input: '{}', encoding: 'utf8' });

  it('LOCK-01 exits 2 when the package cannot be found, instead of failing open with exit 1', () => {
    const dir = fresh(project());
    init({ cwd: dir, owner: '@o' });
    const res = run(command(dir), dir, { CLAUDE_PROJECT_DIR: dir });
    expect([res.status, res.stderr.includes('not installed')]).toEqual([2, true]);
  });

  it('LOCK-01 resolves a package hoisted into a parent node_modules', () => {
    const dir = fresh(project());
    init({ cwd: dir, owner: '@o' });
    put(dir, 'node_modules/@ws42ca/guardrails/package.json', '{"name":"@ws42ca/guardrails","main":"dist/index.js"}');
    put(dir, 'node_modules/@ws42ca/guardrails/dist/index.js', '');
    // A stand-in cli that records it ran and what it was asked: exit 0 means allow.
    put(dir, 'node_modules/@ws42ca/guardrails/dist/cli.js', `require('fs').writeFileSync(${JSON.stringify(join(dir, 'ran.txt'))}, process.argv.slice(2).join(' '));`);
    const nested = join(dir, '.claude', 'worktrees', 'x');
    mkdirSync(nested, { recursive: true });
    const res = run(command(dir), nested, { CLAUDE_PROJECT_DIR: nested });
    expect([res.status, read(dir, 'ran.txt')]).toEqual([0, 'hook-guard --agent claude']);
  });
});

describe('INIT-02 Yarn Plug-n-Play is not reported as installed', () => {
  it('INIT-02 says Not ready and names nodeLinker, because hooks and CI need node_modules', async () => {
    const dir = fresh(project({ '.pnp.cjs': '', 'yarn.lock': '__metadata:', '.yarnrc.yml': `yarnPath: x${LF}` }));
    const notes: InitNotes = { remedies: [] };
    init({ cwd: dir, owner: '@o', notes });
    const done = await finishInit({ cwd: dir, knip: false, detection: notes.detection, remedies: notes.remedies });
    expect([guardrailsInstalled(dir), done.ok, done.lines.at(-1)?.startsWith('Not ready'), done.lines.at(-1)?.includes('nodeLinker: node-modules')]).toEqual([false, false, true, true]);
  });
});
