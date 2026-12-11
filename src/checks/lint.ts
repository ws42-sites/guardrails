import { createRequire } from 'node:module';
import { ESLint, type Linter } from 'eslint';
import type { CheckContext, CheckOutput, Violation } from '../types.js';
import { isProductFile, isTestFile, listFiles, readText, violation } from '../util.js';
import { plugin, SNAPSHOT_SYNTAX, TEST_SYNTAX } from '../eslint/plugin.js';
import { indexTests } from './tests.js';

const require = createRequire(import.meta.url);

/** Same pattern as guardrails/no-stryker-disable, so a raw-text miss can never hide a comment the rule would report. */
const STRYKER_TEXT = /stryker\s+disable/i;

const restricted = (items: { selector: string; message: string }[]): Linter.RuleEntry => ['error', ...items.map(({ selector, message }) => ({ selector, message }))];

/** Preference-style findings: reported, never blocking (rule 12 trim). */
const WARN_MESSAGES = ['Snapshots are banned in T1 tests', 'Loop over ', 'Seeded fast-check'];
/**
 * Constant-condition skips: vitest/no-disabled-tests does not see it.skipIf(true) or it.runIf(false).
 * Any condition that is a constant is a disguised skip (or a pointless gate): a literal, !0, void 0, undefined,
 * or a comparison of two literals. A real condition (an environment value, a variable) stays allowed.
 */
