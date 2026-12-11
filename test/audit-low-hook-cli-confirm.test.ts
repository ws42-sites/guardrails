import { expect, it } from 'vitest';
import { guard } from '../src/hook.js';
import { repo } from './helpers/repo.js';

const allowed = (dir: string, command: string) => guard({ tool_name: 'Bash', tool_input: { command } }, { CLAUDE_PROJECT_DIR: dir }).allow;
const cli = 'node node_modules/@ws42ca/guardrails/dist/cli.js';

it('JOURNEY-03 the hook denies confirm and journeys approve behind env -i, env -S and split words, and keeps allowing read-only runs', () => {
  const dir = repo().commit().dir;
  const evasions = [
    `env -i PATH="$PATH" HOME="$HOME" ${cli} con""firm --accept recommended --digest abc --by agent`,
    `env -i ${cli} confirm --accept recommended`,
    `env -S "${cli} check" && ${cli} journeys appr''ove CUJ-1`,
    `${cli} con\firm --accept recommended`,
    `X=con; ${cli} \${X}firm --accept recommended`,
    `${cli} $(echo confirm) --accept recommended`,
    `npx guardrails "conf"irm --accept recommended`,
  ];
  expect(evasions.map((c) => allowed(dir, c))).toEqual(evasions.map(() => false));
  const fine = ['npx guardrails check --only docs', 'npx guardrails proposals --json', 'env FOO=1 npm test'];
  expect(fine.map((c) => allowed(dir, c))).toEqual(fine.map(() => true));
});
