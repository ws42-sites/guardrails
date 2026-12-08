import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, type InitNotes } from '../src/init.js';
import { collect } from '../src/runner.js';
import { stripComments } from '../src/strip-comments.js';
import { finishInstalled } from './helpers/installed.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const pkg = (extra: object, space: number | string = 2) => JSON.stringify({ name: 'demo', version: '1.0.0', ...extra }, null, space);
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
const VITEST_TEST = "import { expect, it } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n";
const JEST_TEST = "test('adds', () => { expect(1 + 1).toBe(2); });\n";
const VITEST_PKG = pkg({ devDependencies: { vitest: '^2.0.0' } });
const JEST_PKG = pkg({ devDependencies: { jest: '^29.0.0' } });

async function initAndFinish(dir: string) {
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, owner: '@o', notes });
  return { notes, done: await finishInstalled({ cwd: dir, knip: false, detection: notes.detection, remedies: notes.remedies }) };
}

// A setup file that already calls hasAssertions() is not enough: the config must really load it, and a commented-out key loads nothing.
const COMMENTED: [string, Record<string, string>, string, string, string][] = [
  ['a line comment in a Vitest config', {
    'package.json': VITEST_PKG,
    'src/a.test.ts': VITEST_TEST,
    'vitest.setup.ts': "import { expect } from 'vitest';\nbeforeEach(() => { expect.hasAssertions(); });\n",
    'vitest.config.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({\n  test: {\n    // TODO: setupFiles: ['./vitest.setup.ts'] later\n  },\n});\n",
  }, 'vitest.config.ts', "setupFiles: ['./vitest.setup.ts']", "// TODO: setupFiles: ['./vitest.setup.ts'] later"],
  ['a block comment in a Vitest config', {
    'package.json': VITEST_PKG,
    'src/a.test.ts': VITEST_TEST,
    'vitest.setup.ts': "import { expect } from 'vitest';\nbeforeEach(() => { expect.hasAssertions(); });\n",
    'vitest.config.ts': "export default {\n  test: { /* setupFiles: ['./vitest.setup.ts'] */ globals: true },\n};\n",
  }, 'vitest.config.ts', "setupFiles: ['./vitest.setup.ts']", "/* setupFiles: ['./vitest.setup.ts'] */"],
  ['a line comment in a Jest config', {
    'package.json': JEST_PKG,
    'src/a.test.js': JEST_TEST,
    'jest.setup.js': 'beforeEach(() => { expect.hasAssertions(); });\n',
    'jest.config.js': "// setupFilesAfterEnv: ['<rootDir>/jest.setup.js']\nmodule.exports = { testEnvironment: 'node' };\n",
  }, 'jest.config.js', "setupFilesAfterEnv: ['<rootDir>/jest.setup.js']", "// setupFilesAfterEnv: ['<rootDir>/jest.setup.js']"],
];

it.each(COMMENTED)('INIT-03 a setup key that only exists in %s is not treated as wired', async (_name, files, config, key, comment) => {
  const dir = fresh(files);
  const original = read(dir, config);
  const { notes, done } = await initAndFinish(dir);
  const after = read(dir, config);
  // With init's own files in place but the original test config restored, the checker must not count the comment as wiring.
  writeFileSync(join(dir, config), original);
  const before = await collect({ cwd: dir, base: null, knip: false, only: ['setup'] });
  expect({
    flaggedBefore: before.violations.some((v) => v.rule === 'TEST-9'),
    // The real key now sits in code, and the comment is untouched.
    wiredInCode: stripComments(after).includes(key.split(':')[0]),
    commentKept: after.includes(comment),
    remedies: notes.remedies,
    ok: done.ok,
  }).toEqual({ flaggedBefore: true, wiredInCode: true, commentKept: true, remedies: [], ok: true });
}, 60_000);

