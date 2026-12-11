import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { stripComments } from '../strip-comments.js';
import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { validOwner } from '../init.js';
import { globToRegex, isTestFile, listFiles, readText, violation } from '../util.js';

const VITEST_CONFIGS = /^(vitest|vite)\.config\.(ts|mts|cts|js|mjs|cjs)$|^vitest\.workspace\.(ts|js|mjs)$/;
const SETUP_PACKAGE = '@ws42ca/guardrails/vitest-setup';
const LEGACY_SETUP_PACKAGE = '@ws42/guardrails/vitest-setup';

const JEST_CONFIGS = /^jest\.config\.(js|ts|mjs|cjs|json)$/;
const MOCHA_CONFIGS = /^\.mocharc(\..+)?$/;

interface Runners { vitest: boolean; jest: boolean; other: boolean }

/** Self-contained runner sniffing: config files first, then package.json. No runner found means "treat as Vitest". */
function detectRunners(ctx: CheckContext, files: string[]): Runners {
  let pkg: { dependencies?: object; devDependencies?: object; scripts?: { test?: string }; jest?: unknown } = {};
  try { pkg = JSON.parse(readText(ctx.cwd, 'package.json')) as typeof pkg; } catch { /* no or unreadable package.json */ }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, unknown>;
  const dep = (...names: string[]): boolean => names.some((n) => n in deps);
  return {
    vitest: files.some((f) => VITEST_CONFIGS.test(f)) || dep('vitest'),
    jest: files.some((f) => JEST_CONFIGS.test(f)) || pkg.jest !== undefined || dep('jest', 'ts-jest', 'babel-jest'),
    other: files.some((f) => MOCHA_CONFIGS.test(f)) || dep('mocha') || /node\s+--test/.test(pkg.scripts?.test ?? ''),
  };
}

