import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkFailsOnBase, parseResults } from '../src/checks/failbase.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'guardrails-fbx-'));
  dirs.push(d);
  return d;
};

describe('FAILBASE-02 result paths match the working directory on any slash style', () => {
  it('FAILBASE-02 strips a forward-slash cwd from backslash names and a backslash cwd from forward-slash names', () => {
    const d = scratch();
    const write = (name: string): string => {
      const f = join(d, `r-${dirs.length}-${Math.abs(name.length)}.json`);
      writeFileSync(f, JSON.stringify({ testResults: [{ name, assertionResults: [{ title: 't', status: 'passed' }] }] }));
      return f;
    };
    expect([...parseResults(write('C:/w/repo/test/a.test.ts'), 'C:\\w\\repo').keys()]).toEqual(['test/a.test.ts']);
    expect([...parseResults(write('C:\\w\\repo\\test\\a.test.ts'), 'C:/w/repo').keys()]).toEqual(['test/a.test.ts']);
  });
});

describe('FAILBASE-01 the test command receives file names as inert words and an empty base run is an error', () => {
  const setup = (mode: 'normal' | 'baseEmpty', names: string[]) => {
    const d = scratch();
    const log = join(d, 'log.jsonl');
    const script = join(d, 'fake-runner.mjs');
    writeFileSync(script, [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "const out = args.find((a) => a.startsWith('--outputFile=')).slice(13);",
      "const files = args.filter((a) => !a.startsWith('--'));",
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(files) + '\\n');`,
      "const isBase = process.cwd().includes('guardrails-base-');",
      `if (!(isBase && ${JSON.stringify(mode)} === 'baseEmpty')) writeFileSync(out, JSON.stringify({ testResults: files.map((f) => ({ name: process.cwd() + '/' + f, assertionResults: [{ title: 'CORE-01 x', status: isBase ? 'failed' : 'passed' }] })) }));`,
    ].join('\n'));
    const config = { ...BASE_CONFIG, tests: { command: `node ${JSON.stringify(script)}` } };
    const r = repo({ '.gitignore': 'node_modules\n', 'src/core/a.ts': 'export const a = 1;\n' }, config).commit();
    for (const n of names) {
      mkdirSync(join(r.dir, n, '..'), { recursive: true });
      r.write({ [n]: "import { it } from 'vitest';\nit('CORE-01 x', () => {});\n" });
    }
    return { r, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) };
  };

  it('FAILBASE-01 passes a name with quotes and shell syntax through unchanged', () => {
    const name = "src/core/q$(echo x)'y.test.ts";
    const { r, calls } = setup('normal', [name]);
    const out = checkFailsOnBase(r.ctx('main'));
    expect(calls().flat()).toEqual([name, name]);
    expect(out.metrics?.[0].value).toBe('1/1');
  });

  it('FAILBASE-01 reports an error, not a pass, when the base run returns no results at all', () => {
    const { r } = setup('baseEmpty', ['src/core/a.test.ts']);
    const out = checkFailsOnBase(r.ctx('main'));
    expect(out.metrics?.[0].value).toBe('error');
    expect(out.violations).toEqual([]);
  });
});
