import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, globToRegex, isAlwaysSkipped, isSkippedPath, listFiles } from './util.js';

export type Stack = 'node' | 'python' | 'go' | 'rust';
export type JsRunner = 'vitest' | 'jest' | 'mocha' | 'node' | null;

export interface Detection {
  stacks: Stack[];
  jsRunner: JsRunner;
  jsRunnerConfig: string | null;
  testCommand: string | null;
  testGlobs: string[];
  sourceRoots: string[];
  baseBranch: string;
  owner: string | null;
  /** Guessed from the git remote. Never used automatically: a fork or someone else's org would clear CFG-2 for the wrong party. */
  ownerSuggestion: string | null;
  unreadLanguages: string[];
  /** For each decided field, where the answer came from, so init can explain itself. */
  evidence: Record<string, string>;
}

// Mirrors the config default, so a repo without Node keeps whatever check already assumes.
const DEFAULT_TEST_GLOBS = ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/*.spec.tsx'];
const NODE_TEST_GLOBS = ['**/*.test.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', '**/*.spec.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'];
const CONVENTIONAL_ROOTS = ['src', 'lib', 'app', 'server', 'api', 'functions', 'cmd', 'internal', 'pkg'];
const UNREAD: Partial<Record<Stack, string>> = { python: 'Python', go: 'Go', rust: 'Rust' };

// Detection only reads text and never runs anything from the repo, and a broken file must not abort init.
function read(cwd: string, file: string): string | null {
  try {
    return existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8') : null;
  } catch {
    return null;
  }
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function readJson(cwd: string, file: string): Record<string, unknown> | null {
  const text = read(cwd, file);
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text.replace(/^﻿/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function tryGit(cwd: string, args: string[]): string | null {
  try {
    return git(cwd, args).trim() || null;
  } catch {
    return null;
  }
}

/** Every directory that holds at least one listed file, so workspace patterns only match real folders. */
function dirsOf(files: string[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return dirs;
}

function expandWorkspaces(patterns: string[], dirs: Set<string>): string[] {
  const out: string[] = [];
  for (const raw of patterns) {
    if (raw.startsWith('!')) continue;
    const p = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!p) continue;
    const re = globToRegex(p);
    for (const d of [...dirs].sort()) {
      if (!re.test(d) || isSkippedPath(d)) continue;
      // Product code lives in <pkg>/src when the package has one; the package root also holds configs and tests.
      const root = dirs.has(`${d}/src`) ? `${d}/src` : d;
      if (!out.includes(root)) out.push(root);
    }
  }
  return out;
}

/** "- 'pattern'" lines under the packages: key of pnpm-workspace.yaml. */
function pnpmPackages(text: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    if (/^packages\s*:/.test(line)) inPackages = true;
    else if (/^\S/.test(line) && !line.startsWith('#')) inPackages = false;
    else if (inPackages) {
      const m = /^\s*-\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))/.exec(line);
      const v = m?.[1] ?? m?.[2] ?? m?.[3];
      if (v) out.push(v);
    }
  }
  return out;
}

