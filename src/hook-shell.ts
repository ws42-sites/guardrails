// Shell-command analysis for the agent hook. Pure text work: no config, no disk. The hook decides what is protected.

/** Entry points a shell command can reach Guardrails through: the bin, npx, or the built file run through node. */
export const GUARD_ENTRY = String.raw`(?:\bguardrails(?:@[^\s;&|]+)?\b|\b(?:dist\/)?cli(?:\.[cm]?js)?\b)`;

// Verbs that write, move, delete or replace files: POSIX, PowerShell and cmd. Redirects are handled separately.
export const WRITE_VERBS = new RegExp(
  String.raw`(?:\bsed\b[^;&|\n]*(?:\s-[A-Za-z]*i|--in-place)|\bperl\b[^;&|\n]*\s-[A-Za-z]*i|\bawk\b[^;&|\n]*inplace|\btee\b|\bmv\b|\brm\b|\bcp\b|\bln\b|\btruncate\b|\bdd\b|\bchmod\b|\bchown\b|\binstall\b|\brsync\b|\bpatch\b|\bapply_patch\b|\bunzip\b|\btar\b|\bwget\b|\bcurl\b[^;&|\n]*\s-(?:o|O|-output|-remote-name)\b|\bgit\s+(?:checkout|restore|rm|mv|apply|am|stash|reset|clean|switch|merge|pull|cherry-pick|revert|rebase)\b|-delete\b|-exec\b|\bxargs\b|writeFile|open\([^)]*['"]w|--out\b|--in-place|\*\*\* (?:Update|Add|Delete) File|\b(?:Set|Add|Clear|Remove|Move|Copy|New|Rename)-(?:Content|Item|ItemProperty)\b|\bOut-File\b|\b(?:del|erase|rd|rmdir|ren|rename|move|copy|xcopy|robocopy|attrib|icacls)\b)`,
  'i',
);

/** Git commands that rewrite the whole working tree without naming a path. */
export const TREE_WIPE = /\bgit\s+(?:stash|reset\s+--hard|clean\b|checkout\s+(?:-f|--force)|switch\s+(?:-f|--force|--discard-changes))/;

// Agents may never run these; they overwrite or re-baseline the locked config and baselines.
export const CLI_HUMAN_ONLY = new RegExp(
  String.raw`${GUARD_ENTRY}[^;&|\n]*(?:\binit\b(?![^;&|\n]*--dry-run)|\bbaseline\b[^;&|\n]*--force|\bcheck-tests\b[^;&|\n]*--update-baseline|\bledger\s+(?:add|import)\b)`,
);

// Options may sit between the words: parseArgs accepts them anywhere, so `journeys --by x approve` runs.
export const JOURNEY_HUMAN_ONLY = new RegExp(String.raw`${GUARD_ENTRY}[^;&|\n]*\bjourneys\b[^;&|\n]*\b(?:approve|draft)\b`);

