import { expect, it } from 'vitest';
import { scriptChainChanges } from '../src/checks/runner-scripts.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const pkg = (scripts: Record<string, unknown>) => JSON.stringify({ name: 'x', scripts });
const file = (body: string) => ({ 'package.json': body });
const none = {};
const deep = { test: 'npm run a', a: 'pnpm run b', b: 'yarn run-script c', c: 'bun d', d: 'vitest run' };

// Each row: package.json at the base commit, package.json on the branch (none = file absent), and the
// script names expected to be reported as changed.
const rows: { label: string; old: Record<string, string>; neu: Record<string, string>; drop?: string[]; command?: string; changed: string[] }[] = [
  { label: 'a leaf four calls deep (npm, pnpm, yarn run-script, bun)', old: file(pkg(deep)), neu: file(pkg({ ...deep, d: 'true' })), changed: ['d'] },
  { label: 'a middle link of the chain', old: file(pkg(deep)), neu: file(pkg({ ...deep, c: 'bun e', e: 'true' })), changed: ['c', 'e'] },
  { label: 'the root script itself', old: file(pkg(deep)), neu: file(pkg({ ...deep, test: 'true' })), changed: ['test'] },
  { label: 'yarn without run', old: file(pkg({ test: 'yarn lint', lint: 'eslint' })), neu: file(pkg({ test: 'yarn lint', lint: 'true' })), changed: ['lint'] },
  { label: 'pnpm without run', old: file(pkg({ test: 'pnpm lint', lint: 'eslint' })), neu: file(pkg({ test: 'pnpm lint', lint: 'true' })), changed: ['lint'] },
  { label: 'npm run-script', old: file(pkg({ test: 'npm run-script lint', lint: 'eslint' })), neu: file(pkg({ test: 'npm run-script lint', lint: 'true' })), changed: ['lint'] },
  { label: 'a name with colon, dot and dash', old: file(pkg({ test: 'npm run t:u-x.y', 't:u-x.y': 'a' })), neu: file(pkg({ test: 'npm run t:u-x.y', 't:u-x.y': 'b' })), changed: ['t:u-x.y'] },
  { label: 'two calls in one command', old: file(pkg({ test: 'npm run a && yarn b', a: '1', b: '1' })), neu: file(pkg({ test: 'npm run a && yarn b', a: '2', b: '2' })), changed: ['a', 'b'] },
  { label: 'a word that merely ends in npm is not a call', old: file(pkg({ test: 'xnpm run a', a: '1' })), neu: file(pkg({ test: 'xnpm run a', a: '2' })), changed: [] },
  { label: 'pretest and posttest of the root', old: file(pkg({ test: 'vitest', pretest: 'tsc', posttest: 'lint' })), neu: file(pkg({ test: 'vitest', pretest: 'true', posttest: 'true' })), changed: ['posttest', 'pretest'] },
  { label: 'pre and post hooks of a callee', old: file(pkg({ test: 'npm run lint', prelint: 'a', postlint: 'a' })), neu: file(pkg({ test: 'npm run lint', prelint: 'b', postlint: 'b' })), changed: ['postlint', 'prelint'] },
  { label: 'a chain rewired only in the new package.json', old: file(pkg({ test: 'vitest', b: '1' })), neu: file(pkg({ test: 'npm run b', b: '2' })), changed: ['b', 'test'] },
  { label: 'a chain rewired only in the old package.json', old: file(pkg({ test: 'npm run b', b: '1' })), neu: file(pkg({ test: 'vitest', b: '2' })), changed: ['b', 'test'] },
  { label: 'scripts outside the chain are ignored', old: file(pkg({ ...deep, build: 'tsc', lint: 'a' })), neu: file(pkg({ ...deep, build: 'true', lint: 'b' })), changed: [] },
  { label: 'an unchanged chain reports nothing', old: file(pkg(deep)), neu: file(pkg(deep)), changed: [] },
  { label: 'a callee added on the branch', old: file(pkg({ test: 'npm run lint' })), neu: file(pkg({ test: 'npm run lint', lint: 'true' })), changed: ['lint'] },
  { label: 'a callee removed on the branch', old: file(pkg({ test: 'npm run lint', lint: 'eslint' })), neu: file(pkg({ test: 'npm run lint' })), changed: ['lint'] },
  { label: 'a script absent from both versions', old: file(pkg({ test: 'npm run ghost' })), neu: file(pkg({ test: 'npm run ghost' })), changed: [] },
  { label: 'a root test script removed', old: file(pkg({ test: 'vitest' })), neu: file(pkg({})), changed: ['test'] },
  { label: 'a non-string value that changes', old: file(pkg({ test: 5 })), neu: file(pkg({ test: 6 })), changed: ['test'] },
  { label: 'an unchanged non-string callee is not parsed for calls', old: file(pkg({ test: 'npm run a', a: 5 })), neu: file(pkg({ test: 'npm run a', a: 5 })), changed: [] },
  { label: 'a cycle terminates', old: file(pkg({ test: 'npm run a', a: 'npm run test' })), neu: file(pkg({ test: 'npm run a', a: 'npm run a && true' })), changed: ['a'] },
  { label: 'unparseable old package.json', old: file('{ nope'), neu: file(pkg({ test: 'vitest' })), changed: ['test'] },
  { label: 'unparseable new package.json', old: file(pkg({ test: 'vitest' })), neu: file('{ nope'), changed: ['test'] },
  { label: 'unparseable on both sides', old: file('{ nope'), neu: file('[1,'), changed: [] },
  { label: 'old package.json missing', old: none, neu: file(pkg({ test: 'vitest' })), changed: ['test'] },
  { label: 'new package.json deleted', old: file(pkg({ test: 'vitest' })), neu: none, drop: ['package.json'], changed: ['test'] },
  { label: 'package.json missing on both sides', old: none, neu: none, changed: [] },
  { label: 'scripts that is not an object', old: file('{"scripts":"x"}'), neu: file(pkg({ test: 'vitest' })), changed: ['test'] },
  { label: 'a package.json that is JSON null', old: file('null'), neu: file(pkg({ test: 'vitest' })), changed: ['test'] },
  { label: 'config.tests.command names another root', command: 'pnpm run verify', old: file(pkg({ test: 'a', verify: 'x' })), neu: file(pkg({ test: 'a', verify: 'y' })), changed: ['verify'] },
  { label: 'hooks and callees of the configured root', command: 'pnpm run verify', old: file(pkg({ verify: 'npm run c', preverify: 'a', c: 'a' })), neu: file(pkg({ verify: 'npm run c', preverify: 'b', c: 'b' })), changed: ['c', 'preverify'] },
  { label: 'extra spaces around run and the script name', old: file(pkg({ test: 'npm   run   lint', lint: 'a' })), neu: file(pkg({ test: 'npm   run   lint', lint: 'b' })), changed: ['lint'] },
  { label: 'extra spaces between the tool and the script name', old: file(pkg({ test: 'yarn   lint', lint: 'a' })), neu: file(pkg({ test: 'yarn   lint', lint: 'b' })), changed: ['lint'] },
  { label: 'a string scripts value is not read as a script table', command: 'npm run length', old: file('{"scripts":"abc"}'), neu: file('{"scripts":"abcd"}'), changed: [] },
];

it.each(rows)('DIFF-03 reports changed scripts in the test chain: $label', ({ old, neu, drop = [], command = 'npx vitest run --pool=forks', changed }) => {
  const r = repo(old, { ...BASE_CONFIG, tests: { command } }).commit().write(neu).remove(...drop);
  const found = scriptChainChanges(r.ctx('main'), 'main').sort((x, y) => x.what.localeCompare(y.what));
  expect(found).toEqual(changed.map((n) => ({ file: 'package.json', what: `scripts.${n} changed` })));
});
