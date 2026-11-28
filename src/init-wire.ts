import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Detection } from './detect.js';
import { stripComments } from './strip-comments.js';
import { globToRegex } from './util.js';

/**
 * Wires `expect.hasAssertions()` into the repo's own test runner so TEST-9 passes without hand edits.
 * Everything here is text: a config file is read as text and never executed, and any shape that is not
 * unambiguous is left alone with a one-line remedy, because a wrong guess in someone's config is worse
 * than a sentence telling them what to add.
 */
export interface FileOp { file: string; body: string; existed: boolean }
export interface Wiring { ops: FileOp[]; remedies: string[] }

const VITEST_CONFIG = /^(vitest|vite)\.config\.(ts|mts|cts|js|mjs|cjs)$/;
const VITEST_SETUP_BODY = "import { beforeEach, expect } from 'vitest';\nbeforeEach(() => { expect.hasAssertions(); });\n";
const JEST_SETUP_BODY = 'beforeEach(() => { expect.hasAssertions(); });\n';
const JEST_CONFIG = /^jest\.config\.[cm]?[jt]s(on)?$/;
const CALL = /expect\.hasAssertions\(\s*\)/;
const PACKAGES = ['@ws42ca/guardrails/vitest-setup', '@ws42/guardrails/vitest-setup'];

const text = (cwd: string, f: string): string | null => (existsSync(join(cwd, f)) ? readFileSync(join(cwd, f), 'utf8') : null);
const callsHasAssertions = (cwd: string, f: string): boolean => CALL.test(text(cwd, f) ?? '');

/** String entries of every `<key>: [..]` (or single string) in a config's code; commented-out declarations do not count. */
function declared(src: string, key: string): string[] {
  const out: string[] = [];
  for (const m of stripComments(src).matchAll(new RegExp(`${key}['"]?\\s*:\\s*(\\[[^\\]]*\\]|['"\`][^'"\`]+['"\`])`, 'g')))
    for (const s of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) out.push(s[1]);
  return out;
}

