import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ratchet, writeBaseline } from '../src/baseline.js';
import { checkAssets } from '../src/checks/assets.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { baselineRules, run } from '../src/runner.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

type R = ReturnType<typeof repo>;
function put(r: R, files: Record<string, string | Buffer>): void {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(r.dir, f)), { recursive: true });
    writeFileSync(join(r.dir, f), body);
  }
}
const arch9 = async (r: R) => (await run({ cwd: r.dir, only: ['arch'], knip: false })).findings.filter((f) => f.rule === 'ARCH-9');

describe('ASSET-01 the assets config section', () => {
  it('ASSET-01 defaults switch the rule on and cover the usual folders and extensions', () => {
    const a = parseConfig(BASE_CONFIG).assets;
    expect(a.enabled).toBe(true);
    expect(a.globs).toEqual(['public/**', 'static/**', 'assets/**', '**/public/**', '**/static/**', '**/assets/**']);
    expect(a.extensions.images).toEqual(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp', 'tif', 'tiff', 'heic']);
    expect(a.extensions.fonts).toEqual(['woff', 'woff2', 'ttf', 'otf', 'eot']);
    expect(a.extensions.media).toEqual(['mp4', 'webm', 'mov', 'mp3', 'wav', 'ogg', 'm4a']);
    expect(a.extensions.documents).toEqual(['pdf']);
    expect(a.keep).toEqual(['**/favicon.*', '**/apple-touch-icon*', '**/.well-known/**', '**/android-chrome-*', '**/mstile-*', '**/safari-pinned-tab.*']);
  });

  it.each([
    ['an unknown key', { extra: true }, /assets/],
    ['enabled that is not a boolean', { enabled: 'yes' }, /assets\.enabled/],
    ['globs that are not a list', { globs: 'public/**' }, /assets\.globs/],
    ['an empty glob', { globs: [''] }, /assets\.globs/],
    ['keep that is not a list', { keep: 5 }, /assets\.keep/],
    ['an unknown extension group', { extensions: { video: ['mp4'] } }, /assets\.extensions/],
    ['an extension with a dot', { extensions: { images: ['.png'] } }, /assets\.extensions\.images/],
    ['an extension that is a glob', { extensions: { fonts: ['*'] } }, /assets\.extensions\.fonts/],
  ])('ASSET-01 the schema rejects %s', (_label, bad, where) => {
    expect(() => parseConfig({ ...BASE_CONFIG, assets: bad })).toThrow(ConfigError);
    expect(() => parseConfig({ ...BASE_CONFIG, assets: bad })).toThrow(where);
  });

  it('ASSET-01 custom globs and extensions change what counts as an asset', () => {
    const r = repo({}, { ...BASE_CONFIG, assets: { globs: ['media/**'], extensions: { images: ['png'], fonts: [], media: [], documents: [] } } });
    put(r, { 'media/old.png': 'x', 'media/clip.mp4': 'x', 'public/old.png': 'x' });
    expect(checkAssets(r.ctx(), listFiles(r.dir)).violations.map((v) => v.file)).toEqual(['media/old.png']);
  });
});

describe('ASSET-01 switches and metrics', () => {
  it('ASSET-01 assets.enabled=false produces no findings and no metrics', async () => {
    const r = repo({}, { ...BASE_CONFIG, assets: { enabled: false } });
    put(r, { 'public/dead.png': 'x' });
    expect(checkAssets(r.ctx(), listFiles(r.dir))).toEqual({ violations: [] });
    expect(await arch9(r)).toEqual([]);
  });

  it('ASSET-01 rules ARCH-9 off produces no findings', async () => {
    const r = repo({}, { ...BASE_CONFIG, rules: { 'ARCH-9': 'off' } });
    put(r, { 'public/dead.png': 'x' });
    expect(checkAssets(r.ctx(), listFiles(r.dir))).toEqual({ violations: [] });
    expect(await arch9(r)).toEqual([]);
  });

  it('ASSET-01 the full run reports the finding as a warning, and it does not fail the run', async () => {
    const r = repo({});
    put(r, { 'public/dead.png': 'x' });
    const report = await run({ cwd: r.dir, only: ['arch'], knip: false });
    expect(report.findings.filter((f) => f.rule === 'ARCH-9').map((f) => [f.file, f.mode, f.known])).toEqual([['public/dead.png', 'warn', false]]);
    expect(report.ok).toBe(true);
  });

  it('ASSET-01 metrics count assets, unused assets, unused bytes and skipped large files', () => {
    const r = repo({ 'src/page.html': '<img src="live.png">\n', 'data/huge.txt': `${'x'.repeat(1_100_000)} dead.png\n` });
    put(r, { 'public/live.png': Buffer.alloc(100), 'public/dead.png': Buffer.alloc(2000), 'public/dead2.png': Buffer.alloc(500) });
    const metrics = Object.fromEntries((checkAssets(r.ctx(), listFiles(r.dir)).metrics ?? []).map((m) => [m.name, m.value]));
    expect(metrics).toEqual({ 'assets.total': 3, 'assets.unused': 2, 'assets.unusedBytes': 2500, 'assets.skippedLargeFiles': 1 });
  });

  it('ASSET-01 a repo with no assets, or no unused ones, reports no metrics', () => {
    const r = repo({ 'src/app.ts': 'export const a = 1;\n' });
    expect(checkAssets(r.ctx(), listFiles(r.dir))).toEqual({ violations: [] });
    put(r, { 'public/live.png': 'x', 'src/page.html': '<img src="live.png">\n' });
    expect(checkAssets(r.ctx(), listFiles(r.dir))).toEqual({ violations: [] });
  });
});

describe('ASSET-01 the baseline', () => {
  it('ASSET-01 existing unused assets become known and a newly added unused asset is new', async () => {
    const r = repo({});
    put(r, { 'public/old-a.png': 'x', 'public/old-b.png': 'x' });
    const first = checkAssets(r.ctx(), listFiles(r.dir)).violations;
    expect(baselineRules({}).has('ARCH-9')).toBe(true);
    writeBaseline(r.dir, '.guardrails/baseline.json', ratchet({ version: 1, entries: [] }, first, true, baselineRules({})).baseline);
    expect((await arch9(r)).map((f) => [f.file, f.known])).toEqual([['public/old-a.png', true], ['public/old-b.png', true]]);

    put(r, { 'public/new-c.png': 'x' });
    const after = (await arch9(r)).map((f) => [f.file, f.known]).sort();
    expect(after).toEqual([['public/new-c.png', false], ['public/old-a.png', true], ['public/old-b.png', true]]);
  });

  it('ASSET-01 a baselined asset stays flagged because the baseline file itself is not a reference', async () => {
    const r = repo({});
    put(r, { 'public/old-a.png': 'x' });
    const first = checkAssets(r.ctx(), listFiles(r.dir)).violations;
    writeBaseline(r.dir, '.guardrails/baseline.json', ratchet({ version: 1, entries: [] }, first, true, baselineRules({})).baseline);
    expect(checkAssets(r.ctx(), listFiles(r.dir)).violations.map((v) => v.file)).toEqual(['public/old-a.png']);
  });

  it('ASSET-01 the fingerprint is asset:<path> and is stable when the file size changes', () => {
    const r = repo({});
    put(r, { 'public/old-a.png': 'x' });
    const before = checkAssets(r.ctx(), listFiles(r.dir)).violations[0].fingerprint;
    put(r, { 'public/old-a.png': 'a much longer body' });
    const after = checkAssets(r.ctx(), listFiles(r.dir)).violations[0];
    expect(after.fingerprint).toBe(before);
    expect(after.rule).toBe('ARCH-9');
  });
});