const GATE = "CallExpression[callee.type='MemberExpression']:matches([callee.property.name=/^(skipIf|runIf)$/], [callee.property.value=/^(skipIf|runIf)$/])";
// The condition is the first argument. It is constant when its node type is one a constant can be made of (TypeScript
// as, !, satisfies wrappers included) and nothing inside it reads a variable, a property or a call result. An array or
// object is always truthy, so it is constant whatever it holds.
const ALWAYS_TRUTHY = ':matches(ArrayExpression, ObjectExpression)';
const CONST_NODES = ':matches(Literal, TemplateLiteral, UnaryExpression, BinaryExpression, LogicalExpression, ConditionalExpression, ArrayExpression, ObjectExpression, TSAsExpression, TSNonNullExpression, TSSatisfiesExpression, TSTypeAssertion, Identifier)';
const READS = ':matches(MemberExpression, CallExpression, NewExpression, AwaitExpression, AssignmentExpression, UpdateExpression, ThisExpression, ArrowFunctionExpression, FunctionExpression, TemplateLiteral[expressions.length>0], Identifier:not([name=/^(undefined|NaN|Infinity)$/]))';
const CONSTANT_SKIPS = [
  `${GATE} > .arguments:first-child${ALWAYS_TRUTHY}`,
  `${GATE} > .arguments:first-child${CONST_NODES}:not(Identifier:not([name=/^(undefined|NaN|Infinity)$/])):not(${ALWAYS_TRUTHY}):not(:has(${READS}))`,
].map((selector) => ({
  selector,
  message: 'Disabled test: skipIf and runIf with a constant condition skip or run a test for good. Use a real condition, or delete the test.',
}));
// ESLint reads override `files` as globs, so names like [id].test.ts or {a,b}.test.ts must match themselves.
// No backslashes (minimatch reads them as path separators on Windows): one-character classes, and `?` for braces,
// which brace expansion handles before classes. `?` matches the brace itself too, so it is never narrower.
const globEscape = (p: string): string => (p.startsWith('!') ? `**/${p}` : p).replace(/[{}]/g, '?').replace(/[[*(#]/g, (c) => `[${c}]`);
type Node = { type: string; [k: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';
const memberName = (n: unknown): string | undefined => {
  if (!isNode(n)) return undefined;
  if (n.type === 'Identifier') return n.name as string;
  if (n.type === 'MemberExpression' && !n.computed && isNode(n.property)) return n.property.name as string;
  return undefined;
};

/**
 * Which exemptions real code earns. Comments and string contents are never tokens in the AST, so they cannot
 * switch an exemption on; the fake clock must be an actual vi.useFakeTimers()/vi.setSystemTime() call.
 * Unparseable source earns nothing (it is reported as a fatal lint error anyway).
 */
function exemptions(src: string): { clock: boolean; random: boolean } {
  const out = { clock: false, random: false };
  let ast: Node;
  try {
    const parser = require('@typescript-eslint/parser') as { parse: (code: string, o: object) => Node };
    ast = parser.parse(src, { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true }, range: true, loc: true });
  } catch { return out; }
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (!isNode(n)) return;
    if (n.type === 'CallExpression' && isNode(n.callee) && n.callee.type === 'MemberExpression' && !n.callee.computed) {
      const obj = n.callee.object;
      const prop = memberName(n.callee);
      if (isNode(obj) && obj.type === 'Identifier' && obj.name === 'vi') {
        if (prop === 'useFakeTimers' || prop === 'setSystemTime') out.clock = true;
        const first = (n.arguments as unknown[])[0];
        if (prop === 'spyOn' && isNode(first) && first.type === 'Identifier' && (first.name === 'Math' || first.name === 'crypto')) out.random = true;
      }
      if (prop && /^mockReturnValue/i.test(prop)) out.random = true;
    }
    if (n.type === 'Identifier' && /^seed$/i.test(n.name as string)) out.random = true;
    for (const [k, v] of Object.entries(n)) if (k !== 'parent' && k !== 'loc' && k !== 'range') walk(v);
  };
  walk(ast);
  return out;
}
function baseConfig(): Linter.Config {
  return {
    root: true,
    parser: require.resolve('@typescript-eslint/parser'),
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
    plugins: ['vitest', 'guardrails'],
    rules: {},
  };
}

/** TEST-5: ESLint-backed bans on test files; Stryker-disable ban on product files. */
export async function checkLint(ctx: CheckContext, files = listFiles(ctx.cwd)): Promise<CheckOutput> {
  const cfg = ctx.config;
  const tests = files.filter((f) => isTestFile(cfg, f) && /\.(t|j)sx?$/.test(f));
  const product = files.filter((f) => isProductFile(cfg, f));
  if (!tests.length && !product.length) return { violations: [] };

  const index = indexTests(ctx, tests);
  const propertyFiles = new Set(tests.filter((f) => (index.byFile[f] ?? []).some((t) => t.specId && cfg.specs.items[t.specId]?.properties)));
  const t1Tests = tests.filter((f) => (index.byFile[f] ?? []).some((t) => t.specId && cfg.specs.items[t.specId]?.tier === 'T1'));

  const eslint = new ESLint({
    cwd: ctx.cwd,
    useEslintrc: false,
    ignore: false,
    allowInlineConfig: false,
    plugins: { vitest: require('eslint-plugin-vitest'), guardrails: plugin } as unknown as Record<string, ESLint.Plugin>,
    overrideConfig: {
      ...baseConfig(),
      rules: { 'guardrails/no-stryker-disable': 'error' },
      overrides: [
        {
          files: tests.length ? tests.map(globEscape) : ['__none__'],
          rules: {
            'vitest/no-focused-tests': 'error',
            'vitest/no-disabled-tests': 'error',
            'guardrails/no-generated-inputs': 'error',
            'no-restricted-syntax': restricted([...TEST_SYNTAX, ...CONSTANT_SKIPS]),
          },
        },
        {
          files: t1Tests.length ? t1Tests.map(globEscape) : ['__none__'],
          rules: { 'no-restricted-syntax': restricted([...TEST_SYNTAX, ...CONSTANT_SKIPS, SNAPSHOT_SYNTAX]) },
        },
      ],
    },
  });

  // Product files get only the Stryker-disable rule, which reads comments. Parsing each one in full dominates the run on a
  // large repo, so only a file whose text can hold the banned comment goes to ESLint (the rule's own pattern, over raw text).
  const strykerCandidates = product.filter((f) => STRYKER_TEXT.test(readText(ctx.cwd, f)));
  const targets = [...tests, ...strykerCandidates];
  const results = targets.length ? await eslint.lintFiles(targets) : [];
  const v: Violation[] = [];
  for (const r of results) {
    const file = r.filePath.slice(ctx.cwd.length + 1).split('\\').join('/');
    const src = readText(ctx.cwd, file);
    const lines = src.split('\n');
    const exempt = exemptions(src);
    for (const m of r.messages) {
      if (m.fatal) {
        v.push(violation('TEST-5', file, `could not lint: ${m.message}`, 'fatal'));
        continue;
      }
      const syntax = TEST_SYNTAX.find((s) => m.message.startsWith(s.message));
      const tag = syntax?.tag;
      if (m.message.startsWith('Seeded fast-check') && propertyFiles.has(file)) continue;
      if (tag === 'clock' && exempt.clock) continue;
      if (tag === 'random' && exempt.random) continue;
      const msg = m.message;
      const text = (lines[m.line - 1] ?? '').trim();
      const x = violation('TEST-5', file, `${msg} (${m.ruleId})`, `${m.ruleId}:${msg}:${text}`, m.line);
      if (syntax?.warn || WARN_MESSAGES.some((w) => msg.startsWith(w))) x.maxMode = 'warn';
      v.push(x);
    }
  }
  return { violations: v };
}
