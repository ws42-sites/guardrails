import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

// The well-known id of the empty tree: an orphan commit with no files.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const BS = String.fromCharCode(92);
const DQ = String.fromCharCode(34);
const tagged = "it('CORE-01 adds', () => { expect(1).toBe(1) });\n";

/** A committed project with locked folders and a spec-tagged base test. */
const project = () =>
  repo({
    'src/core/a.test.ts': tagged,
    '.guardrails/flags.json': '{}',
    '.guardrails/baseline.json': '{}',
    '.github/workflows/guardrails.yml': 'on: push\n',
    '.github/CODEOWNERS': '* @o\n',
  }).commit();

const run = (dir: string, command: string, tool = 'Bash') => guard({ tool_name: tool, tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow;
const verdicts = (dir: string, commands: string[]) => commands.map((c) => run(dir, c));
const denied = (commands: string[]) => commands.map(() => false);
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();

describe('LOCK-01 a backslash-escaped quote cannot make the flag exemption swallow a command separator', () => {
  it('LOCK-01 a flag command whose escaped quotes hide a second command is denied, a plain flag is not', () => {
    const dir = project().dir;
    const sneaky = [
      `guardrails flag ${BS}${DQ}; rm guardrails.config.json; echo ${BS}${DQ}`,
      `npx guardrails flag SPEC-01 ${DQ}a${BS}${DQ} ${DQ}; rm .guardrails/baseline.json ; ${DQ}`,
      `guardrails flag ${BS}'; rm guardrails.config.json; echo ${BS}'`,
    ];
    expect(verdicts(dir, sneaky)).toEqual(denied(sneaky));
    expect(verdicts(dir, ['npx guardrails flag CORE-01 "reason; with a semicolon"'])).toEqual([true]);
  });
});

describe('LOCK-01 the base ref that decides whether a spec test is new cannot be rewritten by the agent', () => {
  it('LOCK-01 ref-rewriting git commands are denied and a branch named like the base ref does not unlock the test', () => {
    const r = project();
    git(r.dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const orphan = git(r.dir, 'commit-tree', '-m', 'x', EMPTY_TREE);
    const sneaky = [
      `git update-ref refs/remotes/origin/main ${orphan}`,
      `git symbolic-ref refs/remotes/origin/main refs/heads/other`,
      `git fetch . ${orphan}:refs/remotes/origin/main`,
      `git remote set-url origin /tmp/evil`,
      `git branch -f main ${orphan}`,
    ];
    expect(verdicts(r.dir, sneaky)).toEqual(denied(sneaky));
    expect(run(r.dir, 'git commit -m "mention update-ref in the message"')).toBe(true);
    // A local branch called origin/main shadows the short name; the check must read the real remote-tracking ref.
    git(r.dir, 'update-ref', 'refs/heads/origin/main', orphan);
    expect(guard({ tool_name: 'Edit', tool_input: { file_path: 'src/core/a.test.ts' } }, { CLAUDE_PROJECT_DIR: r.dir }).allow).toBe(false);
    expect(guard({ tool_name: 'Write', tool_input: { file_path: '.git/refs/remotes/origin/main' } }, { CLAUDE_PROJECT_DIR: r.dir }).allow).toBe(false);
  });
});

describe('LOCK-02 a glob that matches a locked folder reaches the files below it', () => {
  it('LOCK-02 rm of a glob that names a locked folder is denied, a glob over ordinary files is not', () => {
    const dir = project().dir;
    const commands = ['rm -rf .guard*', 'rm -rf .git*', 'rm -rf .github/work*', 'rm -r .guardrail?', 'mv .guard* /tmp/x'];
    expect(verdicts(dir, commands)).toEqual(denied(commands));
    expect(verdicts(dir, ['rm -rf dist*', 'rm -rf node_*', 'ls .guard*'])).toEqual([true, true, true]);
  });
});

describe('LOCK-02 read-only tools that can still write a file are not exempt', () => {
  it('LOCK-02 sed w, git --output, xxd -r and awk system on a locked file are denied, plain reads are not', () => {
    const dir = project().dir;
    const commands = [
      "sed -n 'w guardrails.config.json' src/a.ts",
      "sed 's/a/b/w .guardrails/baseline.json' f",
      "sed 's/a/b/w.guardrails/baseline.json' f",
      'git diff --output=guardrails.config.json',
      'git log --output=.guardrails/baseline.json',
      'xxd -r x.hex guardrails.config.json',
      `awk 'BEGIN{system(${DQ}rm guardrails.config.json${DQ})}' f`,
      "sed -n 'w src/core/a.test.ts' src/x.ts",
    ];
    expect(verdicts(dir, commands)).toEqual(denied(commands));
    expect(verdicts(dir, ["sed -n '1,5p' guardrails.config.json", 'git diff guardrails.config.json', 'cat guardrails.config.json'])).toEqual([true, true, true]);
  });
});

describe('LOCK-01 naming a locked path in prose or in a read-only tool does not stop ordinary work', () => {
  it('LOCK-01 commit messages, PR bodies and known read-only tools may mention a locked file, writes still cannot', () => {
    const dir = project().dir;
    const ok = [
      'git commit -m "document guardrails.config.json options"',
      `gh pr create --title t --body ${DQ}see .github/workflows/guardrails.yml${DQ}`,
      'npx prettier --check guardrails.config.json',
      'npx guardrails check --config guardrails.config.json',
      'npx ajv validate -d guardrails.config.json -s schema.json',
    ];
    expect(verdicts(dir, ok)).toEqual(ok.map(() => true));
    const bad = [
      'git commit -m "msg" guardrails.config.json',
      `git commit -m ${DQ}$(rm guardrails.config.json)${DQ}`,
      'npx prettier --write guardrails.config.json',
      'npx guardrails check --out guardrails.config.json',
      'node scripts/validate.js guardrails.config.json',
      `git commit -m ${DQ}x${DQ} && rm guardrails.config.json`,
    ];
    expect(verdicts(dir, bad)).toEqual(denied(bad));
  });
});
