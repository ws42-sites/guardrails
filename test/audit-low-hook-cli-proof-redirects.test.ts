import { expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

const tagged = "it('CORE-01 adds', () => { expect(1).toBe(1) });\n";
const allowed = (dir: string, command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow;

// Already fixed in round 1: stderr redirects no longer make a read or a test run look like a write.
it('LOCK-01 read-only commands with 2>&1 on a protected path are allowed while real writes stay denied', () => {
  const dir = repo({ 'src/core/a.test.ts': tagged }).commit().dir;
  const reads = ['npx vitest run src/core/a.test.ts 2>&1 | tail -20', 'git diff main -- guardrails.config.json 2>&1 | head', 'grep -n foo guardrails.config.json 2>&1', 'npx eslint src/core/a.test.ts 2>&1', 'cat guardrails.config.json 2>/dev/null'];
  const writes = ['echo hi > guardrails.config.json 2>&1', 'cat x 2>&1 > guardrails.config.json', 'sed -i s/a/b/ guardrails.config.json 2>&1', 'tee guardrails.config.json 2>&1 </dev/null'];
  expect(reads.map((c) => allowed(dir, c))).toEqual(reads.map(() => true));
  expect(writes.map((c) => allowed(dir, c))).toEqual(writes.map(() => false));
  // A redirect does not hide a human-only command: a joined-up sub-command word and a journeys approve in the same disguise are refused too.
  const hidden = ['npx guardrails con""firm 2>&1 | tail', 'npx guardrails journeys appr""ove CUJ-1 2>&1'];
  expect(hidden.map((c) => allowed(dir, c))).toEqual(hidden.map(() => false));
});
