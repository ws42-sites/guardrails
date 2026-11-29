import { describe, expect, it } from 'vitest';
import { guard, hookResponse } from '../src/hook.js';
import { repo } from './helpers/repo.js';

const digest = 'a'.repeat(64);
const run = (command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: repo().dir });

describe('CONFIRM-01 confirm is human-only, bound to the reviewed digest, and accepts only what a fresh scan reproduces', () => {
  it.each([
    `guardrails --cwd . confirm --accept recommended --digest ${digest}`,
    `npx guardrails --by x confirm --accept recommended --digest ${digest}`,
    `npx @ws42ca/guardrails@latest confirm --accept recommended --digest ${digest}`,
    `node node_modules/@ws42ca/guardrails/dist/cli.js confirm --accept recommended --digest ${digest}`,
    `env -u GUARDRAILS_AGENT node dist/cli.js confirm --accept recommended --digest ${digest}`,
    `GUARDRAILS_AGENT="" npx guardrails confirm --accept recommended --digest ${digest}`,
    `cd app && node ./dist/cli.mjs --cwd . confirm --reject p-0123456789ab --digest ${digest}`,
    'npx guardrails --by me journeys approve CUJ-ONE',
  ])('CONFIRM-01 denies an agent running: %s', (command) => {
    const r = run(command);
    expect(r.allow).toBe(false);
    expect(hookResponse('claude', r).code).toBe(2);
  });

  it.each(['env -u GUARDRAILS_AGENT npx guardrails check', "GUARDRAILS_AGENT='' npx guardrails check", 'env --unset=GUARDRAILS_AGENT npx guardrails check'])(
    'CONFIRM-01 denies clearing the agent marker: %s',
    (command) => {
      expect(run(command).allow).toBe(false);
    },
  );

  it('CONFIRM-01 tells an agent what to do instead when it tries confirm', () => {
    const reason = run(`npx guardrails confirm --accept recommended --digest ${digest}`).reason ?? '';
    expect(reason).toContain('agents may not run "guardrails confirm"');
    expect(reason).toContain('give the user the exact confirm command');
    expect(reason).toContain('npx guardrails proposals');
    expect(reason).not.toContain('guardrails review');
    expect(reason).not.toContain('guardrails_flag');
  });

  it('CONFIRM-01 blocks only confirm and the agent marker: unsetting another variable or reading proposals still runs', () => {
    const commands = ['npx guardrails scan --json', 'npx guardrails proposals --explain p-0123456789ab', 'env -u NODE_OPTIONS npx guardrails check', 'node dist/cli.js check --only arch', 'env -u GUARDRAILS_AGENT npx guardrails check'];
    expect(commands.map((c) => run(c).allow)).toEqual([true, true, true, true, false]);
  });
});
