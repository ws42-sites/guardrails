import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkAssets } from '../src/checks/assets.js';
import { listFiles } from '../src/util.js';
import { repo } from './helpers/repo.js';

type R = ReturnType<typeof repo>;

function put(r: R, files: Record<string, string>): void {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(r.dir, f)), { recursive: true });
    writeFileSync(join(r.dir, f), body);
  }
}
const check = (r: R, base: string | null = null) => checkAssets(r.ctx(base), listFiles(r.dir));
const unused = (r: R): string[] => check(r).violations.map((v) => v.file).sort();
const sha = (r: R): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8' }).trim();

describe('ASSET-01 names outside ASCII are matched as written', () => {
  it('ASSET-01 accented and CJK names referenced literally are not flagged', () => {
    const r = repo({ 'src/a.tsx': 'export const A = () => <><img src="/café.png" /><img src="/头像.png" /></>;\n' });
    put(r, { 'public/café.png': 'x', 'public/头像.png': 'x', 'public/goneé.png': 'x' });
    expect(unused(r)).toEqual(['public/goneé.png']);
  });

  it('ASSET-01 a decomposed accent in the file name still matches a composed accent in source', () => {
    const r = repo({ 'src/a.tsx': 'export const A = () => <img src="/café.png" />;\n' });
    put(r, { 'public/café.png': 'x' });
    expect(unused(r)).toEqual([]);
  });
});

describe('ASSET-01 scale variants follow the plain name', () => {
  it('ASSET-01 @2x and @3x files are kept alive by a reference to the base file', () => {
    const r = repo({ 'src/App.tsx': "export const A = () => <Image source={require('./assets/images/rn-logo.png')} />;\n" });
    put(r, { 'src/assets/images/rn-logo.png': 'x', 'src/assets/images/rn-logo@2x.png': 'x', 'src/assets/images/rn-logo@3x.png': 'x', 'src/assets/images/other@2x.png': 'x' });
    expect(unused(r)).toEqual(['src/assets/images/other@2x.png']);
  });
});

describe('ASSET-01 an asset that pulls in another asset keeps it alive', () => {
  it('ASSET-01 a bitmap and a font named only inside a shipped SVG are not flagged', () => {
    const r = repo({ 'src/a.tsx': 'export const A = () => <><img src="/banner.svg" /><img src="/chart.svg" /></>;\n' });
    put(r, {
      'public/banner.svg': '<svg><image href="banner-bitmap.png"/></svg>',
      'public/chart.svg': '<svg><style>@font-face{src:url(chart-font.woff2)}</style></svg>',
      'public/banner-bitmap.png': 'x',
      'public/chart-font.woff2': 'x',
    });
    expect(unused(r)).toEqual([]);
  });

  it('ASSET-01 an SVG that names only itself keeps nothing alive', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' });
    put(r, { 'public/self.svg': '<svg><!-- self.svg --></svg>' });
    expect(unused(r)).toEqual(['public/self.svg']);
  });
});

describe('ASSET-01 names without an extension and globs by extension', () => {
  it('ASSET-01 a font base path and an extensionless clip keep every format', () => {
    const r = repo({ 'src/a.scss': "@include font-face('Inter', 'fonts/inter-regular');\n", 'src/v.html': '<source src="/clip">\n' });
    put(r, { 'src/assets/fonts/inter-regular.woff2': 'x', 'src/assets/fonts/inter-regular.woff': 'x', 'public/clip.mp4': 'x', 'public/clip.webm': 'x' });
    expect(unused(r)).toEqual([]);
  });

  it('ASSET-01 an extensionless image is not guessed at, only fonts and media', () => {
    const r = repo({ 'src/a.ts': "import n from './assets/noext';\n" });
    put(r, { 'src/assets/noext.svg': '<svg/>' });
    expect(unused(r)).toEqual(['src/assets/noext.svg']);
  });

  it('ASSET-01 a quoted PWA glob keeps every file with that extension', () => {
    const r = repo({ 'vite.config.ts': "export default { plugins: [VitePWA({ includeAssets: ['**/*.png'] })] };\n" });
    put(r, { 'public/pwa-512.png': 'x', 'public/photo.jpg': 'x' });
    expect(unused(r)).toEqual(['public/photo.jpg']);
  });

  it('ASSET-01 a braced glob with a folder prefix keeps only files under that folder', () => {
    const r = repo({ 'sw.js': "module.exports = { globPatterns: ['public/**/*.{png,svg}'] };\n" });
    put(r, { 'public/a.png': 'x', 'public/b.svg': 'x', 'static/c.png': 'x' });
    expect(unused(r)).toEqual(['static/c.png']);
  });

  it('ASSET-01 a glob listed in an ignore file is an exclusion, not a use', () => {
    const r = repo({ '.prettierignore':'*.png\n"*.png"\n' });
    put(r, { 'public/a.png': 'x' });
    expect(unused(r)).toEqual(['public/a.png']);
  });
});