const resolveLocal = (cwd: string, entry: string): string | undefined =>
  [entry, `${entry}.ts`, `${entry}.js`].map((p) => posix.normalize(p.replace(/^<rootDir>\//, '').replace(/^\.\//, ''))).find((p) => existsSync(join(cwd, p)));

/** A setup file name that never overwrites someone else's file of the same name. */
function setupName(cwd: string, preferred: string, alternative: string): { file: string; write: boolean } {
  if (!existsSync(join(cwd, preferred))) return { file: preferred, write: true };
  if (callsHasAssertions(cwd, preferred)) return { file: preferred, write: false };
  return { file: alternative, write: !callsHasAssertions(cwd, alternative) };
}

/**
 * Append `entry` to the only `key: [...]` array in `src`, or add the key inside the only object matched by `open`. null when that is ambiguous.
 * Matching runs on the comment-blanked text and the edit lands in the original at the same offsets, so a key that only
 * appears in a comment is never "edited" (the setup would silently not load).
 */
function insertEntry(src: string, key: string, entry: string, open: RegExp): string | null {
  const code = stripComments(src);
  const quoted = `'${entry}'`;
  const keys = code.match(new RegExp(`\\b${key}\\b`, 'g'))?.length ?? 0;
  if (keys > 1) return null;
  if (keys === 1) {
    const arr = new RegExp(`\\b${key}\\s*:\\s*\\[([^\\]]*)\\]`).exec(code);
    if (!arr) return null;
    const innerAt = arr.index + arr[0].indexOf('[') + 1;
    const body = arr[1].trimEnd();
    if (body === '') return src.slice(0, innerAt) + quoted + src.slice(innerAt);
    const at = innerAt + body.length;
    return `${src.slice(0, at)}${body.endsWith(',') ? '' : ','} ${quoted}${src.slice(at)}`;
  }
  const g = new RegExp(open.source, `${open.flags.replace('g', '')}g`);
  const hits = [...code.matchAll(g)];
  if (hits.length !== 1) return null;
  const at = (hits[0].index ?? 0) + hits[0][0].length;
  return `${src.slice(0, at)} ${key}: [${quoted}],${src.slice(at)}`;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Where a Jest config's options object starts: `module.exports = {`, `export default {`, or `const config = {` when that name is what the file exports. */
function jestOpener(src: string): RegExp {
  const ids = [...stripComments(src).matchAll(/(?:export\s+default|module\.exports\s*=)\s*([A-Za-z_$][\w$]*)\s*;?\s*$/gm)].map((m) => m[1]);
  const named = ids.map((id) => `^(?:const|let|var)\\s+${escapeRe(id)}\\s*(?::[^=\\n]+)?=\\s*\\{`);
  return new RegExp(['^(?:module\\.exports\\s*=\\s*|export\\s+default\\s*)\\{', ...named].join('|'), 'm');
}

/**
 * Vite apps keep Vitest options in vite.config.ts. With no `test` key yet, add one to the only defineConfig({ ... }); a
 * separate vitest.config.ts would shadow vite.config.ts and drop its plugins. `defineConfig` from 'vite' does not type
 * `test`, so its import moves to 'vitest/config', which re-exports it.
 */
function insertTestBlock(src: string, entry: string): string | null {
  const code = stripComments(src);
  if (/\btest\s*:/.test(code) || /\bsetupFiles\b/.test(code)) return null;
  const hits = [...code.matchAll(/\bdefineConfig\(\s*\{/g)];
  if (hits.length !== 1) return null;
  const at = (hits[0].index ?? 0) + hits[0][0].length;
  const edited = `${src.slice(0, at)} test: { setupFiles: ['${entry}'] },${src.slice(at)}`;
  return edited.replace(/(import\s*\{[^}]*\bdefineConfig\b[^}]*\}\s*from\s*)(['"])vite\2/, '$1$2vitest/config$2');
}

const withWriteNote = (setup: { file: string; write: boolean }): string => (setup.write ? ` (init wrote ${setup.file})` : '');

function planVitest(cwd: string, det: Detection, files: string[]): Wiring {
  const configs = files.filter((f) => VITEST_CONFIG.test(f));
  const all = files.filter((f) => /(^|\/)(vitest|vite)\.config\./.test(f));
  const satisfied = all.some((c) => declared(text(cwd, c) ?? '', 'setupFiles').some((s) =>
    PACKAGES.some((p) => s.includes(p)) || [s, `${s}.ts`, `${s}.js`].some((p) => existsSync(join(cwd, p.replace(/^\.\//, ''))) && callsHasAssertions(cwd, p.replace(/^\.\//, '')))));
  if (satisfied) return { ops: [], remedies: [] };
  const setup = setupName(cwd, 'vitest.setup.ts', 'vitest.guardrails-setup.ts');
  const ops: FileOp[] = setup.write ? [{ file: setup.file, body: VITEST_SETUP_BODY, existed: false }] : [];
  const remedies: string[] = [];
  const edit = (target: string, entry: string): void => {
    const src = text(cwd, target) as string;
    const next = insertEntry(src, 'setupFiles', entry, /\btest\s*:\s*\{/) ?? insertTestBlock(src, entry);
    if (next === null) remedies.push(`Add '${entry}' to test.setupFiles in ${target}${withWriteNote(setup)}.`);
    else ops.push({ file: target, body: next, existed: true });
  };
  const target = configs.includes(det.jsRunnerConfig ?? '') ? det.jsRunnerConfig : configs.find((c) => c.startsWith('vitest.')) ?? configs[0];
  // Per-package configs own their packages' tests, so each one needs the setup. A root config that only repeats them would be noise.
  const nested = all.filter((f) => !configs.includes(f));
  if (target) edit(target, `./${setup.file}`);
  else if (!nested.length) {
    ops.push({
      file: 'vitest.config.ts',
      body: `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { setupFiles: ['./${setup.file}'] } });\n`,
      existed: false,
    });
  }
  for (const n of nested) {
    const rel = posix.relative(posix.dirname(n), setup.file);
    edit(n, rel.startsWith('.') ? rel : `./${rel}`);
  }
  return { ops, remedies };
}

// Minimal JSON scanning so Jest options can be edited in place: re-serialising would turn CRLF into LF and reflow arrays.
function skipString(s: string, at: number): number {
  let i = at + 1;
  while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
  return i + 1;
}
/** Index of the bracket closing the one at `open`, or -1. */
function closeOf(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; ) {
    const c = s[i];
    if (c === '"') { i = skipString(s, i); continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}
/** Where a direct member of the object opening at `open` starts, and where its value starts. */
function member(s: string, open: number, key: string): { keyAt: number; valueAt: number } | null {
  let depth = 0;
  const colon = /\s*:\s*/y;
  for (let i = open; i < s.length; ) {
    const c = s[i];
    if (c === '"') {
      const end = skipString(s, i);
      colon.lastIndex = end;
      const m = depth === 1 ? colon.exec(s) : null;
      if (m && s.slice(i + 1, end - 1) === key) return { keyAt: i, valueAt: end + m[0].length };
      i = end;
      continue;
    }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) return null; }
    i++;
  }
  return null;
}

/** Add the setup entry to a JSON object holding Jest options (package.json "jest" key or jest.config.json) without re-serialising the file. null when the shape is not recognised. */
function jestJson(src: string, entry: string, inPackage: boolean): string | null {
  try {
    const data = JSON.parse(src.replace(/^﻿/, '')) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  } catch { return null; }
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const unit = /^([ \t]+)"/m.exec(src)?.[1] ?? '  ';
  const root = src.indexOf('{');
  let obj = root;
  let childIndent = unit;
  if (inPackage) {
    const jest = member(src, root, 'jest');
    if (!jest) {
      const empty = /^\s*\}/.test(src.slice(root + 1));
      return `${src.slice(0, root + 1)}${eol}${unit}"jest": { "setupFilesAfterEnv": ["${entry}"] }${empty ? '' : ','}${src.slice(root + 1)}`;
    }
    if (src[jest.valueAt] !== '{') return null;
    obj = jest.valueAt;
    const lineStart = src.lastIndexOf('\n', jest.keyAt) + 1;
    childIndent = `${/^[ \t]*/.exec(src.slice(lineStart))?.[0] ?? ''}${unit}`;
  }
  const cur = member(src, obj, 'setupFilesAfterEnv');
  if (cur) {
    if (src[cur.valueAt] !== '[') return null;
    const end = closeOf(src, cur.valueAt);
    if (end === -1) return null;
    const body = src.slice(cur.valueAt + 1, end).trimEnd();
    const at = cur.valueAt + 1 + body.length;
    return `${src.slice(0, at)}${body.trim() === '' ? '' : ', '}"${entry}"${src.slice(at)}`;
  }
  const empty = /^\s*\}/.test(src.slice(obj + 1));
  return `${src.slice(0, obj + 1)}${eol}${childIndent}"setupFilesAfterEnv": ["${entry}"]${empty ? '' : ','}${src.slice(obj + 1)}`;
}

function planJest(cwd: string, det: Detection, files: string[]): Wiring {
  const configs = files.filter((f) => !f.includes('/') && JEST_CONFIG.test(f));
  const pkgText = text(cwd, 'package.json');
  let pkgJest: { setupFilesAfterEnv?: unknown } = {};
  try { pkgJest = (JSON.parse(pkgText ?? '{}') as { jest?: typeof pkgJest }).jest ?? {}; } catch { /* unreadable package.json: left alone below */ }
  const entries = [...(Array.isArray(pkgJest.setupFilesAfterEnv) ? (pkgJest.setupFilesAfterEnv as string[]) : []), ...configs.flatMap((c) => declared(text(cwd, c) ?? '', 'setupFilesAfterEnv'))];
  if (entries.some((s) => { const hit = resolveLocal(cwd, s); return hit !== undefined && callsHasAssertions(cwd, hit); })) return { ops: [], remedies: [] };
  const setup = setupName(cwd, 'jest.setup.js', 'jest.guardrails-setup.js');
  const ops: FileOp[] = setup.write ? [{ file: setup.file, body: JEST_SETUP_BODY, existed: false }] : [];
  const entry = `<rootDir>/${setup.file}`;
  const target = configs.includes(det.jsRunnerConfig ?? '') ? (det.jsRunnerConfig as string) : configs[0] ?? 'package.json';
  const src = text(cwd, target);
  let next: string | null = null;
  if (src !== null) {
    if (target === 'package.json') next = jestJson(src, entry, true);
    else if (target.endsWith('.json')) next = jestJson(src, entry, false);
    else next = insertEntry(src, 'setupFilesAfterEnv', entry, jestOpener(src));
  }
  if (next === null) return { ops, remedies: [`Add '${entry}' to setupFilesAfterEnv in ${target}${withWriteNote(setup)}.`] };
  ops.push({ file: target, body: next, existed: true });
  return { ops, remedies: [] };
}

/** What init must write or edit so the detected runner enforces assertions. Nothing for runners TEST-9 does not cover. */
export function planAssertionSetup(cwd: string, det: Detection, files: string[]): Wiring {
  if (!det.stacks.includes('node')) return { ops: [], remedies: [] };
  if (det.jsRunner === 'vitest') return planVitest(cwd, det, files);
  if (det.jsRunner === 'jest') return planJest(cwd, det, files);
  if (det.jsRunner !== null) return { ops: [], remedies: [] };
  const hasJsTests = files.some((f) => det.testGlobs.some((g) => globToRegex(g).test(f)));
  return hasJsTests
    ? { ops: [], remedies: ['No test runner found. Install Vitest (npm i -D vitest) and run init again, or add a setup file that calls expect.hasAssertions() to your runner.'] }
    : { ops: [], remedies: [] };
}
