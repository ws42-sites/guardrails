import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { guard } from '../src/hook.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const tagged = (id: string) => `it('${id} adds', () => { expect(1).toBe(1) });\n`;
const write = (dir: string, file: string, env: NodeJS.ProcessEnv = {}) => guard({ tool_name: 'Write', tool_input: { file_path: file } }, { CLAUDE_PROJECT_DIR: dir, ...env });

describe('LOCK-01 a spec-tagged test the agent created on this branch can be fixed by the agent', () => {
  it('LOCK-01 a new untracked spec-tagged test is editable, a base test stays locked, and no readable base means locked', () => {
    const r = repo({ 'src/core/a.test.ts': tagged('CORE-01') }).commit();
    r.write({ 'src/core/b.test.ts': tagged('CORE-01') });
    const edit = (file: string) => guard({ tool_name: 'Edit', tool_input: { file_path: file } }, { CLAUDE_PROJECT_DIR: r.dir }).allow;
    const shell = guard({ tool_input: { command: 'sed -i s/1/2/ src/core/b.test.ts' } }, { CLAUDE_PROJECT_DIR: r.dir }).allow;
    expect({ created: edit('src/core/b.test.ts'), shell, base: edit('src/core/a.test.ts') }).toEqual({ created: true, shell: true, base: false });
    // Without a commit there is no base to compare with, so every spec-tagged test stays locked.
    const fresh = repo({ 'src/core/a.test.ts': tagged('CORE-01') });
    expect(write(fresh.dir, 'src/core/a.test.ts').allow).toBe(false);
    // A test the agent committed on its own branch is still not on the base branch.
    r.commit('agent adds b');
    expect(edit('src/core/b.test.ts')).toBe(false);
  });
});

describe('LOCK-01 files that switch the guard off or replace its code are locked', () => {
  const guardFiles = [
    '.claude/settings.local.json',
    '.claude/hooks/pre.sh',
    '.gemini/.env',
    '.mcp.json',
    '.codex/prompts/x.md',
    'node_modules/@ws42ca/guardrails/dist/hook.js',
    'node_modules/.bin/guardrails',
    '.git/hooks/pre-commit',
  ];

  it('LOCK-01 the default lock paths and the hook floor include them, even when a config lists its own lock.paths', () => {
    const custom = repo({}, { ...BASE_CONFIG, lock: { paths: ['docs/**'] } });
    expect(guardFiles.map((f) => write(custom.dir, f).allow)).toEqual(guardFiles.map(() => false));
    expect(write(custom.dir, 'docs/x.md').allow).toBe(false);
    expect(write(custom.dir, 'src/ok.ts').allow).toBe(true);
    expect(parseConfig({ version: 1 }).lock.paths).toEqual(expect.arrayContaining(['.claude/settings.local.json', '.gemini/.env', '.mcp.json']));
  });

  it('LOCK-01 the unlock variable is ignored when a project settings file defines it', () => {
    const r = repo({ '.claude/settings.json': '{"env":{"GUARDRAILS_ALLOW_TEST_EDITS":"1"}}' });
    const human = { GUARDRAILS_ALLOW_TEST_EDITS: '1' };
    expect(write(r.dir, 'guardrails.config.json', human).allow).toBe(false);
    const clean = repo();
    expect(write(clean.dir, 'guardrails.config.json', human).allow).toBe(true);
  });
});

describe('LOCK-01 the hook compares paths the way the file system does', () => {
  it('LOCK-01 a different spelling of a locked path is protected on Windows and macOS', () => {
    const r = repo({ '.github/workflows/guardrails.yml': 'on: push\n' }).commit();
    const original = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    const asPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...original, value });
    const verdict = (file: string) => write(r.dir, file).allow;
    try {
      asPlatform('win32');
      expect([verdict('GUARDRAILS.CONFIG.JSON'), verdict('.GitHub/Workflows/Guardrails.yml')]).toEqual([false, false]);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('LOCK-01 a path that goes through a link into a locked folder is the locked file', () => {
    const r = repo({ '.guardrails/flags.json': '{}' }).commit();
    // A junction needs no privilege on Windows; on other systems it is an ordinary symlink.
    mkdirSync(join(r.dir, 'work'));
    symlinkSync(join(r.dir, '.guardrails'), join(r.dir, 'work', 'link'), 'junction');
    expect(write(r.dir, 'work/link/flags.json').allow).toBe(false);
    expect(guard({ tool_input: { command: 'echo x > work/link/flags.json' } }, { CLAUDE_PROJECT_DIR: r.dir }).allow).toBe(false);
    expect(write(r.dir, 'work/other.json').allow).toBe(true);
  });
});
