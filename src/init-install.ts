import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectPackageManager, guardrailsDeclared } from './detect.js';

const PKG = '@ws42ca/guardrails';
// The installed copy, called by path: npx can resolve a bare "guardrails" to an unrelated registry package.
const CI_BIN = `node node_modules/${PKG}/dist/cli.js`;

/** The version of the guardrails package that is running init, so the repo pins what wrote its files. */
export function ownVersion(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')) as { name?: string; version?: string };
    return pkg.name === PKG && pkg.version ? pkg.version : null;
  } catch {
    return null;
  }
}

/** Index just past the closing quote of the string that opens at `i`. */
function endOfString(t: string, i: number): number {
  for (let k = i + 1; k < t.length; k++) {
    if (t[k] === '\\') k++;
    else if (t[k] === '"') return k + 1;
  }
  return t.length;
}

/** Index of the bracket that closes the one at `open`, or -1. Strings are skipped. */
function closeOf(t: string, open: number): number {
  let depth = 0;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (c === '"') i = endOfString(t, i) - 1;
    else if (c === '{' || c === '[') depth++;
    else if ((c === '}' || c === ']') && --depth === 0) return i;
  }
  return -1;
}

/** Index where the value of a top-level key starts, or -1. */
function topLevelValue(t: string, key: string): number {
  let depth = 0;
  for (let i = t.indexOf('{'); i >= 0 && i < t.length; i++) {
    const c = t[i];
    if (c === '"') {
      const end = endOfString(t, i);
      const colon = /^\s*:\s*/.exec(t.slice(end));
      if (depth === 1 && colon && t.slice(i, end) === JSON.stringify(key)) return end + colon[0].length;
      i = end - 1;
    } else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return -1;
}

/** package.json text with the package added as an exact devDependency. Only the new text is inserted, so indentation, line endings and the rest of the file stay as the owner wrote them. null when it is already listed, the file is not a JSON object, or the splice would not parse. */
export function withDevDependency(text: string, version: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const pkg = parsed as Record<string, unknown>;
    if (pkg.name === PKG || ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => pkg[k] && typeof pkg[k] === 'object' && PKG in (pkg[k] as object))) return null;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const unit = /^([\t ]+)"/m.exec(text)?.[1] ?? '  ';
    const entry = `${JSON.stringify(PKG)}: ${JSON.stringify(version)}`;
    const after = (end: number) => text.slice(0, end).search(/\s*$/);
    let next: string;
    const dev = topLevelValue(text, 'devDependencies');
    if (dev >= 0 && text[dev] === '{') {
      const close = closeOf(text, dev);
      const last = after(close);
      const body = text.slice(dev + 1, close);
      if (!body.includes('\n')) next = `${text.slice(0, last)}${body.trim() ? ', ' : ' '}${entry}${body.trim() ? '' : ' '}${text.slice(close)}`;
      else {
        const lineStart = text.lastIndexOf('\n', dev) + 1;
        const keyIndent = /^[\t ]*/.exec(text.slice(lineStart))?.[0] ?? '';
        next = body.trim()
          ? `${text.slice(0, last)},${eol}${keyIndent}${unit}${entry}${text.slice(last)}`
          : `${text.slice(0, dev + 1)}${eol}${keyIndent}${unit}${entry}${eol}${keyIndent}${text.slice(close)}`;
      }
    } else if (dev >= 0) return null;
    else {
      const close = closeOf(text, text.indexOf('{'));
      const last = after(close);
      const empty = text[last - 1] === '{';
      next = `${text.slice(0, last)}${empty ? '' : ','}${eol}${unit}"devDependencies": {${eol}${unit}${unit}${entry}${eol}${unit}}${text.slice(last)}`;
    }
    const check = JSON.parse(next.replace(/^\uFEFF/, '')) as { devDependencies?: Record<string, string> };
    return check.devDependencies?.[PKG] === version ? next : null;
  } catch {
    return null;
  }
}

/** Declare the package in package.json. Returns true when the file changed (or would, on a dry run). */
export function ensureDevDependency(cwd: string, dry: boolean): boolean {
  const file = join(cwd, 'package.json');
  const version = ownVersion();
  if (!version || !existsSync(file) || guardrailsDeclared(cwd)) return false;
  const next = withDevDependency(readFileSync(file, 'utf8'), version);
  if (next === null) return false;
  if (!dry) writeFileSync(file, next);
  return true;
}

/** Fill the workflow's install, cache and command placeholders from the repo's package manager. setup-node's cache and frozen installs both fail without a lockfile, so they are only used when one exists. */
export function renderWorkflow(body: string, cwd: string): string {
  const pm = detectPackageManager(cwd);
  const node = (cache: boolean) => `- uses: actions/setup-node@v4\n  with: { node-version: '20'${cache && pm.lockfile ? `, cache: ${pm.name}` : ''} }`;
  const setup =
    pm.name === 'bun' ? ['- uses: oven-sh/setup-bun@v2', node(false)]
    : pm.name === 'npm' ? [node(true)]
    // The package manager must be on PATH before setup-node can cache its store; corepack ships with Node and honours the packageManager field.
    : ['- run: corepack enable', node(true)];
  const install = {
    npm: pm.lockfile ? 'npm ci' : 'npm install',
    pnpm: pm.lockfile ? 'pnpm install --frozen-lockfile' : 'pnpm install --no-frozen-lockfile',
    yarn: !pm.lockfile ? 'yarn install' : pm.berry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile',
    bun: pm.lockfile ? 'bun install --frozen-lockfile' : 'bun install',
  }[pm.name];
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  return body
    .replace(/^( *)\{\{NODE_SETUP\}\}$/gm, (_m, indent: string) => setup.flatMap((step) => step.split('\n')).map((l) => indent + l).join(eol))
    .replaceAll('{{INSTALL}}', install)
    .replaceAll('{{GR}}', CI_BIN);
}