describe('ASSET-01 a file too big to read is admitted, not ignored', () => {
  it('ASSET-01 every finding says how many files over 1 MB were not read, and the metric counts them', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' });
    put(r, { 'data/catalog.json': `{"img":"p-1.jpg","pad":"${'x'.repeat(1_100_000)}"}`, 'public/products/p-1.jpg': 'x' });
    const out = check(r);
    expect(out.violations.map((v) => v.file)).toEqual(['public/products/p-1.jpg']);
    expect(out.violations[0].message).toContain(' 1 file over 1 MB was not read, so check them before deleting.');
    expect(out.metrics?.find((m) => m.name === 'assets.skippedLargeFiles')?.value).toBe(1);
  });

  it('ASSET-01 no warning about unread files appears when every file was read', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' });
    put(r, { 'public/x.png': 'x' });
    expect(check(r).violations[0].message).not.toContain('over 1 MB');
  });
});

describe('ASSET-01 scanning stays linear on awkward input', () => {
  it('ASSET-01 a 300 KB run of word characters does not stall the scan and the asset is still flagged', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' });
    put(r, { 'src/blob.json': `{"d":"${'a'.repeat(300_000)}"}`, 'public/a.png': 'x' });
    expect(unused(r)).toEqual(['public/a.png']);
  }, 10_000);

  it('ASSET-01 a long run of path segments with no match does not stall the scan', () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n' });
    put(r, { 'src/segs.txt': 'a/'.repeat(100_000), 'public/a.png': 'x' });
    expect(unused(r)).toEqual(['public/a.png']);
  }, 10_000);

  it('ASSET-01 many names with spaces are found in one pass over each file', () => {
    const names = Array.from({ length: 300 }, (_, i) => `public/IMG ${i} copy.png`);
    const refs = Array.from({ length: 300 }, (_, i) => `<img src="/IMG ${i} copy.png">`).join('\n');
    const r = repo({ 'src/gallery.html': `${refs}\n` });
    put(r, Object.fromEntries(names.map((n) => [n, 'x'])));
    put(r, { 'public/IMG 999 dead.png': 'x' });
    expect(unused(r)).toEqual(['public/IMG 999 dead.png']);
  }, 10_000);
});

describe('ASSET-01 diff mode names the file that dropped the last reference', () => {
  it('ASSET-01 a removed reference to a spaced name and to a covered folder are both reported', () => {
    const r = repo({
      'src/gone.html': '<img src="/IMG 1 copy.png">\n',
      'src/gone.ts': "export const u = (n: string) => '/gallery/' + n;\n",
    });
    put(r, { 'public/IMG 1 copy.png': 'x', 'public/gallery/g-1.jpg': 'x' });
    r.commit('with references');
    const before = sha(r);
    r.remove('src/gone.html').remove('src/gone.ts').commit('drop');
    const msgs = Object.fromEntries(check(r, before).violations.map((v) => [v.file, v.message]));
    expect(msgs['public/IMG 1 copy.png']).toContain('This PR removed its last reference (src/gone.html).');
    expect(msgs['public/gallery/g-1.jpg']).toContain('This PR removed its last reference (src/gone.ts).');
  });
});
