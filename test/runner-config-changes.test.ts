import { expect, it } from 'vitest';
import { runnerSettingChanges, testRunnerChanges } from '../src/checks/runner-config.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const GROW = ' now hides more tests';
const FEWER = ' now picks fewer tests';

it.each<{ name: string; before: string | null; after: string | null; expected: string[] }>([
  { name: 'exclude gaining an entry', before: "exclude: ['a']", after: "exclude: ['a', 'b']", expected: ['exclude' + GROW] },
  { name: 'exclude losing an entry', before: "exclude: ['a', 'b']", after: "exclude: ['a']", expected: [] },
  { name: 'exclude set for the first time', before: null, after: "{ exclude: ['a'] }", expected: ['exclude' + GROW] },
  { name: 'a quoted JSON key gaining an entry', before: '{"testPathIgnorePatterns":["a"]}', after: '{"testPathIgnorePatterns":["a","b"]}', expected: ['testPathIgnorePatterns' + GROW] },
  { name: 'a single-quoted key gaining an entry', before: "'testIgnore': ['a']", after: "'testIgnore': ['a', 'b']", expected: ['testIgnore' + GROW] },
  { name: 'watchPathIgnorePatterns gaining an entry', before: "watchPathIgnorePatterns: ['a']", after: "watchPathIgnorePatterns: ['a', 'b']", expected: ['watchPathIgnorePatterns' + GROW] },
  { name: 'a template-literal entry being added', before: 'exclude: [`a`]', after: 'exclude: [`a`, `b`]', expected: ['exclude' + GROW] },
  { name: 'an escaped quote inside an entry', before: "exclude: ['a']", after: "exclude: ['a', 'it\\'s']", expected: ['exclude' + GROW] },
  { name: 'a second occurrence of the key', before: "exclude: ['a']", after: "exclude: ['a'], other: { exclude: ['b'] }", expected: ['exclude' + GROW] },
  { name: 'a nested entry added after an inner list', before: "exclude: ['a', ['b']]", after: "exclude: ['a', ['b'], 'c']", expected: ['exclude' + GROW] },
  { name: 'a braced value gaining a key', before: "exclude: { a: 'x' }", after: "exclude: { a: 'x', b: 'y' }", expected: ['exclude' + GROW] },
  { name: 'a bracketed list followed by another key', before: "exclude: ['a'], include: ['z']", after: "exclude: ['a'], include: ['z', 'q']", expected: [] },
  { name: 'include losing an entry', before: "include: ['a', 'b']", after: "include: ['a']", expected: ['include' + FEWER] },
  { name: 'include entry swapped', before: "include: ['a']", after: "include: ['b']", expected: ['include' + FEWER] },
  { name: 'include gaining an entry', before: "include: ['a']", after: "include: ['a', 'b']", expected: [] },
  { name: 'include going from empty to a list', before: 'include: []', after: "include: ['a']", expected: [] },
  { name: 'include emptied', before: "include: ['a']", after: 'include: []', expected: ['include' + FEWER] },
  { name: 'include first set', before: null, after: "include: ['a']", expected: ['include' + FEWER] },
  { name: 'include removed outright', before: "include: ['a']", after: '', expected: [] },
  { name: 'testMatch swapped', before: "testMatch: ['**/a.test.js']", after: "testMatch: ['**/b.test.js']", expected: ['testMatch' + FEWER] },
  { name: 'testRegex swapped', before: "testRegex: 'a\\\\.test'", after: "testRegex: 'b\\\\.test'", expected: ['testRegex' + FEWER] },
  { name: 'exclude emptied', before: "exclude: ['a']", after: 'exclude: [ ]', expected: [] },
  { name: 'exclude filled from empty', before: 'exclude: []', after: "exclude: ['a']", expected: ['exclude' + GROW] },
  { name: 'an opaque exclude replaced', before: "exclude: ['a']", after: 'exclude: defaults()', expected: ['exclude changed'] },
  { name: 'an opaque exclude swapped for another', before: 'exclude: baseList', after: 'exclude: otherList', expected: ['exclude changed'] },
  { name: 'an opaque include appearing', before: null, after: 'include: globs', expected: ['include changed'] },
  { name: 'an opaque exclude identical on both sides', before: 'exclude: baseList', after: 'exclude: baseList', expected: [] },
  { name: 'an opaque list that was only reformatted', before: 'exclude: [...base,\n    other]', after: 'exclude: [...base, other]', expected: [] },
  { name: 'an opaque value ending in an empty list', before: 'exclude: base[]', after: 'exclude: other[]', expected: ['exclude changed'] },
  { name: 'two settings merged into one', before: "exclude: 'a', exclude: 'b'", after: "exclude: 'ab'", expected: ['exclude' + GROW] },
  { name: 'one opaque value split into two', before: 'exclude: ab', after: 'exclude: a, exclude: b', expected: ['exclude changed'] },
  { name: 'two opaque values merged into one', before: 'exclude: a, exclude: b', after: 'exclude: ab', expected: ['exclude changed'] },
  { name: 'an opaque exclude removed', before: 'exclude: baseList', after: 'x: 1', expected: [] },
  { name: 'a dotted lookalike key', before: null, after: "a.exclude: ['x'], $exclude: ['y'], myexclude: ['z']", expected: [] },
  { name: 'a key with mismatched quotes', before: null, after: "\"exclude': ['x']", expected: [] },
  { name: 'a commented-out key', before: null, after: "// exclude: ['x']\n/* include: ['y'] */", expected: [] },
  { name: 'a comment being stripped from before', before: "/* exclude: ['b'] */ exclude: ['a']", after: "exclude: ['a']", expected: [] },
  { name: 'nothing on either side', before: null, after: null, expected: [] },
  { name: 'a setting identical on both sides', before: "exclude: ['a'], include: ['b']", after: "exclude: ['a'], include: ['b']", expected: [] },
  { name: 'passWithNoTests switched on', before: 'passWithNoTests: false', after: 'passWithNoTests: true', expected: ['passWithNoTests turned on'] },
  { name: 'passWithNoTests set on for the first time', before: null, after: '{ passWithNoTests: true }', expected: ['passWithNoTests turned on'] },
  { name: 'passWithNoTests already on', before: 'passWithNoTests: true', after: 'passWithNoTests: !!process.env.X', expected: [] },
  { name: 'passWithNoTests switched off', before: 'passWithNoTests: true', after: 'passWithNoTests: false', expected: [] },
  { name: 'passWithNoTests false before a brace', before: null, after: '{ passWithNoTests: false }', expected: [] },
  { name: 'passWithNoTests false before a comma', before: null, after: 'passWithNoTests: false, x: 1', expected: [] },
  { name: 'passWithNoTests false before a newline', before: null, after: 'passWithNoTests: false\nx: 1', expected: [] },
  {
    name: 'several settings at once, in a fixed order',
    before: "include: ['a'], exclude: ['b'], testIgnore: ['c']",
    after: "passWithNoTests: true, include: [], exclude: ['b', 'd'], testIgnore: ['c', 'e']",
    expected: ['exclude' + GROW, 'testIgnore' + GROW, 'include' + FEWER, 'passWithNoTests turned on'],
  },
])('DIFF-03 runner setting diff: $name', ({ before, after, expected }) => {
  expect(runnerSettingChanges(before, after)).toEqual(expected);
});

