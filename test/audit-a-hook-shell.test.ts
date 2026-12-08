import { describe, expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

const BS = String.fromCharCode(92);
const tagged = "it('CORE-01 adds', () => { expect(1).toBe(1) });\n";

/** A committed project with locked files, a spec-tagged test and a workflow. */
const project = () =>
  repo({
    'src/core/a.test.ts': tagged,
    '.guardrails/flags.json': '{}',
    '.guardrails/baseline.json': '{}',
    '.github/workflows/guardrails.yml': 'on: push\n',
    'p.diff': ['--- a/guardrails.config.json', '+++ b/guardrails.config.json', '@@ -1 +1 @@', '-a', '+b', ''].join('\n'),
  }).commit().dir;

const verdicts = (dir: string, commands: string[], tool = 'Bash') =>
  commands.map((command) => guard({ tool_name: tool, tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow);
const allDenied = (commands: string[]) => commands.map(() => false);

describe('LOCK-01 the flag command is the only shell command exempt from the write guard', () => {
  it('LOCK-01 the words "guardrails flag" in a comment, echo or chained command do not switch the guard off', () => {
    const dir = project();
    const sneaky = [
      'echo x > guardrails.config.json # guardrails flag',
      'rm .guardrails/baseline.json && npx guardrails flag SPEC-01 "long enough reason"',
      'sed -i s/a/b/ src/core/a.test.ts #guardrails flag',
      'echo "guardrails flag" ; rm guardrails.config.json',
      'git checkout main -- guardrails.config.json # guardrails flag',
    ];
    expect(verdicts(dir, sneaky)).toEqual(allDenied(sneaky));
    // A real flag command may carry any punctuation inside its quoted reason.
    const real = ['npx guardrails flag CORE-01 "test expects > 5 but the spec says 4"', 'guardrails flag CORE-01 "reason; with a semicolon" --file src/core/a.test.ts'];
    expect(verdicts(dir, real)).toEqual([true, true]);
  });
});

describe('LOCK-02 shell write detection covers PowerShell, cmd and the forms the first regex missed', () => {
  it('LOCK-02 PowerShell and cmd verbs cannot write, delete or move locked files', () => {
    const dir = project();
    const commands = [
      'Set-Content guardrails.config.json x',
      `Remove-Item .guardrails${BS}baseline.json`,
      'del guardrails.config.json',
      'move x guardrails.config.json',
      '"x" | Out-File guardrails.config.json',
      'Add-Content -Path guardrails.config.json -Value x',
      'Copy-Item evil.json guardrails.config.json',
      'ren guardrails.config.json g.json',
      `Set-Content .github${BS}workflows${BS}guardrails.yml x`,
    ];
    expect(verdicts(dir, commands, 'PowerShell')).toEqual(allDenied(commands));
    expect(verdicts(dir, ['Get-Content guardrails.config.json', 'type guardrails.config.json', 'git diff guardrails.config.json'], 'PowerShell')).toEqual([true, true, true]);
  });

  it('LOCK-02 sed -E -i, perl -pi, curl -o, rsync, install, ln, patches and heredoc patches are caught', () => {
    const dir = project();
    const commands = [
      'sed -Ei s/a/b/ guardrails.config.json',
      'sed -e s/a/b/ -i guardrails.config.json',
      'sed --in-place s/a/b/ guardrails.config.json',
      'perl -pi -e s/a/b/ guardrails.config.json',
      'awk -i inplace 1 guardrails.config.json',
      'curl -o guardrails.config.json http://example.test/x',
      'rsync evil.json guardrails.config.json',
      'install evil.json guardrails.config.json',
      'ln -sf guardrails.config.json cfg',
      'git apply p.diff',
      'patch -p1 < p.diff',
      "node -e \"require('fs').writeFileSync('guardrails.config.json','x')\"",
      'cat <<EOF | apply_patch\n*** Begin Patch\n*** Update File: guardrails.config.json\n*** End Patch\nEOF',
    ];
    expect(verdicts(dir, commands)).toEqual(allDenied(commands));
  });
});

describe('LOCK-02 folders, globs and cd cannot be used to reach locked files', () => {
  it('LOCK-02 wiping or moving a folder that holds locked files is refused, reading it is not', () => {
    const dir = project();
    const commands = [
      'rm -rf .guardrails',
      'rm -rf .github',
      'mv .guardrails g2',
      'rm -rf src/core',
      'mv src/core src/core_old',
      'rm src/core/*.ts',
      'find . -name "*.test.ts" -delete',
      'git stash',
      'git checkout main -- .',
      'rm -rf .',
    ];
    expect(verdicts(dir, commands)).toEqual(allDenied(commands));
    expect(verdicts(dir, ['ls .guardrails', 'cat .guardrails/flags.json', 'git status', 'rm -rf node_modules', 'rm -rf dist'])).toEqual([true, true, true, true, true]);
  });

  it('LOCK-02 cd into a locked folder is followed, so a bare file name is still a locked path', () => {
    const dir = project();
    const commands = ['cd .guardrails && echo x > baseline.json', `cd .github${BS}workflows && sed -i s/a/b/ guardrails.yml`, 'cd .guardrails; rm flags.json'];
    expect(verdicts(dir, commands)).toEqual(allDenied(commands));
    expect(verdicts(dir, ['cd src && ls', 'cd src/core && cat a.test.ts'])).toEqual([true, true]);
  });
});

describe('JOURNEY-03 options between journeys and approve do not get past the hook', () => {
  it('JOURNEY-03 journeys approve and draft are denied wherever the options sit and however the CLI is started', () => {
    const dir = project();
    const commands = [
      'npx guardrails journeys --by "Josh Boyer" approve CUJ-CONTACT',
      'npx guardrails journeys --dry-run draft',
      'npx guardrails@0.7.0 journeys --by Josh approve CUJ-X',
      'node dist/cli.js journeys --by Josh approve CUJ-X',
      'node node_modules/@ws42ca/guardrails/dist/cli.js journeys approve CUJ-X',
    ];
    expect(verdicts(dir, commands)).toEqual(allDenied(commands));
    expect(verdicts(dir, ['npx guardrails journeys list'])).toEqual([true]);
  });
});

describe('LOCK-01 guardrails commands that overwrite locked files are agent-denied', () => {
  it('LOCK-01 init, baseline --force, check-tests --update-baseline, ledger writes and --out onto locked files are denied', () => {
    const dir = project();
    const commands = [
      'npx guardrails init --force --no-check',
      'node dist/cli.js init --force',
      'npx guardrails baseline --force',
      'npx guardrails check-tests --update-baseline',
      'npx guardrails evaluate --out guardrails.config.json',
      'npx guardrails feedback draft --out=guardrails.config.json',
      'npx guardrails provenance record --report r.json --out .github/workflows/guardrails.yml',
      'npx guardrails ledger add escaped-bug --pr 1 --issue 2',
    ];
    expect(verdicts(dir, commands)).toEqual(allDenied(commands));
    expect(verdicts(dir, ['npx guardrails init --dry-run', 'npx guardrails check', 'npx guardrails baseline', 'npx guardrails evaluate --out report.md'])).toEqual([true, true, true, true]);
  });
});
