import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkAssets } from '../src/checks/assets.js';
import { listFiles } from '../src/util.js';
import { repo } from './helpers/repo.js';

type R = ReturnType<typeof repo>;

// Asset files go straight to disk: they are not source and the repo helper only needs them present.
function put(r: R, files: string[]): void {
  for (const f of files) {
    mkdirSync(dirname(join(r.dir, f)), { recursive: true });
    writeFileSync(join(r.dir, f), 'bytes');
  }
}
function flagged(src: Record<string, string>, assets: string[]): string[] {
  const r = repo({ 'src/other.ts': 'export const o = 1;\n', ...src });
  put(r, assets);
  return checkAssets(r.ctx(), listFiles(r.dir)).violations.map((v) => v.file).sort();
}

describe('ASSET-01 a named stem built at run time keeps every file that starts with it', () => {
  const cases: [string, Record<string, string>, string[], string[]][] = [
    ['icon-${name}.svg', { 'src/a.tsx': 'export const I = ({ name }: { name: string }) => <img src={`/icons/icon-${name}.svg`} />;\n' }, ['public/icons/icon-home.svg', 'public/icons/icon-search.svg'], []],
    ['flag-${code}.svg', { 'src/a.tsx': 'export const F = ({ code }: { code: string }) => <img src={`/flags/flag-${code}.svg`} />;\n' }, ['public/flags/flag-fr.svg'], []],
    ['a folder and stem joined with a plus', { 'src/a.ts': "const lang = 'en'; export const u = '/img/banner-' + lang + '.png';\n" }, ['public/img/banner-en.png'], []],
    ['a root-level stem joined with a plus', { 'src/a.ts': "export const u = (lang: string) => '/banner-' + lang + '.png';\n" }, ['public/banner-fr.png'], []],
    ['a tail built after a placeholder', { 'src/a.tsx': 'export const I = ({ n }: { n: string }) => <img src={`/${n}-badge.svg`} />;\n' }, ['public/gold-badge.svg'], []],
  ];
  it.each(cases)('ASSET-01 %s is not flagged', (_label, src, assets, want) => {
    expect(flagged(src, assets)).toEqual(want);
  });

  it('ASSET-01 a stem built in one folder does not keep a differently named file in it', () => {
    const src = { 'src/a.tsx': 'export const I = ({ name }: { name: string }) => <img src={`/icons/icon-${name}.svg`} />;\n' };
    expect(flagged(src, ['public/icons/icon-home.svg', 'public/icons/logo.svg'])).toEqual(['public/icons/logo.svg']);
  });

  it('ASSET-01 a three-character stem on its own is too short to keep anything alive', () => {
    const src = { 'src/a.ts': "export const u = (n: string) => 'ab-' + n;\n" };
    expect(flagged(src, ['public/ab-1.png'])).toEqual(['public/ab-1.png']);
  });

  it('ASSET-01 a bare placeholder before the extension keeps nothing', () => {
    const src = { 'src/a.tsx': 'export const I = ({ n }: { n: string }) => <img src={`${n}.png`} />;\n' };
    expect(flagged(src, ['public/orphan-art.png'])).toEqual(['public/orphan-art.png']);
  });
});

