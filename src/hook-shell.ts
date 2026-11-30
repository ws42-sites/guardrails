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
// A backslash before a newline joins two lines into one word; cmd uses `^` the same way (`con^firm`).
export const flatten = (command: string): string => command.replace(/\\\r?\n/g, '').replace(/["'\\^]/g, '');

// ---- The agent marker -------------------------------------------------------------------------------------------
// GUARDRAILS_AGENT is what makes the human-only commands refuse an agent. The rules below catch the plain and the
// likely ways a shell command drops it. A text match can never catch them all: a script file, a base64 string or a
// name built at run time gets past any regex. CI on the base branch is the real wall, because whatever such a run
// writes is still a locked-file change in the PR. These rules stop the casual and the accidental cases.

// `env` as a command word: /usr/bin/env and env.exe count, --env-file and .env do not.
const ENVW = String.raw`(?<![-.\w])env(?:\.exe)?`;
// A value that is only known at run time ($X, $(...), %X%, !X!) or an explicit empty one.
const DYN = String.raw`[$\x60%!]|@\(\)|\[string\]::Empty|None\b|nil\b|null\b|undefined\b|["']{2}`;

// Starting the next program with a fresh environment. Counted when a Guardrails entry is in the same command.
const ENV_SCRUB = new RegExp(
  [
    // env -i / - / --ignore-environment (GNU takes any prefix of a long option), options in any order
    String.raw`${ENVW}(?:\s+[^\s;&|]+)*?\s+(?:-[A-Za-z]*i[A-Za-z]*|--i[\w-]*|-)(?=[\s=]|$)`,
    // bash exec -c as a command (not docker or kubectl exec), su -l, and the rarer launchers
    String.raw`(?:^\s*|[;&|({]\s*|-c\s+|\b(?:then|do|else)\s+)exec\b[^;&|\n]*\s-\w*c\w*(?=\s)`,
    String.raw`\bsu\b[^;&|\n]*\s(?:-\w*l\w*|--login|-)(?=\s|$)`,
    String.raw`\b(?:machinectl|schtasks|crontab)\b|\bsetpriv\b[^;&|\n]*--reset-env|\bwmic\b[^;&|\n]*\bprocess\b|\bInvoke-(?:Wmi|Cim)Method\b|-UseNewEnvironment\b`,
    // interpreter one-liners that spawn with an empty environment
    String.raw`\benv\s*[:=]\s*\{\s*\}|\bclearEnv\s*:\s*true|%ENV\s*=\s*\(|\bundef\s+%ENV|\bunsetenv_others\b|\bprocess\.env\s*=\s*\{|\bEnvironmentVariables\.(?:Remove|Clear)\b`,
    // env options or the command word built at run time: env$'\t'-i, env ${x:--i}, $cmd, $(echo env), {env,-i,...}
    String.raw`${ENVW}[$\x60{]|${ENVW}\b[^;&|\n]*\s(?:[$\x60{]|-\w*[$\x60{])`,
    String.raw`^\s*(?:\w+=\S*\s+)*(?:\$\w+|\$\{[^}]*\}|\$\([^)]*\)|\x60[^\x60]*\x60|\{[^\s}]*,[^}]*\})(?=\s|$)`,
  ].join('|'),
  'i',
);
// env -S runs a whole command line from one string, so nothing after it can be read. Denied with or without an entry.
const ENV_SPLIT = new RegExp(String.raw`${ENVW}\b[^;&|\n]*\s(?:-[A-Za-z]*S|--s[\w-]*)`);
const PACKAGE_INSTALL = /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|ci|uninstall|un|remove|rm|update|up)\b/;

// sudo and the like reset the environment, but they only matter when the program they start is Guardrails.
const LAUNCHER = /^(?:sudo|doas|runuser|pkexec|run0|systemd-run|wsl|runas)$/i;
const RUNNER = /^(?:npx|pnpx|bunx|node|nodejs|pnpm|yarn|bun|exec|dlx|x|--)$/i;
const SHELL_WORD = /^(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)$/i;
const ENTRY_WORD = /^(?:@ws42ca\/)?guardrails(?:@\S+)?$|(?:^|\/)cli\.[cm]?js$/i;
const baseName = (w: string) => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');

function launcherRunsEntry(view: string): boolean {
  const t = view.trim().split(/\s+/);
  for (let i = 0; i < t.length; i++) {
    if (!LAUNCHER.test(baseName(t[i]))) continue;
    let expectArg = false;
    for (let j = i + 1; j < t.length; j++) {
      const w = t[j];
      if (ENTRY_WORD.test(w) || ENTRY_WORD.test(baseName(w))) return true;
      if (SHELL_WORD.test(baseName(w))) return t.slice(j + 1).some((x) => /guardrails|cli\.[cm]?js/i.test(x));
      // An option (-u, --user, or a Windows /user:x switch) may take the next word as its value.
      if (w.startsWith('-') || /^\/\w+(?::\S*)?$/.test(w)) {
        expectArg = !/[=:]/.test(w);
        continue;
      }
      if (/^[A-Za-z_]\w*=/.test(w) || RUNNER.test(baseName(w))) continue;
      if (expectArg) {
        expectArg = false;
        continue;
      }
      break; // the launched program is something else: apt, cp, npm install ...
    }
  }
  return false;
}

const MARKER = String.raw`GUARDRAILS_AGENT\b`;
// An assignment, not a read: $GUARDRAILS_AGENT and ${GUARDRAILS_AGENT} are references; ${env:...} and $ENV{...} are not.
const ASSIGNED = String.raw`(?<![$\w])(?<!\$\{)${MARKER}[}\]]?`;
const MARKER_DROP = new RegExp(
  [
    String.raw`\b(?:unset|local)\b[^;&|\n]*\b${MARKER}`,
    String.raw`\b(?:export|declare|typeset)\b[^;&|\n]*\s(?:-\w*n|\+\w*x)\b[^;&|\n]*\b${MARKER}`,
    String.raw`\b(?:export|declare|typeset)\b[^;&|\n]*\b${MARKER}[^;&|\n]*\s(?:-\w*n|\+\w*x)\b`,
    // NAME= cmd (bash, cmd) is empty when a space follows; NAME = value (PowerShell, JS, Python) only when the value is.
    String.raw`${ASSIGNED}=(?:$|[\s;&|)]|${DYN})`,
    String.raw`${ASSIGNED}\s*(?:=>|=|:)\s*(?:$|[;&|)]|${DYN})`,
    String.raw`\b(?:read|mapfile|readarray)\b[^;&|\n]*\b${MARKER}|\bprintf\b[^;&|\n]*\s-v\s*${MARKER}`,
    String.raw`${ENVW}\b[^;&|\n]*(?:\s-[A-Za-z]*u\s*|--u[\w-]*[=\s]\s*)${MARKER}`,
    String.raw`\b(?:Remove-Item|ri|rm|del|erase|Clear-Item|cli|rmdir|rd|Set-Item|si|Set-Content|sc|New-Item|ni|Clear-Content|clc)\b[^;&|\n]*\benv:[\\/]?(?:${MARKER}|\w*\*)`,
    String.raw`\b(?:SetEnvironmentVariable|EnvironmentVariables\.Remove)\s*\([^)]*${MARKER}`,
    String.raw`\bdelete\s+(?:process\.env|\$ENV)\W*${MARKER}|\.delete\s*\(\W*${MARKER}|\bos\.environ\b[^;&|\n]*\bpop\b[^;&|\n]*${MARKER}|\bdel\s+os\.environ\W*${MARKER}`,
  ].join('|'),
  'i',
);
// The name hidden behind an expansion (unset $v, unset ${!GUARD*}, export -n $(compgen -e)). Only counted when the
// command also points at the marker some other way, so `unset $OLD_VAR` and `printf -v "$var"` stay allowed.
const HIDDEN_DROP = new RegExp(
  [
    String.raw`\bunset\b[^;&|\n]*[$\x60{]`,
    String.raw`\b(?:export|declare|typeset)\b[^;&|\n]*\s(?:-\w*n|\+\w*x)\b[^;&|\n]*[$\x60{]`,
    String.raw`\b(?:env|export|declare|typeset|local)\b[^;&|\n]*\s[$\x60][^\s;&|=]*=|\bprintf\b[^;&|\n]*\s-v\s*[$\x60{]`,
  ].join('|'),
  'i',
);
const MARKER_HINT = /ARDRAIL|GUARD|compgen|\$\{!|printenv|\benv\s*\|/i;
// PowerShell can remove it through a pipeline: Get-Item env:GUARDRAILS_AGENT | Remove-Item, gci env: | rm.
const MARKER_PIPE_DROP = /\benv:[^;&\n]*\|\s*(?:Remove-Item|ri|rm|del|erase|Clear-Item|cli|Set-Item|si)\b/i;

// Text piped or handed to something that runs it, a function or alias defined on the line, or >( ): the parts of the
// command are no longer separate, so the whole line is read as one.
const EXEC_SINK = new RegExp(
  String.raw`\|\s*(?:\S*[\\/])?(?:bash|sh|zsh|dash|ksh|fish|csh|tcsh|busybox|pwsh|powershell|cmd|python\d*|node|perl|ruby|xargs|iex|Invoke-Expression|env|sudo|nohup|source|eval)(?:\.exe)?\b|\|\s*\.\s|>\s*\(|\b\w+\s*\(\)\s*\{|\bfunction\s+\w+|\balias\s+\w+=`,
  'i',
);

// Search, print, commit and test-runner commands take text as data: a quoted pattern, message or test name that
// mentions env -i or the marker is prose, not code. Only plain quoted strings are set aside, never unquoted words.
const DATA_TOOLS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'findstr', 'select-string', 'sls', 'echo', 'cat', 'head', 'tail', 'less', 'wc', 'test', '[', '[[', 'vitest', 'jest']);
const DATA_GIT = new Set(['grep', 'log', 'show', 'diff', 'commit', 'tag', 'notes', 'blame']);
// Options that make a data command run another program: rg --pre, git grep -O, a pager, -exec, git -c core.pager.
const DATA_RUNS = /(?:^|\s)(?:--pre(?:-glob)?\b|--hostname-bin\b|--pager\b|--open-f[\w-]*|-[A-Za-z]*O|-exec\b|--exec\b|--ext-diff\b)|\s-c\s+\S*(?:pager|fsmonitor|editor|sshCommand|alias)/;
const FLAG_ONLY = /^\s*(?:(?:npx|pnpx|bunx)\s+(?:--?[\w-]+\s+)*)?(?:node\s+\S*cli\.[cm]?js|(?:@ws42ca\/)?guardrails(?:@\S+)?)\s+flag(?:\s|$)/;

