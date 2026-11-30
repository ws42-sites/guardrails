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

/**
 * `entry` (already `"key": value` text) added to the top-level object `key`, creating it when absent. Only the new text
 * is inserted, so indentation, line endings and the rest of the file stay as the owner wrote them. null when `key` is
 * not an object.
 */
function addEntry(text: string, key: string, entry: string): string | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const unit = /^([\t ]+)"/m.exec(text)?.[1] ?? '  ';
  const after = (end: number) => text.slice(0, end).search(/\s*$/);
  const at = topLevelValue(text, key);
  if (at >= 0 && text[at] === '{') {
    const close = closeOf(text, at);
    const last = after(close);
    const body = text.slice(at + 1, close);
    if (!body.includes('\n')) return `${text.slice(0, last)}${body.trim() ? ', ' : ' '}${entry}${body.trim() ? '' : ' '}${text.slice(close)}`;
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const keyIndent = /^[\t ]*/.exec(text.slice(lineStart))?.[0] ?? '';
    return body.trim()
      ? `${text.slice(0, last)},${eol}${keyIndent}${unit}${entry}${text.slice(last)}`
      : `${text.slice(0, at + 1)}${eol}${keyIndent}${unit}${entry}${eol}${keyIndent}${text.slice(close)}`;
  }
  if (at >= 0) return null;
  const close = closeOf(text, text.indexOf('{'));
  const last = after(close);
  const empty = text[last - 1] === '{';
  return `${text.slice(0, last)}${empty ? '' : ','}${eol}${unit}${JSON.stringify(key)}: {${eol}${unit}${unit}${entry}${eol}${unit}}${text.slice(last)}`;
}

const parseObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

/** package.json text with the package added as an exact devDependency. null when it is already listed, the file is not a JSON object, or the splice would not parse. */
export function withDevDependency(text: string, version: string): string | null {
  const pkg = parseObject(text);
  if (!pkg) return null;
  if (pkg.name === PKG || ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => pkg[k] && typeof pkg[k] === 'object' && PKG in (pkg[k] as object))) return null;
  const next = addEntry(text, 'devDependencies', `${JSON.stringify(PKG)}: ${JSON.stringify(version)}`);
  const check = next === null ? null : (parseObject(next) as { devDependencies?: Record<string, string> } | null);
  return next !== null && check?.devDependencies?.[PKG] === version ? next : null;
}

/** package.json text with one script added, or null when it is already there, `scripts` is not an object, or the splice would not parse. */
export function withScript(text: string, name: string, command: string): string | null {
  const pkg = parseObject(text);
  if (!pkg || (pkg.scripts !== undefined && (typeof pkg.scripts !== 'object' || pkg.scripts === null || Array.isArray(pkg.scripts)))) return null;
  if (pkg.scripts && name in (pkg.scripts as object)) return null;
  const next = addEntry(text, 'scripts', `${JSON.stringify(name)}: ${JSON.stringify(command)}`);
  const check = next === null ? null : (parseObject(next) as { scripts?: Record<string, string> } | null);
  return next !== null && check?.scripts?.[name] === command ? next : null;
}

/** How each detected runner is started on a list of test files. */
const RUN_COMMAND: Record<string, string> = { vitest: 'vitest run', jest: 'jest', mocha: 'mocha', node: 'node --test' };

/** The `test:changed` script CI-1 looks for: run only the tests a change can reach, through the project's own runner. */
export function testChangedCommand(runner: string | null): string | null {
  return runner && RUN_COMMAND[runner] ? `guardrails affected --run ${JSON.stringify(RUN_COMMAND[runner])}` : null;
}

/** Add `test:changed` to package.json when it is missing and a runner was detected. Returns true when the file changed (or would, on a dry run). */
export function ensureTestChanged(cwd: string, runner: string | null, dry: boolean): boolean {
  const file = join(cwd, 'package.json');
  const command = testChangedCommand(runner);
  if (!command || !existsSync(file)) return false;
  const next = withScript(readFileSync(file, 'utf8'), 'test:changed', command);
  if (next === null) return false;
  if (!dry) writeFileSync(file, next);
  return true;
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