describe('ASSET-01 dynamic path markers from other languages keep a folder alive', () => {
  const cases: [string, string, string, string[]][] = [
    ['Rails #{} interpolation', 'app/views/a.html.erb', '<%= image_tag "icons/#{name}.svg" %>\n', ['app/assets/images/icons/ri-1.svg']],
    ['Rails stem with #{}', 'app/views/b.html.erb', '<%= image_tag "avatars/rb-#{user.name}.png" %>\n', ['app/assets/images/avatars/rb-alice.png']],
    ['Jinja {{ }} placeholder', 'app/templates/a.html', '<img src="/static/img/{{ name }}.png">\n', ['static/img/jj-a.png']],
    ['Go template {{.Name}}', 'web/a.tmpl', '<img src="/static/img/{{.Name}}.png">\n', ['static/img/go-a.png']],
    ['Angular {{ n }}', 'src/app/a.component.html', '<img src="assets/ng/{{ n }}.png">\n', ['src/assets/ng/ng-1.png']],
    ['Jinja tilde concatenation', 'app/templates/b.html', "{{ url_for('static', filename='img/' ~ name) }}\n", ['static/img/j1.png', 'static/img/j2.png']],
    ['Python .format()', 'app/views.py', "def u(n):\n    return 'img/{}.png'.format(n)\n", ['static/img/fm-1.png']],
    ['Python % formatting', 'app/other.py', "def u(n):\n    return 'img/%s.png' % n\n", ['static/img/pc-1.png']],
    ['C sprintf specifier', 'native/a.c', 'void f(char *buf, int n) { sprintf(buf, "img/sp-%02d.png", n); }\n', ['static/img/sp-1.png']],
    ['PHP dot concatenation', 'web/a.php', "<?php echo '/img/php-' . $n . '.png';\n", ['public/img/php-1.png']],
    ['JavaScript .concat()', 'src/a.js', 'export const u = (n) => "/avatars/".concat(n, ".png");\n', ['public/avatars/cc-1.png']],
    ['a folder held in a variable', 'src/b.js', "const base = '/lv/';\nexport const u = (n) => base + n + '.png';\n", ['public/lv/lv-1.png']],
    ['a folder name held in a variable', 'src/c.js', "const dir = 'lv2';\nexport const u = (n) => `/${dir}/${n}.png`;\n", ['public/lv2/lv2-1.png']],
  ];
  it.each(cases)('ASSET-01 %s keeps the asset', (_label, file, body, assets) => {
    expect(flagged({ [file]: body }, assets)).toEqual([]);
  });

  it('ASSET-01 the same marker aimed at another folder keeps nothing here', () => {
    const src = { 'app/templates/a.html': '<img src="/static/elsewhere/{{ name }}.png">\n' };
    expect(flagged(src, ['static/img/jj-a.png'])).toEqual(['static/img/jj-a.png']);
  });
});

describe('ASSET-01 a directory read at run time keeps the files inside it', () => {
  const cases: [string, string, string, string[]][] = [
    ['readdirSync with a joined path', 'srv/a.ts', "import fs from 'node:fs'; export const l = () => fs.readdirSync(path.join(root, 'public/gallery'));\n", ['public/gallery/g-a.jpg', 'public/gallery/g-b.jpg']],
    ['readdirSync with separate segments', 'srv/b.ts', "export const l = () => fs.readdirSync(path.join(process.cwd(), 'public', 'uploads'));\n", ['public/uploads/u-a.jpg']],
    ['go:embed of an asset root', 'main.go', '//go:embed static\nvar files embed.FS\n', ['static/go-a.png']],
    ['go:embed with the all: prefix', 'embed.go', '//go:embed all:public\nvar site embed.FS\n', ['public/go-b.png']],
    ['webpack require.context', 'src/c.js', "const ctx = require.context('./assets/rc', false, /\\.png$/);\n", ['src/assets/rc/rc-1.png']],
    ['a Jekyll path test', 'site/a.html', '{% if f.path contains "/assets/img/" %}{{ f.path }}{% endif %}\n', ['assets/img/jk-1.jpg']],
    ['a Sprockets require_tree', 'app/assets/app.js', '//= require_tree ./images\n', ['app/assets/images/sp-1.png']],
  ];
  it.each(cases)('ASSET-01 %s keeps the asset', (_label, file, body, assets) => {
    expect(flagged({ [file]: body }, assets)).toEqual([]);
  });

  it('ASSET-01 reading another directory keeps nothing here', () => {
    const src = { 'srv/a.ts': "export const l = () => fs.readdirSync('public/other');\n" };
    expect(flagged(src, ['public/gallery/g-a.jpg'])).toEqual(['public/gallery/g-a.jpg']);
  });

  it('ASSET-01 serving the whole public folder does not keep unreferenced files in it alive', () => {
    const src = { 'srv/app.ts': "app.use(express.static('public'));\n" };
    expect(flagged(src, ['public/dead.png'])).toEqual(['public/dead.png']);
  });
});