function isDataTool(segment: string): boolean {
  if (/^\s*(?:\w+=\S*\s+)*(?:sudo|doas|runuser|pkexec|run0|wsl|runas)\b/i.test(segment)) return false;
  if (FLAG_ONLY.test(segment)) return true;
  const { bin, words } = commandOf(segment);
  if (DATA_TOOLS.has(bin)) return true;
  if (bin === 'printf') return !words.some((w) => w.startsWith('-v'));
  if (bin === 'git') return DATA_GIT.has(words[0] ?? '');
  if (!/^(?:npx|pnpx|bunx|pnpm|yarn|npm)$/.test(bin)) return false;
  if (words.some((w) => /^(?:-c|--call|-p|--package|exec|dlx|x)$|^--(?:call|package)=/.test(w))) return false;
  const args = words.filter((w) => !w.startsWith('-'));
  if (args[0] === 'run') args.shift();
  return ['vitest', 'jest', 'test', 't'].includes(args[0] ?? '');
}

/** Command segments split on ; & | and newlines outside quotes, so a quoted `a; b` stays in its segment. */
function codeSegments(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === '\\' && quote === '"') {
        cur += c + (command[++i] ?? '');
        continue;
      }
      if (c === quote) quote = '';
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    if (c === '\\') {
      cur += c + (command[++i] ?? '');
      continue;
    }
    if (/[;&|\n\r]/.test(c)) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.filter((s) => s.trim());
}

