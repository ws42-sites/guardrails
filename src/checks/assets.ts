import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { CheckContext, CheckOutput, Metric, Violation } from '../types.js';
import { diffAgainst, listFiles, matchesAny, readText, violation } from '../util.js';

const MAX_CORPUS_BYTES = 1 << 20;
const BINARY_PROBE = 8192;
const ASSET_ROOTS = new Set(['public', 'static', 'assets']);
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'poetry.lock', 'composer.lock', 'Gemfile.lock']);
// Characters a file name or path segment may hold. Unicode-aware so "café.png" and CJK names match.
const CLS = String.raw`\p{L}\p{N}\p{M}_@%~+.-`;
// Text that follows a built path or name: "${", "#{", "{{", "{}", "{name}", printf specifiers, or a quote then a
// concatenation ("+", Jinja "~", PHP ". $", ".concat(", ".format("). "*" counts too, for folders and globs only.
const DYN = String.raw`\$\{|#\{|\{\{|\{\}|\{[\w.-]+\}|%\d{0,2}[sd](?!\w)|["'\x60]\s*(?:\+|~|\.\s*\$|\.concat\(|\.format\()`;
const MIN_STEM = 4;
const MIN_EXTLESS = 4;
const MAX_PREFIX = 80;

/** What a set of files mentions. Each key keeps the first file that said it. */
interface Mentions {
  names: Map<string, string>;
  folders: Map<string, string>;
  /** Unqualified name prefixes built at run time ("icon-" from `icon-${n}`). */
  stems: Map<string, string>;
  /** Folder-qualified prefixes ("img/sp-"), which may be short because the folder gives context. */
  pathStems: Map<string, string>;
  /** Trailing parts of names built at run time ("-icon.svg" from `${n}-icon.svg`). */
  suffixes: Map<string, string>;
  /** Quoted paths and directory directives: "public/gallery", "uploads", "fonts/inter-regular". */
  dirs: Map<string, string>;
  /** Folders named by a directive such as go:embed or require_tree, which may name an asset root itself. */
  rootDirs: Map<string, string>;
  /** Quoted globs by extension: all pngs for "**" + "/*.png", or those under a prefix for "public/**" + "/*.png". */
  globExts: Map<string, string>;
  globPrefixes: { prefix: string; ext: string; file: string }[];
}
const emptyMentions = (): Mentions => ({
  names: new Map(), folders: new Map(), stems: new Map(), pathStems: new Map(), suffixes: new Map(),
  dirs: new Map(), rootDirs: new Map(), globExts: new Map(), globPrefixes: [],
});

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const norm = (s: string): string => s.normalize('NFC').toLowerCase();
const extOf = (p: string): string => {
  const b = base(p);
  const i = b.lastIndexOf('.');
  return i < 0 ? '' : b.slice(i + 1).toLowerCase();
};

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The ways code names an asset's folder: relative to each asset root, with the root, and the root alone (no trailing slash). */
function folderInfo(path: string): { rel: string[]; withRoot: string[]; rootName: string | null } {
  const parts = path.toLowerCase().split('/').slice(0, -1);
  const rel = new Set<string>();
  const withRoot = new Set<string>();
  let rootName: string | null = null;
  parts.forEach((part, i) => {
    if (!ASSET_ROOTS.has(part)) return;
    const inner = parts.slice(i + 1);
    if (!inner.length) { rootName = part; return; }
    for (const r of runs(inner)) rel.add(r);
    withRoot.add(parts.slice(i).join('/'));
  });
  // An asset matched by a custom glob has no conventional root, so use its whole folder.
  if (!rel.size && !rootName && parts.length) rel.add(parts.join('/'));
  return { rel: [...rel], withRoot: [...withRoot], rootName };
}

/** Every trailing run of a path: "a/b/c" gives "a/b/c", "b/c", "c". */
function runs(segs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < segs.length; i++) out.push(segs.slice(i).join('/'));
  return out;
}

const note = (m: Map<string, string>, key: string, file: string): void => {
  if (key && !m.has(key)) m.set(key, file);
};

