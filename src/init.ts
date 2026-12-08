import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_FLOOR_PATHS, loadConfig, parseConfig } from './config.js';
import { detect, type Detection } from './detect.js';
import { ensureDevDependency, ensureTestChanged, renderWorkflow } from './init-install.js';
import { AGENT_JSON_FILES, BOM, parseAgentJson } from './init-json.js';
import { planAssertionSetup } from './init-wire.js';
import { UNREAD_EXT } from './languages.js';
import { auditSuite, readSuiteBaseline, toBaseline, writeSuiteBaseline } from './test-suite.js';
import { listFiles, SKIP_DIRS, SOURCE_EXT } from './util.js';

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const FILES = ['guardrails.config.json', 'AGENTS.md', 'GEMINI.md', 'CLAUDE.md', '.github/CODEOWNERS', '.github/workflows/guardrails.yml', ...HOOK_FILES(), '.codex/config.toml'];
export function initTemplateFiles(): string[] {
  return [...FILES, '.gemini/.env', 'RUNBOOK.md', 'TESTING.md'];
}
/** Agent settings: hooks that lock spec-tagged tests and guardrails config, plus the MCP server. Merged into existing files. */
function HOOK_FILES(): string[] {
  return AGENT_JSON_FILES;
}
type Json = Record<string, unknown>;
/** Append the template's TOML tables that an existing Codex config lacks. Never edits or duplicates a table; null when nothing is missing. */
export function mergeCodexToml(existing: string, template: string): string | null {
  const has = (re: RegExp) => re.test(existing);
  const add = template.split(/\n\n+/).map((b) => b.trim()).filter((block) => {
    const table = /^\[([^\]]+)\]/m.exec(block)?.[1];
    if (!table) return false;
    if (table.startsWith('shell_environment_policy')) return !has(/^\s*(\[shell_environment_policy|shell_environment_policy\b)/m);
    return !has(new RegExp(`^\\s*\\[${table.replace(/\./g, '\\.')}\\]`, 'm'));
  });
  return add.length ? `${existing.replace(/\s*$/, '')}\n\n${add.join('\n\n')}\n` : null;
}
/** The bare-name MCP entry an earlier init wrote to .codex/config.toml, rewritten to the scoped form. Only the exact legacy args line inside the guardrails table changes, so a hand-written entry stays as it is. */
export function upgradeLegacyCodexMcp(existing: string): string {
  const legacyArgs = /^(args\s*=\s*)\[\s*"--no-install"\s*,\s*"guardrails-mcp"\s*\]/m;
  return existing.replace(/^\[mcp_servers\.guardrails\][^\n]*\n(?:(?!\[)[^\n]*(?:\n|$))*/m, (table) =>
    /^command\s*=\s*"npx"\s*$/m.test(table) ? table.replace(legacyArgs, '$1["--no-install", "-p", "@ws42ca/guardrails", "guardrails-mcp"]') : table);
}
/** Deep-merge template JSON into existing settings: objects merge, arrays append entries not already present. */
export function mergeSettings(existing: Json, add: Json): Json {
  const out: Json = { ...existing };
  for (const [k, v] of Object.entries(add)) {
    const cur = out[k];
    if (Array.isArray(cur) && Array.isArray(v)) out[k] = [...cur, ...v.filter((x) => !cur.some((c) => JSON.stringify(c) === JSON.stringify(x)))];
    else if (cur && v && typeof cur === 'object' && typeof v === 'object' && !Array.isArray(cur)) out[k] = mergeSettings(cur as Json, v as Json);
    else if (cur === undefined) out[k] = v;
  }
  return out;
}

/** Hook and MCP entries that earlier versions wrote as `npx --no-install guardrails ...`. A bare name can resolve to an unrelated package, so a re-run swaps them for the scoped form instead of leaving both. */
export function dropLegacyGuardrails(value: unknown): unknown {
  const legacyHook = (x: unknown) => !!x && typeof x === 'object' && /^(npx --no-install guardrails|node "\$CLAUDE_PROJECT_DIR\/node_modules\/@ws42ca\/guardrails\/dist\/cli\.js") hook-guard( |$)/.test(String((x as Json).command ?? ''));
  const legacyMcp = (x: unknown) => {
    const m = x as Json | undefined;
    return !!m && m.command === 'npx' && Array.isArray(m.args) && m.args.join(' ') === '--no-install guardrails-mcp';
  };
  if (Array.isArray(value)) {
    return value.flatMap((x) => {
      if (legacyHook(x)) return [];
      const next = dropLegacyGuardrails(x);
      const hooks = (x as Json | null)?.hooks;
      return Array.isArray(hooks) && hooks.length && Array.isArray((next as Json).hooks) && !((next as Json).hooks as unknown[]).length ? [] : [next];
    });
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Json).filter(([k, v]) => !(k === 'guardrails' && legacyMcp(v))).map(([k, v]) => [k, dropLegacyGuardrails(v)]));
}

