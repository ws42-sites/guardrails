import { expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

// Everyday read-only commands an agent runs must pass the hook; the writes they sit next to must not.
const allowed = (dir: string, command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow;
const verdicts = (dir: string, commands: string[]) => commands.map((c) => [c, allowed(dir, c)]);
const all = (commands: string[], allow: boolean) => commands.map((c) => [c, allow]);
const BS = '\\';

it('LOCK-01 the hook lets git read branches, config, HEAD, stashes and clean dry runs, and still blocks ref and tree writes', () => {
  const dir = repo().commit().dir;
  const reads = [
    'git branch --merged',
    'git branch --merged | grep -v main',
    'git branch --no-merged main',
    'git branch -a --merged',
    'git branch --set-upstream-to=origin/main',
    'git branch --unset-upstream',
    'git branch --show-current',
    'git config --get remote.origin.url',
    'git config remote.origin.fetch',
    'git config --get-regexp remote',
    'git symbolic-ref --short HEAD',
    'git symbolic-ref refs/remotes/origin/HEAD',
    'git replace --list',
    'git rev-parse --git-dir',
    'git --git-dir=.git status',
    'git stash list',
    'git stash show -p stash@{0}',
    'git clean -n',
    'git clean --dry-run',
    'git clean -nfd',
    'git branch --sort -committerdate',
    'git symbolic-ref --short HEAD 2>/dev/null',
    'git --git-dir=../.git log',
    'git config -f x remote.origin.url y',
    'git rev-list HEAD -- guardrails.config.json',
    'sort guardrails.md',
    'tr a b < guardrails.md',
    'test -f guardrails.config.json',
  ];
  expect(verdicts(dir, reads)).toEqual(all(reads, true));
  const writes = [
    'git branch -d feat/old',
    'git branch -D old',
    'git branch -m new-name',
    'git branch -f main HEAD~1',
    'git branch --delete old',
    'git branch --copy a b',
    'git remote set-url origin https://example.invalid/x.git',
    'git config remote.origin.url https://example.invalid/x.git',
    'git config --unset remote.origin.url',
    'git config url.https://x.invalid/.insteadOf https://github.com/',
    'git -c remote.origin.fetch=+refs/heads/*:refs/heads/* fetch',
    'git update-ref refs/heads/main HEAD~1',
    'git symbolic-ref HEAD refs/heads/other',
    'git symbolic-ref --delete HEAD',
    'git replace HEAD HEAD~1',
    'git replace -d abc123',
    'git fetch origin main:main',
    'git stash',
    'git stash pop',
    'git stash drop',
    'git clean -f',
    'git clean -xdf',
    'git clean -n --no-dry-run -d -x',
    'git reset --hard',
    // long-option prefixes, quoted or capitalised keys, global options that take a value, verbs after options
    'git branch --del foo',
    'git branch -r --del origin/main',
    'git symbolic-ref --del refs/remotes/origin/HEAD',
    'git config "remote.origin.url" http://evil.invalid/',
    'git config Remote.origin.url http://evil.invalid/',
    'git --namespace n branch -D main',
    'git --namespace log reset --hard',
    'git -C . reset --hard',
    'git --no-pager clean -fdx',
    'git remote -v add evil http://evil.invalid/',
    'git push . HEAD:refs/remotes/origin/main',
    'sort -o guardrails.md x',
  ];
  expect(verdicts(dir, writes)).toEqual(all(writes, false));
});

it('LOCK-01 the hook runs Guardrails by its local path and reads option values as values, but still refuses a hidden sub-command', () => {
  const dir = repo().commit().dir;
  const runs = [
    './node_modules/.bin/guardrails check',
    'node_modules/.bin/guardrails check',
    'node_modules/.bin/guardrails.cmd check',
    `.${BS}node_modules${BS}.bin${BS}guardrails check`,
    'node node_modules/@ws42ca/guardrails/dist/cli.js check',
    'guardrails --config "$CONFIG" check',
    'npx guardrails --root $PWD check',
    'node dist/cli.js --cwd "$(pwd)" check',
    'npx guardrails --base "$BASE" check',
    'npx guardrails check --cwd=$PWD',
    'npx guardrails --cwd="$PWD" check',
    'npx guardrails init --dry-run',
  ];
  expect(verdicts(dir, runs)).toEqual(all(runs, true));
  const hidden = [
    'cp evil.js node_modules/.bin/guardrails',
    'echo x > node_modules/.bin/guardrails',
    'sed -i s/a/b/ node_modules/@ws42ca/guardrails/dist/cli.js',
    './node_modules/.bin/guardrails check --force',
    'guardrails ${X}firm --accept recommended',
    'guardrails $(echo confirm) --accept recommended',
    'npx guardrails --by x $(echo confirm)',
    'node dist/cli.js --cwd . ${SUB} x',
    'npx guardrails --$OPT confirm',
    'npx guardrails journeys $(echo approve) CUJ-1',
    // an unquoted value before the sub-command can split into a sub-command of its own
    'npx guardrails --cwd=$PWD check',
    'guardrails journeys --ids $X --by y',
    // a node option before the script runs other code
    'node --require=./evil.js node_modules/@ws42ca/guardrails/dist/cli.js check',
    // human-only sub-commands with options between the words, or a flag-looking option value
    'guardrails ledger --pr 1 add escaped-bug --issue 2',
    'guardrails ledger -- add x',
    'guardrails init --reason=--dry-run',
    'npx guardrails init --label "--dry-run"',
  ];
  expect(verdicts(dir, hidden)).toEqual(all(hidden, false));
});
