import { describe, expect, it } from 'vitest';
import { guard, hookResponse } from '../src/hook.js';
import { repo } from './helpers/repo.js';

describe('CONFIRM-01 confirm is human-only, bound to the reviewed digest, and accepts only what a fresh scan reproduces', () => {
  const digest = 'a'.repeat(64);
  it.each([
    `npx guardrails confirm --accept recommended --digest ${digest}`,
    `guardrails confirm --accept p-0123456789ab --digest ${digest}`,
    `cd app && npx --no-install guardrails  confirm --reject p-0123456789ab --digest ${digest}`,
    'npx guardrails journeys approve CUJ-ONE',
  ])('CONFIRM-01 denies an agent running: %s', (command) => {
    const root = repo().dir;
    const r = guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: root });
    expect(r.allow).toBe(false);
    expect(hookResponse('claude', r)).toMatchObject({ code: 2 });
    expect(hookResponse('claude', r).stderr).toContain('agents may not');
  });

  it('CONFIRM-01 blocks confirm but still lets an agent run the read-only scan and proposals commands', () => {
    const root = repo().dir;
    const allowed = (command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: root }).allow;
    expect(['npx guardrails scan', 'npx guardrails proposals', 'npx guardrails check', `npx guardrails confirm --accept recommended --digest ${digest}`].map(allowed)).toEqual([true, true, true, false]);
  });
});
