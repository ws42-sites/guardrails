import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseConfig, loadConfig as loadProjectConfig, CONFIG_FILE, CONFIG_MD, LOCK_FLOOR_PATHS, type GuardrailsConfig } from './config.js';
import { CLI_HUMAN_ONLY, GIT_REF_WRITE, JOURNEY_HUMAN_ONLY, TREE_WIPE, WRITE_VERBS, cdTarget, hiddenWrite, flatten, isPlainFlag, isReadOnly, obscuredEntry, redirects, splitSegments, stripPlainQuotes, tokenize, withoutProse } from './hook-shell.js';
import { isTestFile, matchesAny } from './util.js';

export type Agent = 'claude' | 'gemini' | 'antigravity' | 'codex';
export const AGENT_HOSTS = ['Claude Code', 'Gemini CLI', 'Antigravity', 'Codex CLI'] as const;
export interface GuardResult { allow: boolean; reason?: string; path?: string }

export const UNLOCK_ENV = 'GUARDRAILS_ALLOW_TEST_EDITS';
const LOCK_WHY = 'guardrails config, baseline, flags, CODEOWNERS, CI and hook settings are locked';
const SPEC_WHY = 'existing spec-tagged test files are locked during builds';
// Files an agent could write the unlock variable into so a later session starts unlocked.
// The base branch is read from refs, so the files that hold refs are as locked as the settings that name them.
const REF_PATHS = ['.git/refs/**', '.git/packed-refs', '.git/HEAD'];
const ENV_FILES = ['.claude/settings.json', '.claude/settings.local.json', '.gemini/.env', '.gemini/settings.json', '.agents/hooks.json', '.codex/config.toml', '.codex/hooks.json', '.mcp.json'];

interface Payload {
  tool_name?: string;
  tool_input?: { file_path?: string; notebook_path?: string; path?: string; command?: string };
  toolCall?: { name?: string; args?: { TargetFile?: string; CommandLine?: string } };
  workspacePaths?: string[];
  cwd?: string;
}

function loadConfig(cwd: string): GuardrailsConfig {
  try {
    return loadProjectConfig(cwd);
  } catch {
    return parseConfig({ version: 1 });
  }
}

/** Nearest ancestor of `from` that holds the guardrails config, else `from` itself (agents can start in a subfolder). */
function configRoot(from: string): string {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, CONFIG_FILE)) || existsSync(join(d, CONFIG_MD))) return d;
    if (dirname(d) === d) return from;
  }
}

export function projectRoot(p: Payload, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_PROJECT_DIR ?? env.GEMINI_PROJECT_DIR ?? p.workspacePaths?.[0] ?? configRoot(p.cwd ?? process.cwd());
}

/** Files a Codex apply_patch touches: `*** Add|Update|Delete File: path` and `*** Move to: path` headers. */
export function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1]);
}

/** Windows and macOS file systems treat GUARDRAILS.CONFIG.JSON and guardrails.config.json as one file. */
export const foldsCase = (platform: string = process.platform): boolean => platform === 'win32' || platform === 'darwin';

/** The config's lock.paths plus the floor that stays locked even when a config lists its own paths. */
function lockGlobs(cfg: GuardrailsConfig): string[] {
  return [...cfg.lock.paths, ...LOCK_FLOOR_PATHS, ...REF_PATHS];
}

export function lockedPath(cfg: GuardrailsConfig, rel: string): string | null {
  const fold = foldsCase();
  const globs = fold ? lockGlobs(cfg).map((g) => g.toLowerCase()) : lockGlobs(cfg);
  return matchesAny(fold ? rel.toLowerCase() : rel, globs) ? LOCK_WHY : null;
}

/**
 * Was this test file already on the base branch? A spec-tagged test the agent created on this branch
 * stays editable, otherwise it could never fix its own typo. When no base can be read, assume it was.
 */
