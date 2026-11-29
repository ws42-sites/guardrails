import { existsSync, readFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import type { GuardrailsConfig } from './config.js';
import { listFiles } from './util.js';
import { isExternalSpecifier, packageName } from './affected-rules.js';

export interface Graph {
  deps: Map<string, string[]>; unresolved?: { source: string; spec: string };
  /** Importers of a local workspace package, with the package folder: a change under it reaches the importer. */
  localDeps: { importer: string; dir: string }[];
  /** Files that read build output (dist, build, out): a source change cannot be traced through it. */
  buildReaders: string[];
}

/** Workspace packages by name -> folder, from the tracked package.json files below the root. */
function localPackages(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of listFiles(cwd)) {
    if (!f.endsWith('/package.json') || f.includes('node_modules/')) continue;
    try {
      const name = (JSON.parse(readFileSync(join(cwd, f), 'utf8')) as { name?: unknown }).name;
      if (typeof name === 'string') out.set(name, f.slice(0, -'/package.json'.length));
    } catch { /* a broken package.json names nothing */ }
  }
  return out;
}

const BUILD_OUTPUT = /^(dist|build|out)\//;

interface CruisedModule { source: string; dependencies: { module?: string; resolved: string; couldNotResolve?: boolean; coreModule?: boolean }[] }

const BASE_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.node'];

/**
 * Import graph of the given roots (dependency-cruiser; never runs repo code).
 * Package "exports" subpaths resolve (exportsFields + conditionNames), and an import that still cannot be resolved
 * is ignored only when it names a node: builtin or a package the project declares. Anything else is reported.
 */
export async function importGraph(cwd: string, cfg: GuardrailsConfig, roots: string[]): Promise<Graph> {
  const { cruise } = await import('dependency-cruiser');
  const tsConfig = cfg.architecture.tsConfig ?? (existsSync(join(cwd, 'tsconfig.json')) ? 'tsconfig.json' : undefined);
  // The usual script extensions, plus framework ones the project actually has.
  const used = new Set(listFiles(cwd).map((f) => extname(f)));
  const extensions = [...BASE_EXT, ...['.vue', '.svelte', '.astro'].filter((e) => used.has(e))];
  const result = await cruise(roots, {
    baseDir: cwd, doNotFollow: { path: 'node_modules' }, tsPreCompilationDeps: true,
    // No 'types' condition: it is listed first in most packages and points at .d.ts files that do not exist for a .js subpath.
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'], extensions },
    ...(tsConfig ? { tsConfig: { fileName: join(cwd, tsConfig) } } : {}),
  } as never);
  const modules = (result.output as unknown as { modules: CruisedModule[] }).modules;
  const cache = new Map<string, Set<string>>();
  const local = localPackages(cwd);
  const localDeps: Graph['localDeps'] = [];
  const buildReaders = new Set<string>();
  for (const m of modules) {
    for (const d of m.dependencies) {
      const spec = d.module ?? d.resolved;
      const dir = spec.startsWith('.') || spec.startsWith('/') ? undefined : local.get(packageName(spec));
      if (dir) { localDeps.push({ importer: m.source, dir }); continue; }
      if (d.couldNotResolve && !d.coreModule && !isExternalSpecifier(cwd, m.source, spec, cache)) {
        return { deps: new Map(), unresolved: { source: m.source, spec }, localDeps: [], buildReaders: [] };
      }
      if (!d.couldNotResolve && BUILD_OUTPUT.test(d.resolved)) buildReaders.add(m.source);
    }
  }
  return { deps: new Map(modules.map((m) => [m.source, m.dependencies.map((d) => d.resolved)])), localDeps, buildReaders: [...buildReaders] };
}
