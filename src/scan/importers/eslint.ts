import { cite, readRepoText, sanitise } from '../evidence.js';
import { elementSpans, findProperties, isPlainObject, isUnreadable, opaqueOf, stringList, unreadableReason, type Hit, type Lit, type Span } from '../literal.js';
import type { Draft, Producer, Skipped } from '../schema.js';

const CONFIG = /^(?:\.eslintrc(?:\.(?:json|js|cjs))?|eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)|package\.json)$/;
const YAML = /^\.eslintrc\.ya?ml$/;
const YAML_REASON = 'YAML ESLint configs are not read yet, so any import rules in this one are not imported.';
const IMPORT_RULES = ['import/no-restricted-paths', 'import-x/no-restricted-paths'];
const SELF_ENFORCED = ['no-restricted-imports', '@nx/enforce-module-boundaries', 'boundaries/element-types'];
const SCOPE_KEYS = ['files', 'ignores', 'excludedFiles'];

const list = (gs: string[]) => (gs.length <= 3 ? gs.join(', ') : `${gs.slice(0, 3).join(', ')} and ${gs.length - 3} more`);
const hasControl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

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
    const full = prefix ? `${prefix}/${s}` : s;
    for (const g of /[*?{}[\]]/.test(s) ? [full] : [full, `${full}/**`]) if (!out.includes(g)) out.push(g);
  }
  return out;
}

export const eslintRules: Producer = {
  name: 'eslint',
  run(ctx) {
    const proposals: Draft[] = [];
    const skipped: Skipped[] = [];
    const notes: string[] = [];
    let partial = false;
    let zoneNo = 0;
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
      const { hits, error } = findProperties(text, [...IMPORT_RULES, ...SELF_ENFORCED], /\.json$/.test(base) || base === '.eslintrc');
      if (error) {
        skip(top, base === '.eslintrc' ? YAML_REASON : `This file could not be read as plain data (${error}), so none of its rules are imported.`);
        continue;
      }
      const zones = (hit: Hit, opts: Lit | undefined) => {
        if (opts === undefined) return;
        if (!isPlainObject(opts) || opaqueOf(opts).length) return skip(hit, `The options of ${hit.key} are not plain data.`);
        const { zones: zoneList, basePath } = opts;
        if (zoneList === undefined) return;
        if (!Array.isArray(zoneList)) return skip(hit, `The zones of ${hit.key} are not a plain list.`);
        if (basePath !== undefined && typeof basePath !== 'string') return skip(hit, `The basePath of ${hit.key} is not plain text.`);
        const bp = (basePath ?? '').replace(/^\.\//, '').replace(/\/+$/, '').replace(/^\.$/, '');
        const bad = bp.startsWith('/') || /^[A-Za-z]:/.test(bp) || bp.split('/').includes('..') || hasControl(bp);
        if (bad) return skip(hit, `The basePath of ${hit.key} is absolute or leaves the project, so its zones are not imported.`);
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
          const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
          if (!evidence) return;
          zoneNo++;
          const msg = typeof zone.message === 'string' && sanitise(zone.message, 160) ? sanitise(zone.message, 160) : `Imports from ${list(target)} to ${list(from)} are blocked by your ESLint ${hit.key} rule`;
          proposals.push({
            kind: 'architecture.forbidden',
            source: 'imported',
            confidence: 'high',
            recommended: true,
            tool: 'eslint',
            title: `Block imports from ${list(target)} to ${list(from)} (ESLint ${hit.key} zone ${zoneNo}).`,
            detail: 'An exact translation of the zone, which your team already enforces. Guardrails never applies boundaries to tests.',
            evidence: [evidence],
            fragment: { name: `eslint:no-restricted-paths:${zoneNo}`, from: target, to: from, message: `${msg} (from ${file} line ${span.line})` },
          });
        });
      };
      for (const hit of hits) {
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
        if (// Only an object that carries rules (a flat entry or an override) can scope them; package.json's own "files" is not a scope.
        hit.enclosing.some((keys) => keys.includes('rules') && keys.some((k) => SCOPE_KEYS.includes(k)))) {
          skip(hit, `${hit.key} applies only to some files ("files" or "ignores" narrows it), so it is not imported.`);
          continue;
        }
        zones(hit, Array.isArray(v) ? v[1] : undefined);
      }
    }
    return { proposals, skipped, notes, partial };
  },
};
