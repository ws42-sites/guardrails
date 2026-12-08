import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, type InitNotes } from '../src/init.js';
import { finishInstalled } from './helpers/installed.js';
import { fresh } from './helpers/fresh-repo.js';

beforeEach(() => {
  // An agent must never write the baseline, so init skips it when this is set; these tests need the real flow.
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const pkg = (extra: object) => JSON.stringify({ name: 'demo', version: '1.0.0', ...extra }, null, 2);
const TS_TEST = "import { expect, it } from 'vitest';\nimport { a } from './a';\nit('adds', () => { expect(a(1)).toBe(2); });\n";
const TS_SRC = 'export const a = (n: number): number => n + 1;\n';

interface Fixture { files: Record<string, string>; setup: string[]; unread: string[] }
const FIXTURES: [string, Fixture][] = [
  ['TS with Vitest and an existing config', {
    files: {
      'package.json': pkg({ devDependencies: { vitest: '^2.0.0' } }),
      'vitest.config.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: {} });\n",
      'src/a.ts': TS_SRC,
      'src/a.test.ts': TS_TEST,
    },
    setup: ['vitest.setup.ts'],
    unread: [],
  }],
  ['TS with Jest configured in package.json', {
    files: {
      'package.json': pkg({ devDependencies: { jest: '^29.0.0' }, jest: { testEnvironment: 'node' } }),
      'src/a.ts': 'exports.a = (n) => n + 1;\n',
      'src/a.test.ts': "const { a } = require('./a');\ntest('adds', () => { expect(a(1)).toBe(2); });\n",
    },
    setup: ['jest.setup.js'],
    unread: [],
  }],
  ['pnpm monorepo', {
    files: {
      'package.json': pkg({ private: true, devDependencies: { vitest: '^2.0.0' } }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/a/src/a.ts': TS_SRC,
      'packages/a/src/a.test.ts': TS_TEST,
      'packages/b/src/b.ts': TS_SRC,
    },
    setup: ['vitest.setup.ts', 'vitest.config.ts'],
    unread: [],
  }],
  ['Python with pytest', {
    files: { 'pyproject.toml': '[project]\nname = "demo"\n', 'src/app.py': 'def add(a, b):\n    return a + b\n', 'tests/test_app.py': 'from src.app import add\n\n\ndef test_add():\n    assert add(1, 2) == 3\n' },
    setup: [],
    unread: ['Python'],
  }],
  ['Go module', {
    files: { 'go.mod': 'module example.com/demo\n\ngo 1.22\n', 'main.go': 'package main\n\nfunc Add(a, b int) int { return a + b }\n', 'main_test.go': 'package main\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal("bad")\n\t}\n}\n' },
    setup: [],
    unread: ['Go'],
  }],
  ['Rust crate with unit tests', {
    files: { 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n', 'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn adds() {\n        assert_eq!(add(1, 2), 3);\n    }\n}\n' },
    setup: [],
    unread: ['Rust'],
  }],
  ['mixed TS and Python', {
    files: {
      'package.json': pkg({ devDependencies: { vitest: '^2.0.0' } }),
      'src/a.ts': TS_SRC,
      'src/a.test.ts': TS_TEST,
      'scripts/tool.py': 'print("hi")\n',
    },
    setup: ['vitest.setup.ts', 'vitest.config.ts'],
    unread: ['Python'],
  }],
];

it.each(FIXTURES)('INIT-02 one init command ends green on %s', async (_name, fx) => {
  const dir = fresh(fx.files);
  const notes: InitNotes = { remedies: [] };
  init({ cwd: dir, owner: '@o', notes });
  const done = await finishInstalled({ cwd: dir, knip: false, detection: notes.detection, remedies: notes.remedies });
  const rules = done.report.findings.filter((f) => !f.known && f.mode === 'block').map((f) => `${f.rule} ${f.file} ${f.message}`);
  const check1 = done.report.findings.filter((f) => f.rule === 'CHECK-1').map((f) => f.mode);
  expect({
    ok: done.report.ok,
    blocking: rules,
    test9: done.report.findings.some((f) => f.rule === 'TEST-9'),
    setupFiles: fx.setup.map((f) => existsSync(join(dir, f))),
    check1: fx.unread.length ? check1.every((m) => m === 'warn') && check1.length === fx.unread.length : check1,
    acknowledged: (JSON.parse(readFileSync(join(dir, 'guardrails.config.json'), 'utf8')).coverage?.acknowledged ?? []).sort(),
    ready: done.lines.at(-1),
  }).toEqual({
    ok: true,
    blocking: [],
    test9: false,
    setupFiles: fx.setup.map(() => true),
    check1: fx.unread.length ? true : [],
    acknowledged: fx.unread,
    ready: 'Ready: commit these files.',
  });
}, 60_000);
