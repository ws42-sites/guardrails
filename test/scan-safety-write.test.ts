import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cite, lineAt, safeWrite, sanitise } from '../src/scan/evidence.js';
import { repo } from './helpers/repo.js';
import { linkDir, linkFile } from './helpers/scan-core.js';

const ch = (...codes: number[]) => String.fromCharCode(...codes);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const outsideDir = (tag: string) => {
  const d = join(tmpdir(), `guardrails-${tag}-${process.pid}`);
  mkdirSync(d, { recursive: true });
  return d;
};

describe('SCAN-01 scan writes a stable proposals file with evidence and never reads outside the project', () => {
  it('SCAN-01 safeWrite writes a plain nested path and creates the folders', () => {
    const r = repo();
    safeWrite(r.dir, '.guardrails/deep/out.json', 'hi');
    expect(readFileSync(join(r.dir, '.guardrails/deep/out.json'), 'utf8')).toBe('hi');
    safeWrite(r.dir, '.guardrails/deep/out.json', 'again');
    expect(readFileSync(join(r.dir, '.guardrails/deep/out.json'), 'utf8')).toBe('again');
  });

  it('SCAN-01 safeWrite refuses a path that climbs out or is not plain', () => {
    const r = repo();
    // A name unique to this repo, so a stray file elsewhere in the temp folder can't fake an escape.
    const escapee = `escape-${r.dir.split(/[\\/]/).pop()}`;
    for (const rel of [`../${escapee}`, `a/../../${escapee}`, '/abs', `a${ch(92)}b`, '', './a', 'a//b']) expect(() => safeWrite(r.dir, rel, 'x')).toThrow(/refusing to write/);
    expect(existsSync(join(r.dir, '..', escapee))).toBe(false);
  });

  it('SCAN-01 safeWrite refuses a symlinked or junction parent folder and writes nothing through it', () => {
    const r = repo();
    const out = outsideDir('write');
    linkDir(out, join(r.dir, '.guardrails'));
    expect(() => safeWrite(r.dir, '.guardrails/proposals.json', 'x')).toThrow(/not a plain folder/);
    expect(existsSync(join(out, 'proposals.json'))).toBe(false);
  });

  it('SCAN-01 safeWrite refuses a symlinked leaf, or the link could not be made here', () => {
    const r = repo();
    const out = join(outsideDir('leaf'), 'target.txt');
    writeFileSync(out, 'original');
    mkdirSync(join(r.dir, '.guardrails'));
    const link = linkFile(out, join(r.dir, '.guardrails/proposals.json'));
    if (link.made) {
      expect(() => safeWrite(r.dir, '.guardrails/proposals.json', 'pwned')).toThrow(/not a plain file/);
      expect(readFileSync(out, 'utf8')).toBe('original');
    } else {
      expect(link.code).toBe('EPERM');
      safeWrite(r.dir, '.guardrails/proposals.json', 'ok');
      expect(readFileSync(join(r.dir, '.guardrails/proposals.json'), 'utf8')).toBe('ok');
    }
  });

  it('SCAN-01 safeWrite refuses to write over a folder', () => {
    const r = repo({ 'dir/a.txt': 'x' });
    expect(() => safeWrite(r.dir, 'dir', 'x')).toThrow(/not a plain file/);
    expect(() => safeWrite(r.dir, 'dir/a.txt/b', 'x')).toThrow(/not a plain folder/);
  });

  it('SCAN-01 cite hashes the cited lines with sha256', () => {
    const r = repo({ 'a.txt': 'one\ntwo\nthree\n' });
    const e = cite(r.dir, 'a.txt', 2, 3);
    expect(e).toEqual({ path: 'a.txt', line: 2, endLine: 3, hash: sha('two\nthree'), excerpt: 'two' });
    expect(cite(r.dir, 'a.txt', 1)?.hash).toBe(sha('one'));
  });

  it('SCAN-01 cite gives CRLF and LF files the same hash', () => {
    const r = repo({ 'lf.txt': 'one\ntwo\nthree\n', 'crlf.txt': 'one\r\ntwo\r\nthree\r\n' });
    expect(cite(r.dir, 'crlf.txt', 1, 3)?.hash).toBe(cite(r.dir, 'lf.txt', 1, 3)?.hash);
    expect(cite(r.dir, 'crlf.txt', 2)?.excerpt).toBe('two');
  });

  it('SCAN-01 cite returns null for out-of-range lines, bad numbers and unreadable files', () => {
    const r = repo({ 'a.txt': 'one\ntwo\n' });
    expect(cite(r.dir, 'a.txt', 9)).toBeNull();
    expect(cite(r.dir, 'a.txt', 1, 9)).toBeNull();
    expect(cite(r.dir, 'a.txt', 0)).toBeNull();
    expect(cite(r.dir, 'a.txt', 3, 2)).toBeNull();
    expect(cite(r.dir, 'a.txt', 1.5)).toBeNull();
    expect(cite(r.dir, 'missing.txt', 1)).toBeNull();
    expect(cite(r.dir, '../a.txt', 1)).toBeNull();
    expect(cite(r.dir, 'a.txt', 2)).not.toBeNull();
  });

  it('SCAN-01 cite sanitises the excerpt and reuses text passed in', () => {
    const r = repo({ 'a.txt': `ok ${ch(27)}[31mred${ch(27)}[0m ${ch(0x202e)}evil\n` });
    expect(cite(r.dir, 'a.txt', 1)?.excerpt).toBe('ok red evil');
    expect(cite(r.dir, 'nope.txt', 1, 1, 'given\ntext')?.excerpt).toBe('given');
    expect(lineAt('a\nb\nc', 4)).toBe(3);
  });

  it('SCAN-01 sanitise strips ANSI escapes', () => {
    expect(sanitise(`a${ch(27)}[1;31mB${ch(27)}[0mc`)).toBe('aBc');
    expect(sanitise(`x${ch(27)}[?25ly`)).toBe('xy');
  });

  it('SCAN-01 sanitise replaces C0 and C1 control characters with spaces', () => {
    expect(sanitise(`a${ch(0)}b${ch(7)}c${ch(0x7f)}d${ch(0x85)}e${ch(0x9f)}f`)).toBe('a b c d e f');
  });

  it('SCAN-01 sanitise removes zero-width, bidi override and separator characters', () => {
    for (const c of [0x200b, 0x200c, 0x200d, 0x202e, 0x202a, 0x2066, 0x2067, 0x2068, 0x2069, 0x2028, 0x2029])
      expect(sanitise(`a${ch(c)}b`)).toBe('a b');
    expect(sanitise(`pass${ch(0xfeff)}word`)).toBe('pass word');
    expect(sanitise(`pass${ch(0x2060)}word`)).toBe('pass word');
  });

  it('SCAN-01 sanitise removes soft hyphens, variation selectors, combining joiners and annotation marks', () => {
    for (const c of [0x00ad, 0x034f, 0xfe0f, 0xfe00, 0xfff9, 0xfffa, 0xfffb, 0x180e])
      expect(sanitise(`a${ch(c)}b`)).toBe('a b');
  });

  it('SCAN-01 sanitise removes invisible tag and astral variation selector characters', () => {
    const tag = (c: number) => String.fromCodePoint(c);
    // An instruction smuggled as tag characters must not survive into a proposal title.
    expect(sanitise(`ok${tag(0xe0041)}${tag(0xe0042)}done`)).toBe('ok done');
    expect(sanitise(`x${tag(0xe0000)}${tag(0xe007f)}y`)).toBe('x y');
    expect(sanitise(`x${tag(0xe0100)}${tag(0xe01ef)}y`)).toBe('x y');
    expect(sanitise(`${tag(0xe0041)}`)).toBe('');
  });

  it('SCAN-01 sanitise caps by code point and never cuts a surrogate pair', () => {
    const emoji = String.fromCodePoint(0x1f600);
    const capped = sanitise(emoji.repeat(10), 4);
    expect(capped).toBe(`${emoji.repeat(3)}${ch(0x2026)}`);
    expect(Array.from(capped)).toHaveLength(4);
  });

  it('SCAN-01 sanitise collapses whitespace and caps with an ellipsis', () => {
    expect(sanitise('  a \t\n  b   c  ')).toBe('a b c');
    const capped = sanitise('x'.repeat(50), 10);
    expect(capped).toBe(`${'x'.repeat(9)}${ch(0x2026)}`);
    expect(capped).toHaveLength(10);
    expect(sanitise('x'.repeat(10), 10)).toBe('x'.repeat(10));
    expect(sanitise('y'.repeat(300))).toHaveLength(200);
  });
});