/** Tidy a quoted path or directive token: no "all:", "./" or "../" lead, no edge slashes. Empty when it is not a plain path. */
function cleanPath(raw: string): string {
  const p = raw.replace(/^all:/, '');
  if (/[${}*?<>=:]/.test(p)) return '';
  return p.replace(/^(?:\.{1,2}\/)+/, '').replace(/^\/+|\/+$/g, '');
}

/** Builds the one-pass scanner. Patterns start only at token starts and are length-bounded, so a long unbroken run of text cannot backtrack. */
function makeScanner(exts: string[], spaced: Set<string>) {
  const extAlt = exts.map((e) => e.replace(/[^a-z0-9]/g, '')).join('|');
  const nameRe = new RegExp(String.raw`(?<![${CLS}])[${CLS}]{1,255}\.(?:${extAlt})(?![\w%-])`, 'gu');
  const pathRe = new RegExp(String.raw`(?<![${CLS}])((?:[${CLS}]{1,200}/){0,8})([${CLS}]{0,200})(?=${DYN}|\*)`, 'gu');
  const suffixRe = new RegExp(String.raw`(?:\$\{[^}\n]{0,100}\}|#\{[^}\n]{0,100}\}|\{\{[^}\n]{0,100}\}\}|\{[\w.-]{0,50}\}|%\d{0,2}[sd]|\+\s*["'\x60])([${CLS}]{1,200}\.(?:${extAlt}))(?![\w%-])`, 'gu');
  const extHit = new RegExp(String.raw`\.(?:${extAlt})(?![\w%-])`, 'gu');
  const quoteRe = /["'\x60]([^"'\x60\s]{1,200})["'\x60]/gu;
  const directiveRe = /(?:go:embed|require_tree|require_directory|readdir\w*|scandir|listdir|opendir|walkdir)\b([^\n]{0,300})/gu;
  const globRe = /\*\.(\{[a-z0-9,]+\}|[a-z0-9]+)$/u;
  const delimiters = new Set([' ', '/', '"', "'", '(', '=', '>', ',', '`']);

  return function scan(text: string, file: string, into: Mentions, self: string | null = null): void {
    const lower = norm(text);
    for (const m of lower.matchAll(nameRe)) {
      if (m[0] !== self) note(into.names, m[0], file);
      if (m[0].includes('%')) {
        try { note(into.names, decodeURIComponent(m[0]), file); } catch { /* a stray % is not an encoding */ }
      }
    }
    // A name with spaces is not one token. Look back from each extension hit for a known one, so cost follows hits and not assets.
    if (spaced.size) {
      for (const h of lower.matchAll(extHit)) {
        const end = (h.index ?? 0) + h[0].length;
        const win = lower.slice(Math.max(0, end - 255), end);
        for (let j = win.length - 1, n = 0; j >= 0 && n < 40; j--) {
          if (!delimiters.has(win[j])) continue;
          n++;
          const cand = win.slice(j + 1);
          if (spaced.has(cand) && cand !== self) note(into.names, cand, file);
        }
      }
    }
    // "avatars/${n}", '/avatars/' + name, avatars/{name}, avatars/*, and partial names such as "img/sp-%02d".
    for (const m of lower.matchAll(pathRe)) {
      const segs = m[1].split('/').filter(Boolean);
      const stem = m[2];
      if (!stem && !segs.length) continue;
      if (stem.length >= MIN_STEM) note(into.stems, stem, file);
      for (const r of runs(segs)) note(stem ? into.pathStems : into.folders, stem ? `${r}/${stem}` : `${r}/`, file);
    }
    // `${name}-icon.svg`: the fixed tail of a built name. A bare extension would match everything, so the tail needs a real stem.
    for (const m of lower.matchAll(suffixRe)) {
      if (m[1].lastIndexOf('.') >= 3) note(into.suffixes, m[1], file);
    }
    // Quoted paths: a directory read at run time, an extensionless font or clip, a glob by extension.
    const ignoreFile = /ignore$|^\.gitattributes$/.test(base(file));
    for (const m of lower.matchAll(quoteRe)) {
      const raw = m[1];
      const g = globRe.exec(raw);
      if (g) {
        // Ignore files list globs to exclude, not to use.
        if (ignoreFile) continue;
        const lead = cleanPath(raw.slice(0, raw.indexOf('*')));
        for (const ext of g[1].replace(/[{}]/g, '').split(',')) {
          if (!exts.includes(ext)) continue;
          if (!lead) note(into.globExts, ext, file);
          else into.globPrefixes.push({ prefix: `${lead}/`, ext, file });
        }
        continue;
      }
      const p = cleanPath(raw);
      if (p) for (const r of runs(p.split('/').slice(-8))) note(into.dirs, r, file);
    }
    for (const m of lower.matchAll(directiveRe)) {
      for (const tok of m[1].split(/[\s,()'"\x60;[\]]+/)) {
        const p = cleanPath(tok);
        if (!p) continue;
        note(into.rootDirs, p, file);
        for (const r of runs(p.split('/').slice(-8))) note(into.dirs, r, file);
      }
    }
  };
}

/** ARCH-9: assets (images, fonts, media) that no code, markup or config references any more. */
export function checkAssets(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const cfg = ctx.config;
  if (!cfg.assets.enabled || cfg.rules['ARCH-9'] === 'off') return { violations: [] };

  const exts = [...new Set(Object.values(cfg.assets.extensions).flat().map((e) => e.toLowerCase()))];
  if (!exts.length) return { violations: [] };
  const extSet = new Set(exts);
  const isAssetExt = (f: string): boolean => extSet.has(extOf(f));
  const isTestSide = (f: string): boolean => matchesAny(f, cfg.tests.globs) || matchesAny(f, cfg.tests.helperGlobs);
  const fontOrMedia = new Set([...cfg.assets.extensions.fonts, ...cfg.assets.extensions.media].map((e) => e.toLowerCase()));

  // Fixtures and test folders are not shipped art (ARCH-6 covers fixtures).
  const assets = files.filter((f) => isAssetExt(f) && matchesAny(f, cfg.assets.globs) && !matchesAny(f, cfg.fixtures.globs) && !isTestSide(f));
  if (!assets.length) return { violations: [] };
  const assetSet = new Set(assets);

  // The baseline and feedback log name every flagged asset, and the config lists globs, not uses: none of them can keep an asset alive.
  const own = new Set([cfg.baselineFile, cfg.feedback.logFile, 'guardrails.config.json', 'guardrails.md']);
  const spaced = new Set(assets.map((a) => norm(base(a))).filter((b) => b.includes(' ')));
  const scan = makeScanner(exts, spaced);

  const main = emptyMentions();
  const tests = emptyMentions();
  let skippedLarge = 0;
  for (const f of files) {
    // An SVG can pull in a bitmap or a font, so a shipped SVG is read like source. Other assets are opaque.
    const readableAsset = extOf(f) === 'svg' && assetSet.has(f);
    if ((isAssetExt(f) && !readableAsset) || LOCKFILES.has(base(f)) || own.has(f)) continue;
    let bytes: number;
    try { bytes = statSync(join(ctx.cwd, f)).size; } catch { continue; }
    if (bytes > MAX_CORPUS_BYTES) { skippedLarge++; continue; }
    let text: string;
    try { text = readText(ctx.cwd, f); } catch { continue; }
    if (text.slice(0, BINARY_PROBE).includes('\0')) continue;
    scan(text, f, isTestSide(f) ? tests : main, readableAsset ? norm(base(f)) : null);
  }

  const referencedBy = (a: string, m: Mentions): string | null => {
    const name = norm(base(a));
    // Retina variants ("logo@2x.png") are resolved by the bundler from the plain name.
    const plain = name.replace(/@\d+x(?=\.[^.]+$)/, '');
    for (const n of new Set([name, plain])) {
      let encoded = n;
      try { encoded = encodeURI(n).toLowerCase(); } catch { /* lone surrogate in a name: no encoded form */ }
      const hit = m.names.get(n) ?? m.names.get(encoded);
      if (hit) return hit;
    }
    const info = folderInfo(a);
    const folderKeys = [...info.rel, ...info.withRoot, ...(info.rootName ? [info.rootName] : [])].map((k) => `${k}/`);
    for (const k of folderKeys) {
      const hit = m.folders.get(k);
      if (hit) return hit;
    }
    const top = Math.min(plain.length, MAX_PREFIX);
    for (let len = 1; len <= top; len++) {
      const prefix = plain.slice(0, len);
      for (const k of folderKeys) {
        const hit = m.pathStems.get(k + prefix);
        if (hit) return hit;
      }
      const hit = len >= MIN_STEM ? m.stems.get(prefix) : undefined;
      if (hit) return hit;
    }
    for (let i = 0; i < plain.length; i++) {
      const hit = m.suffixes.get(plain.slice(i));
      if (hit) return hit;
    }
    for (const k of [...info.rel, ...info.withRoot]) {
      const hit = m.dirs.get(k);
      if (hit) return hit;
    }
    const rootHit = info.rootName ? m.rootDirs.get(info.rootName) : undefined;
    if (rootHit) return rootHit;
    const ext = extOf(a);
    // A font or clip is often named without its extension ("/clip", "fonts/inter-regular").
    if (fontOrMedia.has(ext)) {
      const stem = plain.slice(0, plain.length - ext.length - 1);
      const hit = stem.length >= MIN_EXTLESS ? m.dirs.get(stem) : undefined;
      if (hit) return hit;
    }
    const lowerPath = a.toLowerCase();
    return m.globExts.get(ext) ?? m.globPrefixes.find((g) => g.ext === ext && lowerPath.includes(g.prefix))?.file ?? null;
  };

  const flagged: { path: string; bytes: number; testFile: string | null }[] = [];
  for (const a of assets) {
    if (matchesAny(a, cfg.assets.keep) || referencedBy(a, main)) continue;
    let bytes = 0;
    try { bytes = statSync(join(ctx.cwd, a)).size; } catch { /* listed but gone: size 0 */ }
    flagged.push({ path: a, bytes, testFile: referencedBy(a, tests) });
  }

  const removedBy = flagged.length && ctx.base ? lastReferenceRemovals(ctx, flagged.map((f) => f.path), scan, referencedBy, isAssetExt) : new Map<string, string>();
  // A file too big to read could be the one that uses the asset, so say so rather than present the finding as certain.
  const unread = skippedLarge ? ` ${skippedLarge} file${skippedLarge === 1 ? '' : 's'} over 1 MB ${skippedLarge === 1 ? 'was' : 'were'} not read, so check them before deleting.` : '';
  const violations: Violation[] = flagged.map((f) => {
    const detail = f.testFile ? `${size(f.bytes)}; only tests reference it (${f.testFile})` : size(f.bytes);
    const gone = removedBy.get(f.path);
    return violation('ARCH-9', f.path, `is not referenced by any code, markup or config (${detail}).${gone ? ` This PR removed its last reference (${gone}).` : ''}${unread}`, `asset:${f.path}`);
  });

  // No metrics for a clean run: reports stay quiet unless there is something to say.
  if (!flagged.length) return { violations: [] };
  const metrics: Metric[] = [
    { name: 'assets.total', value: assets.length },
    { name: 'assets.unused', value: flagged.length },
    { name: 'assets.unusedBytes', value: flagged.reduce((n, f) => n + f.bytes, 0) },
    { name: 'assets.skippedLargeFiles', value: skippedLarge },
  ];
  return { violations, metrics };
}

/** Diff mode: for each unused asset, the first file where this PR removed a line that would have referenced it. Built once, then looked up. */
function lastReferenceRemovals(
  ctx: CheckContext,
  unused: string[],
  scan: ReturnType<typeof makeScanner>,
  referencedBy: (a: string, m: Mentions) => string | null,
  isAssetExt: (f: string) => boolean,
): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const removed = emptyMentions();
    for (const [f, d] of Object.entries(diffAgainst(ctx.cwd, ctx.base as string))) {
      // A deleted image diffs as binary noise. Only text that used to name an asset matters.
      if (!d.removed.length || isAssetExt(f)) continue;
      scan(d.removed.join('\n'), f, removed);
    }
    for (const a of unused) {
      const hit = referencedBy(a, removed);
      if (hit) out.set(a, hit);
    }
  } catch {
    /* no diff available: the plain message is still right */
  }
  return out;
}
