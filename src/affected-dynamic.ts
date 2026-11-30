import { posix } from 'node:path';

/**
 * A computed import()/require() hides which file it loads, so no import graph can see it.
 * Returns the static path prefix of each one, resolved against the importing file; '' means nothing is known,
 * so any changed source file might be the one loaded. Literal imports are not listed.
 */
export function dynamicPrefixes(file: string, text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*([^\n]*)/g)) {
    const arg = m[1];
    if (/^(['"])[^'"]*\1\s*\)/.test(arg) || /^`[^`$]*`\s*\)/.test(arg)) continue;
    const lit = /^(['"`])(\.{1,2}\/[^'"`$]*)/.exec(arg);
    out.push(lit ? posix.normalize(posix.join(posix.dirname(file), lit[2])) : '');
  }
  return [...new Set(out)];
}
