import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkAssets } from '../src/checks/assets.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { listFiles } from '../src/util.js';

const PNG = 'png-bytes';
const unused = (r: ReturnType<typeof repo>): string[] =>
  checkAssets(r.ctx(), listFiles(r.dir)).violations.map((v) => v.file).sort();

function writeBytes(r: ReturnType<typeof repo>, file: string, bytes: Buffer): void {
  mkdirSync(dirname(join(r.dir, file)), { recursive: true });
  writeFileSync(join(r.dir, file), bytes);
}

describe('ASSET-01 an unused asset is flagged', () => {
  it('ASSET-01 an unreferenced public image is a warn-mode ARCH-9 finding that names its path and size', () => {
    const r = repo({ 'src/app.ts': 'export const a = 1;\n' });
    writeBytes(r, 'public/old-hero.png', Buffer.alloc(12698));
    const [v, ...rest] = checkAssets(r.ctx(), listFiles(r.dir)).violations;
    expect(rest).toEqual([]);
    expect([v.rule, v.file]).toEqual(['ARCH-9', 'public/old-hero.png']);
    // The delete-or-keep advice lives once in the rule's fix line, not on every file.
    expect(v.message).toBe('is not referenced by any code, markup or config (12.4 KB).');
  });

  it('ASSET-01 the rule is catalogued as warn and not diff-only, so it can be baselined', async () => {
    const { RULES } = await import('../src/rules.js');
    const { BASELINEABLE } = await import('../src/runner.js');
    const rule = RULES.find((x) => x.id === 'ARCH-9');
    expect([rule?.title, rule?.mode, rule?.diffOnly ?? false, BASELINEABLE.has('ARCH-9')]).toEqual(['Unused assets', 'warn', false, true]);
  });
});

