import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finishInit } from '../../src/summary.js';

/** Stand in for "npm install": the summary only calls a repo Ready once the package is present in node_modules. */
export function markInstalled(dir: string): void {
  const pkg = join(dir, 'node_modules', '@ws42ca', 'guardrails');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"@ws42ca/guardrails"}\n');
}

/** finishInit for a repo whose dependencies are installed, so these tests see the checks and not the install step. */
export function finishInstalled(opts: Parameters<typeof finishInit>[0]): ReturnType<typeof finishInit> {
  markInstalled(opts.cwd);
  return finishInit(opts);
}
