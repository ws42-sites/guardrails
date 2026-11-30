import type { CheckContext } from '../types.js';
import { filesAt, listFiles, readText, showAt } from '../util.js';
import { stripComments } from '../strip-comments.js';

// A PR can make the project's own test job green while it runs nothing: point scripts.test at `true`,
// or exclude every test from the runner's config. These helpers find those edits so TEST-7 can ask for
// the config-approved label, the same as lowering a threshold.

const RUNNER_CONFIG = /^(vitest|vite|jest)\.(config|workspace)\.(ts|js|mjs|cjs|mts|cts|json)$/;
/** Settings where adding or changing an entry hides tests from the run. */
const HIDES_WHEN_GROWS = ['exclude', 'testPathIgnorePatterns', 'testIgnore', 'watchPathIgnorePatterns'];
/** Settings that pick the tests; dropping or swapping an entry hides tests. */
const HIDES_WHEN_SHRINKS = ['include', 'testMatch', 'testRegex'];
const LITERAL = /(['"`])(?:(?!\1)[^\\]|\\.)*\1/g;

/** The text after `key:` for every place the key is set: a bracketed value in full, else up to the next comma. */
function valuesOf(src: string, key: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(`(?<![\\w$.])(["']?)${key}\\1\\s*:\\s*`, 'g'))) {
    const start = (m.index ?? 0) + m[0].length;
    let end = start;
    if ('[{'.includes(src[start] ?? '')) {
      let depth = 0;
      for (end = start; end < src.length; end++) {
        if ('[{'.includes(src[end])) depth++;
        else if (']}'.includes(src[end]) && --depth === 0) { end++; break; }
      }
    } else {
      while (end < src.length && !',\n}'.includes(src[end])) end++;
    }
    out.push(src.slice(start, end).replace(/\s+/g, ' ').trim());
  }
  return out;
}

const LITERAL_OR_EMPTY = (x: string): boolean => /^\[\s*\]$/.test(x) || /(['"`])/.test(x);
const literals = (values: string[]): Set<string> => new Set(values.flatMap((s) => s.match(LITERAL) ?? []));

/** What changed in one runner config source, as short phrases. Empty when it only tightened or stayed put. */
export function runnerSettingChanges(before: string | null, after: string | null): string[] {
  const a = stripComments(before ?? '');
  const b = stripComments(after ?? '');
  const out: string[] = [];
  for (const key of [...HIDES_WHEN_GROWS, ...HIDES_WHEN_SHRINKS]) {
    const was = valuesOf(a, key);
    const now = valuesOf(b, key);
    if (was.join('|') === now.join('|')) continue;
    const grows = HIDES_WHEN_GROWS.includes(key);
    const wasLits = literals(was);
    const nowLits = literals(now);
    // A value that is not a plain list (a variable, a call) cannot be compared, so any change counts.
    const opaque = [...was, ...now].some((x) => !LITERAL_OR_EMPTY(x));
    if (opaque && now.length) out.push(`${key} changed`);
    else if (grows ? [...nowLits].some((x) => !wasLits.has(x)) : now.length > 0 && (!was.length || [...wasLits].some((x) => !nowLits.has(x))))
      out.push(`${key} ${grows ? 'now hides more tests' : 'now picks fewer tests'}`);
  }
  const was = valuesOf(a, 'passWithNoTests');
  const now = valuesOf(b, 'passWithNoTests');
  if (now.some((x) => x !== 'false') && !was.some((x) => x !== 'false')) out.push('passWithNoTests turned on');
  return out;
}

const scriptNames = (command: string): string[] => [...command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)].map((m) => m[1]);

function parse(src: string | null): { scripts?: Record<string, unknown>; jest?: Record<string, unknown> } | null {
  try { return src === null ? null : JSON.parse(src); } catch { return null; }
}

/** Every change that could hollow out the test run: package.json test scripts, jest settings, runner config files. */
export function testRunnerChanges(ctx: CheckContext, mb: string): { file: string; what: string }[] {
  const out: { file: string; what: string }[] = [];
  const oldPkg = parse(showAt(ctx.cwd, mb, 'package.json'));
  const newPkg = parse((() => { try { return readText(ctx.cwd, 'package.json'); } catch { return null; } })());
  if (oldPkg || newPkg) {
    const names = new Set(['test', ...scriptNames(ctx.config.tests.command)]);
    for (const n of names)
      if (oldPkg?.scripts?.[n] !== newPkg?.scripts?.[n] && (oldPkg?.scripts?.[n] !== undefined || newPkg?.scripts?.[n] !== undefined))
        out.push({ file: 'package.json', what: `scripts.${n} changed` });
    for (const what of runnerSettingChanges(oldPkg?.jest ? JSON.stringify(oldPkg.jest) : null, newPkg?.jest ? JSON.stringify(newPkg.jest) : null))
      out.push({ file: 'package.json', what: `jest ${what}` });
  }
  const names = new Set([...listFiles(ctx.cwd), ...filesAt(ctx.cwd, mb)].filter((f) => RUNNER_CONFIG.test(f.split('/').pop() ?? '')));
  for (const f of names) {
    const now = (() => { try { return readText(ctx.cwd, f); } catch { return null; } })();
    for (const what of runnerSettingChanges(showAt(ctx.cwd, mb, f), now)) out.push({ file: f, what });
  }
  return out;
}
