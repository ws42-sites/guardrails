import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, type InitNotes } from '../src/init.js';
import { finishInstalled } from './helpers/installed.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const pkg = (extra: object) => JSON.stringify({ name: 'demo', version: '1.0.0', ...extra }, null, 2);
const TEST = "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n";
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
const vitestRepo = (config?: string) => ({
  'package.json': pkg({ devDependencies: { vitest: '^2.0.0' } }),
  'src/a.ts': 'export const a = 1;\n',
  'src/a.test.ts': TEST,
  ...(config === undefined ? {} : { 'vitest.config.ts': config }),
});
const SETUP_ENTRY = './vitest.setup.ts';

it('REPORT-01 the first-run summary says what is protected, what is not and that it is ready', async () => {
  const dir = fresh({ ...vitestRepo(), 'tools/build.py': 'print("hi")\n' });
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, owner: '@o', notes });
  const done = await finishInstalled({ cwd: dir, knip: false, detection: notes.detection });
  expect(done.lines).toEqual([
    'What is protected',
    '- 1 test found.',
    '- 0 specs defined (0 with tests).',
    '- Checks that ran: docs, architecture, tests.',
    '',
    'What is NOT protected',
    expect.stringMatching(/^- 1 Python file is not protected/),
    '',
    'Ready: commit these files.',
  ]);
});

it('INIT-02 a dry run reports what it would write and changes nothing on disk', () => {
  const dir = fresh(vitestRepo("export default { test: { globals: true } };\n"));
  const before = read(dir, 'vitest.config.ts');
  const notes: InitNotes = { remedies: [] };
  const res = init({ cwd: dir, owner: '@o', dryRun: true, notes });
  expect({
    wouldWrite: ['guardrails.config.json', 'vitest.setup.ts', 'vitest.config.ts', '.gitignore'].map((f) => res.written.includes(f)),
    wouldEdit: res.merged?.includes('vitest.config.ts'),
    onDisk: ['guardrails.config.json', 'vitest.setup.ts', 'AGENTS.md', '.gitignore'].map((f) => existsSync(join(dir, f))),
    configUntouched: read(dir, 'vitest.config.ts') === before,
    detected: notes.detection?.jsRunner,
  }).toEqual({ wouldWrite: [true, true, true, true], wouldEdit: true, onDisk: [false, false, false, false], configUntouched: true, detected: 'vitest' });
});

it('INIT-03 a repo with no owner and no remote keeps @OWNER and the summary says exactly how to fix it', async () => {
  const dir = fresh(vitestRepo());
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, notes });
  const done = await finishInstalled({ cwd: dir, knip: false, detection: notes.detection });
  expect({ owners: read(dir, '.github/CODEOWNERS').includes('@OWNER'), ok: done.ok, last: done.lines.at(-1) }).toEqual({
    owners: true,
    ok: false,
    last: 'To finish: Put your GitHub handle in .github/CODEOWNERS (or run guardrails init --owner @you).',
  });
});

// Each row: the repo, the one config file expected to change (or null), text it must then contain, and the manual step it must report.
const WIRING: [string, Record<string, string>, string | null, string[], string[]][] = [
  ['appends to the only setupFiles array', vitestRepo("export default { test: { setupFiles: ['./other.ts'] } };\n"), 'vitest.config.ts', ["['./other.ts', './vitest.setup.ts']"], []],
  ['leaves a config with two test blocks alone', vitestRepo('export default { test: {}, projects: [{ test: {} }] };\n'), null, [], [`Add '${SETUP_ENTRY}' to test.setupFiles in vitest.config.ts (init wrote vitest.setup.ts).`]],
  ['edits the only module.exports object of a Jest config', {
    'package.json': pkg({ devDependencies: { jest: '^29.0.0' } }),
    'jest.config.js': "module.exports = { testEnvironment: 'node' };\n",
    'src/a.test.js': "test('x', () => { expect(1).toBe(1); });\n",
  }, 'jest.config.js', ["setupFilesAfterEnv: ['<rootDir>/jest.setup.js']"], []],
  ['reports a Jest config it cannot place an entry in', {
    'package.json': pkg({ devDependencies: { jest: '^29.0.0' } }),
    'jest.config.js': 'module.exports = makeConfig();\n',
    'src/a.test.js': "test('x', () => { expect(1).toBe(1); });\n",
  }, null, [], ["Add '<rootDir>/jest.setup.js' to setupFilesAfterEnv in jest.config.js (init wrote jest.setup.js)."]],
  ['adds Jest setup to package.json when there is no Jest config', {
    'package.json': pkg({ devDependencies: { jest: '^29.0.0' } }),
    'src/a.test.js': "test('x', () => { expect(1).toBe(1); });\n",
  }, 'package.json', ['"jest": { "setupFilesAfterEnv": ["<rootDir>/jest.setup.js"] }'], []],
  ['changes no test config for Mocha', { 'package.json': pkg({ devDependencies: { mocha: '^10.0.0' } }), 'src/a.test.js': "it('x', () => {});\n" }, null, [], []],
  ['changes no test config and says so when tests have no runner', { 'package.json': pkg({}), 'src/a.test.js': "it('x', () => {});\n" }, null, [], [expect.stringMatching(/^No test runner found/) as unknown as string]],
];

it.each(WIRING)('INIT-03 assertion setup %s', (_name, files, edited, contains, remedies) => {
  const dir = fresh(files);
  const notes: InitNotes = { remedies: [] };
  const res = init({ cwd: dir, owner: '@o', notes });
  const configs = ['vitest.config.ts', 'jest.config.js', 'package.json'].filter((f) => res.merged?.includes(f) && (f !== 'package.json' || edited === 'package.json')); // the devDependency line also touches package.json
  expect({ configs, remedies: notes.remedies, changed: contains.map((text) => (edited ? read(dir, edited).includes(text) : false)) }).toEqual({
    configs: edited ? [edited] : [],
    remedies,
    changed: contains.map(() => true),
  });
});