/** Where GitHub reads CODEOWNERS (it uses the first of these that exists), so init merges into that file instead of shadowing it with a new one. */
function codeownersFile(cwd: string): string {
  return ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'].find((f) => existsSync(join(cwd, f))) ?? '.github/CODEOWNERS';
}

/** Lock-floor files that switch the guard off or add servers. init writes .mcp.json and .codex/ itself; a personal settings.local.json only counts when it is already in the repo. */
const FLOOR_OWNED = ['/.claude/settings.local.json', '/.mcp.json', '/.codex/'];

/** The generated CODEOWNERS plus a human owner for each lock-floor path present, so an agent cannot get a change to them past review. */
function withFloorOwners(body: string, cwd: string, owner: string): string {
  const present = FLOOR_OWNED.filter((p) => p !== '/.claude/settings.local.json' || existsSync(join(cwd, p.slice(1))));
  const lines = present.map((p) => `${p.padEnd(31)}${owner}`);
  return `${body.replace(/\s*$/, '')}\n${lines.join('\n')}\n`;
}

/** Filled in by init() for callers that explain the result: what was detected and which test-config edits could not be made safely. */
export interface InitNotes { detection?: Detection; remedies: string[] }
export interface InitOptions { cwd: string; owner?: string; base?: string; force?: boolean; preset?: string; /** Compute the result without touching the disk. */ dryRun?: boolean; notes?: InitNotes }
/** `written` is every file init changed; `merged` is the part of it that was added into a file that already existed. */
export interface InitResult { written: string[]; skipped: string[]; merged?: string[]; /** Existing agent files that are not valid JSON, so no hooks were added to them. */ unreadable?: string[] }

export const MARK_START = '<!-- guardrails:start -->';
export const MARK_END = '<!-- guardrails:end -->';
const POINTER = `${MARK_START} See AGENTS.md for the guardrails rules. ${MARK_END}`;
const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

/** Insert `block` (markers included) at the end of `existing`, or replace only what sits between its markers. null when nothing would change or the markers are broken. */
export function upsertMarked(existing: string, block: string): string | null {
  const eol = eolOf(existing);
  const start = existing.indexOf(MARK_START);
  const end = existing.indexOf(MARK_END, start + 1);
  if (start === -1 && existing.includes(MARK_END)) return null;
  if (start !== -1) {
    if (end === -1) return null;
    const next = existing.slice(0, start) + block.replace(/\r?\n/g, eol) + existing.slice(end + MARK_END.length);
    return next === existing ? null : next;
  }
  return `${existing.replace(/\s*$/, '')}${eol}${eol}${block.replace(/\r?\n/g, eol)}${eol}`;
}

/** Template owner lines (comment lines excluded) whose path the existing CODEOWNERS never mentions, appended after it so they win. null when none are missing. */
export function mergeCodeowners(existing: string, template: string): string | null {
  const paths = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0]));
  const lines = template.split(/\r?\n/).filter((l) => l.trim());
  const missing = lines.filter((l) => !l.startsWith('#') && !paths.has(l.trim().split(/\s+/)[0]));
  if (!missing.length) return null;
  const eol = eolOf(existing);
  const head = lines.filter((l) => l.startsWith('#'));
  return `${existing.replace(/\s*$/, '')}${eol}${eol}${[...head, ...missing].join(eol)}${eol}`;
}

/** The existing agent file (AGENTS.md, CLAUDE.md, GEMINI.md) with guardrails added; null to skip it. */
function mergeAgentFile(file: string, current: string, body: string, dest: string): string | null {
  if (file === 'AGENTS.md') {
    const from = body.indexOf(MARK_START);
    const to = body.indexOf(MARK_END);
    return upsertMarked(current, body.slice(from, to + MARK_END.length));
  }
  if (lstatSync(dest).isSymbolicLink()) return null;
  if (current.includes(MARK_START) || current.includes(MARK_END)) return upsertMarked(current, POINTER);
  return current.includes('AGENTS.md') ? null : upsertMarked(current, POINTER);
}

/** package.json main and bin targets that exist on disk: real entry points for ARCH-3. */
function packageEntries(cwd: string): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { main?: unknown; bin?: unknown };
    const bin = typeof pkg.bin === 'string' ? [pkg.bin] : pkg.bin && typeof pkg.bin === 'object' ? Object.values(pkg.bin) : [];
    return [pkg.main, ...bin].filter((v): v is string => typeof v === 'string').map((v) => v.replace(/^\.\//, '')).filter((v) => existsSync(join(cwd, v)));
  } catch {
    return [];
  }
}

