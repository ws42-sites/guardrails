import { expect, it, vi } from 'vitest';
import { repo } from './helpers/repo.js';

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

it('REPORT-01 check --only with an unknown group is a usage error, and a known group still runs', async () => {
  const dir = repo().commit().dir;
  const typo = await invoke(['check', '--only', 'journyes', '--cwd', dir]);
  const mixed = await invoke(['check', '--only', 'docs,nonsense', '--cwd', dir]);
  expect([typo.status, typo.stderr.includes('Unknown --only group: "journyes"'), typo.stdout.includes('PASS')]).toEqual([2, true, false]);
  expect([mixed.status, mixed.stderr.includes('"nonsense"')]).toEqual([2, true]);
  expect((await invoke(['check', '--only', 'docs', '--cwd', dir])).status).toBe(0);
});