// A plain quoted string becomes an inert word, so `X='claude'` keeps a value; an empty one stays empty, so `X=''` is blank.
const maskPlainQuotes = (text: string) => text.replace(/"([^"\\`$]*)"|'([^'\\]*)'/g, (_m, a?: string, b?: string) => ((a ?? b) ? 'QSTR' : '""'));

/** The texts to match for one piece of a command: quotes joined, plain strings set aside, Windows paths with slashes. */
function views(piece: string, data: boolean): string[] {
  const code = withoutProse(data ? maskPlainQuotes(piece) : piece);
  return [flatten(code), flatten(maskPlainQuotes(code)), code.replace(/\\\r?\n/g, '').replace(/["'^]/g, '').replace(/\\/g, '/')];
}

/**
 * Every text the marker rules should read. A stray quote in a comment or here-doc can fool a quote-aware split, so
 * the plain split is read too. Lines that hand text to a shell are also read whole, with nothing set aside.
 */
function pieces(command: string): { piece: string; data: boolean }[] {
  const sink = EXEC_SINK.test(command);
  const seen = new Set<string>();
  const out: { piece: string; data: boolean }[] = [];
  for (const piece of [...codeSegments(command), ...splitSegments(command)]) {
    if (seen.has(piece)) continue;
    seen.add(piece);
    const data = !sink && isDataTool(piece) && !DATA_RUNS.test(piece) && !/[(\x60]/.test(stripPlainQuotes(piece));
    out.push({ piece, data });
  }
  if (sink) out.push({ piece: command, data: false });
  return out;
}

/** True when the command drops or blanks the agent marker for whatever runs after it. */
export function dropsAgentMarker(command: string): boolean {
  const flat = flatten(command);
  if (MARKER_PIPE_DROP.test(flat)) return true;
  const hint = MARKER_HINT.test(flat);
  return pieces(command).some(({ piece, data }) => views(piece, data).some((v) => MARKER_DROP.test(v) || (hint && HIDDEN_DROP.test(v))));
}

// A sub-command word built from a variable or substitution (`${X}firm`, `$(echo confirm)`): its real text is unknown to a regex.
const DYNAMIC_SUBCOMMAND = new RegExp(String.raw`${GUARD_ENTRY}\s+(?:--?[\w-]+(?:=\S*)?\s+)*\S*[$` + String.fromCharCode(96) + ']');

/** A Guardrails entry point run in a way that hides the human-only sub-command or drops the agent marker. */
export function obscuredEntry(command: string): boolean {
  const flat = flatten(command);
  const entry = new RegExp(GUARD_ENTRY);
  if (entry.test(flat) && DYNAMIC_SUBCOMMAND.test(flat)) return true;
  return pieces(command).some(
    ({ piece, data }) =>
      // A search that runs another program (rg --pre "...") hides that program's options inside one word.
      (isDataTool(piece) && DATA_RUNS.test(piece) && entry.test(flatten(piece))) ||
      views(piece, data).some((v) => ENV_SPLIT.test(v) || launcherRunsEntry(v) || (entry.test(v) && ENV_SCRUB.test(v) && !PACKAGE_INSTALL.test(v))),
  );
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