describe('ASSET-01 references keep an asset alive', () => {
  const cases: [string, string, string][] = [
    ['JSX src', 'src/Hero.tsx', 'export const Hero = () => <img src="/img/hero.png" alt="" />;\n'],
    ['CSS url()', 'src/site.css', '.hero { background: url("../public/img/hero.png"); }\n'],
    ['HTML img', 'public/index.html', '<img src="img/hero.png">\n'],
    ['HTML srcset', 'public/page.html', '<img srcset="img/hero.png 1x, img/hero@2x.png 2x" src="x">\n'],
    ['Markdown image', 'docs/guide.md', '![hero](../public/img/hero.png)\n'],
    ['JSON web manifest icon', 'public/site.webmanifest', '{"icons":[{"src":"/img/hero.png","sizes":"512x512"}]}\n'],
    ['JS import', 'src/main.js', "import hero from './img/hero.png';\nexport default hero;\n"],
    ['Python template', 'app/views.py', 'def page():\n    return render("<img src=\'/static/img/hero.png\'>")\n'],
    ['Jinja template', 'app/templates/base.html', '<img src="{{ url_for(\'static\', filename=\'img/hero.png\') }}">\n'],
  ];
  it.each(cases)('ASSET-01 %s keeps the image alive, and it is flagged once the reference is gone', (_label, file, body) => {
    const r = repo({ [file]: body, 'src/other.ts': 'export const o = 1;\n' });
    writeBytes(r, 'public/img/hero.png', Buffer.from(PNG));
    writeBytes(r, 'public/img/hero@2x.png', Buffer.from(PNG));
    const flagged = unused(r);
    expect(flagged).not.toContain('public/img/hero.png');
    r.write({ [file]: 'nothing here\n' });
    expect(unused(r)).toContain('public/img/hero.png');
  });

  it('ASSET-01 a URL-encoded name with a space is found, and so is the plain spelling', () => {
    const r = repo({ 'src/a.html': '<img src="/img/my%20photo.png">\n', 'src/b.html': '<img src="/img/team shot.png">\n' });
    writeBytes(r, 'public/img/my photo.png', Buffer.from(PNG));
    writeBytes(r, 'public/img/team shot.png', Buffer.from(PNG));
    writeBytes(r, 'public/img/lonely shot.png', Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/img/lonely shot.png']);
  });

  it('ASSET-01 server templates and YAML count, and the match ignores letter case', () => {
    const r = repo({ 'views/page.erb': '<img src="/Logo.PNG">\n', 'conf/site.yaml': 'banner: /banner.webp\n' });
    writeBytes(r, 'public/logo.png', Buffer.from(PNG));
    writeBytes(r, 'public/banner.webp', Buffer.from(PNG));
    expect(unused(r)).toEqual([]);
  });

  it('ASSET-01 fonts, media and documents are assets too', () => {
    const r = repo({ 'src/site.css': "@font-face { src: url('/fonts/brand.woff2'); }\n" });
    for (const f of ['fonts/brand.woff2', 'fonts/old.ttf', 'media/intro.mp4', 'docs/terms.pdf']) writeBytes(r, `public/${f}`, Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/docs/terms.pdf', 'public/fonts/old.ttf', 'public/media/intro.mp4']);
  });
});

describe('ASSET-01 what counts as an asset and what counts as a reference', () => {
  it('ASSET-01 robots.txt and html in public are reference text, not assets', () => {
    const r = repo({ 'public/robots.txt': 'Sitemap: /sitemap.xml\n', 'public/index.html': '<img src="/pic.png">\n' });
    writeBytes(r, 'public/pic.png', Buffer.from(PNG));
    expect(unused(r)).toEqual([]);
  });

  it('ASSET-01 fixtures and test folders are not assets', () => {
    const r = repo({ 'src/app.ts': 'export const a = 1;\n' });
    for (const f of ['public/fixtures/demo.png', 'static/__fixtures__/demo.png', 'test/assets/sample.png', 'src/img/loose.png']) writeBytes(r, f, Buffer.from(PNG));
    expect(unused(r)).toEqual([]);
  });

  it('ASSET-01 the default favicon and convention files are kept without any reference', () => {
    const r = repo({ 'src/app.ts': 'export const a = 1;\n' });
    for (const f of ['favicon.ico', 'apple-touch-icon.png', '.well-known/logo.png', 'android-chrome-192x192.png', 'mstile-150x150.png', 'safari-pinned-tab.svg', 'dead.png']) writeBytes(r, `public/${f}`, Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/dead.png']);
  });

  it('ASSET-01 assets.keep lists files that something outside the repo loads', () => {
    const r = repo({}, { ...BASE_CONFIG, assets: { keep: ['public/email/**'] } });
    writeBytes(r, 'public/email/logo.png', Buffer.from(PNG));
    writeBytes(r, 'public/dead.png', Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/dead.png']);
  });

  it('ASSET-01 a binary non-asset file is not read, so its bytes keep nothing alive', () => {
    const r = repo({ 'data/notes.dat': 'see logo.png\n' });
    writeBytes(r, 'data/blob.bin', Buffer.concat([Buffer.from('banner.png'), Buffer.from([0, 1, 2])]));
    writeBytes(r, 'public/logo.png', Buffer.from(PNG));
    writeBytes(r, 'public/banner.png', Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/banner.png']);
  });

  it('ASSET-01 lockfiles do not count as references', () => {
    const r = repo({ 'package-lock.json': '{"name":"logo.png"}\n', 'src/app.ts': 'export const a = 1;\n' });
    writeBytes(r, 'public/logo.png', Buffer.from(PNG));
    expect(unused(r)).toEqual(['public/logo.png']);
  });

  it('ASSET-01 a nested monorepo package with its own public folder works', () => {
    const r = repo({ 'packages/web/src/App.tsx': 'export const A = () => <img src="/live.png" />;\n' });
    writeBytes(r, 'packages/web/public/live.png', Buffer.from(PNG));
    writeBytes(r, 'packages/web/public/dead.png', Buffer.from(PNG));
    writeBytes(r, 'packages/api/static/dead.svg', Buffer.from(PNG));
    expect(unused(r)).toEqual(['packages/api/static/dead.svg', 'packages/web/public/dead.png']);
  });
});
