import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLint } from '../src/checks/lint.js';
import { diffAgainst, filesAt, listFiles, mergeBase, showAt } from '../src/util.js';
import { repo } from './helpers/repo.js';

// Fixture text: a skipped test the listing must still hand to the checks.
const skipped = "it.skip('CORE-01 a', () => { expect(1).toBe(1) });\n";
const AUML = 'tests/\u00e4.test.ts';

describe('BAN-01 non-ASCII file names are still listed, linted and diffed', () => {
  it('lists, lints, diffs and reads back a non-ASCII test file name', async () => {
    const r = repo({ 'tests/a.test.ts': skipped }).commit();
    r.write({ [AUML]: skipped });
    expect(listFiles(r.dir)).toContain(AUML);
    const files = (await checkLint(r.ctx())).violations.map((v) => v.file);
    expect(files).toContain(AUML);
    expect(Object.keys(diffAgainst(r.dir, 'main'))).toContain(AUML);
    r.commit();
    expect(filesAt(r.dir, 'HEAD')).toContain(AUML);
  });
});

describe('DIFF-02 a .gitattributes -diff entry cannot hide added lines', () => {
  it('still reports added lines when the PR marks the folder -diff or binary', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' }).commit();
    r.write({ '.gitattributes': 'src/** -diff\ntests/** binary\n', 'src/a.ts': 'export const a = 1;\nexport const b = 2;\n', 'tests/t.test.ts': 'x\n' });
    const d = diffAgainst(r.dir, 'main');
    expect(d['src/a.ts']?.added).toEqual(['export const b = 2;']);
    expect(d['tests/t.test.ts']?.added).toEqual(['x']);
  });
});

describe('BAN-02 tracked files under generated-folder names are checked', () => {
  it('lists tracked build/ and reports/ files but still skips node_modules and untracked build output', async () => {
    const r = repo({ 'tests/build/x.test.ts': skipped, 'tests/reports/y.test.ts': skipped, 'node_modules/p/i.js': 'x\n' });
    execFileSync('git', ['add', '-f', '-A'], { cwd: r.dir });
    r.commit();
    r.write({ 'dist/untracked.js': 'x\n' });
    const files = listFiles(r.dir);
    expect(files).toContain('tests/build/x.test.ts');
    expect(files).toContain('tests/reports/y.test.ts');
    expect(files).not.toContain('node_modules/p/i.js');
    expect(files).not.toContain('dist/untracked.js');
    const flagged = (await checkLint(r.ctx())).violations.map((v) => v.file);
    expect(flagged).toContain('tests/build/x.test.ts');
    const changed = diffAgainst(r.dir, 'main');
    expect(Object.keys(changed)).not.toContain('node_modules/p/i.js');
  });
});

describe('MCP-01 a base ref that looks like a git option is rejected', () => {
  it('refuses --output=<file> as a base and leaves the file alone', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' }).commit();
    const victim = join(r.dir, 'victim.txt');
    writeFileSync(victim, 'victim');
    r.write({ 'src/a.ts': 'export const a = 2;\n' });
    expect(() => diffAgainst(r.dir, '--output=victim.txt')).toThrow(/invalid base ref/);
    expect(() => mergeBase(r.dir, '--output=victim.txt')).toThrow(/invalid base ref/);
    expect(showAt(r.dir, '--output=victim.txt', 'src/a.ts')).toBeNull();
    expect(filesAt(r.dir, '--output=victim.txt')).toEqual([]);
    expect(readFileSync(victim, 'utf8')).toBe('victim');
  });
});
