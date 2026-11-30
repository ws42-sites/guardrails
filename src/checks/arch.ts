import { checkRegistry } from './registry.js';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CheckContext, CheckOutput, Metric, Violation } from '../types.js';
import {
  globToRegex, isHelperFile, isProductFile, isTestFile, listFiles, matchesAny, mergeBase, readText, showAt, SOURCE_EXT, violation,
} from '../util.js';

const require = createRequire(import.meta.url);
const rx = (globs: string[]): string => globs.map((g) => globToRegex(g).source).join('|');

interface DcViolation { from: string; to: string; rule: { name: string; severity: string } }

/** ARCH-1 boundaries and ARCH-6 fixture imports, via dependency-cruiser. */
async function cruiseBoundaries(ctx: CheckContext, files: string[]): Promise<Violation[]> {
  const cfg = ctx.config;
  const notProd = [...cfg.tests.globs, ...cfg.tests.helperGlobs, ...cfg.fixtures.globs, ...cfg.fixtures.devOnly];
  const forbidden: object[] = cfg.architecture.forbidden.map((r, i) => ({
    name: `ARCH-1:${r.name ?? i}`,
    comment: r.message ?? '',
    severity: 'error',
    from: { path: rx(r.from), pathNot: rx([...notProd, ...(r.except ?? [])]) },
    to: { path: rx(r.to) },
  }));
  forbidden.push({
    name: 'ARCH-6:fixture-import',
    comment: 'Production code imports a fixture. Only tests and dev-only code may.',
    severity: 'error',
    from: { path: rx(cfg.sourceRoots.map((r) => (r.includes('*') ? r : `${r.replace(/\/$/, '')}/**`))), pathNot: rx(notProd) },
    to: { path: rx(cfg.fixtures.globs) },
  });
  const roots = files.filter((f) => SOURCE_EXT.test(f) && (isProductFile(cfg, f) || isHelperFile(cfg, f)));
  if (!roots.length) return [];

  const { cruise } = await import('dependency-cruiser');
  const extractTSConfig = (await import('dependency-cruiser/config-utl/extract-ts-config')).default as (p: string) => unknown;
  const tsConfigFile = cfg.architecture.tsConfig ?? (existsSync(join(ctx.cwd, 'tsconfig.json')) ? 'tsconfig.json' : undefined);
  {
    const result = await cruise(
      roots,
      {
        validate: true,
        baseDir: ctx.cwd,
        ruleSet: { forbidden } as never,
        doNotFollow: { path: 'node_modules' },
        tsPreCompilationDeps: true,
        ...(tsConfigFile ? { tsConfig: { fileName: join(ctx.cwd, tsConfigFile) } } : {}),
      } as never,
      (tsConfigFile ? { tsConfig: join(ctx.cwd, tsConfigFile) } : {}) as never,
      (tsConfigFile ? { tsConfig: extractTSConfig(join(ctx.cwd, tsConfigFile)) } : {}) as never,
    );
    const out = result.output as unknown as { summary: { violations: DcViolation[] } };
    return out.summary.violations.map((x) => {
      // Split on the first colon only: imported rule names hold colons ("dependency-cruiser:no-ui-to-db") and must stay whole.
      const at = x.rule.name.indexOf(':');
      const rule = at < 0 ? x.rule.name : x.rule.name.slice(0, at);
      const name = at < 0 ? '' : x.rule.name.slice(at + 1);
      const def = cfg.architecture.forbidden.find((r, i) => String(r.name ?? i) === name);
      const msg = rule === 'ARCH-6'
        ? `imports fixture ${x.to}. Only tests and dev-only code may load fixtures.`
        : `imports ${x.to}, crossing boundary "${name}".${def?.message ? ` ${def.message}` : ''}`;
      return violation(rule, x.from, msg, `${name}:${x.to}`);
    });
  }
}

