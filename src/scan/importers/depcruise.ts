import { cite, readRepoText, sanitise } from '../evidence.js';
import { elementSpans, findProperties, isPlainObject, isUnreadable, opaqueOf, stringList, unreadableReason, type Hit, type Lit, type Span } from '../literal.js';
import type { Draft, Producer, Skipped } from '../schema.js';
import { MAX_EXEMPT, anyMatch, list, mayOverlap, sourceFiles, stableId, union } from './exempt.js';

const CONFIG = /^\.dependency-cruiser\.(?:js|cjs|mjs|json|jsonc)$/;
const BACKSLASH = String.fromCharCode(92);
const PLAIN = /^(?:[A-Za-z0-9_@/-]|\\[.\-/@])+$/;
const MAX_ALTERNATIVES = 20;

export type Translation = { globs: string[] } | { why: string };

// Only a pattern that means exactly the same thing as its globs is translated; a looser guess would block or allow the wrong files.
function bodyToGlobs(body: string, ending: 'prefix' | 'exact' | 'either'): Translation {
  let b = body;
  let end: 'prefix' | 'exact' | 'either' | 'folder' = ending;
  if (/\/\.[+*]$/.test(b)) {
    if (end === 'either') return { why: 'the pattern mixes ".+" with a "(/|$)" ending' };
    b = b.slice(0, -2);
    end = 'folder';
  }
  let out = '';
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    if (c === '\\' && /[.\-/@]/.test(b[i + 1] ?? '')) {
      out += b[i + 1];
      i++;
    } else if (c === '[') {
      if (!b.startsWith('[^/]+', i)) return { why: 'the pattern uses a character class' };
      const next = b[i + 5];
      if ((out !== '' && !out.endsWith('/')) || (next !== undefined && next !== '/')) return { why: 'the pattern uses [^/]+ for part of a folder name, not a whole one' };
      out += '*';
      i += 4;
    } else if (/[A-Za-z0-9_@/-]/.test(c)) out += c;
    else return { why: c === '.' ? 'the pattern uses an unescaped "." (any character)' : `the pattern uses "${c}", which has no exact glob form` };
  }
  if (out === '' || out === '/' || out.startsWith('/')) return { why: 'the pattern does not name a path inside the project' };
  const slash = out.endsWith('/');
  if (end === 'exact') return slash ? { why: 'the pattern ends with a folder slash and an end anchor' } : { globs: [out] };
  if (end === 'folder' || (end === 'prefix' && slash)) return { globs: [`${slash ? out.slice(0, -1) : out}/**`] };
  if (end === 'either') return slash ? { why: 'the pattern has a slash before its "(/|$)" ending' } : { globs: [out, `${out}/**`] };
  // A prefix can stop mid-name ("^src/ui" also matches src/uikit), so both the name and its contents are covered.
  return { globs: out.endsWith('*') ? [`${out}*`] : [`${out}*`, `${out}*/**`] };
}

/** A dependency-cruiser regex as the globs that match exactly the same repo paths, or the plain reason it cannot be. */
export function regexToGlobs(re: string): Translation {
  if (!re.startsWith('^')) return { why: 'the pattern is not anchored with ^' };
  let body = re.slice(1);
  let ending: 'prefix' | 'exact' | 'either' = 'prefix';
  if (body.endsWith('(/|$)')) {
    body = body.slice(0, -5);
    ending = 'either';
  } else if (body.endsWith('$')) {
    body = body.slice(0, -1);
    ending = 'exact';
  }
  const open = body.indexOf('(');
  if (open < 0 && body.includes(')')) return { why: 'the pattern has an unbalanced group' };
  const close = body.indexOf(')', open);
  let bodies = [body];
  if (open >= 0) {
    if (close < 0) return { why: 'the pattern has an unbalanced group' };
    const inner = body.slice(open + 1, close).replace(/^\?:/, '');
    const alts = inner.split('|');
    if (alts.length > MAX_ALTERNATIVES) return { why: `the pattern lists more than ${MAX_ALTERNATIVES} alternatives` };
    if (!alts.every((a) => PLAIN.test(a))) return { why: 'the pattern has a group that is not a plain list of names' };
    bodies = alts.map((a) => body.slice(0, open) + a + body.slice(close + 1));
    if (bodies.some((x) => /[()]/.test(x))) return { why: 'the pattern has more than one group' };
  }
  const globs: string[] = [];
  for (const b of bodies) {
    const t = bodyToGlobs(b, ending);
    if ('why' in t) return t;
    for (const g of t.globs) if (!globs.includes(g)) globs.push(g);
  }
  return { globs };
}

