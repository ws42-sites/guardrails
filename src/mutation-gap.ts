import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { GuardrailsConfig } from './config.js';

/** Doctor's mutation line: a repo whose mutation tiers are empty, or without Stryker, has no mutation testing, however green CI looks. */
export function mutationGap(cwd: string, cfg: GuardrailsConfig): string | null {
  const files = cfg.mutation.tiers.flatMap((t) => cfg.tiers[t]);
  if (!files.length) return '- Mutation testing is NOT enforced: no files are in the mutation tiers (mutation.tiers, tiers.T1). Add globs to a tier to turn it on.';
  if (!existsSync(join(cwd, 'node_modules/@stryker-mutator/core'))) return '- Mutation testing is NOT enforced: Stryker is not installed. Run: npm i -D -E @stryker-mutator/core @stryker-mutator/vitest-runner';
  return null;
}
