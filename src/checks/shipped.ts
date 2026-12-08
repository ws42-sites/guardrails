import { posix } from 'node:path';
import type { GuardrailsConfig } from '../config.js';
import { isHelperFile, isProductFile, matchesAny, readText, SOURCE_EXT } from '../util.js';

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])(\.{1,2}(?:\/[^'"`\n]*)?)\1/g;
const JS_TO_TS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/** Where `./x` or `../x` imported from `from` could live among the repo's files, in resolution order. */
function candidates(from: string, spec: string): string[] {
  const target = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\/$/, '');
  if (target.startsWith('..')) return [];
  const ext = posix.extname(target);
  const swapped = (JS_TO_TS[ext] ?? []).map((e) => target.slice(0, -ext.length) + e);
  const exts = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
  return [target, ...swapped, ...exts.map((e) => target + e), ...exts.map((e) => `${target}/index${e}`)];
}

/**
 * Helper, fixture and test-folder files that product code imports, directly or through other helpers.
 * They run in production, so they are product code whatever folder they sit in (ARCH-7, SCOPE-1).
 * Only relative imports are followed; a path alias from tsconfig is not resolved here.
 */
export function shippedHelpers(cfg: GuardrailsConfig, files: string[], cwd: string): Map<string, string[]> {
  const present = new Set(files);
  const shipped = new Map<string, string[]>(); // helper file -> product files that pull it in
  const queue = files.filter((f) => isProductFile(cfg, f));
  const sources = new Map(queue.map((f) => [f, f]));
  for (let q = 0; q < queue.length; q++) {
    const from = queue[q];
    let text = '';
    try {
      text = readText(cwd, from);
    } catch {
      continue;
    }
    for (const m of text.matchAll(IMPORT)) {
      const hit = candidates(from, m[2]).find((c) => present.has(c) && SOURCE_EXT.test(c));
      if (!hit || !isHelperFile(cfg, hit) || matchesAny(hit, cfg.fixtures.devOnly)) continue;
      const owner = sources.get(from) as string;
      if (shipped.has(hit)) { shipped.get(hit)?.push(owner); continue; }
      shipped.set(hit, [owner]);
      sources.set(hit, owner);
      queue.push(hit);
    }
  }
  return shipped;
}