// The hand-written form "(^|/)(dist|coverage)(/|$)": a folder or file with that name, at the project root or anywhere below it.
const ANY_DEPTH = '(^|/)';
function anyDepthToGlobs(rest: string): Translation {
  let body = rest;
  let end: 'either' | 'exact' | 'prefix' = 'prefix';
  if (body.endsWith('(/|$)')) {
    body = body.slice(0, -5);
    end = 'either';
  } else if (body.endsWith('$') && !body.endsWith(BACKSLASH + '$')) {
    body = body.slice(0, -1);
    end = 'exact';
  }
  const group = /^\((?:\?:)?(.*)\)$/.exec(body)?.[1];
  const alts = (group ?? body).split('|');
  if (alts.length > MAX_ALTERNATIVES) return { why: `the pattern lists more than ${MAX_ALTERNATIVES} alternatives` };
  if (!alts.every((a) => LITERAL.test(a))) return { why: 'the pattern is not a plain name or list of names' };
  const globs: string[] = [];
  for (const a of alts) {
    const name = a.replace(/\\(.)/g, '$1');
    const made = end === 'either' ? [`**/${name}`, `**/${name}/**`] : end === 'exact' ? [`**/${name}`] : [`**/${name}*`, `**/${name}*/**`];
    for (const g of made) if (!globs.includes(g)) globs.push(g);
  }
  return { globs };
}

const LITERAL = /^(?:[A-Za-z0-9_@-]|\\[.\-@])+$/;

/**
 * Like regexToGlobs, plus the unanchored form dependency-cruiser's own --init writes ("node_modules", "(dist|coverage)", "\.test\.ts$"):
 * a plain name with no "/" matches wherever one path segment contains it (or, with "$", ends with it).
 */
export function exclusionToGlobs(re: string): Translation {
  if (re.startsWith('^')) return regexToGlobs(re);
  if (re.startsWith(ANY_DEPTH)) return anyDepthToGlobs(re.slice(ANY_DEPTH.length));
  const ends = re.endsWith('$') && !re.endsWith('\\$');
  const body = ends ? re.slice(0, -1) : re;
  const group = /^\((?:\?:)?(.*)\)$/.exec(body)?.[1];
  // Outside a group, "gen|zzz$" ends only its last alternative, so one glob style cannot cover them all.
  if (ends && group === undefined && body.includes('|')) return { why: 'the pattern puts "$" after a list of names that is not in a group' };
  const alts = (group ?? body).split('|');
  if (alts.length > MAX_ALTERNATIVES) return { why: `the pattern lists more than ${MAX_ALTERNATIVES} alternatives` };
  if (!alts.every((a) => LITERAL.test(a))) return { why: 'the pattern is not anchored with ^ and is not a plain name or list of names' };
  const globs: string[] = [];
  for (const a of alts) {
    const name = a.replace(/\\(.)/g, '$1');
    for (const g of ends ? [`**/*${name}`] : [`**/*${name}*`, `**/*${name}*/**`]) if (!globs.includes(g)) globs.push(g);
  }
  return { globs };
}

function translateAll(patterns: string[], one: (re: string) => Translation = regexToGlobs): Translation {
  const globs: string[] = [];
  for (const p of patterns) {
    const t = one(p);
    if ('why' in t) return t;
    for (const g of t.globs) if (!globs.includes(g)) globs.push(g);
  }
  return { globs };
}


interface Exclusions {
  /** Files dependency-cruiser never saw, on either side of a dependency. */
  exclude: string[];
  /** Files it saw but did not follow into, so their own imports went unchecked. */
  follow: string[];
  /** When set, the only files it looked at. */
  include: string[] | null;
}

/** The exclusion settings under "options", as globs; otherwise the plain reason one of them has no exact form, and where it sits. */
function readExclusions(hits: Hit[]): Exclusions | { why: string; at: Hit } {
  const out: Exclusions = { exclude: [], follow: [], include: null };
  const seen = new Set<string>();
  // Only the options object counts: a reporter's own "filters" or a stray key deeper down says nothing about what was checked.
  for (const h of hits.filter((x) => x.enclosing.length === 2 && x.enclosing[0].includes('options'))) {
    const fail = (why: string) => ({ why, at: h });
    if (seen.has(h.key)) return fail(`"${h.key}" is set more than once`);
    seen.add(h.key);
    if (isUnreadable(h.value)) return fail(`"${h.key}" ${unreadableReason(h.value)}`);
    let v: Lit | undefined = h.value;
    if (isPlainObject(v) && !opaqueOf(v).length && Object.keys(v).every((k) => k === 'path')) v = v.path;
    const patterns = Array.isArray(v) && v.length === 0 ? [] : stringList(v);
    if (!patterns) return fail(`"${h.key}" is not a plain pattern or list of patterns`);
    const t = translateAll(patterns, exclusionToGlobs);
    if ('why' in t) return fail(`"${h.key}": ${t.why}`);
    if (t.globs.length > MAX_EXEMPT) return fail(`"${h.key}" lists too many patterns`);
    if (h.key === 'exclude') out.exclude = t.globs;
    else if (h.key === 'doNotFollow') out.follow = t.globs;
    else out.include = patterns.length ? t.globs : null;
  }
  return out;
}

