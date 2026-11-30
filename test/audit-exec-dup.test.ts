import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkDuplication } from '../src/checks/dup.js';
import { batchArgs, quoteArg, unsafeArg } from '../src/checks/exec.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

describe('DUP-02 duplication check keeps file names off the shell command line', () => {
  it('DUP-02 still reports a metric (no crash) when a repo has a thousand product files with long, hostile names', () => {
    const files: Record<string, string> = {};
    const dir = 'd'.repeat(90);
    for (let i = 0; i < 1100; i++) files[`src/${dir}/f${i}.ts`] = `export const v${i} = ${i};\n`;
    files[`src/${dir}/h$(echo x)\`y\`.ts`] = 'export const hostile = 1;\n';
    const r = repo(files, BASE_CONFIG).commit();
    execFileSync('git', ['checkout', '-q', '-b', 'feat'], { cwd: r.dir });
    r.write({ [`src/${dir}/changed.ts`]: 'export const changed = 1;\n' }).commit('change');
    const out = checkDuplication(r.ctx('main'), Object.keys({ ...files, [`src/${dir}/changed.ts`]: '' }));
    expect(out.metrics?.map((m) => m.name)).toEqual(['duplication.newCode']);
  }, 120_000);

  it('DUP-02 quotes a shell-significant name as one inert word and refuses names it cannot quote', () => {
    expect(quoteArg("a$(x)'b`c`.ts", 'linux')).toBe(`'a$(x)'\\''b\`c\`.ts'`);
    expect(unsafeArg('a%PATH%.ts', 'win32')).toBe(true);
    expect(unsafeArg('a%PATH%.ts', 'linux')).toBe(false);
    expect(batchArgs(['aa', 'bb', 'cc'], 10, 'linux')).toEqual([['aa', 'bb'], ['cc']]);
  });
});
