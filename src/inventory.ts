import { createHash } from 'node:crypto';
import { parse, type TSESTree } from '@typescript-eslint/typescript-estree';

export interface TestCase {
  title: string;
  /** Spec ID from the test title, else from the nearest describe title. */
  specId: string | null;
  /** Leading token that looks like an ID but fails idPattern (malformed). */
  malformedId: string | null;
  line: number;
  expects: number;
  matchers: string[];
  each: boolean;
  /** Rows in a literal it.each / parametrize / table, when known. Fewer rows on head is lost coverage (TEST-7). */
  cases?: number;
  /** Bridged languages only: the test is disabled (#[ignore], t.Skip, pytest skip, cfg'd out) or focused. */
  skipped?: boolean;
  focused?: boolean;
  /** Hash of the test's source text: a changed test keeps its title but changes hash. */
  hash: string;
}

export interface Inventory {
  tests: TestCase[];
  parseError?: string;
}

const TEST_FNS = new Set(['it', 'test']);
const SUITE_FNS = new Set(['describe', 'suite']);
const ID_LIKE = /^\[?([A-Za-z][\w]*-\d+)\]?[\s:]/;

/** Rows of a literal `it.each([...])(...)` table, or undefined when the data is not a literal array. */
function eachRows(callee: TSESTree.Node): number | undefined {
  const first = callee.type === 'CallExpression' ? callee.arguments[0] : undefined;
  return first?.type === 'ArrayExpression' ? first.elements.length : undefined;
}

function baseName(callee: TSESTree.Node): { name: string; each: boolean } | null {
  // it(...), it.only(...), it.each(table)(...), test.concurrent.each(t)(...)
  let node: TSESTree.Node = callee;
  let each = false;
  if (node.type === 'CallExpression') {
    node = node.callee;
    each = true;
  }
  while (node.type === 'MemberExpression') {
    if (node.property.type === 'Identifier' && node.property.name === 'each') each = true;
    node = node.object;
  }
  if (node.type === 'TaggedTemplateExpression') {
    each = true;
    return baseName(node.tag) && { name: (baseName(node.tag) as { name: string }).name, each };
  }
  return node.type === 'Identifier' ? { name: node.name, each } : null;
}

function titleOf(arg: TSESTree.Node | undefined): string | null {
  if (!arg) return null;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (arg.type === 'TemplateLiteral') return arg.quasis.map((q) => q.value.cooked).join('${}');
  return null;
}

function idFrom(title: string | null, pattern: RegExp): { id: string | null; malformed: string | null } {
  if (!title) return { id: null, malformed: null };
  const m = ID_LIKE.exec(title.trimStart() + ' ');
  if (!m) return { id: null, malformed: null };
  return pattern.test(m[1]) ? { id: m[1], malformed: null } : { id: null, malformed: m[1] };
}

function collectExpects(node: TSESTree.Node | undefined, out: { expects: number; matchers: string[] }): void {
  if (!node) return;
  const visit = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    const t = n as TSESTree.Node;
    if (t.type === 'CallExpression') {
      // expect(x).not.toBe(y)  -> callee chain ends in Identifier expect
      let c: TSESTree.Node = t.callee;
      const props: string[] = [];
      while (c.type === 'MemberExpression') {
        if (c.property.type === 'Identifier') props.unshift(c.property.name);
        c = c.object;
      }
      if (c.type === 'CallExpression' && c.callee.type === 'Identifier' && c.callee.name === 'expect' && props.length) {
        out.expects++;
        const literal = c.arguments[0] && c.arguments[0].type === 'Literal' ? `(${String((c.arguments[0] as TSESTree.Literal).value)})` : '';
        out.matchers.push(props.filter((p) => p !== 'resolves' && p !== 'rejects').join('.') + (literal ? `@expect${literal}` : ''));
      } else if (c.type === 'Identifier' && c.name === 'expect' && props[0] === 'assertions') {
        /* expect.assertions(n) is bookkeeping, not an assertion */
      }
    }
    for (const [k, v] of Object.entries(t)) {
      if (k === 'parent' || k === 'loc' || k === 'range') continue;
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v === 'object' && 'type' in v) visit(v);
    }
  };
  visit(node);
}