interface Rule {
  name: string | undefined;
  comment: string | undefined;
  from: string[];
  to: string[];
  except: string[] | undefined;
}

function readRule(rule: Lit): Rule | string {
  if (isUnreadable(rule)) return `the rule ${unreadableReason(rule)}`;
  if (!isPlainObject(rule)) return 'the rule is not an object';
  const opaque = opaqueOf(rule);
  if (opaque.length) return `the rule ${opaque[0]}`;
  const other = Object.keys(rule).find((k) => !['name', 'comment', 'severity', 'from', 'to'].includes(k));
  if (other) return `the rule uses "${other}", which Guardrails does not translate`;
  if (rule.severity !== 'error')
    return rule.severity === undefined ? 'severity is not set, so dependency-cruiser treats it as a warning' : 'its severity is not "error", and Guardrails only imports rules that block';
  const side = (v: Lit | undefined, label: string, allowed: string[]): { path: Lit | undefined; pathNot: Lit | undefined } | string => {
    if (v === undefined) return `the rule has no "${label}"`;
    if (!isPlainObject(v) || opaqueOf(v).length) return `"${label}" is not a plain pattern list`;
    const k = Object.keys(v).find((x) => !allowed.includes(x));
    return k ? `"${label}" uses "${k}", which Guardrails does not translate` : { path: v.path, pathNot: v.pathNot };
  };
  const from = side(rule.from, 'from', ['path', 'pathNot']);
  if (typeof from === 'string') return from;
  const to = side(rule.to, 'to', ['path']);
  if (typeof to === 'string') return to;
  const fromPaths = from.path === undefined ? [] : stringList(from.path);
  const toPaths = stringList(to.path);
  const notPaths = from.pathNot === undefined ? null : stringList(from.pathNot);
  if (!fromPaths) return '"from.path" is not a plain pattern';
  if (!toPaths) return '"to" has no plain "path" pattern';
  if (from.pathNot !== undefined && !notPaths) return '"from.pathNot" is not a plain pattern';
  // An empty "from" means everything.
  const fromT = from.path === undefined ? { globs: ['**'] } : translateAll(fromPaths);
  if ('why' in fromT) return `"from.path": ${fromT.why}`;
  const toT = translateAll(toPaths);
  if ('why' in toT) return `"to.path": ${toT.why}`;
  let except: string[] | undefined;
  if (notPaths) {
    const t = translateAll(notPaths);
    if ('why' in t) return `"from.pathNot": ${t.why}`;
    except = t.globs;
  }
  return {
    name: typeof rule.name === 'string' ? rule.name : undefined,
    comment: typeof rule.comment === 'string' ? rule.comment : undefined,
    from: fromT.globs,
    to: toT.globs,
    except,
  };
}