const resolveLocal = (ctx: CheckContext, s: string): string | undefined =>
  [s, `${s}.ts`, `${s}.js`].map((p) => posix.normalize(p.replace(/^<rootDir>\//, '').replace(/^\.\//, ''))).find((p) => existsSync(join(ctx.cwd, p)));

/** TEST-9 for Jest: setupFilesAfterEnv must reach a local file that calls expect.hasAssertions(). */
function checkJestSetup(ctx: CheckContext, files: string[]): Violation[] {
  const configs = files.filter((f) => JEST_CONFIGS.test(f));
  const declared: string[] = [];
  for (const c of configs) {
    const src = stripComments(readText(ctx.cwd, c));
    for (const m of src.matchAll(/setupFilesAfterEnv['"]?\s*:\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/g))
      for (const s of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) declared.push(s[1]);
  }
  try {
    const pkg = JSON.parse(readText(ctx.cwd, 'package.json')) as { jest?: { setupFilesAfterEnv?: string[] } };
    declared.push(...(pkg.jest?.setupFilesAfterEnv ?? []));
  } catch { /* no or unreadable package.json */ }
  for (const s of declared) {
    const hit = resolveLocal(ctx, s);
    if (hit && callsHasAssertions(readText(ctx.cwd, hit))) return [];
  }
  const where = configs[0] ?? 'package.json';
  return [violation('TEST-9', where, 'no Jest setup file calls expect.hasAssertions(). Add a setup file containing `beforeEach(() => { expect.hasAssertions(); });` to setupFilesAfterEnv.', 'setup')];
}

/** A real call: comments are blanked and a constant-false guard (if (false), false &&) does not count. */
function callsHasAssertions(src: string): boolean {
  const code = stripComments(src);
  if (/\bif\s*\(\s*(false|0|!\s*(true|1))\s*\)|\b(false|0)\s*&&/.test(code)) return false;
  return /expect\.hasAssertions\(\s*\)/.test(code);
}

/** TEST-9: the test runner's setup must enforce expect.hasAssertions(). */
function checkAssertionSetup(ctx: CheckContext, files: string[]): Violation[] {
  if (!files.some((f) => isTestFile(ctx.config, f))) return [];
  const runners = detectRunners(ctx, files);
  if (!runners.vitest && runners.jest) return checkJestSetup(ctx, files);
  // Mocha and node:test have no equivalent global hook: the rule does not apply rather than guess.
  if (!runners.vitest && runners.other) return [];
  // Per-package configs in a monorepo count too; their setup paths are relative to their own folder.
  // Only the root config or a package's own config counts: a decoy under a plain folder is never run by the real test command.
  const configs = files.filter((f) => VITEST_CONFIGS.test(posix.basename(f)) && (posix.dirname(f) === '.' || files.includes(posix.join(posix.dirname(f), 'package.json'))));
  const setupFiles: { entry: string; dir: string }[] = [];
  for (const c of configs) {
    const src = stripComments(readText(ctx.cwd, c));
    for (const m of src.matchAll(/setupFiles\s*:\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/g))
      for (const s of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) setupFiles.push({ entry: s[1], dir: posix.dirname(c) });
  }
  if (setupFiles.some((s) => s.entry.includes(SETUP_PACKAGE) || s.entry.includes(LEGACY_SETUP_PACKAGE))) return [];
  for (const { entry, dir } of setupFiles) {
    const candidates = [entry, `${entry}.ts`, `${entry}.js`].map((p) => posix.normalize(posix.join(dir, p.replace(/^\.\//, ''))));
    const hit = candidates.find((p) => existsSync(join(ctx.cwd, p)));
    if (hit && callsHasAssertions(readText(ctx.cwd, hit))) return [];
  }
  const where = configs[0] ?? 'vitest.config.ts';
  return [violation('TEST-9', where, `no Vitest setup file calls expect.hasAssertions(). Add "${SETUP_PACKAGE}" to test.setupFiles.`, 'setup')];
}

// The template ships this literal; it names nobody, so it must not count as an owner.
const OWNER_PLACEHOLDER = '@OWNER';
interface OwnerRule { re: RegExp; owners: number; placeholders: number; invalid: string[] }
function parseCodeowners(src: string): OwnerRule[] {
  const out: OwnerRule[] = [];
  for (const raw of src.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    let p = pattern;
    const anchored = p.startsWith('/') || p.slice(0, -1).includes('/');
    p = p.replace(/^\//, '');
    if (p.endsWith('/')) p += '**';
    else if (!p.includes('*')) p = `${p}{,/**}`;
    const named = owners.filter((o) => o !== OWNER_PLACEHOLDER);
    // GitHub ignores a token that is not @user, @org/team or an email, so it owns nothing.
    const real = named.filter(validOwner).length;
    out.push({ re: globToRegex(anchored ? p : `**/${p}`), owners: real, placeholders: owners.length - named.length, invalid: named.filter((o) => !validOwner(o)) });
  }
  return out;
}

/** CFG-2: CODEOWNERS must give the config, the workflows and the baseline a human owner. */
function checkCodeowners(ctx: CheckContext, files: string[]): Violation[] {
  const file = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].find((f) => files.includes(f) || existsSync(join(ctx.cwd, f)));
  const configs = ['guardrails.config.json', 'guardrails.md'].filter((f) => existsSync(join(ctx.cwd, f)));
  const required = [...(configs.length ? configs : ['guardrails.config.json']), '.github/workflows/guardrails.yml', ctx.config.baselineFile];
  if (!file) return [violation('CFG-2', '.github/CODEOWNERS', `missing. It must assign an owner to ${required.join(', ')}.`, 'missing')];
  const rules = parseCodeowners(readText(ctx.cwd, file));
  const v: Violation[] = [];
  let placeholder = false;
  const bad = new Set<string>();
  for (const path of required) {
    const last = [...rules].reverse().find((r) => r.re.test(path));
    if (last && last.owners === 0 && last.invalid.length) last.invalid.forEach((o) => bad.add(o));
    else if (last && last.owners === 0 && last.placeholders > 0) placeholder = true;
    else if (!last || last.owners === 0) v.push(violation('CFG-2', file, `does not assign an owner to ${path}.`, `path:${path}`));
  }
  // One message per file: the fix is the same wherever the placeholder sits.
  if (placeholder) v.push(violation('CFG-2', file, 'still has the @OWNER placeholder. Run "guardrails init --owner @you" or put a real owner in CODEOWNERS.', 'placeholder'));
  if (bad.size) v.push(violation('CFG-2', file, `has owner(s) GitHub ignores: ${[...bad].join(', ')}. An owner must be @user, @org/team or an email address.`, `invalid:${[...bad].join(',')}`));
  return v;
}

export function checkSetup(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  return { violations: [...checkAssertionSetup(ctx, files), ...checkCodeowners(ctx, files)] };
}