function existsAtBase(cwd: string, cfg: GuardrailsConfig, rel: string, env: NodeJS.ProcessEnv): boolean {
  // Fully qualified: a local branch or tag named origin/main would otherwise shadow the real remote-tracking ref.
  const refs = [env.GITHUB_BASE_REF ? `refs/remotes/origin/${env.GITHUB_BASE_REF}` : '', `refs/remotes/origin/${cfg.baseBranch}`, 'HEAD'].filter((r) => r && !r.startsWith('-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore', timeout: 5000 });
  for (const ref of refs) {
    try {
      git('rev-parse', '--verify', '-q', `${ref}^{commit}`);
    } catch {
      continue;
    }
    try {
      git('cat-file', '-e', `${ref}:${rel}`);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

export function lockedSpecTest(cwd: string, cfg: GuardrailsConfig, rel: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!cfg.lock.specTests || !isTestFile(cfg, rel) || !existsSync(join(cwd, rel))) return null;
  const id = new RegExp(cfg.specs.idPattern.replace(/^\^|\$$/g, ''));
  let text: string;
  try {
    text = readFileSync(join(cwd, rel), 'utf8');
  } catch {
    return null;
  }
  return id.test(text) && existsAtBase(cwd, cfg, rel, env) ? SPEC_WHY : null;
}

/** Is this repo-relative path protected from agent edits? */
export function isProtected(cwd: string, cfg: GuardrailsConfig, rel: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return lockedPath(cfg, rel) ?? lockedSpecTest(cwd, cfg, rel, env);
}

interface Ctx { cwd: string; cfg: GuardrailsConfig; env: NodeJS.ProcessEnv }
interface Hit { path: string; why: string }

const outside = (rel: string): boolean => rel.startsWith('..') || isAbsolute(rel);
const toRel = (root: string, abs: string): string => relative(root, abs).split('\\').join('/').replace(/^\.\//, '');

/** Where a path really lands once symlinks are followed (the deepest existing parent is resolved), relative to the project. */
function realRel(cwd: string, abs: string): string | null {
  try {
    const tail: string[] = [];
    let existing = abs;
    while (!existsSync(existing)) {
      const up = dirname(existing);
      if (up === existing) return null;
      tail.unshift(basename(existing));
      existing = up;
    }
    return toRel(realpathSync.native(cwd), join(realpathSync.native(existing), ...tail));
  } catch {
    return null;
  }
}

/** The names a path goes by: as written, and as the file system resolves it. */
function names(cwd: string, abs: string): string[] {
  const lex = toRel(cwd, abs);
  const real = realRel(cwd, abs);
  return real && real !== lex ? [lex, real] : [lex];
}

function fileHit(ctx: Ctx, abs: string): Hit | null {
  for (const r of names(ctx.cwd, abs)) {
    const why = isProtected(ctx.cwd, ctx.cfg, r, ctx.env);
    if (why) return { path: r, why };
  }
  return null;
}

/** Folder-level protection: is `rel` a folder that holds, or is, the start of a locked path? */
function holdsLockedPath(cfg: GuardrailsConfig, rel: string): boolean {
  const fold = foldsCase();
  const want = (fold ? rel.toLowerCase() : rel).split('/').filter(Boolean);
  // Wiping node_modules is routine; only its locked sub-folders are guarded.
  if (want.length === 1 && want[0] === 'node_modules') return false;
  return lockGlobs(cfg).some((g) => {
    const lit: string[] = [];
    for (const seg of (fold ? g.toLowerCase() : g).split('/')) {
      if (/[*?[{(]/.test(seg)) break;
      lit.push(seg);
    }
    return want.length <= lit.length && want.every((s, i) => s === lit[i]);
  });
}

/**
 * Protected files at or below a folder, or matching a glob. A glob that matches a folder reaches everything below it, and a
 * destructive command that matches a folder holding locked files is refused outright. Bounded so a huge tree cannot stall the hook.
 */
function protectedBelow(ctx: Ctx, abs: string, glob: string | null, destructive = false): Hit | null {
  const root = glob ? abs.slice(0, Math.max(abs.search(/[*?[{]/), 0)).replace(/[\\/][^\\/]*$/, '') || ctx.cwd : abs;
  const globRel = glob ? toRel(ctx.cwd, abs) : '';
  let budget = 4000;
  const stack: { dir: string; all: boolean }[] = [{ dir: root, all: !glob }];
  while (stack.length && budget > 0) {
    const { dir, all } = stack.pop() as { dir: string; all: boolean };
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      const r = toRel(ctx.cwd, p);
      const matched = all || (!!glob && matchesAny(r, [globRel]));
      if (e.isDirectory()) {
        if (matched && glob && destructive && holdsLockedPath(ctx.cfg, r)) return { path: r, why: LOCK_WHY };
        // .git and node_modules are only entered below a folder the command already names as a whole.
        if (e.name === '.git' || e.name === 'node_modules') continue;
        stack.push({ dir: p, all: matched });
        continue;
      }
      if (--budget < 0) break;
      if (glob && !matched) continue;
      const why = isProtected(ctx.cwd, ctx.cfg, r, ctx.env);
      if (why) return { path: r, why };
    }
  }
  return null;
}

/** Files a diff file would change (`git apply p.diff`, `patch < p.diff`): its headers name them, before and after stripping a/ b/. */
function patchHit(ctx: Ctx, dir: string, tokens: string[]): Hit | null {
  for (const t of tokens) {
    let text: string;
    try {
      const abs = resolve(dir, t);
      if (!statSync(abs).isFile() || statSync(abs).size > 2_000_000) continue;
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const paths = [...text.matchAll(/^(?:\+\+\+|---|diff --git a\/\S+) (?:[ab]\/)?([^\t\r\n]+)/gm)].map((m) => m[1].trim()).filter((p) => p !== '/dev/null');
    for (const p of [...new Set([...paths, ...patchPaths(text)])])
      for (const candidate of [p, p.replace(/^[ab]\//, '')]) {
        const hit = fileHit(ctx, resolve(dir, candidate));
        if (hit) return hit;
      }
  }
  return null;
}

const DESTRUCTIVE = /\b(?:rm|rmdir|rd|del|erase|mv|move|ren|rename)\b|\b(?:Remove|Move|Rename)-Item\b|-delete\b|\bgit\s+(?:checkout|restore|rm|mv|stash|reset|clean|switch)\b/i;

/** What a shell command would touch that an agent may not: files it writes, locked files it names, folders it wipes. */
function shellHit(ctx: Ctx, command: string, from: string): Hit | null {
  if (isPlainFlag(command)) return null;
  let dir = from;
  for (const seg of splitSegments(command)) {
    const to = cdTarget(seg);
    if (to !== null) {
      if (to && to !== '-') dir = resolve(dir, to.replace(/\\/g, '/'));
      continue;
    }
    const { targets, rest } = redirects(seg);
    for (const t of targets) {
      const hit = fileHit(ctx, resolve(dir, t.replace(/\\/g, '/')));
      if (hit) return hit;
    }
    if (isReadOnly(rest)) continue;
    const hidden = hiddenWrite(rest);
    const wipe = TREE_WIPE.test(rest);
    const writes = wipe || hidden !== null || WRITE_VERBS.test(rest);
    const destructive = wipe || DESTRUCTIVE.test(rest);
    // Commit messages and PR bodies are prose: a locked file's name inside one is not a file the command touches.
    const tokens = [...tokenize(withoutProse(rest)).slice(0, 100), ...(hidden ?? [])];
    if (wipe) tokens.push('.');
    if (/\b(?:git\s+(?:apply|am)|patch)\b/.test(rest)) {
      const hit = patchHit(ctx, dir, tokens);
      if (hit) return hit;
    }
    for (const t of tokens) {
      const abs = resolve(dir, t);
      for (const r of names(ctx.cwd, abs)) {
        // Any non-read-only command that names a locked file is refused: new write verbs appear faster than regexes.
        const why = lockedPath(ctx.cfg, r) ?? (writes ? lockedSpecTest(ctx.cwd, ctx.cfg, r, ctx.env) : null);
        if (why) return { path: r, why };
      }
      if (!writes) continue;
      if (/[*?[{]/.test(t)) {
        const hit = protectedBelow(ctx, abs, t, destructive);
        if (hit) return hit;
      } else if (destructive) {
        // A folder the command wipes or moves: refuse when it holds locked files. `..` (a parent of the project) means the whole project.
        const swallowsRoot = outside(toRel(ctx.cwd, abs)) && !outside(toRel(abs, ctx.cwd));
        const root = swallowsRoot ? ctx.cwd : abs;
        const r = toRel(ctx.cwd, root);
        if (outside(r)) continue;
        if (holdsLockedPath(ctx.cfg, r)) return { path: r || '.', why: LOCK_WHY };
        const hit = protectedBelow(ctx, root, null);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** An output path (--out) that would land on a locked file. The CLI refuses it for everyone. */
export function protectedOutput(cwd: string, cfg: GuardrailsConfig, file: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const hit = fileHit({ cwd, cfg, env }, resolve(cwd, file));
  return hit ? hit.why : null;
}

/** The unlock variable only counts when it came from the human's own shell, not from a project file an agent can edit. */
function projectSetsUnlock(cwd: string): boolean {
  return ENV_FILES.some((f) => {
    try {
      return readFileSync(join(cwd, f), 'utf8').includes(UNLOCK_ENV);
    } catch {
      return false;
    }
  });
}

// `confirm` as an argument to any Guardrails entry point: option-first, npx with a version, or the built file run through node.
const CONFIRM_FORM = /\bguardrails\b[^;&|\n]*\bconfirm\b|\b(?:dist\/)?cli(?:\.[cm]?js)?\b[^;&|\n]*\bconfirm\b/;
// Ways to run a command without the agent marker: unset, an empty value (bare or quoted), or env -u / --unset.
const AGENT_UNSET = String.raw`unset\s+GUARDRAILS_AGENT|GUARDRAILS_AGENT=\s*(?:\s|$|""|'')|\benv\b[^;&|\n]*(?:-u\s*|--unset[= ])GUARDRAILS_AGENT`;

/** Decide whether an agent tool call may run. Never throws: a broken guard must not wedge the agent. */
export function guard(payload: Payload, env: NodeJS.ProcessEnv = process.env): GuardResult {
  const cwd = projectRoot(payload, env);
  if (env[UNLOCK_ENV] === '1' && !projectSetsUnlock(cwd)) return { allow: true };
  const cfg = loadConfig(cwd);
  const ctx: Ctx = { cwd, cfg, env };
  const base = payload.cwd ?? cwd;
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(base, p));
  const target = payload.tool_input?.file_path ?? payload.tool_input?.notebook_path ?? payload.tool_input?.path ?? payload.toolCall?.args?.TargetFile;
  // The command comes from any shell tool: Bash, PowerShell (Windows), Antigravity run_command, Codex shell.
  const command = payload.tool_input?.command ?? payload.toolCall?.args?.CommandLine;
  const tip = `If the test or spec is wrong, STOP and call guardrails_flag. Humans can unlock with ${UNLOCK_ENV}=1.`;
  if (payload.tool_name === 'apply_patch' && command) {
    for (const file of patchPaths(command)) {
      const hit = fileHit(ctx, abs(file));
      if (hit) return { allow: false, path: hit.path, reason: `guardrails: ${hit.path} is protected (${hit.why}). ${tip}` };
    }
    return { allow: true };
  }
  if (target) {
    const hit = fileHit(ctx, abs(target));
    if (hit) return { allow: false, path: hit.path, reason: `guardrails: ${hit.path} is protected (${hit.why}). ${tip}` };
  }
  // The same text again with quotes and escapes joined up, as the shell would: `con""firm` is `confirm`.
  const flat = command ? flatten(command) : '';
  if (command && (CONFIRM_FORM.test(command) || CONFIRM_FORM.test(flat)))
    return { allow: false, reason: `guardrails: agents may not run "guardrails confirm". Only a person can accept proposals. Show them with npx guardrails proposals (or guardrails_scan_proposals) and give the user the exact confirm command to run themselves.` };
  // This wording is part of the hook's contract (agents and the CUJ-HOOK journey read it), so the newer
  // env -i / built-up sub-command denials get their own message below instead of extending this one.
  if (command && (JOURNEY_HUMAN_ONLY.test(command) || JOURNEY_HUMAN_ONLY.test(flat) || /\binit\b.*--preset/.test(command) || new RegExp(`${UNLOCK_ENV}|${AGENT_UNSET}`).test(command)))
    return { allow: false, reason: `guardrails: agents may not add, approve or unlock journeys, tests or guardrails. ${tip}` };
  if (command && obscuredEntry(command))
    return { allow: false, reason: `guardrails: agents may not run guardrails through env -i, env -S or a built-up sub-command. ${tip}` };
  // The spec-test lock compares against the base ref; rewriting that ref would unlock every spec-tagged test.
  if (command && splitSegments(command).some((seg) => GIT_REF_WRITE.test(stripPlainQuotes(seg))))
    return { allow: false, reason: `guardrails: agents may not rewrite git refs or remotes (update-ref, symbolic-ref, fetch into a ref, remote changes, branch -f): the spec-test lock reads them. ${tip}` };
  if (command && !isPlainFlag(command) && (CLI_HUMAN_ONLY.test(command) || CLI_HUMAN_ONLY.test(flat)))
    return { allow: false, reason: `guardrails: agents may not run init, baseline --force, check-tests --update-baseline or ledger writes: they overwrite or reset locked files. A person runs them. ${tip}` };
  if (command) {
    // apply_patch text can arrive through any shell (a heredoc), not only the apply_patch tool.
    for (const file of patchPaths(command)) {
      const hit = fileHit(ctx, abs(file));
      if (hit) return { allow: false, path: hit.path, reason: `guardrails: this command writes to ${hit.path} (${hit.why}). ${tip}` };
    }
    const hit = shellHit(ctx, command, base);
    if (hit) return { allow: false, path: hit.path, reason: `guardrails: this command writes to ${hit.path} (${hit.why}). ${tip}` };
  }
  return { allow: true };
}

/** The hook-guard command: JSON payload on stdin, verdict in the agent's own protocol. Kept here so it loads without the rest of the CLI. */
export async function runHookGuard(agent: Agent, stdin: AsyncIterable<string | Buffer> = process.stdin): Promise<number> {
  let input = '';
  for await (const chunk of stdin) input += chunk;
  let payload = {};
  try { payload = JSON.parse(input || '{}'); } catch { /* not JSON: allow */ }
  const r = hookResponse(agent, guard(payload));
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(`${r.stderr}\n`);
  return r.code;
}

/** Render the result in each agent's hook protocol. Codex, like Claude Code, blocks on exit 2 with the reason on stderr. */
export function hookResponse(agent: Agent, r: GuardResult): { code: number; stdout: string; stderr: string } {
  if (agent === 'antigravity') return { code: 0, stdout: JSON.stringify(r.allow ? { decision: 'allow' } : { decision: 'deny', reason: r.reason }), stderr: '' };
  if (r.allow) return { code: 0, stdout: agent === 'gemini' ? '{}' : '', stderr: '' };
  return { code: 2, stdout: '', stderr: r.reason ?? 'guardrails: blocked' };
}
