import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_FILE_BYTES, readRepoText, safeRepoFile } from '../src/scan/evidence.js';
import { readScan } from '../src/scan/index.js';
import { repo } from './helpers/repo.js';
import { linkDir, linkFile } from './helpers/scan-core.js';

const BS = String.fromCharCode(92);

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 safeRepoFile and readRepoText accept a normal nested file', () => {
    const r = repo({ 'src/deep/a.ts': 'export const a = 1;\n' });
    expect(safeRepoFile(r.dir, 'src/deep/a.ts')).toBe(join(r.dir, 'src/deep/a.ts'));
    expect(readRepoText(r.dir, 'src/deep/a.ts')).toBe('export const a = 1;\n');
  });

  it.each([
    ['parent traversal', '../x'],
    ['nested traversal', 'src/../../x'],
    ['absolute POSIX path', '/etc/passwd'],
    ['absolute Windows path', 'C:'+BS+'Windows'+BS+'win.ini'],
    ['Windows drive path with a slash', 'C:/Windows/win.ini'],
    ['backslash separator', `src${BS}a.ts`],
    ['NUL byte', 'src/a.ts\0.txt'],
    ['dot segment', './src/a.ts'],
    ['empty segment', 'src//a.ts'],
    ['empty path', ''],
  ])('SCAN-01 safeRepoFile and readRepoText refuse %s', (_name, rel) => {
    const r = repo({ 'src/a.ts': 'x\n' });
    expect(safeRepoFile(r.dir, rel)).toBeNull();
    expect(readRepoText(r.dir, rel)).toBeNull();
  });

  it('SCAN-01 safeRepoFile refuses a directory and a missing file', () => {
    const r = repo({ 'src/a.ts': 'x\n' });
    expect(safeRepoFile(r.dir, 'src')).toBeNull();
    expect(safeRepoFile(r.dir, 'src/missing.ts')).toBeNull();
    expect(readRepoText(r.dir, 'src')).toBeNull();
  });

  it('SCAN-01 safeRepoFile refuses a file over 1 MB and accepts one at the limit', () => {
    const r = repo({ 'ok.txt': 'a'.repeat(MAX_FILE_BYTES), 'big.txt': 'a'.repeat(MAX_FILE_BYTES + 1) });
    expect(safeRepoFile(r.dir, 'big.txt')).toBeNull();
    expect(readRepoText(r.dir, 'big.txt')).toBeNull();
    expect(safeRepoFile(r.dir, 'ok.txt')).not.toBeNull();
  });

  it('SCAN-01 a symlinked leaf file is refused, or could not be created on this machine', () => {
    const r = repo({ 'real.txt': 'secret\n' });
    const outside = join(tmpdir(), `guardrails-outside-${process.pid}.txt`);
    writeFileSync(outside, 'outside\n');
    const link = linkFile(outside, join(r.dir, 'link.txt'));
    if (link.made) {
      expect(safeRepoFile(r.dir, 'link.txt')).toBeNull();
      expect(readRepoText(r.dir, 'link.txt')).toBeNull();
    } else {
      // Windows without developer mode: the attack cannot exist, and the real file still reads.
      expect(link.code).toBe('EPERM');
      expect(readRepoText(r.dir, 'real.txt')).toBe('secret\n');
    }
  });

  it('SCAN-01 a symlink to a file inside the repo is also refused when it can be made', () => {
    const r = repo({ 'real.txt': 'secret\n' });
    const link = linkFile(join(r.dir, 'real.txt'), join(r.dir, 'alias.txt'));
    if (link.made) expect(safeRepoFile(r.dir, 'alias.txt')).toBeNull();
    else expect(link.code).toBe('EPERM');
    expect(safeRepoFile(r.dir, 'real.txt')).not.toBeNull();
  });

  it('SCAN-01 a file reached through a symlinked or junction parent folder is refused', () => {
    const r = repo({ 'src/a.ts': 'inside\n' });
    const outside = join(tmpdir(), `guardrails-outside-dir-${process.pid}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'outside\n');
    linkDir(outside, join(r.dir, 'escape'));
    expect(safeRepoFile(r.dir, 'escape/secret.txt')).toBeNull();
    expect(readRepoText(r.dir, 'escape/secret.txt')).toBeNull();
  });

  it('SCAN-01 a parent link that stays inside the repo is still refused', () => {
    const r = repo({ 'src/a.ts': 'inside\n' });
    linkDir(join(r.dir, 'src'), join(r.dir, 'alias'));
    expect(safeRepoFile(r.dir, 'alias/a.ts')).toBeNull();
    expect(readRepoText(r.dir, 'src/a.ts')).toBe('inside\n');
  });

  it('SCAN-01 a leaf that is a directory link is refused by safeRepoFile and readScan', () => {
    const r = repo({ 'src/a.ts': 'inside\n', '.guardrails/keep.txt': 'x\n' });
    const outside = join(tmpdir(), `guardrails-leaf-dir-${process.pid}`);
    mkdirSync(outside, { recursive: true });
    linkDir(outside, join(r.dir, 'leaf.txt'));
    linkDir(outside, join(r.dir, '.guardrails', 'proposals.json'));
    expect(safeRepoFile(r.dir, 'leaf.txt')).toBeNull();
    expect(readRepoText(r.dir, 'leaf.txt')).toBeNull();
    expect(() => readScan(r.dir)).toThrow(/not a plain file/);
  });
});
