import type { GuardrailsConfig } from '../config.js';
import { ruleInfo } from '../rules.js';
import type { CheckContext, CheckOutput, Metric, Mode, Violation } from '../types.js';
import { UNREAD_EXT } from '../languages.js';
import { BRIDGED, readBridged } from '../ropeline.js';
import { SOURCE_EXT, isProductFile, isTestFile, listFiles, violation } from '../util.js';

// Checkers that report a crash as an `error` metric, and the rule each one feeds.
const CHECKER_RULE: Record<string, string> = { knip: 'ARCH-3', duplication: 'ARCH-8', failsOnBase: 'TEST-11', ropeline: 'TEST-1' };

/** Languages ropeline actually read tests in, by the names UNREAD_EXT uses; an installed binary alone is not enough. */
function bridgedNames(ctx: CheckContext, files: string[]): Set<string> {
  const read = readBridged(ctx.cwd, ctx.config, files);
  if (!read || 'error' in read) return new Set();
  return new Set(Object.entries(read.language).filter(([f]) => read.byFile[f]?.length).map(([, lang]) => BRIDGED[lang]));
}

const languageOf = (f: string): string | undefined => {
  const ext = /\.([a-z0-9+]+)$/i.exec(f.slice(f.lastIndexOf('/') + 1))?.[1];
  return ext ? UNREAD_EXT[ext.toLowerCase()] : undefined;
};
const topOf = (f: string): string => (f.includes('/') ? `${f.slice(0, f.indexOf('/'))}/` : f);
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * CHECK-1: code in languages the rules cannot read. Blocks when nothing in the project is readable,
 * because a PASS there checked nothing; warns when part of it is. A language whose tests ropeline
 * reads only warns: its tests are checked, its code is not.
 */
export function checkLanguages(ctx: CheckContext, files = listFiles(ctx.cwd)): CheckOutput {
  const read = files.filter((f) => SOURCE_EXT.test(f) && (isProductFile(ctx.config, f) || isTestFile(ctx.config, f))).length;
  const bridged = bridgedNames(ctx, files);
  const byLanguage = new Map<string, string[]>();
  for (const f of files) {
    const lang = languageOf(f);
    if (!lang) continue;
    // Push onto the existing list: copying it for every file made a big single-language repo quadratic.
    const list = byLanguage.get(lang);
    if (list) list.push(f);
    else byLanguage.set(lang, [f]);
  }
  const acknowledged = new Set(ctx.config.coverage.acknowledged.map((n) => n.toLowerCase()));
  const violations: Violation[] = [];
  for (const [lang, fs] of [...byLanguage.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const tops = new Map<string, number>();
    for (const f of fs) tops.set(topOf(f), (tops.get(topOf(f)) ?? 0) + 1);
    const top = [...tops.entries()].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0][0];
    const count = plural(fs.length, `${lang} file`);
    const head = `${count} not checked (mostly ${top}). Guardrails reads JavaScript and TypeScript only`;
    // Ropeline reading the tests wins over an acknowledgement: it is the more accurate message.
    const owned = !bridged.has(lang) && acknowledged.has(lang.toLowerCase());
    const message = owned
      ? `${count} ${fs.length === 1 ? 'is' : 'are'} not protected: Guardrails' code rules read JavaScript and TypeScript only (acknowledged in coverage.acknowledged).`
      : bridged.has(lang)
      ? `${count}: their tests are checked through ropeline, but the code rules read JavaScript and TypeScript only (mostly ${top}).`
      : read
        ? `${head}, so the test and spec counts leave these out.`
        : `${head} and found none to check here, so a PASS would mean nothing ("tests: 0" does not mean there are no tests).`;
    violations.push({ ...violation('CHECK-1', top, message, `lang:${lang}`), ...(read || bridged.has(lang) || owned ? { maxMode: 'warn' as Mode } : {}) });
  }
  return { violations };
}

/** CHECK-1: a checker that crashed checked nothing. Its rule's mode caps how loud that is, so an `off` rule stays silent. */
export function checkerErrors(config: GuardrailsConfig, metrics: Metric[]): Violation[] {
  return metrics
    .filter((m) => m.value === 'error')
    .map((m) => {
      const rule = CHECKER_RULE[m.name];
      const mode: Mode = rule ? (config.rules[rule] ?? ruleInfo(rule)?.mode ?? 'block') : 'block';
      const what = rule ? `${rule} (${ruleInfo(rule)?.title ?? rule})` : 'its rule';
      return { ...violation('CHECK-1', `(${m.name})`, `${m.name} crashed, so ${what} was not checked: ${m.detail || 'no detail'}`, `error:${m.name}`), maxMode: mode };
    });
}