/** ARCH-2 singletons, ARCH-5 restricted strings, ARCH-6 public fixture assets referenced by prod code. */
function scanSources(ctx: CheckContext, files: string[]): Violation[] {
  const cfg = ctx.config;
  const v: Violation[] = [];
  const product = files.filter((f) => isProductFile(cfg, f) && !matchesAny(f, cfg.fixtures.devOnly));
  const texts = new Map(product.map((f) => [f, readText(ctx.cwd, f)]));

  for (const name of cfg.architecture.singletons) {
    const def = new RegExp(`\\b(?:function\\s*\\*?\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*[=:]|(?:async\\s+)?${name}\\s*\\([^)]*\\)\\s*(?::[^{=]+)?\\{)`);
    const where = product.filter((f) => def.test(texts.get(f) ?? ''));
    if (where.length > 1)
      for (const f of where.slice(1))
        v.push(violation('ARCH-2', f, `defines ${name}, which is already defined in ${where[0]}. Keep one implementation and import it.`, `singleton:${name}`));
  }

  for (const r of cfg.architecture.restrictedStrings) {
    const re = new RegExp(r.pattern);
    for (const [f, src] of texts) {
      if (matchesAny(f, r.allowIn)) continue;
      const i = src.split('\n').findIndex((l) => re.test(l));
      if (i >= 0) v.push(violation('ARCH-5', f, `matches /${r.pattern}/. ${r.message}`, `str:${r.pattern}`, i + 1));
    }
  }

  const pub = cfg.fixtures.publicDir.replace(/\/$/, '');
  const assets = files.filter((f) => f.startsWith(`${pub}/`) && matchesAny(f, cfg.fixtures.globs));
  if (assets.length) {
    const consumers = files.filter(
      (f) => !isTestFile(cfg, f) && !isHelperFile(cfg, f) && !matchesAny(f, cfg.fixtures.devOnly) &&
        (texts.has(f) || (/\.(css|scss|html|astro|vue|svelte)$/.test(f) && !f.startsWith(`${pub}/`))),
    );
    for (const a of assets) {
      const served = a.slice(pub.length);
      for (const c of consumers) {
        const src = texts.get(c) ?? readText(ctx.cwd, c);
        if (src.includes(served)) v.push(violation('ARCH-6', c, `references fixture asset ${served}. Fixtures must not ship to every user.`, `asset:${served}`));
      }
    }
  }
  return v;
}

const NON_REGISTRY_SPEC = /^(file:|link:|workspace:|portal:|git\+|git:|github:|gitlab:|bitbucket:|gist:|ssh:\/\/|git@[^\s:]+:|https?:\/\/|~\/|\/|[\w.-]+\/[\w.-]+(#.*)?$)/;
// An npm alias ("npm:other@1") swaps in a different package under the same name.
const FOREIGN_SPEC = (spec: string): boolean => NON_REGISTRY_SPEC.test(spec) || spec.startsWith('npm:');
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
const LIFECYCLE = /^(?:pre|post)?(?:install|prepare|pack|publish)$/;

type Json = Record<string, unknown>;
const parsePkg = (s: string | null): Json => {
  try {
    return s ? (JSON.parse(s) as Json) : {};
  } catch {
    return {};
  }
};

/** Every spec string in package.json that decides what gets installed or run, keyed by where it lives. */
function specMap(p: Json): Map<string, string> {
  const out = new Map<string, string>();
  for (const sec of DEP_SECTIONS) for (const [n, v] of Object.entries((p[sec] ?? {}) as Json)) out.set(`${sec}:${n}`, String(v));
  const walk = (prefix: string, o: unknown): void => {
    if (typeof o === 'string') out.set(prefix, o);
    else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(`${prefix}>${k}`, v);
  };
  for (const sec of ['overrides', 'resolutions']) walk(sec, p[sec]);
  walk('pnpm.overrides', (p.pnpm as Json | undefined)?.overrides);
  for (const [n, v] of Object.entries((p.scripts ?? {}) as Json)) if (LIFECYCLE.test(n)) out.set(`scripts:${n}`, String(v));
  return out;
}

/** ARCH-4: dependencies added vs base that are not in deps.allow, plus source swaps, overrides and install scripts. */
function newDeps(ctx: CheckContext): { v: Violation[]; added: string[]; check: string[] } {
  if (!ctx.base || !existsSync(join(ctx.cwd, 'package.json'))) return { v: [], added: [], check: [] };
  const old = showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), 'package.json');
  // Peers count: npm 7+ installs them automatically.
  const names = (p: Json): Set<string> => new Set(DEP_SECTIONS.flatMap((sec) => Object.keys((p[sec] ?? {}) as Json)));
  const before = names(parsePkg(old));
  const cur = JSON.parse(readText(ctx.cwd, 'package.json')) as Json;
  const added = [...names(cur)].filter((d) => !before.has(d));
  const allowBefore = (() => {
    try {
      return (JSON.parse(showAt(ctx.cwd, mergeBase(ctx.cwd, ctx.base), 'guardrails.config.json') ?? '{}').deps?.allow ?? []) as string[];
    } catch {
      return [];
    }
  })();
  const allowAdded = ctx.config.deps.allow.filter((d) => !allowBefore.includes(d));
  const v = added
    .filter((d) => !ctx.config.deps.allow.includes(d))
    .map((d) => violation('ARCH-4', 'package.json', `adds dependency "${d}" (not in deps.allow). A code owner must add it to deps.allow (CODEOWNER-protected config).`, `dep:${d}`));
  // Same name, different source: an installed name must not be repointed at a git URL, local path or alias.
  const was = specMap(parsePkg(old));
  // A name the base already installed, in any section, is a surprise when its source changes. A newly added name is the
  // owner's call via deps.allow (a name that is not allowed is reported above), but approving a name approves a registry
  // package: a git, URL or alias source for it is still flagged unless the same PR adds the name to deps.allow.
  // A local path (file:, link:, workspace:, portal:) ships inside the PR, so reviewers can see it.
  const LOCAL = /^(?:file:|link:|workspace:|portal:)/;
  const isDepKey = (k: string): boolean => DEP_SECTIONS.some((sec) => k.startsWith(`${sec}:`));
  const nameOf = (k: string): string => k.slice(k.indexOf(':') + 1);
  for (const [key, spec] of specMap(cur)) {
    if (was.get(key) === spec) continue;
    if (key.startsWith('scripts:'))
      v.push(violation('ARCH-4', 'package.json', `adds or changes the "${key.slice(8)}" lifecycle script, which runs on every install. A code owner must review it.`, `spec:${key}`));
    else if (FOREIGN_SPEC(spec) && (!isDepKey(key) || before.has(nameOf(key)) || (!LOCAL.test(spec) && ctx.config.deps.allow.includes(nameOf(key)) && !allowAdded.includes(nameOf(key)))))
      v.push(violation('ARCH-4', 'package.json', `points ${key.replace(':', ' ')} at "${spec}", a source other than the npm registry. A code owner must review it.`, `spec:${key}`));
  }
  // Local and git specs (file:, link:, workspace:, git URLs) never resolve from npm, so the registry check doesn't apply.
  const spec = (d: string): string => String(DEP_SECTIONS.map((sec) => (cur[sec] as Json | undefined)?.[d]).find((x) => x !== undefined) ?? '');
  const fromNpm = (d: string) => !NON_REGISTRY_SPEC.test(spec(d));
  return { v, added, check: [...new Set([...added, ...allowAdded])].filter(fromNpm) };
}

