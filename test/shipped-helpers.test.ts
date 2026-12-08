import { describe, expect, it } from 'vitest';
import { shippedHelpers } from '../src/checks/shipped.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const H = 'export const x = 1;\n';
const OK = { 'src/test/ok.ts': H };
const OKHIT = { 'src/test/ok.ts': ['src/app.ts'] };
const APP = 'src/app.ts';

interface Row { label: string; files: Record<string, string>; expected: Record<string, string[]>; list?: string[]; cfg?: object }
const row = (label: string, files: Record<string, string>, expected: Record<string, string[]>, o: { list?: string[]; cfg?: object } = {}): Row => ({ label, files, expected, ...o });
const app = (body: string, more: Record<string, string> = {}) => ({ [APP]: `${body}\n`, ...more });

const rows: Row[] = [
  row('from imports with any spacing or quote style', app("import a from './test/a';\nimport b from\"./test/b\";\nimport c from  `./test/c`;\nimport {\n d } from\n './test/d';", { 'src/test/a.ts': H, 'src/test/b.ts': H, 'src/test/c.ts': H, 'src/test/d.ts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.ts': [APP], 'src/test/c.ts': [APP], 'src/test/d.ts': [APP] }),
  row('bare import and import() calls', app("import './test/a';\nconst b = await import('./test/b');\nconst c = import( \"./test/c\" );\nimport  './test/d';", { 'src/test/a.ts': H, 'src/test/b.ts': H, 'src/test/c.ts': H, 'src/test/d.ts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.ts': [APP], 'src/test/c.ts': [APP], 'src/test/d.ts': [APP] }),
  row('require calls, spaced or wrapped', app("require('./test/a');\nrequire ( \"./test/b\" );\nrequire(\n'./test/c');", { 'src/test/a.ts': H, 'src/test/b.ts': H, 'src/test/c.ts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.ts': [APP], 'src/test/c.ts': [APP] }),
  row('lookalike words, mismatched quotes and bare specifiers are not imports',
    app("reimport './test/a';\nimporter './test/b2';\nmyrequire('./test/b');\nxfrom './test/c';\nimport d from './test/d\";\nimport e from '.test/e';\nimport f from 'test/f';\nimport g from './test/ok';", { ...OK, 'src/test/b2.ts': H, 'src/test/a.ts': H, 'src/test/b.ts': H, 'src/test/c.ts': H, 'src/test/d.ts': H, 'src/test/e.ts': H, 'src/test/f.ts': H, 'test/f.ts': H }), OKHIT),
  row('../ and normalised ./../ paths resolve from the importing folder',
    { 'src/lib/app.ts': "import '../test/h';\nimport './../test/g';\n", 'src/test/h.ts': H, 'src/test/g.ts': H }, { 'src/test/h.ts': ['src/lib/app.ts'], 'src/test/g.ts': ['src/lib/app.ts'] }),
  row('imports that climb out of the repo root are ignored', app("import '../../test/h';\nimport '../../src/test/h';\nimport './test/ok';", OK), OKHIT, { list: [APP, 'src/test/ok.ts', '../test/h.ts', '../src/test/h.ts'] }),
  row('bare . and .. resolve to the folder index', { 'src/deep/app.ts': "import '.';\nimport '..';\n", 'src/deep/index.ts': H, 'src/index.ts': H },
    { 'src/deep/index.ts': ['src/deep/app.ts'], 'src/index.ts': ['src/deep/app.ts'] }, { cfg: { fixtures: { globs: ['src/index.ts', 'src/deep/index.ts'] } } }),
  row('.js .jsx .mjs .cjs specifiers find their TypeScript source', app("import './test/a.js';\nimport './test/b.js';\nimport './test/c.jsx';\nimport './test/d.mjs';\nimport './test/e.cjs';", { 'src/test/a.ts': H, 'src/test/b.tsx': H, 'src/test/c.tsx': H, 'src/test/d.mts': H, 'src/test/e.cts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.tsx': [APP], 'src/test/c.tsx': [APP], 'src/test/d.mts': [APP], 'src/test/e.cts': [APP] }),
  row('an exact file beats a swapped one, and a swap beats an appended extension', app("import './test/a.js';\nimport './test/b.js';", { 'src/test/a.js': H, 'src/test/a.ts': H, 'src/test/b.ts': H, 'src/test/b.js.ts': H }),
    { 'src/test/a.js': [APP], 'src/test/b.ts': [APP] }),
  row('extensionless imports find every source extension',
    app("import './test/a';\nimport './test/b';\nimport './test/c';\nimport './test/d';\nimport './test/e';\nimport './test/f';\nimport './test/g';\nimport './test/h';",
      { 'src/test/a.ts': H, 'src/test/b.tsx': H, 'src/test/c.js': H, 'src/test/d.jsx': H, 'src/test/e.mjs': H, 'src/test/f.cjs': H, 'src/test/g.mts': H, 'src/test/h.cts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.tsx': [APP], 'src/test/c.js': [APP], 'src/test/d.jsx': [APP], 'src/test/e.mjs': [APP], 'src/test/f.cjs': [APP], 'src/test/g.mts': [APP], 'src/test/h.cts': [APP] }),
  row('with several extensions present the earlier one wins',
    app("import './test/p';\nimport './test/q';\nimport './test/r';\nimport './test/s';\nimport './test/t';\nimport './test/u';\nimport './test/v';",
      { 'src/test/p.ts': H, 'src/test/p.js': H, 'src/test/q.tsx': H, 'src/test/q.js': H, 'src/test/r.js': H, 'src/test/r.jsx': H, 'src/test/s.jsx': H, 'src/test/s.mjs': H, 'src/test/t.mjs': H, 'src/test/t.cjs': H, 'src/test/u.cjs': H, 'src/test/u.mts': H, 'src/test/v.mts': H, 'src/test/v.cts': H }),
    { 'src/test/p.ts': [APP], 'src/test/q.tsx': [APP], 'src/test/r.js': [APP], 'src/test/s.jsx': [APP], 'src/test/t.mjs': [APP], 'src/test/u.cjs': [APP], 'src/test/v.mts': [APP] }),
  row('folder imports find index files of every extension',
    app("import './test/d1';\nimport './test/d2';\nimport './test/d3';\nimport './test/d4';\nimport './test/d5';\nimport './test/d6';\nimport './test/d7';\nimport './test/d8';\nimport './test/d9/';",
      { 'src/test/d1/index.ts': H, 'src/test/d2/index.tsx': H, 'src/test/d3/index.js': H, 'src/test/d4/index.jsx': H, 'src/test/d5/index.mjs': H, 'src/test/d6/index.cjs': H, 'src/test/d7/index.mts': H, 'src/test/d8/index.cts': H, 'src/test/d9/index.ts': H }),
    { 'src/test/d1/index.ts': [APP], 'src/test/d2/index.tsx': [APP], 'src/test/d3/index.js': [APP], 'src/test/d4/index.jsx': [APP], 'src/test/d5/index.mjs': [APP], 'src/test/d6/index.cjs': [APP], 'src/test/d7/index.mts': [APP], 'src/test/d8/index.cts': [APP], 'src/test/d9/index.ts': [APP] }),
  row('a file beats a same-named folder index, and index.ts beats index.js', app("import './test/f';\nimport './test/g';", { 'src/test/f.ts': H, 'src/test/f/index.ts': H, 'src/test/g/index.js': H, 'src/test/g/index.ts': H }),
    { 'src/test/f.ts': [APP], 'src/test/g/index.ts': [APP] }),
  row('non-source files are skipped and the next candidate is used', app("import './test/data.json';\nimport './test/m';", { 'src/test/data.json': '{}', 'src/test/m': 'plain', 'src/test/m.ts': H }),
    { 'src/test/m.ts': [APP] }),
  row('only helper and fixture files count, not product or test files', app("import './util';\nimport './test/a.test';\nimport './fixtures/f';\nimport './test/real';", { 'src/util.ts': H, 'src/test/a.test.ts': H, 'src/fixtures/f.ts': H, 'src/test/real.ts': H }),
    { 'src/fixtures/f.ts': [APP], 'src/test/real.ts': [APP] }),
  row('dev-only fixtures, and what only they import, do not ship',
    app("import './fixtures/dev-seed';\nimport './fixtures/live';", { 'src/fixtures/dev-seed.ts': "import '../test/inner';\n", 'src/fixtures/live.ts': "import '../test/inner2';\n", 'src/test/inner.ts': H, 'src/test/inner2.ts': H }),
    { 'src/fixtures/live.ts': [APP], 'src/test/inner2.ts': [APP] }, { cfg: { fixtures: { devOnly: ['**/dev-*.ts'] } } }),
  row('helpers reached through helpers credit the original product file', app("import './test/a';", { 'src/test/a.ts': "import './b.js';\n", 'src/test/b.ts': "import '../fixtures/c';\n", 'src/fixtures/c.ts': H }),
    { 'src/test/a.ts': [APP], 'src/test/b.ts': [APP], 'src/fixtures/c.ts': [APP] }),
  row('every product file sharing a helper is credited, in list order', { 'src/b.ts': "import './test/h';\n", 'src/a.ts': "import './test/h';\n", 'src/test/h.ts': H }, { 'src/test/h.ts': ['src/b.ts', 'src/a.ts'] }),
  row('unreadable files are skipped without stopping the walk', app("import './test/ghost';\nimport './test/ok';", OK), { 'src/test/ghost.ts': [APP], 'src/test/ok.ts': [APP] }, { list: ['src/gone.ts', APP, 'src/test/ghost.ts', 'src/test/ok.ts'] }),
  row('helpers, test files, e2e, non-source and out-of-root files never start a walk',
    { 'src/a.test.ts': "import './test/solo';\n", 'src/test/x.ts': "import './solo2';\n", 'src/test/solo.ts': H, 'src/test/solo2.ts': H, 'src/notes.md': "import './test/solo';\n", 'lib/app.ts': "import '../src/test/solo';\n", ...app("import './test/ok';", OK) }, OKHIT),
  row('imports of files missing from the list, and unlisted importers, are ignored', app("import './test/ok';\nimport './test/out';", { ...OK, 'src/test/out.ts': H, 'src/other.ts': "import './test/solo';\n", 'src/test/solo.ts': H }), OKHIT,
    { list: [APP, 'src/test/ok.ts', 'src/test/solo.ts'] }),
];

describe('SCOPE-01 helpers that product code imports ship as product', () => {
  it.each(rows)('SCOPE-01 $label', ({ files, expected, list, cfg }) => {
    const r = repo(files, { ...BASE_CONFIG, ...cfg });
    const out = shippedHelpers(r.ctx().config, list ?? Object.keys(files), r.dir);
    expect(Object.fromEntries(out)).toEqual(expected);
  });
});
