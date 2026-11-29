import { cite, readRepoText, sanitise } from '../evidence.js';
import { elementSpans, findProperties, isPlainObject, isUnreadable, opaqueOf, stringList, unreadableReason, type Lit, type Span } from '../literal.js';
import type { Draft, Producer, Skipped } from '../schema.js';

const CONFIG = /^\.dependency-cruiser\.(?:js|cjs|mjs|json|jsonc)$/;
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

function translateAll(patterns: string[]): Translation {
  const globs: string[] = [];
  for (const p of patterns) {
    const t = regexToGlobs(p);
    if ('why' in t) return t;
    for (const g of t.globs) if (!globs.includes(g)) globs.push(g);
  }
  return { globs };
}

const list = (gs: string[]) => (gs.length <= 3 ? gs.join(', ') : `${gs.slice(0, 3).join(', ')} and ${gs.length - 3} more`);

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
    return rule.severity === undefined ? 'severity is not set, so dependency-cruiser treats it as a warning' : 'severity is not "error", so the rule stays in dependency-cruiser';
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
      const { hits, error } = findProperties(text, ['forbidden', 'extends'], /\.jsonc?$/.test(file));
      if (error) {
        skip({ line: 1, endLine: 1 }, `This file could not be read as plain data (${error}), so none of its rules are imported.`);
        continue;
      }
      for (const hit of hits) {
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
          if (typeof r === 'string') return skip(span, `Rule ${i + 1} stays in dependency-cruiser: ${r}.`);
          const evidence = cite(ctx.cwd, file, span.line, span.endLine, text);
          if (!evidence) return;
          const label = r.name ? sanitise(r.name, 60) : `#${i + 1}`;
          const slug = (r.name ?? String(i + 1)).replace(/[^A-Za-z0-9:_.-]+/g, '-');
          const msg = r.comment ? sanitise(r.comment, 160) : `Imports from ${list(r.from)} to ${list(r.to)} are not allowed`;
          proposals.push({
            kind: 'architecture.forbidden',
            source: 'imported',
            confidence: 'high',
            recommended: true,
            tool: 'dependency-cruiser',
            title: `Block imports from ${list(r.from)} to ${list(r.to)} (dependency-cruiser rule "${label}").`,
            detail: 'An exact translation of the rule, which your team already enforces. Guardrails never applies boundaries to tests.',
            evidence: [evidence],
            fragment: {
              name: `dependency-cruiser:${slug}`.slice(0, 120),
              from: r.from,
              to: r.to,
              ...(r.except ? { except: r.except } : {}),
              message: `${msg} (from ${file} line ${span.line})`,
            },
          });
        });
      }
    }
    return { proposals, skipped, notes, partial };
  },
};
