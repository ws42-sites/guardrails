import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, posix, win32 } from 'node:path';

/**
 * Settings that name a file inside the repo (flags, baselines, ledgers...) come from a config a hostile
 * clone controls. They must be plain relative paths so a setting can never point a write elsewhere.
 */
export function isRepoRelativePath(p: string): boolean {
  if (!p || p.includes('\0')) return false;
  if (posix.isAbsolute(p) || win32.isAbsolute(p) || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split(/[\\/]+/);
  if (parts.includes('..')) return false;
  return posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, '') !== '.';
}

export const REPO_PATH_MESSAGE = 'must be a path inside the repository: relative, no "..", not absolute';

/**
 * Join a configured file onto the project root and refuse anything that lands outside it, including
 * through a symlinked folder. The schema already checks the text; this checks where it really points.
 */
export function joinInside(cwd: string, file: string): string {
  if (!isRepoRelativePath(file)) throw new Error(`${file}: ${REPO_PATH_MESSAGE}`);
  const target = join(cwd, file);
  let existing = resolve(target);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  let real: string;
  try {
    real = relative(realpathSync(cwd), realpathSync(existing));
  } catch {
    return target; // the project folder itself is not on disk (virtual fixture): the text check above is all there is
  }
  if (real.startsWith('..') || isAbsolute(real)) throw new Error(`${file}: resolves outside the repository`);
  return target;
}
