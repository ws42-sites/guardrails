import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { sha256, type Evidence } from './schema.js';

// A scan reads files from a repo it does not trust: every read and write goes through these checks.
export const MAX_FILE_BYTES = 1 << 20;

const sameRel = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function plainRel(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('\\') || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

// A scan resolves the repo root once. Without one in flight the root is resolved per read, as before, so a long-lived server never trusts a stale answer.
const roots = new Map<string, { real: string; holders: number }>();

/** Resolve the repo root's real path once for every read until the returned release is called. Holds nest, so overlapping scans are safe. */
export function holdRoot(cwd: string): () => void {
  let entry = roots.get(cwd);
  if (!entry) {
    try {
      entry = { real: realpathSync.native(cwd), holders: 0 };
    } catch {
      // A missing root fails every read the same way it did before.
      return () => {};
    }
    roots.set(cwd, entry);
  }
  const held = entry;
  held.holders++;
  return () => {
    if (--held.holders <= 0 && roots.get(cwd) === held) roots.delete(cwd);
  };
}

/** Absolute path of a regular file inside the repo, or null for anything a scan must not read: absolute or escaping paths, symlinks (leaf or parent), special files and files over 1 MB. */
export function safeRepoFile(cwd: string, rel: string): string | null {
  if (!plainRel(rel)) return null;
  const abs = join(cwd, rel);
  try {
    const st = lstatSync(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const r = relative(roots.get(cwd)?.real ?? realpathSync.native(cwd), realpathSync.native(abs));
    if (!r || r.startsWith('..') || isAbsolute(r)) return null;
    // lstat only sees the leaf; a symlinked parent folder shows up as a realpath that differs from the request.
    if (!sameRel(r.split(sep).join('/'), rel)) return null;
  } catch {
    return null;
  }
  return abs;
}

export function readRepoText(cwd: string, rel: string): string | null {
  const abs = safeRepoFile(cwd, rel);
  if (!abs) return null;
  try {
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/** Write a Guardrails-owned file (proposals cache, audit log) without following a planted symlink out of the repo. */
export function safeWrite(cwd: string, rel: string, text: string): void {
  if (!plainRel(rel)) throw new Error(`refusing to write ${rel}: not a plain path inside the project`);
  const parts = rel.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const p = join(cwd, ...parts.slice(0, i));
    if (!existsSync(p)) continue;
    const st = lstatSync(p);
    if (st.isSymbolicLink() || (i < parts.length ? !st.isDirectory() : !st.isFile()))
      throw new Error(`refusing to write ${rel}: ${parts.slice(0, i).join('/')} is not a plain ${i < parts.length ? 'folder' : 'file'}`);
  }
  mkdirSync(join(cwd, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(cwd, rel), text);
}

const linesOf = (text: string): string[] => text.replace(/\r/g, '').split('\n');

/** Evidence for lines [line, endLine] of a repo file, or null when the file is unreadable or shorter than that. */
export function cite(cwd: string, rel: string, line: number, endLine = line, text: string | null = readRepoText(cwd, rel)): Evidence | null {
  if (text === null || !Number.isInteger(line) || !Number.isInteger(endLine) || line < 1 || endLine < line) return null;
  const all = linesOf(text);
  if (endLine > all.length) return null;
  const cited = all.slice(line - 1, endLine);
  // A multi-line rule often opens with a bare "{"; quote its first line that says something.
  const telling = cited.find((l) => /[A-Za-z0-9]/.test(l)) ?? cited[0];
  return { path: rel, line, endLine, hash: sha256(cited.join('\n')), excerpt: sanitise(telling, 200) };
}

/** 1-based line number of a character offset. */
export const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** Repo text shown to people or agents: no control characters, terminal escapes or bidi overrides, one line, capped. */
export function sanitise(text: string, max = 200): string {
  const flat = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0f\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Cap by code point so a surrogate pair is never cut in half.
  const points = Array.from(flat);
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : flat;
}
