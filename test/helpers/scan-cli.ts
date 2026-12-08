import { vi } from 'vitest';
import { repo } from './repo.js';

// Agents run the suite with GUARDRAILS_AGENT set; confirm is human-only, so tests that expect a human must not inherit it.
// Tests that need an agent set it themselves with vi.stubEnv.
delete process.env.GUARDRAILS_AGENT;

/** Run the real CLI entry in-process with the given args, capturing output and the exit code. */
export async function invoke(args: string[]) {
  vi.resetModules();
  const original = process.argv;
  process.argv = ['node', 'guardrails', ...args];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((value: string) => { stdout.push(value); });
  const error = vi.spyOn(console, 'error').mockImplementation((value: string) => { stderr.push(value); });
  let restoreExit: (() => void) | undefined;
  const exited = new Promise<number>((done) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => { done(Number(code)); return undefined as never; });
    restoreExit = () => exit.mockRestore();
  });
  try {
    await import('../../src/cli.js');
    return { status: await exited, stdout: stdout.map((line) => `${line}\n`).join(''), stderr: stderr.map((line) => `${line}\n`).join('') };
  } finally {
    process.argv = original;
    log.mockRestore();
    error.mockRestore();
    restoreExit?.();
  }
}

const body = '() => { expect(1).toBe(1); }';

/** A committed repo whose tests use one spec ID the config does not know yet, so a scan has something to propose. */
export const projectWithProposal = () =>
  repo({
    'src/lib/fmt.test.ts': [
      "import { describe, it, expect } from 'vitest';",
      "describe('NEWX-01 Formats prices with two decimals', () => {",
      `  it('rounds half up', ${body});`,
      '});',
      '',
    ].join('\n'),
  }).commit();
