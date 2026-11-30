import { spawnSync } from 'node:child_process';
import type { RunResult } from './run.js';

/** Run a program with an argument array and no shell, so file names from a PR can never be parsed as shell syntax. */
export function runFile(file: string, args: string[], cwd: string, env: Record<string, string> = {}, timeoutMs = 15 * 60_000): RunResult {
  const r = spawnSync(file, args, { cwd, shell: false, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 256 << 20, timeout: timeoutMs });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
}

/**
 * A name that cannot be quoted safely for the platform's shell. cmd.exe expands %VAR% even inside
 * double quotes and has no escape for it on a command line, so such names are refused, not guessed at.
 */
export function unsafeArg(arg: string, platform: NodeJS.Platform = process.platform): boolean {
  return /[\r\n\0]/.test(arg) || (platform === 'win32' && /["%]/.test(arg));
}

/** Quote one file name for the shell that runs a configured command (sh -c, or cmd.exe on Windows). */
export function quoteArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (unsafeArg(arg, platform)) throw new Error(`cannot quote ${JSON.stringify(arg)} safely`);
  return platform === 'win32' ? `"${arg}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Split names into groups whose quoted length stays under the shell's command-line limit (cmd.exe: 8191). */
export function batchArgs(args: string[], limit = process.platform === 'win32' ? 6000 : 100_000, platform: NodeJS.Platform = process.platform): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let size = 0;
  for (const a of args) {
    const n = quoteArg(a, platform).length + 1;
    if (cur.length && size + n > limit) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(a);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}
