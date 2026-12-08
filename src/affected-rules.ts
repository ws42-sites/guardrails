import { builtinModules } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { isE2eFile, isTestFile, matchesAny, SOURCE_EXT } from './util.js';

export const SELECTION_SCHEMA = 'guardrails.selection/1';

/** Why `affected` chose everything, or why it chose a short list. Checked in this order; the first hit wins. */
export type ReasonCode =
  | 'BASE_UNRESOLVED' | 'GLOBAL_FILE' | 'UNRESOLVED_IMPORT' | 'DELETED_SOURCE' | 'NO_OWNER'
  | 'EMPTY_SELECTION' | 'ABOVE_THRESHOLD' | 'SELECTOR_ERROR' | 'DOCS_ONLY' | 'RELEASE_DEPTH' | 'NIGHTLY_STALE' | 'MISS_RATCHET';

export type FileClass = 'global' | 'test' | 'data' | 'doc' | 'source' | 'unknown';

/**
 * Files that can change how every test behaves. Hard-coded so a config cannot drop them:
 * ci.globalFiles is merged in on top (add-only).
 */
export const CORE_GLOBAL_FILES: readonly string[] = [
  '**/package-lock.json', '**/npm-shrinkwrap.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lock', '**/bun.lockb',
  '**/Cargo.lock', '**/go.sum', '**/uv.lock', '**/poetry.lock',
  '**/package.json', '**/Cargo.toml', '**/go.mod', '**/go.work', '**/tsconfig*.json',
  '**/vitest.config.*', '**/vitest.workspace.*', '**/vitest.setup.*', '**/jest.config.*', '**/jest.setup.*', '**/playwright.config.*',
  '**/.eslintrc*', '**/eslint.config.*', '**/.prettierrc*', '**/prettier.config.*', '**/vite.config.*', '**/webpack.config.*',
  '**/pytest.ini', '**/pyproject.toml', '**/conftest.py',
  '**/.nvmrc', '**/.node-version', '**/.tool-versions', '**/.env*', '**/Dockerfile*',
  '.github/**', 'guardrails.config.json', 'guardrails.md',
  // Build, install and tool settings that change how any test runs, even when no test names them.
  '**/.npmrc', '**/.yarnrc*', '**/pnpm-workspace.yaml', '**/babel.config.*', '**/.babelrc*', '**/.swcrc', '**/jsconfig.json',
  '**/requirements*.txt', '**/tox.ini', '**/setup.cfg', '**/setup.py', '**/Gemfile*', '**/build.gradle*', '**/settings.gradle*', '**/pom.xml',
  '**/rust-toolchain*', '.cargo/**', '**/Makefile', '**/docker-compose*', '**/.mocharc*',
  // The selector's own files: changing how tests are chosen must not be judged by the old selection.
  'src/affected.ts', 'src/affected-*.ts',
];

export const globalGlobs = (cfg: GuardrailsConfig): string[] => [...new Set([...CORE_GLOBAL_FILES, ...cfg.ci.globalFiles])];

/** Languages with no import graph here: a change can only be tied to a test by name. */
export const NO_GRAPH_EXT = /\.(rs|go|py|rb|java|kt|kts|cs|php|swift|c|h|cc|cpp|hpp|sh|html?|css|scss|sass|less|vue|svelte|astro)$/i;
const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

// Any tool config (tsup.config.ts, foo.config.js) can change how tests run.
const CONFIG_LIKE = /(^|\/)[^/]*\.config\.[^/]+$/;

export function classify(cfg: GuardrailsConfig, file: string): FileClass {
  if (matchesAny(file, globalGlobs(cfg)) || (CONFIG_LIKE.test(file) && !/\.(test|spec)\./.test(file))) return 'global';
  if (isTestFile(cfg, file) || isE2eFile(cfg, file)) return 'test';
  if (matchesAny(file, cfg.ci.dataGlobs)) return 'data';
  if (DOC_EXT.test(file) || (/^docs\//.test(file) && !SOURCE_EXT.test(file))) return 'doc';
  if (SOURCE_EXT.test(file) || NO_GRAPH_EXT.test(file)) return 'source';
  return 'unknown';
}

const DATA_FOLDERS = new Set(['fixtures', 'fixture', '__fixtures__', '__snapshots__', 'snapshots', 'templates', 'data']);

/**
 * The folder whose tests own a data file: its nearest package folder, or, in a single-package repo, its own folder
 * with fixture-style folder names peeled off (test/fixtures/a.json is owned by test/). Empty means no folder owner.
 */
export function ownerDir(cwd: string, file: string): string {
  let dir = dirname(file) === '.' ? '' : dirname(file);
  for (let d = dir; d; d = dirname(d) === '.' ? '' : dirname(d)) {
    if (manifestAt(cwd, d)) return d;
  }
  while (dir && DATA_FOLDERS.has(dir.split('/').pop() as string)) dir = dirname(dir) === '.' ? '' : dirname(dir);
  return dir;
}
const MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml'];
const manifestAt = (cwd: string, dir: string): boolean => MANIFESTS.some((m) => safeRead(cwd, `${dir}/${m}`) !== null);
function safeRead(cwd: string, f: string): string | null {
  try { return readFileSync(join(cwd, f), 'utf8'); } catch { return null; }
}

/** Package name of a bare specifier: `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
export function packageName(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

const BUILTINS = new Set(builtinModules);
export const isNodeBuiltin = (spec: string): boolean => spec.startsWith('node:') || BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0]);

/** Packages declared by the importing file's nearest package.json files, up to the repo root. */
export function declaredPackages(cwd: string, source: string, cache: Map<string, Set<string>>): Set<string> {
  const out = new Set<string>();
  for (let d = dirname(source) === '.' ? '' : dirname(source); ; d = dirname(d) === '.' ? '' : dirname(d)) {
    let names = cache.get(d);
    if (!names) {
      names = new Set();
      try {
        const pkg = JSON.parse(safeRead(cwd, d ? `${d}/package.json` : 'package.json') ?? '{}') as Record<string, unknown>;
        for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const v = pkg[k];
          // A workspace:, file: or link: dependency is local code, so its changes must be traced, never carved out.
          if (v && typeof v === 'object') for (const [n, ver] of Object.entries(v as Record<string, unknown>)) if (!/^(workspace|file|link|portal):/.test(String(ver))) names.add(n);
        }
      } catch { /* a broken package.json declares nothing */ }
      cache.set(d, names);
    }
    for (const n of names) out.add(n);
    if (!d) break;
  }
  return out;
}

/**
 * True when an import that could not be resolved is harmless: a node: builtin, or a package the project declares.
 * Relative, absolute and alias specifiers are never harmless, because they hide which tests reach a file.
 */
export function isExternalSpecifier(cwd: string, source: string, spec: string, cache: Map<string, Set<string>>): boolean {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || spec.startsWith('~')) return false;
  if (isNodeBuiltin(spec)) return true;
  return declaredPackages(cwd, source, cache).has(packageName(spec));
}

/** JSON with sorted keys, so a hash of it does not depend on property order. */
export function stableJson(v: unknown): string {
  const sort = (x: unknown): unknown => Array.isArray(x) ? x.map(sort)
    : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, sort(val)])) : x;
  return JSON.stringify(sort(v));
}
