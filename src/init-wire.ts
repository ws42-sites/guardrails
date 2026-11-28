import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Detection } from './detect.js';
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

/** String entries of every `<key>: [..]` (or single string) in a config's text. */
function declared(src: string, key: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(`${key}['"]?\\s*:\\s*(\\[[^\\]]*\\]|['"\`][^'"\`]+['"\`])`, 'g')))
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

/** Append `entry` to the only `key: [...]` array in `src`, or add the key inside the only object matched by `open`. null when that is ambiguous. */
function insertEntry(src: string, key: string, entry: string, open: RegExp): string | null {
  const quoted = `'${entry}'`;
  const keys = src.match(new RegExp(`\\b${key}\\b`, 'g'))?.length ?? 0;
  if (keys > 1) return null;
  if (keys === 1) {
    const arr = new RegExp(`(\\b${key}\\s*:\\s*\\[)([^\\]]*)(\\])`).exec(src);
    if (!arr) return null;
    const inner = arr[2].replace(/\s+$/, '');
    const joined = inner.trim() === '' ? quoted : `${inner}${inner.endsWith(',') ? '' : ','} ${quoted}`;
    return src.slice(0, arr.index) + arr[1] + joined + arr[3] + src.slice(arr.index + arr[0].length);
  }
  const g = new RegExp(open.source, `${open.flags.replace('g', '')}g`);
  const hits = [...src.matchAll(g)];
  if (hits.length !== 1) return null;
  const at = (hits[0].index ?? 0) + hits[0][0].length;
  return `${src.slice(0, at)} ${key}: [${quoted}],${src.slice(at)}`;
}

function planVitest(cwd: string, det: Detection, files: string[]): Wiring {
  const configs = files.filter((f) => VITEST_CONFIG.test(f));
  const all = files.filter((f) => /(^|\/)(vitest|vite)\.config\./.test(f));
  const satisfied = all.some((c) => declared(text(cwd, c) ?? '', 'setupFiles').some((s) =>
    PACKAGES.some((p) => s.includes(p)) || [s, `${s}.ts`, `${s}.js`].some((p) => existsSync(join(cwd, p.replace(/^\.\//, ''))) && callsHasAssertions(cwd, p.replace(/^\.\//, '')))));
  if (satisfied) return { ops: [], remedies: [] };
  const setup = setupName(cwd, 'vitest.setup.ts', 'vitest.guardrails-setup.ts');
  const ops: FileOp[] = setup.write ? [{ file: setup.file, body: VITEST_SETUP_BODY, existed: false }] : [];
  const rel = `./${setup.file}`;
  const target = configs.includes(det.jsRunnerConfig ?? '') ? det.jsRunnerConfig : configs.find((c) => c.startsWith('vitest.')) ?? configs[0];
  if (!target) {
    ops.push({
      file: 'vitest.config.ts',
      body: `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { setupFiles: ['${rel}'] } });\n`,
      existed: false,
    });
    return { ops, remedies: [] };
  }
  const next = insertEntry(text(cwd, target) as string, 'setupFiles', rel, /\btest\s*:\s*\{/);
  if (next === null) return { ops, remedies: [`Add '${rel}' to test.setupFiles in ${target}.`] };
  ops.push({ file: target, body: next, existed: true });
  return { ops, remedies: [] };
}

/** Edit a JSON object holding Jest options (package.json "jest" key or jest.config.json), keeping key order and indent. */
function jestJson(src: string, entry: string, inPackage: boolean): string | null {
  let data: Record<string, unknown>;
  try { data = JSON.parse(src.replace(/^﻿/, '')) as Record<string, unknown>; } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const section = inPackage ? data.jest ?? {} : data;
  if (!section || typeof section !== 'object' || Array.isArray(section)) return null;
  const opts = section as Record<string, unknown>;
  const cur = opts.setupFilesAfterEnv;
  if (cur !== undefined && !Array.isArray(cur)) return null;
  opts.setupFilesAfterEnv = [...(cur ?? []), entry];
  if (inPackage) data.jest = opts;
  const indent = /^([ \t]+)"/m.exec(src)?.[1] ?? '  ';
  return `${JSON.stringify(data, null, indent)}${src.endsWith('\n') || src === '' ? '\n' : ''}`;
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
    else next = insertEntry(src, 'setupFilesAfterEnv', entry, /^(?:module\.exports\s*=\s*|export\s+default\s*)\{/m);
  }
  if (next === null) return { ops, remedies: [`Add '${entry}' to setupFilesAfterEnv in ${target}.`] };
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
