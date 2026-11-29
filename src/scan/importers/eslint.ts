import { cite, readRepoText, sanitise } from '../evidence.js';
import { elementSpans, findProperties, isPlainObject, isUnreadable, opaqueOf, stringList, unreadableReason, type Hit, type Lit, type Span } from '../literal.js';
import { canonicalJson, type Draft, type Producer, type ScanContext, type Skipped } from '../schema.js';
import { hasControl, ignoreGlobs, sameGlobMeaning, type Exemption } from './eslint-ignores.js';
import { anyMatch, list, sourceFiles, stableId } from './exempt.js';

const CONFIG = /^(?:\.eslintrc(?:\.(?:json|js|cjs))?|eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)|package\.json)$/;
const YAML = /^\.eslintrc\.ya?ml$/;
const YAML_REASON = 'YAML ESLint configs are not read yet, so any import rules in this one are not imported.';
const IMPORT_RULES = ['import/no-restricted-paths', 'import-x/no-restricted-paths'];
const SELF_ENFORCED = ['no-restricted-imports', '@nx/enforce-module-boundaries', 'boundaries/element-types'];
const SCOPE_KEYS = ['files', 'ignores', 'excludedFiles'];

/** A literal as plain JSON, so two settings can be compared; an unreadable part only equals one with the same reason. */
function plain(v: Lit): unknown {
  if (isUnreadable(v)) return { unreadable: unreadableReason(v) };
  if (Array.isArray(v)) return v.map(plain);
  if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

// "**/*", "**/*.ts" and "**/*.{ts,tsx}": the shapes typescript-eslint's flat config puts on a block of rules.
const EVERY_FILE = /^\*\*\/\*(?:\.(\w+)|\.\{(\w+(?:,\w+)*)\})?$/;

/** The globs of a "files" scope when every one is a whole-project shape (see EVERY_FILE); null for anything else. */
function everyFileShapes(files: Lit | undefined): RegExpExecArray[] | null {
  const list = Array.isArray(files) ? files : [files];
  if (!list.length || !list.every((g): g is string => typeof g === 'string')) return null;
  const shapes = list.map((g) => EVERY_FILE.exec(g));
  return shapes.every((m): m is RegExpExecArray => m !== null) ? shapes : null;
}

/** True when a "files" scope reaches every one of these files, so the rule applies to them exactly as if it had no scope. */
function filesCoverAll(files: Lit | undefined, checked: string[]): boolean {
  const shapes = everyFileShapes(files);
  return (
    shapes !== null &&
    checked.every((f) =>
      shapes.some((m) => {
        const exts = m[1] ? [m[1]] : m[2] ? m[2].split(',') : null;
        return !exts || exts.includes(f.slice(f.lastIndexOf('.') + 1));
      }))
  );
}

const RULE_KEYS = [...IMPORT_RULES, ...SELF_ENFORCED];
const IGNORE_KEYS = ['ignorePatterns', 'eslintIgnore', 'ignores', 'globalIgnores'];

/** A zone path as the globs that cover it: a plain path is the path and everything under it; a glob is kept as written. */
function zonePaths(value: Lit | undefined, prefix: string): string[] | string {
  const raw = stringList(value);
  if (!raw) return 'a zone path is not plain text';
  const out: string[] = [];
  for (const p of raw) {
    const s = p.replace(/^\.\//, '').replace(/\/+$/, '');
    if (s === '' || s === '.' || hasControl(s)) return 'a zone path is empty or holds control characters';
    if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('\\')) return 'a zone path is absolute or not portable';
    if (s.startsWith('!')) return 'a zone path is negated';
    if (s.split('/').includes('..')) return 'a zone path leaves the project with ".."';
    if (!sameGlobMeaning(s)) return 'it uses glob syntax Guardrails cannot translate exactly';
    const full = prefix ? `${prefix}/${s}` : s;
    for (const g of /[*?{}[\]]/.test(s) ? [full] : [full, `${full}/**`]) if (!out.includes(g)) out.push(g);
  }
  return out;
}

/** A flat-config entry with only "ignores" (and an optional "name") is global: it exempts files from every rule. */
const isGlobalEntry = (keys: string[]) => keys.includes('ignores') && keys.every((k) => k === 'ignores' || k === 'name');

/** The files ESLint skips for this config as globs (ignores, ignorePatterns, eslintIgnore, .eslintignore); `why` when one has no exact form. */
function readExemptions(ctx: ScanContext, base: string, hits: Hit[]): Exemption {
  const flat = /^eslint\.config\./.test(base);
  const globs: string[] = [];
  const add = (patterns: string[]): string | undefined => {
    const t = ignoreGlobs(patterns, flat ? 'flat' : 'gitignore');
    if ('why' in t) return t.why;
    for (const g of t.globs) if (!globs.includes(g)) globs.push(g);
    return undefined;
  };
  const pkg = base === 'package.json';
  for (const h of hits.filter((x) => IGNORE_KEYS.includes(x.key))) {
    const depth = h.enclosing.length;
    if (h.key === 'globalIgnores') {
      // ESLint 9.22's helper: always a global ignores entry, but only when it sits directly in the config array.
      if (!flat) continue;
      if (depth !== 0) return { why: '"globalIgnores" sits inside a nested section' };
    } else if (h.key === 'ignores') {
      // Inside a rule's options or a scoped entry, "ignores" is not a global exemption (a scoped one is judged per rule below).
      if (!flat || depth !== 1 || !isGlobalEntry(h.enclosing[0])) continue;
    } else if (flat || (h.key === 'eslintIgnore' && !pkg)) continue;
    else {
      const topLevel = h.key === 'eslintIgnore' ? depth === 1 : pkg ? depth === 2 && h.enclosing[0].includes('eslintConfig') : depth === 1;
      if (!topLevel) return { why: `"${h.key}" sits inside a nested section` };
    }
    if (isUnreadable(h.value)) return { why: `"${h.key}" ${unreadableReason(h.value)}` };
    const patterns = Array.isArray(h.value) && h.value.length === 0 ? [] : stringList(h.value);
    if (!patterns) return { why: `"${h.key}" is not a plain list of patterns` };
    const why = add(patterns);
    if (why) return { why };
  }
  if (!flat && ctx.files.includes('.eslintignore')) {
    const text = readRepoText(ctx.cwd, '.eslintignore');
    if (text === null) return { why: '.eslintignore was not read: it is a link, not a regular file, or over 1 MB' };
    const why = add(text.split(/\r?\n/));
    if (why) return { why };
  }
  return { globs };
}

export const eslintRules: Producer = {
  name: 'eslint',
  run(ctx) {
    const proposals: Draft[] = [];
    const skipped: Skipped[] = [];
    const notes: string[] = [];
    let partial = false;
    const seen = new Set<string>();
    const code = sourceFiles(ctx.files);
    for (const file of ctx.files.slice().sort()) {
      const base = file.split('/').pop() ?? '';
      if (!CONFIG.test(base) && !YAML.test(base)) continue;
      const nested = file.includes('/');
      const text = readRepoText(ctx.cwd, file);
      // Nested manifests are common in monorepos; only look at one that mentions a rule this importer knows.
      if (nested && text !== null && !/no-restricted-paths/.test(text)) continue;
      if (text === null) {
        if (!nested) {
          notes.push(`${file} was not read: it is a link, not a regular file, or over 1 MB.`);
          partial = true;
        }
        continue;
      }
      const skip = (span: Span, reason: string) => {
        const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
        if (evidence) skipped.push({ tool: 'eslint', reason: sanitise(reason, 300), evidence });
      };
      const top: Span = { line: 1, endLine: 1 };
      if (YAML.test(base)) {
        skip(top, YAML_REASON);
        continue;
      }
      const found = findProperties(text, [...RULE_KEYS, ...IGNORE_KEYS], /\.json$/.test(base) || base === '.eslintrc');
      const { error } = found;
      const hits = found.hits.filter((h) => RULE_KEYS.includes(h.key));
      if (error) {
        skip(top, base === '.eslintrc' ? YAML_REASON : `This file could not be read as plain data (${error}), so none of its rules are imported.`);
        continue;
      }
      // Files the team exempted from ESLint were never judged by its rule; each zone is compared with them below.
      const ex = readExemptions(ctx, base, found.hits);
      const zones = (hit: Hit, opts: Lit | undefined, fileScopes: (Lit | undefined)[]) => {
        if (opts === undefined) return;
        if (!isPlainObject(opts) || opaqueOf(opts).length) return skip(hit, `The options of ${hit.key} are not plain data.`);
        const { zones: zoneList, basePath } = opts;
        if (zoneList === undefined) return;
        if (!Array.isArray(zoneList)) return skip(hit, `The zones of ${hit.key} are not a plain list.`);
        if (basePath !== undefined && typeof basePath !== 'string') return skip(hit, `The basePath of ${hit.key} is not plain text.`);
        const bp = (basePath ?? '').replace(/^\.\//, '').replace(/\/+$/, '').replace(/^\.$/, '');
        const bad = bp.startsWith('/') || /^[A-Za-z]:/.test(bp) || bp.split('/').includes('..') || hasControl(bp);
        if (bad) return skip(hit, `The basePath of ${hit.key} is absolute or leaves the project, so its zones are not imported.`);
        if ('why' in ex) return skip(hit, `This config exempts some files from ESLint in a way Guardrails cannot translate exactly (${ex.why}), so its zones are not imported.`);
        const spans = elementSpans(zoneList);
        zoneList.forEach((zone, i) => {
          const span = spans[i] ?? hit;
          const refuse = (why: string) => skip(span, `This zone stays in ESLint: ${why}.`);
          if (isUnreadable(zone)) return refuse(`it ${unreadableReason(zone)}`);
          if (!isPlainObject(zone)) return refuse('it is not an object');
          if (opaqueOf(zone).length) return refuse(`it ${opaqueOf(zone)[0]}`);
          const other = Object.keys(zone).find((k) => !['target', 'from', 'message'].includes(k));
          // In ESLint "except" lists allowed imports; in Guardrails it lists exempt importers. They cannot be mapped exactly.
          if (other) return refuse(other === 'except' ? 'its "except" means allowed imports here, and Guardrails\' "except" means exempt importers' : `it uses "${other}"`);
          const target = zonePaths(zone.target, bp);
          if (typeof target === 'string') return refuse(target);
          const from = zonePaths(zone.from, bp);
          if (typeof from === 'string') return refuse(from);
          // ESLint lints a zone's target; when it ignores every file there, the rule never ran and importing it would block what ESLint never did.
          const checked = code.filter((f) => anyMatch([f], target));
          // A "files" list such as **/*.ts only narrows the zone when it leaves out files the zone covers.
          if (fileScopes.some((fs) => !filesCoverAll(fs, checked))) return refuse('its "files" list leaves out some of the files it checks, so it applies only to some files');
          if (ex.globs.length && checked.length && checked.every((f) => anyMatch([f], ex.globs))) return refuse('ESLint ignores all of these files');
          const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
          if (!evidence) return;
          const name = `eslint:no-restricted-paths:${stableId(target, from)}`;
          // The same zone written twice (or under both rule names) is one rule.
          if (seen.has(name)) return;
          seen.add(name);
          // ESLint lints the zone's target, so files it ignores there were never judged; they become exceptions only if the zone reaches them.
          const exempted = ex.globs.length > 0 && anyMatch(code.filter((f) => anyMatch([f], target)), ex.globs);
          const msg = typeof zone.message === 'string' && sanitise(zone.message, 160) ? sanitise(zone.message, 160) : `Imports from ${list(target)} to ${list(from)} are blocked by your ESLint ${hit.key} rule`;
          proposals.push({
            kind: 'architecture.forbidden',
            source: 'imported',
            confidence: 'high',
            recommended: true,
            tool: 'eslint',
            title: `Block imports from ${list(target)} to ${list(from)} (ESLint ${hit.key} zone).`,
            detail: `An exact translation of the zone, which your team already enforces. Guardrails never applies boundaries to tests.${exempted ? ` Files ESLint ignores (${list(ex.globs)}) are listed as exceptions, because it never checked them.` : ''}`,
            evidence: [evidence],
            fragment: { name, from: target, to: from, ...(exempted ? { except: ex.globs } : {}), message: `${msg} (from ${file} line ${span.line})` },
          });
        });
      };
      // ESLint applies one setting per file, so a rule set twice to different values cannot be imported as either.
      const settingOf = (h: Hit) => canonicalJson(plain(h.value));
      const conflicted = new Set(
        [...new Set(hits.map((h) => h.key))].filter((k) => {
          const same = hits.filter((h) => h.key === k);
          return same.length > 1 && new Set(same.map(settingOf)).size > 1 && (!nested || IMPORT_RULES.includes(k));
        }),
      );
      for (const hit of hits) {
        if (conflicted.has(hit.key)) {
          skip(hit, `${hit.key} is set more than once in this config; Guardrails cannot tell which setting wins.`);
          continue;
        }
        const v = hit.value;
        const sev = Array.isArray(v) ? v[0] : v;
        if (isUnreadable(v) || isUnreadable(sev)) {
          skip(hit, `The setting for ${hit.key} is not plain data (it ${unreadableReason((isUnreadable(v) ? v : sev) as never)}).`);
          continue;
        }
        const level = sev === 'error' || sev === 2 ? 'error' : sev === 'warn' || sev === 1 ? 'warn' : sev === 'off' || sev === 0 ? 'off' : 'unknown';
        if (level === 'off') continue;
        if (level === 'unknown') {
          skip(hit, `The severity of ${hit.key} is not plain data.`);
          continue;
        }
        if (nested) {
          if (IMPORT_RULES.includes(hit.key)) skip(hit, `${hit.key} is in a config below the project root. Its paths are relative to that folder, so it is not imported.`);
          continue;
        }
        if (SELF_ENFORCED.includes(hit.key)) {
          skip(hit, `ESLint enforces ${hit.key} itself; Guardrails proposes locking the ESLint config instead.`);
          continue;
        }
        if (level === 'warn') {
          skip(hit, `${hit.key} is set to warn, so ESLint keeps it as a warning.`);
          continue;
        }
        // Only an object that carries rules (a flat entry or an override) can scope them; package.json's own "files" is not a scope.
        const scoped = hit.enclosing.flatMap((keys, i) => (keys.includes('rules') && keys.some((k) => SCOPE_KEYS.includes(k)) ? [{ keys, files: hit.scopes[i]?.files }] : []));
        // "ignores" or "excludedFiles" always narrow; a "files" list narrows unless it is a whole-project shape (checked per zone below).
        if (scoped.some((x) => x.keys.some((k) => SCOPE_KEYS.includes(k) && k !== 'files') || everyFileShapes(x.files) === null)) {
          skip(hit, `${hit.key} applies only to some files ("files" or "ignores" narrows it), so it is not imported.`);
          continue;
        }
        zones(hit, Array.isArray(v) ? v[1] : undefined, scoped.map((x) => x.files));
      }
    }
    return { proposals, skipped, notes, partial };
  },
};
