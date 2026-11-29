import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Tier, Violation } from './types.js';
import type { GuardrailsConfig } from './config.js';

const globCache = new Map<string, RegExp>();
/** Minimal glob: ** any depth, * one segment, ? one char, {a,b} alternatives, trailing / = folder. */
export function globToRegex(glob: string): RegExp {
  const hit = globCache.get(glob);
  if (hit) return hit;
  const g = glob.endsWith('/') ? `${glob}**` : glob;
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      const slash = g[i + 2] === '/';
      re += slash ? '(?:.*/|)' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`);
  globCache.set(glob, out);
  return out;
}
export const matchesAny = (file: string, globs: readonly string[]): boolean =>
  globs.some((g) => globToRegex(g).test(file));

export const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', 'reports', '.wrangler', '.stryker-tmp', '.astro', '.next', '.turbo']);

export function isSkippedPath(file: string): boolean {
  return file.split(/[/\\]/).some((part) => SKIP_DIRS.has(part));
}

/** Never source, tracked or not: git internals and installed dependencies. */
export const isAlwaysSkipped = (file: string): boolean => file.split(/[/\\]/).some((part) => part === '.git' || part === 'node_modules');

export function walk(cwd: string, dir = ''): string[] {
  const out: string[] = [];
  const abs = join(cwd, dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(cwd, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

const nul = (out: string): string[] => out.split('\0').filter(Boolean);

/**
 * Files git tracks (plus untracked, not ignored). Falls back to a walk outside git.
 * Generated-folder names (build, dist, reports...) only hide untracked files: tracked files there are real source.
 * -z keeps non-ASCII names intact; git otherwise quotes and octal-escapes them and they would be dropped.
 */
export function listFiles(cwd: string): string[] {
  try {
    const tracked = nul(git(cwd, ['ls-files', '-z'])).filter((f) => !isAlwaysSkipped(f));
    const untracked = nul(git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])).filter((f) => !isSkippedPath(f));
    return [...tracked, ...untracked].filter((f) => existsSync(join(cwd, f)));
  } catch {
    return walk(cwd);
  }
}

export const readText = (cwd: string, f: string): string => readFileSync(join(cwd, f), 'utf8');
export const lineCount = (text: string): number => (text === '' ? 0 : text.replace(/\n$/, '').split('\n').length);
export const fingerprint = (...parts: string[]): string => createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 12);

/**
 * File names come from the repo, which is untrusted. Git lists them intact (-z), so strip terminal escapes, bidi
 * overrides and other invisible or control characters before a name reaches CI logs, PR comments or --json.
 * Messages keep their own newlines and tabs; a file name never keeps any.
 */
const HOSTILE = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufe00-\ufe0f\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
export const scrubName = (name: string): string => name.replace(HOSTILE, ' ');
const scrubMessage = (text: string): string => text.replace(HOSTILE, (c) => (c === '\n' || c === '\t' ? c : ' '));

// The fingerprint keeps the raw name so baselines stay stable and two hostile names never collapse into one.
export function violation(rule: string, file: string, message: string, key: string, line?: number): Violation {
  return { rule, file: scrubName(file), line, message: scrubMessage(message), fingerprint: fingerprint(rule, file, key) };
}

export const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
export const isE2eFile = (cfg: GuardrailsConfig, f: string): boolean => matchesAny(f, cfg.journeys.e2eGlobs);
/** Unit/integration test files. Journey e2e files have their own rules (JRN-1). */
export const isTestFile = (cfg: GuardrailsConfig, f: string): boolean => matchesAny(f, cfg.tests.globs) && !isE2eFile(cfg, f);
export const isHelperFile = (cfg: GuardrailsConfig, f: string): boolean =>
  !isTestFile(cfg, f) && !isE2eFile(cfg, f) && (matchesAny(f, cfg.tests.helperGlobs) || matchesAny(f, cfg.fixtures.globs));

export function isProductFile(cfg: GuardrailsConfig, f: string): boolean {
  return SOURCE_EXT.test(f) && !isE2eFile(cfg, f) && matchesAny(f, cfg.sourceRoots.map((r) => (/[*]/.test(r) ? r : `${r.replace(/\/$/, '')}/**`))) && !isTestFile(cfg, f) && !isHelperFile(cfg, f);
}

export function tierOf(cfg: GuardrailsConfig, f: string): Tier {
  if (matchesAny(f, cfg.tiers.T1)) return 'T1';
  if (matchesAny(f, cfg.tiers.T2)) return 'T2';
  return 'T3';
}

// ---- git ----
/** A ref that starts with '-' would be read by git as an option (for example --output=<file>). */
export const isSafeRef = (ref: string): boolean => ref !== '' && !ref.startsWith('-');

export function git(cwd: string, args: string[]): string {
  // quotePath=false: non-ASCII names come back as-is, not as quoted octal escapes that match no file.
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 128 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
}
export function mergeBase(cwd: string, base: string): string {
  if (!isSafeRef(base)) throw new Error(`invalid base ref "${base}": it must not be empty or start with "-"`);
  try {
    return git(cwd, ['merge-base', base, 'HEAD']).trim();
  } catch {
    return base;
  }
}
export function showAt(cwd: string, ref: string, file: string): string | null {
  if (!isSafeRef(ref)) return null;
  try {
    return git(cwd, ['show', `${ref}:${file}`]);
  } catch {
    return null;
  }
}
export function filesAt(cwd: string, ref: string): string[] {
  if (!isSafeRef(ref)) return [];
  try {
    return nul(git(cwd, ['ls-tree', '-r', '-z', '--name-only', ref]));
  } catch {
    return [];
  }
}

export interface FileDiff {
  added: string[];
  /** 1-based head line numbers of `added`, same order. */
  addedLines: number[];
  removed: string[];
  status: 'added' | 'deleted' | 'modified';
}
/** Working tree (including uncommitted changes) vs merge-base(base, HEAD). */
export function diffAgainst(cwd: string, base: string): Record<string, FileDiff> {
  const mb = mergeBase(cwd, base);
  // --text: a .gitattributes "-diff" or "binary" entry must not turn real hunks into "Binary files differ".
  const out = git(cwd, ['diff', '-U0', '--no-color', '--no-renames', '--text', '--no-textconv', '--no-ext-diff', mb, '--']);
  const files: Record<string, FileDiff> = {};
  let cur: FileDiff | null = null;
  let oldPath: string | null = null;
  let header = false;
  let next = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      header = true;
      cur = null;
      oldPath = null;
      continue;
    }
    if (header && line.startsWith('--- ')) {
      const p = line.slice(4);
      oldPath = p === '/dev/null' ? null : p.replace(/^a\//, '');
      continue;
    }
    if (header && line.startsWith('+++ ')) {
      const p = line.slice(4);
      const path = p === '/dev/null' ? oldPath : p.replace(/^b\//, '');
      if (path) {
        cur = { added: [], addedLines: [], removed: [], status: p === '/dev/null' ? 'deleted' : oldPath === null ? 'added' : 'modified' };
        files[path] = cur;
      }
      continue;
    }
    if (line.startsWith('@@')) {
      header = false;
      next = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
      continue;
    }
    if (header || !cur) continue;
    if (line.startsWith('+')) {
      cur.added.push(line.slice(1));
      cur.addedLines.push(next++);
    }
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  // Untracked files are not in `git diff`; count them as added.
  try {
    for (const f of nul(git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])).filter((f) => !isSkippedPath(f))) {
      if (!files[f] && existsSync(join(cwd, f))) {
        const added = readText(cwd, f).replace(/\n$/, '').split('\n');
        files[f] = { added, addedLines: added.map((_, i) => i + 1), removed: [], status: 'added' };
      }
    }
  } catch {
    /* not a git repo */
  }
  // Tracked files under build/, dist/ and the like are source; only dependencies and git internals are skipped.
  for (const f of Object.keys(files)) if (isAlwaysSkipped(f)) delete files[f];
  return files;
}
