import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { detect, type Detection } from '../src/detect.js';
import { repo } from './helpers/repo.js';

// The repo() helper scaffolds a finished project; detection must be judged on a bare one.
const SCAFFOLD = ['guardrails.config.json', 'AGENTS.md', '.github/CODEOWNERS', 'vitest.config.ts', 'vitest.setup.ts'];
const bare = (files: Record<string, string>) => {
  const r = repo();
  r.remove(...SCAFFOLD).write(files).commit('base');
  return r;
};
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });

const pkg = (extra: object) => JSON.stringify({ name: 'x', version: '1.0.0', ...extra });
const NODE_GLOBS = ['**/*.test.{ts,tsx,js,jsx,mts,cts,mjs,cjs}', '**/*.spec.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'];

const stackCases: [string, Record<string, string>, Partial<Detection>][] = [
  [
    'node with vitest',
    { 'package.json': pkg({ devDependencies: { vitest: '^2.0.0' } }), 'vitest.config.ts': 'export default {};\n', 'src/a.ts': 'export const a = 1;\n' },
    { stacks: ['node'], jsRunner: 'vitest', jsRunnerConfig: 'vitest.config.ts', testCommand: 'npx vitest run', testGlobs: NODE_GLOBS, sourceRoots: ['src'], evidence: { jsRunner: 'package.json devDependencies.vitest' } },
  ],
  [
    'node with jest configured in package.json',
    { 'package.json': pkg({ jest: { testEnvironment: 'node' } }), 'lib/a.js': 'module.exports = 1;\n' },
    { stacks: ['node'], jsRunner: 'jest', jsRunnerConfig: 'package.json', testCommand: null, sourceRoots: ['lib'] },
  ],
  [
    'both vitest and jest, resolved by the test script and flagged',
    { 'package.json': pkg({ scripts: { test: 'jest' }, devDependencies: { vitest: '1', jest: '29' } }) },
    { jsRunner: 'jest', testCommand: null, sourceRoots: ['src'], evidence: { jsRunner: expect.stringContaining('ambiguous') as string } },
  ],
  [
    'unreadable package.json is treated as absent',
    { 'package.json': '{ not json', 'src/a.ts': 'export {};\n' },
    { stacks: ['node'], jsRunner: null, jsRunnerConfig: null, testCommand: null },
  ],
  [
    'pnpm monorepo prefers each package src',
    {
      'package.json': pkg({}),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - \"apps/web\" # site\nother: true\n",
      'packages/a/src/x.ts': 'export {};\n',
      'packages/b/x.ts': 'export {};\n',
      'apps/web/src/y.ts': 'export {};\n',
      'tools/z.ts': 'export {};\n',
    },
    { sourceRoots: ['packages/a/src', 'packages/b', 'apps/web/src'], evidence: { sourceRoots: 'pnpm-workspace.yaml packages' } },
  ],
  ['npm workspaces in object form', { 'package.json': pkg({ workspaces: { packages: ['libs/*'] } }), 'libs/a/src/i.ts': 'export {};\n', 'libs/b/src/i.ts': 'export {};\n' }, { sourceRoots: ['libs/a/src', 'libs/b/src'] }],
  [
    'python from pyproject, which Guardrails code rules cannot read',
    { 'pyproject.toml': '[project]\nname = "x"\n', 'app/main.py': 'print(1)\n' },
    { stacks: ['python'], jsRunner: null, testGlobs: ['**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/*.spec.tsx'], sourceRoots: ['app'], unreadLanguages: ['Python'] },
  ],
  [
    'go with a go.work use block',
    { 'go.mod': 'module x\n', 'go.work': 'go 1.22\nuse (\n\t./svc // api\n\t./lib\n)\n', 'svc/main.go': 'package main\n', 'lib/l.go': 'package lib\n' },
    { stacks: ['go'], sourceRoots: ['svc', 'lib'], unreadLanguages: ['Go'] },
  ],
  [
    'rust workspace members across several lines',
    {
      'Cargo.toml': '[workspace]\nmembers = [\n  "crates/a", # core\n  "crates/b",\n]\n\n[profile.release]\nlto = true\n',
      'crates/a/src/lib.rs': '',
      'crates/b/src/lib.rs': '',
    },
    { stacks: ['rust'], sourceRoots: ['crates/a/src', 'crates/b/src'], unreadLanguages: ['Rust'] },
  ],
  [
    'mixed node and python keep the fixed stack order',
    { 'scripts/tool.py': 'print(1)\n', 'package.json': pkg({}), 'Cargo.toml': '[package]\nname = "x"\n' },
    { stacks: ['node', 'python', 'rust'], unreadLanguages: ['Python', 'Rust'] },
  ],
];

describe('INIT-02 detect reads the stack, runner and source folders without running repo code', () => {
  it.each(stackCases)('%s', (_name, files, expected) => {
    const r = bare(files);
    expect(detect(r.dir)).toMatchObject(expected);
    // The caller can pass its own file list, which must give the same answer.
    expect(detect(r.dir, Object.keys(files))).toMatchObject(expected);
  });

  const gitCases: [string, Record<string, string>, (dir: string) => void, { owner: string | null; ownerSuggestion?: string | null; baseBranch: string }][] = [
    ['owner from the star line of CODEOWNERS, base main', { '.github/CODEOWNERS': '# owners\n/src/ @dev\n* @team @other\n' }, () => {}, { owner: '@team', baseBranch: 'main' }],
    ['a github ssh remote is only a suggestion, never the owner', {}, (d) => gitIn(d, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'), { owner: null, ownerSuggestion: '@acme', baseBranch: 'main' }],
    ['placeholder owner is ignored and a gitlab https remote is only suggested', { CODEOWNERS: '* @OWNER\n' }, (d) => gitIn(d, 'remote', 'add', 'origin', 'https://gitlab.com/grp/proj.git'), { owner: null, ownerSuggestion: '@grp', baseBranch: 'main' }],
    ['no owner anywhere', {}, () => {}, { owner: null, baseBranch: 'main' }],
    [
      'base branch from the remote HEAD',
      {},
      (d) => {
        gitIn(d, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
        gitIn(d, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
      },
      { owner: null, baseBranch: 'develop' },
    ],
    ['base branch falls back to the current branch', {}, (d) => gitIn(d, 'branch', '-m', 'trunk'), { owner: null, baseBranch: 'trunk' }],
  ];

  it.each(gitCases)('%s', (_name, files, setup, expected) => {
    const r = bare({ 'package.json': pkg({}), ...files });
    setup(r.dir);
    expect(detect(r.dir)).toMatchObject(expected);
  });
});