export const depcruiseRules: Producer = {
  name: 'dependency-cruiser',
  run(ctx) {
    const proposals: Draft[] = [];
    const skipped: Skipped[] = [];
    const notes: string[] = [];
    let partial = false;
    for (const file of ctx.files.filter((f) => CONFIG.test(f.split('/').pop() ?? '')).sort()) {
      const text = readRepoText(ctx.cwd, file);
      if (text === null) {
        notes.push(`${file} was not read: it is a link, not a regular file, or over 1 MB.`);
        partial = true;
        continue;
      }
      const skip = (span: Span, reason: string) => {
        const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
        if (evidence) skipped.push({ tool: 'dependency-cruiser', reason: sanitise(reason, 300), evidence });
      };
      if (file.includes('/')) {
        skip({ line: 1, endLine: 1 }, 'This config is not at the project root. Its paths are relative to where it runs, so its rules are not imported.');
        continue;
      }
      const { hits, error } = findProperties(text, ['forbidden', 'extends', 'allowed'], /\.jsonc?$/.test(file));
      if (error) {
        skip({ line: 1, endLine: 1 }, `This file could not be read as plain data (${error}), so none of its rules are imported.`);
        continue;
      }
      // Files the team left out of dependency-cruiser were never checked; each rule is compared with them below.
      const ex = readExclusions(findProperties(text, ['exclude', 'doNotFollow', 'includeOnly'], /\.jsonc?$/.test(file)).hits);
      if ('why' in ex) {
        // Plain words and the exact line, so a newcomer knows what to change.
        skip(ex.at, `This config leaves some files out of dependency-cruiser in a way Guardrails cannot translate exactly (the "${ex.at.key}" setting on line ${ex.at.line}: ${ex.why}), so none of this config's rules are imported. Rewrite it as plain names, such as "(^|/)(dist|coverage)(/|$)", or keep these rules in dependency-cruiser.`);
        continue;
      }
      const code = sourceFiles(ctx.files);
      for (const hit of hits) {
        if (hit.key === 'allowed') {
          // Only the top-level list is the whitelist; a nested "allowed" belongs to something else.
          if (hit.enclosing.length <= 1) skip(hit, 'This config uses "allowed" rules (a whitelist of permitted imports). Guardrails does not import them, so they stay in dependency-cruiser.');
          continue;
        }
        if (hit.key === 'extends') {
          skip(hit, 'This config extends a preset. Preset rules are not imported.');
          continue;
        }
        if (!Array.isArray(hit.value)) {
          skip(hit, `The list of rules is not plain data${isUnreadable(hit.value) ? ` (it ${unreadableReason(hit.value)})` : ''}, so none of them are imported.`);
          continue;
        }
        const spans = elementSpans(hit.value);
        hit.value.forEach((rule, i) => {
          const span = spans[i] ?? hit;
          const r = readRule(rule);
          // Name the rule in every message, so a person can find it in their config.
          const which = isPlainObject(rule) && typeof rule.name === 'string' ? `"${sanitise(rule.name, 60)}"` : `${i + 1}`;
          if (typeof r === 'string') return skip(span, `Rule ${which} stays in dependency-cruiser: ${r}.`);
          const fromAll = code.filter((f) => anyMatch([f], r.from));
          const toAll = code.filter((f) => anyMatch([f], r.to));
          if (ex.include && [...fromAll, ...toAll].some((f) => !anyMatch([f], ex.include as string[]))) {
            return skip(span, `Rule ${which} stays in dependency-cruiser: some files it covers are outside its includeOnly setting, so it never checked them.`);
          }
          if (anyMatch(toAll, ex.exclude) || mayOverlap(r.to, ex.exclude)) {
            return skip(span, `Rule ${which} stays in dependency-cruiser: some files it protects are excluded there, and Guardrails cannot exempt the protected side.`);
          }
          // Skipped files and unfollowed modules never had their imports checked; only the importing side can be exempted.
          const exemptions = union(ex.exclude, ex.follow);
          const notImporters = r.except ?? [];
          const exempted = anyMatch(fromAll.filter((f) => !anyMatch([f], notImporters)), exemptions) || mayOverlap(r.from, exemptions);
          const except = exempted ? union(r.except, exemptions) : r.except;
          const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
          if (!evidence) return;
          const label = r.name ? sanitise(r.name, 60) : `#${i + 1}`;
          // A rule with no name is named by what it says, so reordering the list does not rename it.
          const slug = (r.name ?? stableId(r.from, r.to)).replace(/[^A-Za-z0-9:_.-]+/g, '-');
          const msg = r.comment ? sanitise(r.comment, 160) : `Imports from ${list(r.from)} to ${list(r.to)} are not allowed`;
          proposals.push({
            kind: 'architecture.forbidden',
            source: 'imported',
            confidence: 'high',
            recommended: true,
            tool: 'dependency-cruiser',
            title: `Block imports from ${list(r.from)} to ${list(r.to)} (dependency-cruiser rule "${label}").`,
            detail: `An exact translation of the rule, which your team already enforces. Guardrails never applies boundaries to tests.${exempted ? ` Files dependency-cruiser leaves out (${list(exemptions)}) are listed as exceptions, because it never checked them.` : ''}`,
            evidence: [evidence],
            fragment: {
              name: `dependency-cruiser:${slug}`.slice(0, 120),
              from: r.from,
              to: r.to,
              ...(except ? { except } : {}),
              message: `${msg} (from ${file} line ${span.line})`,
            },
          });
        });
      }
    }
    return { proposals, skipped, notes, partial };
  },
};