/** Fill tiers, roots, entries and test settings from what detection found, so a fresh repo starts close to right. */
export function guessConfig(cwd: string, template: Record<string, unknown>, base: string, detection: Detection = detect(cwd)): Record<string, unknown> {
  const has = (p: string) => existsSync(join(cwd, p));
  const roots = detection.sourceRoots;
  const T1 = ['functions/api/**', 'src/lib/storage/**', 'src/lib/auth/**', 'src/lib/auth.ts', 'src/server/**', 'api/**', 'server/**'].filter((g) => has(g.replace(/\/\*\*$/, '')));
  const legacy = ['src/main.tsx', 'src/main.ts', 'src/index.ts', 'src/index.tsx', 'src/pages/**/*.astro', 'functions/**/*.ts'].filter((g) => has(g.split('/').filter((_, i, a) => !a.slice(0, i + 1).some((x) => x.includes('*'))).join('/')));
  const rootEntries = roots.flatMap((r) => ['main.tsx', 'main.ts', 'index.ts', 'index.tsx'].map((n) => `${r}/${n}`)).filter(has);
  const entries = [...new Set([...legacy, ...rootEntries, ...packageEntries(cwd)])];
  // CHECK-1 also names languages by file extension, so accept those too or a Java repo would still block.
  const present = new Set<string>(detection.unreadLanguages);
  for (const f of listFiles(cwd)) {
    const lang = UNREAD_EXT[/\.([a-z0-9+]+)$/i.exec(f)?.[1]?.toLowerCase() ?? ''];
    if (lang) present.add(lang);
  }
  const hasJs = listFiles(cwd).some((f) => SOURCE_EXT.test(f));
  const cfg = { ...template, baseBranch: base, sourceRoots: roots } as Record<string, any>;
  cfg.tiers = { T1, T2: roots.map((r) => `${r}/lib`).filter(has).map((r) => `${r}/**`), T3: roots.map((r) => `${r}/**`) };
  cfg.architecture = { ...cfg.architecture, entries: entries.length ? entries : hasJs ? cfg.architecture.entries : [] };
  cfg.tests = { globs: detection.testGlobs, ...(detection.testCommand ? { command: detection.testCommand } : {}) };
  // GitHub reads only one CODEOWNERS file. If init merged into a root or docs one, the lock must cover it, or an agent could drop the human owner.
  const owners = codeownersFile(cwd);
  if (owners !== '.github/CODEOWNERS') {
    const lock = parseConfig({ version: 1 }).lock;
    cfg.lock = { ...cfg.lock, paths: [...new Set([...lock.paths, ...LOCK_FLOOR_PATHS, owners])] };
  }
  if (present.size) cfg.coverage = { acknowledged: [...present] };
  return cfg;
}