/** The command with quote and escape characters removed, the way a shell joins `con""firm` or `con\firm` into one word. */
export const flatten = (command: string): string => command.replace(/["'\\]/g, '');

// `env -i`, `env -S` and a bare `env -` run the next program without the agent marker, so the human-only gates would not see it.
const ENV_SCRUB = /\benv\s[^;&|\n]*?(?:^|\s)(?:-[A-Za-z]*[iS][A-Za-z]*|--ignore-environment|--split-string|-)(?=\s|=)/;
// A sub-command word built from a variable or substitution (`${X}firm`, `$(echo confirm)`): its real text is unknown to a regex.
const DYNAMIC_SUBCOMMAND = new RegExp(String.raw`${GUARD_ENTRY}\s+(?:--?[\w-]+(?:=\S*)?\s+)*\S*[$` + String.fromCharCode(96) + ']');

/** A Guardrails entry point run in a way that hides the human-only sub-command or drops the agent marker. */
export function obscuredEntry(command: string): boolean {
  const flat = flatten(command);
  return new RegExp(GUARD_ENTRY).test(flat) && (ENV_SCRUB.test(flat) || DYNAMIC_SUBCOMMAND.test(flat));
}

/** True only for a lone `guardrails flag ...` command. Quoted reason text may hold any punctuation; nothing else may chain on. */
export function isPlainFlag(command: string): boolean {
  // A backslash can escape a quote, so this regex and the shell would disagree about where a string ends.
  if (/[`\n\r\\]|\$\(/.test(command)) return false;
  const bare = command.replace(/"[^"]*"|'[^']*'/g, '""');
  if (/[;&|<>]/.test(bare)) return false;
  return /^\s*(?:(?:\w+=\S*\s+)*npx\s+(?:--?[\w-]+\s+)*)?(?:@ws42ca\/)?guardrails(?:@\S+)?\s+flag(?:\s|$)/.test(bare);
}

/** Git commands that move refs or remotes: the base-branch check reads refs, so an agent must not rewrite them. */
export const GIT_REF_WRITE = new RegExp(
  String.raw`\bgit\b[^;&|\n]*(?:\b(?:update-ref|symbolic-ref|pack-refs|replace|fast-import|filter-branch|reflog\s+(?:expire|delete)|remote\s+(?:add|set-url|set-head|rename|remove|rm)|branch\s+[^;&|\n]*(?:-[A-Za-z]*[fdDmMcC]\b|--(?:force|delete|move|copy))|config\s+[^;&|\n]*\b(?:remote|url)\.)|\b(?:fetch|pull)\b[^;&|\n]*:|--git-dir\b)`,
);

/** A quoted string with no substitution or escape inside is plain text; any other stays in so it still gets scanned. */
export function stripPlainQuotes(text: string): string {
  return text.replace(/"([^"\\`$]*)"|'([^'\\]*)'/g, '""');
}

/** The text of a commit message, PR body or title is prose, not a path the command touches. */
export function withoutProse(segment: string): string {
  // Only a plain string is dropped: one with $( ), a backtick or an escape inside may hide a command, so it stays in.
  return segment.replace(/(?:^|\s)(?:-m|--message|--body|--title|--notes)(?:=|\s+)(?:"[^"\\`$]*"|'[^'\\]*')/g, ' ');
}

export const splitSegments = (command: string): string[] => command.split(/&&|\|\||[;|&\n\r]/);

/** Files a segment redirects into, and the segment with those redirects removed. */
export function redirects(segment: string): { targets: string[]; rest: string } {
  const targets: string[] = [];
  const rest = segment.replace(/\d*>{1,2}[|&]?\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&<>]+))/g, (_m, a, b, c) => {
    targets.push(a ?? b ?? c);
    return ' ';
  });
  return { targets, rest };
}

/** Path-like words of a segment; `--out=file` yields the value. Backslashes become slashes so PowerShell and cmd paths compare. */
export function tokenize(segment: string): string[] {
  const out: string[] = [];
  for (const raw of segment.split(/[\s'"`()<>,{}]+/)) {
    const t = /^--?[\w-]+=(.+)$/.exec(raw)?.[1] ?? raw;
    if (!t || (t.startsWith('-') && t === raw)) continue;
    out.push(t.replace(/\\/g, '/'));
  }
  return out;
}

export function cdTarget(segment: string): string | null {
  const words = segment.trim().split(/\s+/);
  if (!/^(?:cd|pushd|chdir|sl|set-location)$/i.test(words[0] ?? '')) return null;
  return words.slice(1).find((w) => !/^(?:\/d|-[A-Za-z-]+)$/i.test(w))?.replace(/^["']|["']$/g, '') ?? '';
}

const READ_ONLY = new Set(['cat', 'type', 'head', 'tail', 'less', 'more', 'ls', 'dir', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'diff', 'cmp', 'stat', 'file', 'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'nl', 'od', 'strings', 'jq', 'realpath', 'readlink', 'basename', 'dirname', 'echo', 'printf', 'findstr', 'where',
  'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'get-item', 'gi', 'test-path', 'get-filehash', 'resolve-path', 'measure-object']);
const GIT_READ = new Set(['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'cat-file', 'rev-parse', 'ls-tree', 'grep', 'shortlog', 'describe', 'add', 'check-ignore', 'diff-tree', 'show-ref']);
// Tools that only check or validate: they name a config file to read it. Any option that writes takes them off the list.
const CHECK_TOOLS = new Set(['prettier', 'eslint', 'tsc', 'ajv']);
const GUARD_READ = new Set(['check', 'doctor', 'specs', 'proposals']);
const TOOL_WRITES = /(?:^|\s)(?:--(?:write|fix|fix-type|out|outdir|outfile|output|update[\w-]*|force|init|in-place)\b|-(?:w|o|i)\b)/;
const WORD_START = String.raw`(?:^|[\s;{}'"\d$!,/])`;

/** The command word and its arguments, without leading VAR=x, sudo and the like. */
function commandOf(segment: string): { bin: string; words: string[]; rest: string } {
  const all = segment.trim().split(/\s+/);
  let i = 0;
  while (i < all.length && /^(?:[A-Za-z_]\w*=\S*|sudo|command|time|builtin)$/i.test(all[i])) i++;
  const bin = (all[i] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const words = all.slice(i + 1);
  return { bin, words, rest: words.join(' ') };
}

/**
 * Files a segment writes through something the verb list cannot see: sed `w file`, `s///w file` and `e`, `git --output`,
 * `xxd -r`, awk `system()`. Null when there is none; otherwise the extra file words (a name may be glued to the `w`).
 */
export function hiddenWrite(segment: string): string[] | null {
  const { bin, rest } = commandOf(segment);
  if (bin === 'git') return /(?:^|\s)--ou/.test(rest) ? [] : null;
  if (bin === 'xxd') return [];
  if (bin === 'awk' || bin === 'gawk') return /\bsystem\s*\(/.test(rest) ? [] : null;
  if (bin !== 'sed') return null;
  const w = [...rest.matchAll(new RegExp(String.raw`${WORD_START}[wW]\s*([^\s'";}]+)`, 'g'))].map((m) => m[1].replace(/\\/g, '/'));
  return w.length || new RegExp(String.raw`${WORD_START}[eE](?:\s|['";}]|$)`).test(rest) ? w : null;
}

/** A command that only reads its path arguments. Anything unknown is not read-only. */
export function isReadOnly(segment: string): boolean {
  if (hiddenWrite(segment)) return false;
  const { bin, words, rest } = commandOf(segment);
  if (bin === 'git') return GIT_READ.has(words.find((w) => !w.startsWith('-')) ?? '');
  if (bin === 'sed') return !/(?:^|\s)-[A-Za-z]*i|--in-place/.test(rest);
  if (bin === 'awk' || bin === 'gawk') return !/inplace/.test(rest);
  if (bin === 'find') return !/-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(rest);
  if (/^(?:npx|pnpx|bunx|pnpm|yarn|npm)$/.test(bin)) {
    if (TOOL_WRITES.test(rest)) return false;
    const args = words.filter((w) => !/^(?:-[\w-]+|exec|dlx|run)$/.test(w));
    const tool = (args[0] ?? '').replace(/@[\w.-]+$/, '').replace(/^@ws42ca\//, '');
    if (tool === 'guardrails') return GUARD_READ.has(args[1] ?? '');
    if (tool === 'tsc') return /--noEmit\b/.test(rest);
    if (tool === 'prettier') return /(?:^|\s)(?:--check|-c|--list-different|-l)\b/.test(rest);
    if (tool === 'ajv') return args[1] === 'validate';
    return CHECK_TOOLS.has(tool);
  }
  return READ_ONLY.has(bin);
}
