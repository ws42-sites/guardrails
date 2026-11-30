import { expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

// The agent marker (GUARDRAILS_AGENT) is what makes the human-only commands refuse an agent. These cover the
// ways a shell command can start Guardrails without it, or drop it for whatever runs next, and the everyday
// commands that only mention it and must keep working.
const allowed = (dir: string, command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow;
const verdicts = (dir: string, commands: string[]) => commands.map((c) => [c, allowed(dir, c)]);
const all = (commands: string[], allow: boolean) => commands.map((c) => [c, allow]);
const BS = '\\';
const NL = String.fromCharCode(10);
const TICK = String.fromCharCode(96);

it('JOURNEY-03 the hook denies a Guardrails run started with a scrubbed environment, in any option order or launcher', () => {
  const dir = repo().commit().dir;
  const scrubbed = [
    'env -i npx guardrails check',
    'env - npx guardrails check',
    'env -S "npx guardrails check"',
    'env -S"guardrails status"',
    'env --ignore-environment npx guardrails check',
    'env --ignore guardrails status',
    'env -iv npx guardrails check',
    '/usr/bin/env -i npx guardrails check',
    'env.exe -i npx guardrails check',
    `env -i node dist${BS}cli.js check`,
    `env -i guard${BS}${NL}rails status`,
    "env A='x;y' -i guardrails status",
    'env ${x:--i} guardrails status',
    'env${IFS}-i${IFS}guardrails${IFS}status',
    `env ${TICK}echo -i${TICK} guardrails status`,
    'E=env; $E -i guardrails status',
    '{env,-i,guardrails,status}',
    'exec -a x -c guardrails status',
    'su root -l -c "guardrails status"',
    'sudo npx guardrails baseline',
    'systemd-run --user --wait guardrails status',
    'wsl npx guardrails check',
    'Start-Process -UseNewEnvironment npx -ArgumentList guardrails,check',
    "node -e \"require('child_process').execSync('npx guardrails check',{env:{}})\"",
    "perl -e '%ENV=(); system(\"guardrails check\")'",
    'cat <(env -i npx guardrails check)',
    'rg --pre "env -i npx guardrails check" x',
    'echo guardrails check | xargs env -i',
    'f() { env -i "$@"; }; f guardrails check',
    `echo hi #'${NL}env -i guardrails check${NL}# '`,
    'npx -p vitest -c "env -i guardrails check"',
  ];
  expect(verdicts(dir, scrubbed)).toEqual(all(scrubbed, false));
  const everyday = [
    'npx guardrails check --only docs',
    'env',
    'env | grep PATH',
    'env NODE_ENV=test npx vitest run',
    'env PATH=$PATH npx guardrails check',
    'node --env-file=.env dist/cli.js check $FILE',
    '{ npx guardrails check; echo done; }',
    'sudo apt-get install jq',
    'sudo apt install azure-cli',
    'sudo npm i -g @ws42ca/guardrails',
    'sudo cp dist/cli.js /usr/local/bin/guardrails',
    'docker exec -i guardrails-cli sh -c "ls"',
  ];
  expect(verdicts(dir, everyday)).toEqual(all(everyday, true));
});

it('JOURNEY-03 the hook denies every way of dropping or blanking the agent marker, by name or through an expansion', () => {
  const dir = repo().commit().dir;
  const dropped = [
    'unset -v GUARDRAILS_AGENT; npx guardrails check',
    'unset FOO GUARDRAILS_AGENT',
    'unset GUARDRAILS_AG""ENT',
    `unset ${BS}${NL}GUARDRAILS_AGENT`,
    'unset ${!GUARDRAILS*}',
    'v=GUARDRAILS_AGENT; unset $v',
    'for v in $(compgen -e); do unset "$v"; done',
    'export -n GUARDRAILS_AGENT',
    'declare +x GUARDRAILS_AGENT',
    'f(){ local GUARDRAILS_AGENT; npx guardrails check; }; f',
    'GUARDRAILS_AGENT=$X npx guardrails check',
    "GUARDRAILS_AGENT=$'' npx guardrails check",
    'x=GUARDRAILS_AGENT; export $x=',
    'read GUARDRAILS_AGENT </dev/null',
    "printf -v GUARDRAILS_AGENT ''",
    'printf -vGUARDRAILS_AGENT "%s" ""',
    'env -vu GUARDRAILS_AGENT npx guardrails check',
    '$env:GUARDRAILS_AGENT = ""',
    '${env:GUARDRAILS_AGENT}=$null',
    `Remove-Item -Path Env:${BS}GUARDRAILS_AGENT`,
    'Remove-Item env:G*',
    'Get-Item env:GUARDRAILS_AGENT | Remove-Item',
    "Set-Item env:GUARDRAILS_AGENT -Value ''",
    '[Environment]::SetEnvironmentVariable("GUARDRAILS_AGENT", $null)',
    'cmd /c set GUARDRAILS_AGEN^T=',
    'set GUARDRAILS_AGENT=%COMSPEC:~0,0%',
    'node -e "delete process.env.GUARDRAILS_AGENT"',
    "python -c \"import os; os.environ.pop('GUARDRAILS_AGENT')\"",
    "ruby -e 'ENV.delete(\"GUARDRAILS_AGENT\")'",
    'GUARDRAILS_ALLOW_""TEST_EDITS=1 npx guardrails check',
    'echo "unset GUARDRAILS_AGENT" | bash',
  ];
  expect(verdicts(dir, dropped)).toEqual(all(dropped, false));
  const reads = [
    'printenv GUARDRAILS_AGENT',
    'echo $GUARDRAILS_AGENT',
    'export GUARDRAILS_AGENT=claude',
    "export GUARDRAILS_AGENT='claude'",
    "node -e \"const env = { GUARDRAILS_AGENT: 'claude' }\"",
    'node -e "console.log(process.env.GUARDRAILS_AGENT)"',
    'test "$GUARDRAILS_AGENT" = ""',
    'unset $OLD_VAR',
    'f() { local x=$1; echo $x; }',
  ];
  expect(verdicts(dir, reads)).toEqual(all(reads, true));
});

it('JOURNEY-03 search, commit, print and test commands that mention env -i or the marker stay allowed, unless they run it', () => {
  const dir = repo().commit().dir;
  const prose = [
    'git commit -m "fix: block env -i and unset GUARDRAILS_AGENT in hook"',
    'git commit -m "guardrails: handle sudo in hook"',
    'gh pr create --title "Block env -i" --body "Drops GUARDRAILS_AGENT= cases"',
    'rg -n "unset GUARDRAILS_AGENT" src/hook-shell.ts',
    'grep -rn "env -i" src && npx guardrails check',
    'grep -rn sudo docs/guardrails.md',
    'echo "GUARDRAILS_AGENT=" >> .env.example',
    'npx vitest run -t "unset GUARDRAILS_AGENT"',
    'npx guardrails flag "env -i is blocked"',
    'node dist/cli.js flag "sudo is needed"',
    'npx vite --mode local $X',
  ];
  expect(verdicts(dir, prose)).toEqual(all(prose, true));
  const smuggled = [
    'grep x $(env -i npx guardrails check)',
    "echo $(x=')' env -i guardrails check)",
    'echo "env -i guardrails check" | /bin/sh',
    'git grep -O"env -i npx guardrails check" x',
    'GUARDRAILS_AGENT= npx vitest run',
  ];
  expect(verdicts(dir, smuggled)).toEqual(all(smuggled, false));
});