/** ARCH-3: modules unreachable from production entries, via knip --production. */
async function knipUnused(ctx: CheckContext, files: string[]): Promise<{ v: Violation[]; error?: string }> {
  const cfg = ctx.config;
  if (!cfg.architecture.entries.length) return { v: [] };
  // No package.json or no file under an entry glob means knip has nothing to follow; spawning it would only report a crash.
  // An empty list means the caller did not enumerate the repo, so only a real listing can show that there is nothing to follow.
  if (files.length && (!files.includes('package.json') || !cfg.architecture.entries.some((e) => files.some((f) => globToRegex(e).test(f))))) return { v: [] };
  const tmp = mkdtempSync(join(tmpdir(), 'guardrails-knip-'));
  const conf = join(tmp, 'knip.json');
  const project = cfg.sourceRoots.map((r) => (r.includes('*') ? `${r}!` : `${r.replace(/\/$/, '')}/**/*.{ts,tsx,js,jsx,mjs}!`));
  try {
    let dir = dirname(require.resolve('knip'));
    while (!existsSync(join(dir, 'bin', 'knip.js')) && dirname(dir) !== dir) dir = dirname(dir);
    // Knip's plugins auto-enable from package.json and then execute the repo's own tool configs (vitest.config.js,
    // eslint.config.mjs...). Repo content is untrusted, so every plugin is switched off; entries come from our config only.
    const { Plugins } = (await import(pathToFileURL(join(dir, 'dist', 'plugins', 'index.js')).href)) as { Plugins: Record<string, unknown> };
    const plugins = Object.fromEntries(Object.keys(Plugins).map((n) => [n, false]));
    writeFileSync(conf, JSON.stringify({ ...plugins, entry: cfg.architecture.entries.map((e) => `${e}!`), project, ignore: [...cfg.tests.globs, ...cfg.tests.helperGlobs, ...cfg.fixtures.globs] }));
    const bin = join(dir, 'bin', 'knip.js');
    const out = execFileSync(process.execPath, [bin, '--config', conf, '--production', '--include', 'files', '--reporter', 'json', '--no-exit-code', '--no-progress'], {
      cwd: ctx.cwd, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000,
    });
    const json = JSON.parse(out.slice(out.indexOf('{'))) as { files?: string[]; issues?: { file: string; files?: unknown[] }[] };
    const unused = new Set<string>(json.files ?? []);
    for (const i of json.issues ?? []) if (i.files && (i.files as unknown[]).length) unused.add(i.file);
    return {
      v: [...unused].filter((f) => SOURCE_EXT.test(f)).map((f) => violation('ARCH-3', f, 'is not reachable from any production entry (architecture.entries). Wire it in or delete it and its tests.', 'unreachable')),
    };
  } catch (e) {
    return { v: [], error: (e as Error).message.split('\n')[0] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function checkArch(ctx: CheckContext, files = listFiles(ctx.cwd)): Promise<CheckOutput> {
  const metrics: Metric[] = [];
  const violations = [...(await cruiseBoundaries(ctx, files)), ...scanSources(ctx, files)];
  const deps = newDeps(ctx);
  violations.push(...deps.v);
  if (deps.added.length) metrics.push({ name: 'deps.added', value: deps.added.length, detail: deps.added.join(', ') });
  const reg = await checkRegistry(ctx, deps.check.filter((d) => !d.startsWith('node:')));
  violations.push(...reg.v);
  metrics.push(...reg.metrics);
  if (ctx.options.knip) {
    const k = await knipUnused(ctx, files);
    violations.push(...k.v);
    if (k.error) metrics.push({ name: 'knip', value: 'error', detail: k.error });
  }
  return { violations, metrics };
}
