import type { CheckContext } from '../types.js';
import { readText, showAt } from '../util.js';

// `scripts.test` often just calls another script (`npm run test:unit`). Hollowing out the callee, or a
// pretest/posttest hook, makes the job pass while running nothing, so follow the whole chain.

const scriptNames = (command: string): string[] => [...command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)].map((m) => m[1]);

type Scripts = Record<string, unknown>;

function scriptsOf(src: string | null): Scripts | null {
  try {
    const s = src === null ? null : JSON.parse(src)?.scripts;
    return s && typeof s === 'object' ? (s as Scripts) : null;
  } catch { return null; }
}

/** Script names the test job reaches, found in either version of package.json so a rewired chain still shows. */
function reachable(roots: string[], versions: (Scripts | null)[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...roots, ...roots.flatMap((r) => [`pre${r}`, `post${r}`])];
  while (queue.length) {
    const n = queue.pop() as string;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const s of versions) {
      const body = s?.[n];
      if (typeof body !== 'string') continue;
      for (const next of scriptNames(body)) queue.push(next, `pre${next}`, `post${next}`);
    }
  }
  return seen;
}

/** Changed scripts anywhere in the test job's chain, as `scripts.<name> changed`. */
export function scriptChainChanges(ctx: CheckContext, mb: string): { file: string; what: string }[] {
  const oldS = scriptsOf(showAt(ctx.cwd, mb, 'package.json'));
  const newS = scriptsOf((() => { try { return readText(ctx.cwd, 'package.json'); } catch { return null; } })());
  if (!oldS && !newS) return [];
  const out: { file: string; what: string }[] = [];
  for (const n of reachable(['test', ...scriptNames(ctx.config.tests.command)], [oldS, newS]))
    if (oldS?.[n] !== newS?.[n] && (oldS?.[n] !== undefined || newS?.[n] !== undefined)) out.push({ file: 'package.json', what: `scripts.${n} changed` });
  return out;
}