const pkg = (scripts: Record<string, string>, jest?: object) => JSON.stringify({ name: 'x', scripts, ...(jest ? { jest } : {}) });
const withCommand = (command: string) => ({ ...BASE_CONFIG, tests: { command } });
const ex = (...items: string[]) => `export default { test: { exclude: [${items.map((i) => `'${i}'`).join(', ')}] } };\n`;

it.each<{ name: string; command?: string; base: Record<string, string>; change: Record<string, string>; remove?: string[]; expected: { file: string; what: string }[] }>([
  { name: 'scripts.test rewritten', base: { 'package.json': pkg({ test: 'vitest run' }) }, change: { 'package.json': pkg({ test: 'true' }) }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'unrelated script edits', base: { 'package.json': pkg({ test: 'vitest run', build: 'tsc' }) }, change: { 'package.json': pkg({ test: 'vitest run', build: 'tsc -b' }) }, expected: [] },
  { name: 'scripts.test added', base: { 'package.json': pkg({ build: 'tsc' }) }, change: { 'package.json': pkg({ build: 'tsc', test: 'vitest' }) }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'scripts.test removed', base: { 'package.json': pkg({ test: 'vitest' }) }, change: { 'package.json': pkg({ build: 'tsc' }) }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'package.json created with a test script', base: {}, change: { 'package.json': pkg({ test: 'vitest' }) }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'package.json deleted', base: { 'package.json': pkg({ test: 'vitest' }) }, change: {}, remove: ['package.json'], expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'package.json unparseable on both sides', base: { 'package.json': '{ nope' }, change: { 'package.json': '{ still nope' }, expected: [] },
  {
    name: 'scripts named in tests.command',
    command: 'npm run check && pnpm run-script lint:ci; yarn verify; bun smoke; echo unrelated',
    base: { 'package.json': pkg({ test: 'a', check: 'a', 'lint:ci': 'a', verify: 'a', smoke: 'a', unrelated: 'a' }) },
    change: { 'package.json': pkg({ test: 'a', check: 'b', 'lint:ci': 'b', verify: 'b', smoke: 'b', unrelated: 'b' }) },
    expected: ['check', 'lint:ci', 'verify', 'smoke'].map((n) => ({ file: 'package.json', what: `scripts.${n} changed` })),
  },
  { name: 'tests.command with extra spaces', command: 'npm  run  check', base: { 'package.json': pkg({ check: 'a' }) }, change: { 'package.json': pkg({ check: 'b' }) }, expected: [{ file: 'package.json', what: 'scripts.check changed' }] },
  { name: 'package.json that never had scripts', base: { 'package.json': '{"name":"x"}' }, change: { 'package.json': pkg({ test: 'vitest' }) }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'package.json that lost its scripts block', base: { 'package.json': pkg({ test: 'vitest' }) }, change: { 'package.json': '{"name":"x"}' }, expected: [{ file: 'package.json', what: 'scripts.test changed' }] },
  { name: 'a script named in tests.command added', command: 'npm run check', base: { 'package.json': pkg({ test: 'a' }) }, change: { 'package.json': pkg({ test: 'a', check: 'true' }) }, expected: [{ file: 'package.json', what: 'scripts.check changed' }] },
  {
    name: 'jest settings loosened',
    base: { 'package.json': pkg({ test: 'jest' }, { testPathIgnorePatterns: ['a'] }) },
    change: { 'package.json': pkg({ test: 'jest' }, { testPathIgnorePatterns: ['a', 'b'], testMatch: ['x'] }) },
    expected: [{ file: 'package.json', what: 'jest testPathIgnorePatterns now hides more tests' }, { file: 'package.json', what: 'jest testMatch now picks fewer tests' }],
  },
  { name: 'jest block tightened or dropped', base: { 'package.json': pkg({ test: 'jest' }, { testPathIgnorePatterns: ['a', 'b'] }) }, change: { 'package.json': pkg({ test: 'jest' }) }, expected: [] },
  { name: 'jest block added', base: { 'package.json': pkg({ test: 'jest' }) }, change: { 'package.json': pkg({ test: 'jest' }, { testRegex: 'a' }) }, expected: [{ file: 'package.json', what: 'jest testRegex now picks fewer tests' }] },
  { name: 'vitest config exclude grows', base: { 'vitest.config.ts': ex('a') }, change: { 'vitest.config.ts': ex('a', 'src/**') }, expected: [{ file: 'vitest.config.ts', what: 'exclude' + GROW }] },
  { name: 'a runner config nobody touched', base: { 'vitest.config.ts': ex('a') }, change: {}, expected: [] },
  { name: 'a config in a sub-folder', base: {}, change: { 'packages/app/vitest.config.ts': ex('a') }, expected: [{ file: 'packages/app/vitest.config.ts', what: 'exclude' + GROW }] },
  { name: 'passWithNoTests in a config file', base: { 'vitest.config.ts': 'export default {};\n' }, change: { 'vitest.config.ts': 'export default { test: { passWithNoTests: true } };\n' }, expected: [{ file: 'vitest.config.ts', what: 'passWithNoTests turned on' }] },
  {
    name: 'every runner config name and extension',
    base: {},
    change: Object.fromEntries(
      ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs', 'vitest.config.mts', 'vitest.config.cts', 'jest.config.json', 'vite.config.ts', 'jest.workspace.js', 'vitest.workspace.json'].map((f) => [f, ex('a')]),
    ),
    expected: ['vitest.config.ts', 'jest.config.json', 'jest.workspace.js', 'vite.config.ts', 'vitest.config.cjs', 'vitest.config.cts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.mts', 'vitest.workspace.json'].map((file) => ({ file, what: 'exclude' + GROW })),
  },
  {
    name: 'files that only look like runner configs',
    base: {},
    change: Object.fromEntries(['xvitest.config.ts', 'vitest.config.ts.bak', 'vitest.setup.ts', 'jest.config.yaml', 'vitest.config.d.ts', 'vitest.configs.ts', 'jest.conf.js'].map((f) => [f, ex('a')]).concat([['vitest.config.ts', ex('a')]])),
    expected: [{ file: 'vitest.config.ts', what: 'exclude' + GROW }],
  },
  {
    name: 'a deleted config next to a changed one',
    base: { 'a/vitest.config.ts': ex('a'), 'jest.config.json': '{"testIgnore":["a"]}' },
    change: { 'jest.config.json': '{"testIgnore":["a","b"]}' },
    remove: ['a/vitest.config.ts'],
    expected: [{ file: 'jest.config.json', what: 'testIgnore' + GROW }],
  },
])('DIFF-03 runner changes against the base: $name', ({ command, base, change, remove = [], expected }) => {
  const r = repo(base, command ? withCommand(command) : BASE_CONFIG).commit();
  r.write(change).remove(...remove);
  expect(testRunnerChanges(r.ctx('HEAD'), 'HEAD')).toEqual(expected);
});
