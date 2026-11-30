import { MAX_EXEMPT } from './exempt.js';

export type Exemption = { globs: string[] } | { why: string };

/** True only when every glob character in the path means the same to Guardrails' matcher as it does to ESLint. */
export function sameGlobMeaning(s: string): boolean {
  // Guardrails matches [ ] and ! literally, has no extglobs, and reads any comma as "or".
  if (/[[\]!]/.test(s) || /[?*+@]\(/.test(s)) return false;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{') depth++;
    else if (c === '}' && --depth < 0) return false;
    else if (c === ',' && depth === 0) return false;
  }
  return depth === 0 && !/\{[^}]*\.\./.test(s);
}
export const hasControl = (s: string): boolean => [...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

/** One .eslintignore / ignorePatterns line (gitignore syntax) as globs, or the reason it has none. Blank and comment lines come back as []. */
function gitignoreLine(raw: string): string[] | string {
  const line = raw.replace(/\s+$/, '');
  if (line === '' || line.startsWith('#')) return [];
  if (line.startsWith('!')) return 'it re-includes files with "!"';
  if (/[\\\[\]{},\s]/.test(line) || hasControl(line)) return 'it uses syntax Guardrails cannot translate exactly';
  let p = line;
  const folderOnly = p.endsWith('/');
  if (folderOnly) p = p.slice(0, -1);
  const rooted = p.startsWith('/');
  if (rooted) p = p.slice(1);
  const segs = p.split('/');
  if (p === '' || segs.some((s) => s === '' || s === '.' || s === '..')) return 'it is not a plain path';
  if (segs.some((s) => s.includes('**') && s !== '**')) return 'it uses "**" inside a name';
  // A slash anywhere but the end ties the pattern to the project root; a bare name matches at any depth.
  const base = rooted || segs.length > 1 ? p : `**/${p}`;
  if (segs[segs.length - 1] === '**') return [base];
  return folderOnly ? [`${base}/**`] : [base, `${base}/**`];
}

/** One flat-config ignores entry (a minimatch glob from the project root) as globs, or the reason it has none. */
function flatIgnore(raw: string): string[] | string {
  if (raw === '') return 'it is empty';
  if (raw.startsWith('!')) return 'it re-includes files with "!"';
  let p = raw.replace(/^\.\//, '');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\\') || hasControl(p) || p.split('/').includes('..')) return 'it is absolute or not portable';
  if (!sameGlobMeaning(p)) return 'it uses glob syntax Guardrails cannot translate exactly';
  if (p.endsWith('/')) return [`${p.slice(0, -1)}/**`];
  // A name or glob may match a file or a folder, and ESLint skips a matched folder whole; covering both is the same as ESLint skipping either.
  return p === '**' || p.endsWith('/**') ? [p] : [p, `${p}/**`];
}

/** Every pattern as globs that match exactly the files ESLint skips; one pattern with no exact form makes the whole list untranslatable. */
export function ignoreGlobs(patterns: readonly string[], mode: 'flat' | 'gitignore'): Exemption {
  const globs: string[] = [];
  for (const p of patterns) {
    const t = mode === 'flat' ? flatIgnore(p) : gitignoreLine(p);
    if (typeof t === 'string') return { why: `"${p.slice(0, 60)}": ${t}` };
    for (const g of t) if (!globs.includes(g)) globs.push(g);
  }
  if (globs.length > MAX_EXEMPT) return { why: `there are more than ${MAX_EXEMPT} ignore patterns` };
  return { globs };
}
