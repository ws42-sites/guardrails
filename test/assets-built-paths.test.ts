import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkAssets } from '../src/checks/assets.js';
import { listFiles } from '../src/util.js';
import { repo } from './helpers/repo.js';

type R = ReturnType<typeof repo>;
const CHAT = 'src/chat/Chat.tsx';
const CHAT_BODY = 'export const Chat = ({ n }: { n: number }) => <img src={`/avatars/avatar-${n}.png`} alt="" />;\n';
const avatars = Array.from({ length: 20 }, (_, i) => `public/avatars/avatar-${i + 1}.png`);

// Asset files are written directly: they are not source, and the repo helper only needs them on disk.
function put(r: R, files: Record<string, string>): void {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(r.dir, f)), { recursive: true });
    writeFileSync(join(r.dir, f), body);
  }
}
function seed(files: Record<string, string>): R {
  const r = repo(files);
  put(r, Object.fromEntries(avatars.map((f) => [f, 'png-bytes'])));
  return r;
}
const check = (r: R, base: string | null = null) => checkAssets(r.ctx(base), listFiles(r.dir));
const sha = (r: R): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();

describe('ASSET-01 the owner case: a removed chat feature leaves 20 dead avatars', () => {
  it('ASSET-01 20 avatars referenced only by a template-string path in the chat component are not flagged', () => {
    const r = seed({ [CHAT]: CHAT_BODY });
    expect(check(r)).toEqual({ violations: [] });
  });

  it('ASSET-01 after the chat component is deleted all 20 avatars are flagged', () => {
    const r = seed({ [CHAT]: CHAT_BODY });
    r.remove(CHAT);
    const out = check(r);
    expect(out.violations.map((v) => v.file).sort()).toEqual([...avatars].sort());
    expect(out.violations.every((v) => v.rule === 'ARCH-9')).toBe(true);
    expect(out.metrics?.find((m) => m.name === 'assets.unused')?.value).toBe(20);
  });

  it('ASSET-01 in diff mode each message says this PR removed the last reference', () => {
    const r = seed({ [CHAT]: CHAT_BODY });
    r.commit('chat with avatars');
    const before = sha(r);
    r.remove(CHAT).commit('drop chat');
    const out = check(r, before);
    expect(out.violations).toHaveLength(20);
    for (const v of out.violations) expect(v.message).toMatch(/ This PR removed its last reference \(src\/chat\/Chat\.tsx\)\.$/);
  });

  it('ASSET-01 diff mode adds nothing for an asset that was already unused on the base', () => {
    const r = seed({ [CHAT]: CHAT_BODY, 'src/a.ts': 'export const a = 1;\n' });
    r.write({ 'public/never-used.png': 'x' }).commit('base');
    const before = sha(r);
    r.remove(CHAT).commit('drop chat');
    const never = check(r, before).violations.find((v) => v.file === 'public/never-used.png');
    expect(never?.message).not.toContain('removed its last reference');
  });

  it('ASSET-01 without a base the message never claims a PR removed anything', () => {
    const r = seed({});
    expect(check(r).violations[0].message).not.toContain('This PR');
  });
});

describe('ASSET-01 built paths keep a whole folder alive', () => {
  it('ASSET-01 a folder prefix joined with a name keeps every file in that folder', () => {
    const r = seed({ 'src/avatar.ts': "export const url = (name: string) => '/avatars/' + name;\n" });
    expect(check(r).violations).toEqual([]);
  });

  it.each([
    ['double-quote concatenation', 'const u = (n) => "avatars/" + n;\n'],
    ['backtick concatenation', 'const u = (n) => `avatars/` +n;\n'],
    ['template folder', 'const u = (n) => `/avatars/${n}`;\n'],
    ['Jinja placeholder', "src = '/avatars/{{ name }}'  # avatars/{name}\n"],
    ['numbered stem with a plus', "const u = (n) => '/x/avatar-' + n + '.png';\n"],
  ])('ASSET-01 %s is recognised', (_label, body) => {
    const r = seed({ 'src/avatar.ts': body });
    expect(check(r).violations).toEqual([]);
  });

  it('ASSET-01 a built path into a different folder does not keep these avatars alive', () => {
    const r = seed({ 'src/other.ts': 'export const u = (n: string) => `/banners/${n}`;\n' });
    expect(check(r).violations).toHaveLength(20);
  });

  it('ASSET-01 a numbered name with no built path in code is flagged', () => {
    const r = seed({ 'src/other.ts': 'export const label = "avatar";\n' });
    expect(check(r).violations).toHaveLength(20);
  });

  it('ASSET-01 a numbered stem built with a template keeps files such as icon12.svg', () => {
    const r = repo({ 'src/Icon.tsx': 'export const I = ({ n }: { n: number }) => <img src={`/icon${n}.svg`} />;\n' });
    put(r, { 'public/icon12.svg': 'x', 'public/other7.svg': 'x' });
    expect(check(r).violations.map((v) => v.file)).toEqual(['public/other7.svg']);
  });
});

describe('ASSET-01 a reference from a test does not keep an asset alive', () => {
  it('ASSET-01 an asset named only in a test is flagged and the message says only tests reference it', () => {
    const r = repo({ 'src/a.test.ts': 'it("ASSET-01 loads", () => { expect("/sample.png").toBe("/sample.png"); });\n' });
    put(r, { 'public/sample.png': 'x' });
    const [v] = check(r).violations;
    expect(v.file).toBe('public/sample.png');
    expect(v.message).toContain('(1 B; only tests reference it (src/a.test.ts)).');
  });

  it('ASSET-01 a product reference wins over a test reference', () => {
    const r = repo({ 'src/a.test.ts': 'const s = "sample.png";\n', 'src/page.ts': 'export const s = "sample.png";\n' });
    put(r, { 'public/sample.png': 'x' });
    expect(check(r).violations).toEqual([]);
  });
});