const CONST_CONFIG = "const config = { testEnvironment: 'node' };\nmodule.exports = config;\n";
const TS_CONFIG = "import type { Config } from 'jest';\nconst config: Config = {\n  testEnvironment: 'node',\n};\nexport default config;\n";
const VITE_APP = "import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\nexport default defineConfig({\n  plugins: [react()],\n});\n";
const NESTED_CFG = "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { globals: true } });\n";
const SHAPES: [string, Record<string, string>, string[], string[]][] = [
  ['jest.config.js with a named const', { 'package.json': JEST_PKG, 'jest.config.js': CONST_CONFIG, 'src/a.test.js': JEST_TEST }, ['jest.config.js'],
    ["const config = { setupFilesAfterEnv: ['<rootDir>/jest.setup.js'], testEnvironment"]],
  ['jest.config.ts with a typed const', { 'package.json': JEST_PKG, 'jest.config.ts': TS_CONFIG, 'src/a.test.js': JEST_TEST }, ['jest.config.ts'],
    ["const config: Config = { setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],"]],
  ['a Vite app with no test key', { 'package.json': VITEST_PKG, 'vite.config.ts': VITE_APP, 'src/a.test.ts': VITEST_TEST }, ['vite.config.ts'],
    ["from 'vitest/config'", "test: { setupFiles: ['./vitest.setup.ts'] },", 'plugins: [react()]']],
  // Per-package configs own their packages' tests, so each gets the setup and no root config is added.
  ['a monorepo with per-package Vitest configs', {
    'package.json': pkg({ private: true, workspaces: ['packages/*'], devDependencies: { vitest: '^2.0.0' } }),
    // TEST-9 only counts a package's own config, so each package is a real one with its own package.json.
    'packages/a/package.json': pkg({ name: 'a' }),
    'packages/b/package.json': pkg({ name: 'b' }),
    'packages/a/src/a.test.ts': VITEST_TEST,
    'packages/a/vitest.config.ts': NESTED_CFG,
    'packages/b/src/b.test.ts': VITEST_TEST,
    'packages/b/vitest.config.ts': NESTED_CFG,
  }, ['packages/a/vitest.config.ts', 'packages/b/vitest.config.ts'], ["setupFiles: ['../../vitest.setup.ts']"]],
];

it.each(SHAPES)('INIT-02 init ends green with no hand edits on %s', async (_name, files, configs, contains) => {
  const dir = fresh(files);
  const { notes, done } = await initAndFinish(dir);
  expect({
    ok: done.ok,
    remedies: notes.remedies,
    contains: configs.flatMap((cfg) => contains.map((c) => read(dir, cfg).includes(c))),
    // A separate vitest.config.ts would shadow vite.config.ts and drop its plugins.
    shadowConfig: existsSync(join(dir, 'vitest.config.ts')),
  }).toEqual({ ok: true, remedies: [], contains: configs.flatMap(() => contains.map(() => true)), shadowConfig: false });
}, 60_000);

// Re-serialising package.json would turn CRLF into LF and reflow arrays; the edit must touch only the new text.
const CRLF = (obj: object) => pkg(obj).replace(/\n/g, '\r\n') + '\r\n';
it.each([
  ['adds a jest key', { files: [] as string[] }, '  "jest": { "setupFilesAfterEnv": ["<rootDir>/jest.setup.js"] },'],
  ['splices into an existing array', { jest: { setupFilesAfterEnv: ['<rootDir>/other.js'] } }, '"<rootDir>/other.js", "<rootDir>/jest.setup.js"'],
])('INIT-03 package.json edits keep CRLF and untouched text: %s', (_name, extra, inserted) => {
  const body = CRLF({ devDependencies: { jest: '^29.0.0' }, ...extra }).replace('"files": []', '"files": ["a", "b"]');
  const dir = fresh({ 'package.json': body, 'src/a.test.js': JEST_TEST, 'other.js': '' });
  init({ cwd: dir, owner: '@o' });
  const after = read(dir, 'package.json');
  const parsed = JSON.parse(after) as { jest: { setupFilesAfterEnv: string[] } };
  expect({
    bareLf: /(^|[^\r])\n/.test(after),
    inserted: after.includes(inserted),
    entries: parsed.jest.setupFilesAfterEnv.at(-1),
    inlineArrayKept: !body.includes('"files": ["a", "b"]') || after.includes('"files": ["a", "b"]'),
  }).toEqual({ bareLf: false, inserted: true, entries: '<rootDir>/jest.setup.js', inlineArrayKept: true });
});

it('REPORT-01 a Python-only repo is not told a checker crashed, and init leaves the unused-file entries empty', async () => {
  const dir = fresh({ 'pyproject.toml': '[project]\nname = "demo"\n', 'src/app.py': 'def add(a, b):\n    return a + b\n' });
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, owner: '@o', notes });
  const done = await finishInstalled({ cwd: dir, knip: true, detection: notes.detection });
  const cfg = JSON.parse(read(dir, 'guardrails.config.json')) as { architecture: { entries: string[] } };
  expect({ entries: cfg.architecture.entries, crashed: done.lines.some((l) => /knip|crashed/i.test(l)), ok: done.ok }).toEqual({ entries: [], crashed: false, ok: true });
}, 60_000);