function cargoMembers(text: string): string[] {
  const stripped = text.replace(/\r/g, '').replace(/#.*$/gm, '');
  const section = /^\[workspace\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(stripped)?.[1] ?? '';
  const arr = /^\s*members\s*=\s*\[([\s\S]*?)\]/m.exec(section)?.[1] ?? '';
  return [...arr.matchAll(/["']([^"']+)["']/g)].map((m) => m[1] as string);
}

function goWorkUses(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  const unquote = (s: string) => s.replace(/^["']|["']$/g, '');
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (inBlock) {
      if (line === ')') inBlock = false;
      else if (line) out.push(unquote(line));
    } else if (/^use\s*\(\s*$/.test(line)) inBlock = true;
    else {
      const m = /^use\s+(\S+)/.exec(line);
      if (m?.[1]) out.push(unquote(m[1]));
    }
  }
  return out;
}

interface RunnerResult {
  runner: JsRunner;
  config: string | null;
  evidence: string | null;
}

function detectRunner(files: string[], pkg: Record<string, unknown> | null): RunnerResult {
  const deps = { ...asRecord(pkg?.dependencies), ...asRecord(pkg?.devDependencies) };
  const scriptTest = asRecord(pkg?.scripts).test;
  const testScript = typeof scriptTest === 'string' ? scriptTest : '';
  const rootFile = (re: RegExp) => files.find((f) => !f.includes('/') && re.test(f)) ?? null;
  const vitestConfig = rootFile(/^vitest\.config\.[cm]?[jt]s$/) ?? rootFile(/^vite\.config\.[cm]?[jt]s$/);
  const jestConfig = rootFile(/^jest\.config\.[cm]?[jt]s(on)?$/);
  const mochaRc = rootFile(/^\.mocharc/);
  const jestDep = ['jest', 'ts-jest', 'babel-jest'].find((d) => d in deps);
  const jestKey = pkg !== null && 'jest' in pkg;

  const vitestEv = 'vitest' in deps ? 'package.json devDependencies.vitest' : null;
  const jestEv = jestDep ? `package.json devDependencies.${jestDep}` : jestKey ? 'package.json "jest" key' : jestConfig;
  const jestConf = jestConfig ?? (jestKey ? 'package.json' : null);

  if (vitestEv && jestEv) {
    const names = /\b(jest|vitest)\b/.exec(testScript)?.[1];
    const runner = names === 'jest' && !/\bvitest\b/.test(testScript) ? 'jest' : 'vitest';
    const why = names ? 'because scripts.test invokes it' : 'by default';
    const note = `ambiguous: vitest (${vitestEv}) and jest (${jestEv}) both present; chose ${runner} ${why}`;
    return runner === 'jest' ? { runner, config: jestConf, evidence: note } : { runner, config: vitestConfig, evidence: note };
  }
  if (vitestEv) return { runner: 'vitest', config: vitestConfig, evidence: vitestEv };
  if (jestEv) return { runner: 'jest', config: jestConf, evidence: jestEv };
  if ('mocha' in deps || mochaRc) return { runner: 'mocha', config: null, evidence: mochaRc ?? 'package.json devDependencies.mocha' };
  if (/node\s+--test/.test(testScript)) return { runner: 'node', config: null, evidence: 'package.json scripts.test' };
  if (vitestConfig) return { runner: 'vitest', config: vitestConfig, evidence: vitestConfig };
  return { runner: null, config: null, evidence: null };
}

function detectBase(cwd: string): { branch: string; evidence: string } {
  const head = tryGit(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return { branch: head.replace(/^origin\//, ''), evidence: 'git symbolic-ref refs/remotes/origin/HEAD' };
  for (const b of ['main', 'master']) {
    if (tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`])) return { branch: b, evidence: `local branch ${b}` };
  }
  const current = tryGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
  if (current) return { branch: current, evidence: 'current branch' };
  return { branch: 'main', evidence: 'default' };
}

function detectOwner(cwd: string): { owner: string | null; evidence: string | null; suggestion: string | null } {
  for (const f of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
    const text = read(cwd, f);
    if (text === null) continue;
    for (const line of text.replace(/\r/g, '').split('\n')) {
      const owner = /^\*\s+(\S+)/.exec(line)?.[1];
      if (owner && owner.toUpperCase() !== '@OWNER') return { owner, evidence: `${f} '*' line`, suggestion: null };
    }
  }
  const url = tryGit(cwd, ['remote', 'get-url', 'origin']);
  const m = url ? /(?:github|gitlab)\.com[:/]([^/\s:]+)\//i.exec(url) : null;
  return { owner: null, evidence: null, suggestion: m?.[1] ? `@${m[1]}` : null };
}

/** Static look at a repo's stack, so init can fill the config instead of asking. */
export function detect(cwd: string, files: string[] = listFiles(cwd)): Detection {
  const evidence: Record<string, string> = {};
  const has = (f: string) => files.includes(f);
  const pkg = readJson(cwd, 'package.json');

  const stacks: Stack[] = [];
  const stackEv: string[] = [];
  if (has('package.json')) {
    stacks.push('node');
    stackEv.push('package.json');
  }
  const pyFile =
    ['pyproject.toml', 'setup.py', 'setup.cfg', 'Pipfile'].find(has) ??
    files.find((f) => !f.includes('/') && /^requirements.*\.txt$/.test(f)) ??
    files.find((f) => f.endsWith('.py') && !isAlwaysSkipped(f));
  if (pyFile) {
    stacks.push('python');
    stackEv.push(pyFile);
  }
  const goFile = ['go.mod', 'go.work'].find(has);
  if (goFile) {
    stacks.push('go');
    stackEv.push(goFile);
  }
  if (has('Cargo.toml')) {
    stacks.push('rust');
    stackEv.push('Cargo.toml');
  }
  if (stackEv.length) evidence.stacks = stackEv.join(', ');

  const isNode = stacks.includes('node');
  const run: RunnerResult = isNode ? detectRunner(files, pkg) : { runner: null, config: null, evidence: null };
  if (run.evidence) evidence.jsRunner = run.evidence;
  if (run.config) evidence.jsRunnerConfig = run.config;
  const testCommand = run.runner === 'vitest' ? 'npx vitest run' : null;
  if (testCommand) evidence.testCommand = 'vitest is the only runner --fails-on-base supports';

  // Workspace members beat folder conventions because a monorepo's code is not under one src/.
  const dirs = dirsOf(files);
  const workspace: { roots: string[]; source: string | null } = { roots: [], source: null };
  const tryWorkspace = (patterns: string[], source: string) => {
    if (workspace.roots.length) return;
    const found = expandWorkspaces(patterns, dirs);
    if (found.length) Object.assign(workspace, { roots: found, source });
  };
  const ws = pkg?.workspaces;
  tryWorkspace(Array.isArray(ws) ? asStrings(ws) : asStrings(asRecord(ws).packages), 'package.json workspaces');
  const pnpm = read(cwd, 'pnpm-workspace.yaml');
  if (pnpm !== null) tryWorkspace(pnpmPackages(pnpm), 'pnpm-workspace.yaml packages');
  const cargo = read(cwd, 'Cargo.toml');
  if (cargo !== null) tryWorkspace(cargoMembers(cargo), 'Cargo.toml [workspace] members');
  const goWork = read(cwd, 'go.work');
  if (goWork !== null) tryWorkspace(goWorkUses(goWork), 'go.work use');

  let sourceRoots = workspace.roots;
  if (workspace.source) evidence.sourceRoots = workspace.source;
  else {
    const conv = CONVENTIONAL_ROOTS.filter((d) => dirs.has(d));
    sourceRoots = conv.length ? conv : ['src'];
    // "src" is only a placeholder when nothing was found; say so, or tiers that match no files look like real coverage.
    evidence.sourceRoots = conv.length ? 'conventional folders' : 'no source folder found; "src" is only a default, set sourceRoots in guardrails.config.json';
  }

  const base = detectBase(cwd);
  evidence.baseBranch = base.evidence;
  const owner = detectOwner(cwd);
  if (owner.evidence) evidence.owner = owner.evidence;
  if (owner.suggestion) evidence.ownerSuggestion = 'git remote origin';

  return {
    stacks,
    jsRunner: run.runner,
    jsRunnerConfig: run.config,
    testCommand,
    testGlobs: isNode ? [...NODE_TEST_GLOBS] : [...DEFAULT_TEST_GLOBS],
    sourceRoots,
    baseBranch: base.branch,
    owner: owner.owner,
    ownerSuggestion: owner.suggestion,
    unreadLanguages: stacks.flatMap((s) => UNREAD[s] ?? []),
    evidence,
  };
}

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export interface PackageManagerInfo {
  name: PackageManager;
  /** Whether a lockfile for it exists: a frozen install and the setup-node cache both need one. */
  lockfile: boolean;
  /** Yarn 2+ (Berry), which uses --immutable instead of --frozen-lockfile. */
  berry: boolean;
}

const LOCKFILES: [PackageManager, string[]][] = [
  ['pnpm', ['pnpm-lock.yaml']],
  ['yarn', ['yarn.lock']],
  ['bun', ['bun.lockb', 'bun.lock']],
  ['npm', ['package-lock.json', 'npm-shrinkwrap.json']],
];

/** Which package manager the repo uses: the packageManager field wins, then a lockfile, else npm with no lockfile. Reads text only. */
export function detectPackageManager(cwd: string): PackageManagerInfo {
  const field = /^(npm|pnpm|yarn|bun)@(\d+)/.exec(String(readJson(cwd, 'package.json')?.packageManager ?? ''));
  const hasLock = (name: PackageManager) => (LOCKFILES.find(([n]) => n === name)?.[1] ?? []).some((f) => existsSync(join(cwd, f)));
  const name = (field?.[1] as PackageManager | undefined) ?? LOCKFILES.find(([, files]) => files.some((f) => existsSync(join(cwd, f))))?.[0] ?? 'npm';
  const berry = name === 'yarn' && (field ? Number(field[2]) >= 2 : existsSync(join(cwd, '.yarnrc.yml')));
  return { name, lockfile: hasLock(name), berry };
}

/** The command that installs the repo's declared dependencies. */
export const installCommand = (pm: PackageManager): string => `${pm} install`;
/** The command that adds the guardrails package as an exact devDependency. */
export const addCommand = (pm: PackageManager): string => ({ npm: 'npm install -D -E', pnpm: 'pnpm add -D -E', yarn: 'yarn add -D -E', bun: 'bun add -d -E' })[pm] + ' @ws42ca/guardrails';

/** Whether the guardrails package is usable from this repo: present in a node_modules at or above cwd (a monorepo hoists to the root), or this is the package's own repo. Yarn PnP has no node_modules, which the hook and CI commands need, so it never counts as installed. */
export function guardrailsInstalled(cwd: string): boolean {
  if (readJson(cwd, 'package.json')?.name === '@ws42ca/guardrails') return true;
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', '@ws42ca', 'guardrails', 'package.json'))) return true;
    if (dirname(dir) === dir) break;
  }
  return false;
}

/** Whether package.json already lists the package in any dependency section. */
export function guardrailsDeclared(cwd: string): boolean {
  const pkg = readJson(cwd, 'package.json');
  return !!pkg && ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => '@ws42ca/guardrails' in asRecord(pkg[k]));
}
