#!/usr/bin/env node
import { parseArgs } from 'node:util';

/**
 * Thin entry. The agent hook runs `hook-guard` before every tool call, so it must not load the
 * checks, eslint or the TypeScript compiler that the rest of the CLI pulls in. Anything else
 * (and any odd arguments, so usage errors stay in one place) goes to the full CLI.
 */
function hookGuardAgent(): string | null {
  try {
    const { values, positionals } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { agent: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    return positionals.length === 1 && positionals[0] === 'hook-guard' && !values.help ? (values.agent ?? 'claude') : null;
  } catch {
    return null;
  }
}

const agent = hookGuardAgent();
let run: Promise<number>;
if (agent === null) {
  run = (await import('./cli-main.js')).main();
} else {
  const { runHookGuard } = await import('./hook.js');
  run = runHookGuard(agent as import('./hook.js').Agent);
}
run.then((code) => process.exit(code), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(2); });