/** A GitHub CODEOWNERS owner: @user, @org/team or an email. Anything else is silently ignored by GitHub, which leaves the locked paths unowned. */
export function validOwner(owner: string): boolean {
  return /^@[\w.-]+(\/[\w.-]+)?$/.test(owner) || /^[^\s@,#]+@[^\s@,#]+\.[^\s@,#]+$/.test(owner);
}

export function init(opts: InitOptions): InitResult {
  if (opts.owner !== undefined && !validOwner(opts.owner)) throw new Error(`--owner must be a GitHub @handle, an @org/team or an email address, not "${opts.owner.replace(/[\r\n]/g, ' ')}".`);
  const files0 = listFiles(opts.cwd);
  const detection = detect(opts.cwd, files0);
  // An unknown owner stays @OWNER on purpose: CFG-2 flags it with the exact fix instead of guessing a stranger.
  // The git remote is only a suggestion (see detection.ownerSuggestion), never accepted here.
  const owner = opts.owner ?? detection.owner ?? '@OWNER';
  const base = opts.base ?? detection.baseBranch;
  const dry = !!opts.dryRun;
  const put = (dest: string, body: string) => {
    if (dry) return;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body);
  };
  const written: string[] = [];
  const skipped: string[] = [];
  const merged: string[] = [];
  const unreadable: string[] = [];
  const site = opts.preset === 'site';
  const files = site ? ['guardrails.config.json', '.github/workflows/guardrails.yml'] : FILES;
  for (const tpl of files) {
    const f = !site && tpl === '.github/CODEOWNERS' ? codeownersFile(opts.cwd) : tpl;
    const dest = join(opts.cwd, f);
    const source = site ? `site/${tpl === '.github/workflows/guardrails.yml' ? 'workflow.yml' : tpl}` : tpl;
    let body = readFileSync(join(TEMPLATE, source), 'utf8').replaceAll('{{OWNER}}', owner).replaceAll('{{BASE}}', base);
    if (!site && tpl === '.github/workflows/guardrails.yml') body = renderWorkflow(body, opts.cwd);
    if (!site && tpl === '.github/CODEOWNERS') body = withFloorOwners(body, opts.cwd, owner);
    if (existsSync(dest) && !opts.force) {
      if (f === '.codex/config.toml') {
        const current = readFileSync(dest, 'utf8');
        const upgraded = upgradeLegacyCodexMcp(current);
        const next = mergeCodexToml(upgraded, body) ?? (upgraded === current ? null : upgraded);
        if (next === null) { skipped.push(f); continue; }
        body = next;
      } else if (['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].includes(f)) {
        const next = mergeAgentFile(f, readFileSync(dest, 'utf8'), body, dest);
        if (next === null) { skipped.push(f); continue; }
        body = next;
      } else if (f.endsWith('CODEOWNERS')) {
        // A rerun with --owner must be able to finish a placeholder left by the first run, or the printed fix does nothing.
        const current = readFileSync(dest, 'utf8');
        const filled = opts.owner ? current.replace(/^(?!\s*#).*$/gm, (line) => line.replace(/@OWNER\b/g, opts.owner as string)) : current;
        const next = mergeCodeowners(filled, body) ?? (filled === current ? null : filled);
        if (next === null) { skipped.push(f); continue; }
        body = next;
      } else if (!HOOK_FILES().includes(f)) {
        skipped.push(f);
        continue;
      } else {
        const parsed = parseAgentJson(readFileSync(dest, 'utf8'));
        // A file we cannot parse is not "nothing to add": its hooks are missing, so say so instead of skipping quietly.
        if (!parsed) { unreadable.push(f); continue; }
        const bom = parsed.bom ? BOM : '';
        const next = `${bom}${JSON.stringify(mergeSettings(dropLegacyGuardrails(parsed.value) as Json, JSON.parse(body)), null, 2)}\n`;
        if (next === `${bom}${JSON.stringify(parsed.value, null, 2)}\n`) { skipped.push(f); continue; }
        body = next;
      }
    }
    if (!site && f === 'guardrails.config.json') body = `${JSON.stringify(guessConfig(opts.cwd, JSON.parse(body), base), null, 2)}\n`;
    if (existsSync(dest) && !opts.force) merged.push(f);
    put(dest, body);
    written.push(f);
  }
  if (!site) {
    const envFile = join(opts.cwd, '.gemini/.env');
    const line = readFileSync(join(TEMPLATE, '.gemini/.env'), 'utf8');
    const cur = existsSync(envFile) ? readFileSync(envFile, 'utf8') : null;
    if (cur === null || !/^GUARDRAILS_AGENT=/m.test(cur)) {
      put(envFile, cur === null ? line : `${cur.replace(/\n?$/, '\n')}${line}`);
      if (cur !== null) merged.push('.gemini/.env');
      written.push('.gemini/.env');
    } else skipped.push('.gemini/.env');
  }
  if (!site) {
    const wiring = planAssertionSetup(opts.cwd, detection, files0);
    for (const op of wiring.ops) {
      put(join(opts.cwd, op.file), op.body);
      written.push(op.file);
      if (op.existed) merged.push(op.file);
    }
    if (opts.notes) Object.assign(opts.notes, { detection, remedies: wiring.remedies });
  }
  // After the test-setup wiring, which may also edit package.json, so this reads the file as it now stands.
  if (!site && ensureDevDependency(opts.cwd, dry)) {
    // Hooks, MCP and CI all call the installed package; without this line nothing they run exists.
    if (!written.includes('package.json')) written.push('package.json');
    if (!merged.includes('package.json')) merged.push('package.json');
  }
  // CI-1 trusts a test:changed script, and no template ran `guardrails affected`, so add one that does.
  if (!site && ensureTestChanged(opts.cwd, detection.jsRunner, dry)) {
    if (!written.includes('package.json')) written.push('package.json');
    if (!merged.includes('package.json')) merged.push('package.json');
  }
  const ignore = ensureGitignore(opts.cwd, dry);
  if (ignore === 'skipped') skipped.push('.gitignore');
  else {
    written.push('.gitignore');
    if (ignore === 'merged') merged.push('.gitignore');
  }
  const extra = unreadable.length ? { unreadable } : {};
  if (site) return merged.length ? { written, skipped, merged, ...extra } : { written, skipped, ...extra };
  return { written, skipped, merged, ...extra };
}

const GITIGNORE_NAMES = [...SKIP_DIRS].filter((name) => name !== '.git');

function ignoreKey(line: string): string {
  const text = line.trim();
  if (!text || text.startsWith('#') || text.startsWith('!')) return '';
  return text.replace(/^\//, '').replace(/\/\*\*$/, '').replace(/\/$/, '');
}

function ensureGitignore(cwd: string, dry = false): 'created' | 'merged' | 'skipped' {
  const dest = join(cwd, '.gitignore');
  const entries = GITIGNORE_NAMES.map((name) => `${name}/`);
  if (!existsSync(dest)) {
    if (!dry) writeFileSync(dest, `${entries.join('\n')}\n`);
    return 'created';
  }
  const current = readFileSync(dest, 'utf8');
  const have = new Set(current.split(/\r?\n/).map(ignoreKey));
  const missing = entries.filter((entry) => !have.has(ignoreKey(entry)));
  if (!missing.length) return 'skipped';
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  if (!dry) writeFileSync(dest, `${current.replace(/\s*$/, '')}${eol}${missing.join(eol)}${eol}`);
  return 'merged';
}

const STUB = (name: string) => `echo "${name}: not wired yet. Point it at the real command or mark it n/a in guardrails.config.json runbook.na." && exit 1`;

/** guardrails init runbook: RUNBOOK.md template, stub standard scripts, TESTING.md section, suite baseline; enables runbook, ci, testSuite. Never overwrites. */
export function initRunbook(opts: { cwd: string; force?: boolean }): InitResult {
  const written: string[] = [];
  const skipped: string[] = [];
  const dest = join(opts.cwd, 'RUNBOOK.md');
  if (existsSync(dest) && !opts.force) skipped.push('RUNBOOK.md');
  else { writeFileSync(dest, readFileSync(join(TEMPLATE, 'RUNBOOK.md'), 'utf8')); written.push('RUNBOOK.md'); }
  const edit = (file: string, fn: (j: Json) => boolean) => {
    const p = join(opts.cwd, file);
    if (!existsSync(p)) { skipped.push(file); return; }
    const j = JSON.parse(readFileSync(p, 'utf8')) as Json;
    if (fn(j)) { writeFileSync(p, `${JSON.stringify(j, null, 2)}\n`); written.push(file); } else skipped.push(file);
  };
  edit('package.json', (pkg) => {
    const scripts = (pkg.scripts ??= {}) as Record<string, string>;
    const missing = ['deploy', 'deploy:preview', 'rollback', 'smoke', 'secrets:check', 'test:changed', 'test:full'].filter((s) => !(s in scripts));
    for (const s of missing) scripts[s] = STUB(s);
    if (!('check:tests' in scripts)) { scripts['check:tests'] = 'guardrails check-tests'; missing.push('check:tests'); }
    return missing.length > 0;
  });
  edit('guardrails.config.json', (cfg) => {
    const rb = (cfg.runbook ??= {}) as Json;
    const ci = (cfg.ci ??= {}) as Json;
    const ts = (cfg.testSuite ??= {}) as Json;
    if (rb.enabled === true && ci.enabled === true && ts.enabled === true) return false;
    rb.enabled = true;
    ci.enabled = true;
    ts.enabled = true;
    return true;
  });
  // TESTING.md gets the short test-suite section; existing findings go into the suite baseline.
  const testing = join(opts.cwd, 'TESTING.md');
  const section = readFileSync(join(TEMPLATE, 'TESTING.md'), 'utf8');
  if (!existsSync(testing)) { writeFileSync(testing, section); written.push('TESTING.md'); }
  else if (!readFileSync(testing, 'utf8').includes('## Test suite standard')) {
    writeFileSync(testing, `${readFileSync(testing, 'utf8').trimEnd()}\n\n${section.slice(section.indexOf('## Test suite standard'))}`);
    written.push('TESTING.md');
  } else skipped.push('TESTING.md');
  if (existsSync(join(opts.cwd, 'guardrails.config.json'))) {
    const cfg = loadConfig(opts.cwd);
    if (!readSuiteBaseline(opts.cwd, cfg.testSuite.baselineFile)) {
      writeSuiteBaseline(opts.cwd, cfg.testSuite.baselineFile, toBaseline(auditSuite(opts.cwd, cfg, listFiles(opts.cwd)), cfg.testSuite.maxLines));
      written.push(cfg.testSuite.baselineFile);
    }
  }
  return { written, skipped };
}
