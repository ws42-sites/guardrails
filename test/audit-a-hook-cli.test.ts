import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHookGuard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

afterEach(() => vi.unstubAllEnvs());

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
    return { status: await exited, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    process.argv = original;
    log.mockRestore();
    error.mockRestore();
    restoreExit?.();
  }
}

describe('LOCK-01 agents cannot overwrite locked files through the guardrails CLI', () => {
  it('LOCK-01 init --force and baseline --force refuse to run when the agent marker is set', async () => {
    const r = repo().commit();
    vi.stubEnv('GUARDRAILS_AGENT', 'claude-code');
    const before = readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8');
    const init = await invoke(['init', '--force', '--no-check', '--cwd', r.dir]);
    const baseline = await invoke(['baseline', '--force', '--cwd', r.dir]);
    expect([init.status, init.stderr.includes('humans only'), baseline.status, baseline.stderr.includes('humans only')]).toEqual([2, true, 2, true]);
    expect(readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8')).toBe(before);
  });

  it('LOCK-01 evaluate --out and feedback --out refuse a locked file, and still write an ordinary report', async () => {
    const r = repo().commit();
    vi.stubEnv('GUARDRAILS_AGENT', '');
    const before = readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8');
    const locked = await invoke(['evaluate', '--out', 'guardrails.config.json', '--cwd', r.dir]);
    const feedback = await invoke(['feedback', 'draft', '--out', '.guardrails/flags.json', '--cwd', r.dir]);
    expect([locked.status, locked.stderr.includes('locked'), feedback.status, feedback.stderr.includes('locked')]).toEqual([2, true, 2, true]);
    expect(readFileSync(join(r.dir, 'guardrails.config.json'), 'utf8')).toBe(before);
    expect((await invoke(['evaluate', '--out', 'report.md', '--cwd', r.dir])).status).toBe(0);
  });
});

describe('LOCK-01 hook-guard does not load the checks, eslint or the TypeScript compiler', () => {
  const src = resolve('src');
  const importsOf = (file: string): { local: string[]; bare: string[] } => {
    const text = readFileSync(file, 'utf8');
    const local: string[] = [];
    const bare: string[] = [];
    // Static imports only: a dynamic import() loads on demand. Type-only imports are erased at build.
    for (const m of text.matchAll(/^(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s*'([^']+)'/gm)) {
      const spec = m[1];
      if (spec.startsWith('.')) local.push(join(dirname(file), spec.replace(/\.js$/, '.ts')));
      else if (!spec.startsWith('node:')) bare.push(spec);
    }
    return { local, bare };
  };
  const reachable = (entry: string): { files: Set<string>; bare: Set<string> } => {
    const files = new Set<string>();
    const bare = new Set<string>();
    const todo = [entry];
    while (todo.length) {
      const file = todo.pop() as string;
      if (files.has(file)) continue;
      files.add(file);
      const found = importsOf(file);
      found.bare.forEach((b) => bare.add(b));
      todo.push(...found.local);
    }
    return { files, bare };
  };

  it('LOCK-01 the cli entry and the hook reach no heavy package and no check module', () => {
    for (const entry of ['cli.ts', 'hook.ts']) {
      const { files, bare } = reachable(join(src, entry));
      const heavy = [...bare].filter((b) => /^(?:eslint|typescript|@typescript-eslint\/.+)$/.test(b));
      const checks = [...files].filter((f) => /[\\/](?:runner|inventory|cli-main)\.ts$|[\\/]checks[\\/]/.test(f));
      expect({ entry, heavy, checks }).toEqual({ entry, heavy: [], checks: [] });
    }
  });

  it('LOCK-01 runHookGuard answers a locked write with exit 2 and a reason on stderr', async () => {
    const r = repo();
    vi.stubEnv('CLAUDE_PROJECT_DIR', r.dir);
    const written: string[] = [];
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; });
    try {
      const payload = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'guardrails.config.json' } });
      const code = await runHookGuard('claude', (async function* () { yield payload; })());
      expect(code).toBe(2);
      expect(written.join('')).toContain('guardrails.config.json is protected');
    } finally {
      err.mockRestore();
    }
  });
});