export function inventory(source: string, idPattern: string, file = 'test.ts'): Inventory {
  const pattern = new RegExp(idPattern);
  let ast: TSESTree.Program;
  try {
    ast = parse(source, { loc: true, range: true, jsx: /\.(tsx|jsx)$/.test(file), comment: false });
  } catch (e) {
    return { tests: [], parseError: (e as Error).message };
  }
  const tests: TestCase[] = [];
  const walkNode = (n: unknown, suiteId: string | null): void => {
    if (!n || typeof n !== 'object') return;
    const node = n as TSESTree.Node;
    if (node.type === 'CallExpression') {
      const b = baseName(node.callee);
      if (b && (TEST_FNS.has(b.name) || SUITE_FNS.has(b.name))) {
        const title = titleOf(node.arguments[0]);
        const { id, malformed } = idFrom(title, pattern);
        if (SUITE_FNS.has(b.name)) {
          for (const a of node.arguments.slice(1)) walkNode(a, id ?? suiteId);
          return;
        }
        const body = node.arguments[1] ?? node.arguments[2];
        const acc = { expects: 0, matchers: [] as string[] };
        collectExpects(body, acc);
        tests.push({
          title: title ?? '<dynamic title>',
          specId: id ?? suiteId,
          malformedId: malformed,
          line: node.loc.start.line,
          expects: acc.expects,
          matchers: acc.matchers,
          each: b.each,
          ...(b.each && eachRows(node.callee) !== undefined ? { cases: eachRows(node.callee) } : {}),
          hash: createHash('sha1').update(source.slice(node.range[0], node.range[1])).digest('hex').slice(0, 12),
        });
        return;
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'parent' || k === 'loc' || k === 'range') continue;
      if (Array.isArray(v)) v.forEach((x) => walkNode(x, suiteId));
      else if (v && typeof v === 'object' && 'type' in v) walkNode(v, suiteId);
    }
  };
  walkNode(ast, null);
  return { tests };
}

/** Matchers ranked by strength. A drop in rank inside one test is a TEST-7 downgrade. */
export const MATCHER_STRENGTH: Record<string, number> = {
  toStrictEqual: 3, toEqual: 3, toBe: 3, toThrow: 2, toThrowError: 2, toHaveLength: 2, toMatch: 2,
  toHaveBeenCalledWith: 2, toHaveProperty: 2, toBeNull: 2, toBeUndefined: 2, toBeGreaterThan: 2, toBeLessThan: 2,
  toMatchObject: 1, toContain: 1, toContainEqual: 1, toHaveBeenCalled: 1, toHaveBeenCalledTimes: 1,
  toBeTruthy: 0, toBeFalsy: 0, toBeDefined: 0,
};
// Python unittest, Go testify and Rust names (what ropeline prints), ranked like the Jest ones above.
// A bare `assert` shape (`assert@const` for a literal or `or True` condition, `assert@truthy`, `assert@compare`)
// is ranked by its exact name, since matcherName would cut it back to `assert`.
Object.assign(MATCHER_STRENGTH, {
  assertEqual: 3, assertIs: 3, assertAlmostEqual: 3, assertCountEqual: 3, assertDictEqual: 3, assertListEqual: 3, assertSequenceEqual: 3,
  assertNotEqual: 2, assertIsNone: 2, assertRaises: 2, assertRaisesRegex: 2, assertGreater: 2, assertLess: 2, assertRegex: 2, assertIsInstance: 2,
  assertIn: 1, assertNotIn: 1, assertIsNot: 1,
  assertTrue: 0, assertFalse: 0, assertIsNotNone: 0,
  Equal: 3, EqualValues: 3, JSONEq: 3, Nil: 2, Error: 2, ErrorIs: 2, Len: 2, NoError: 1, Contains: 1, Empty: 1,
  True: 0, False: 0, NotNil: 0, NotEmpty: 0,
  assert_eq: 3, assert_ne: 2, assert_matches: 1,
  'assert@compare': 3, 'assert@truthy': 1, 'assert@const': 0,
});
export const matcherRank = (m: string): number => MATCHER_STRENGTH[m] ?? MATCHER_STRENGTH[matcherName(m).replace(/!$/, '')] ?? 2;
export const matcherName = (m: string): string => m.split('@')[0].split('.').filter((p) => p !== 'not').pop() ?? m;
