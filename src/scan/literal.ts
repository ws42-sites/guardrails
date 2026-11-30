import { parse } from '@typescript-eslint/typescript-estree';
import { sanitise } from './evidence.js';

// Reads config files as data. The file is parsed, never run: anything that is not a plain literal becomes an UNREADABLE marker.
export const UNREADABLE = Symbol('unreadable');
export interface Unreadable {
  readonly [UNREADABLE]: string;
}
export type Lit = string | number | boolean | null | Lit[] | { [key: string]: Lit } | Unreadable;
export interface Span {
  line: number;
  endLine: number;
}
export interface Hit extends Span {
  key: string;
  value: Lit;
  /** Property names of every object around the hit, outermost first, so a caller can see a `files` scope. */
  enclosing: string[][];
  /** The literal values of each enclosing object's files / ignores / excludedFiles, parallel to `enclosing`, so a scope can be read, not just seen. */
  scopes: Record<string, Lit>[];
}
const SCOPE_KEYS = ['files', 'ignores', 'excludedFiles'];

interface Node {
  type: string;
  loc: { start: { line: number }; end: { line: number } };
  [k: string]: unknown;
}

const spans = new WeakMap<object, Span>();
const elementSpanList = new WeakMap<object, Span[]>();
const opaqueList = new WeakMap<object, string[]>();

export const isUnreadable = (v: unknown): v is Unreadable => typeof v === 'object' && v !== null && UNREADABLE in v;
export const unreadableReason = (v: Unreadable): string => v[UNREADABLE];
/** Lines of an object or array value, as written in the file. */
export const spanOf = (v: unknown): Span | undefined => (typeof v === 'object' && v !== null ? spans.get(v) : undefined);
/** Lines of each element of an array value (unreadable elements included), so one rule can be cited alone. */
export const elementSpans = (v: unknown): Span[] => (typeof v === 'object' && v !== null ? (elementSpanList.get(v) ?? []) : []);
/** Why an object value has members that could not be read (spread, computed key, method); empty when it is fully literal. */
export const opaqueOf = (v: unknown): string[] => (typeof v === 'object' && v !== null ? (opaqueList.get(v) ?? []) : []);
export const isPlainObject = (v: unknown): v is { [key: string]: Lit } =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !isUnreadable(v);

/** A string, or a non-empty list of strings; null for anything else. */
export function stringList(v: unknown): string[] | null {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) return v as string[];
  return null;
}

const bad = (reason: string): Unreadable => ({ [UNREADABLE]: reason });
const WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSNonNullExpression']);
const REASONS: Record<string, string> = {
  Identifier: 'uses a variable',
  CallExpression: 'uses a function call',
  NewExpression: 'uses a function call',
  MemberExpression: 'reads a property of something else',
  ArrowFunctionExpression: 'is a function',
  FunctionExpression: 'is a function',
  ConditionalExpression: 'uses a condition',
  BinaryExpression: 'uses an expression',
  LogicalExpression: 'uses an expression',
  AwaitExpression: 'uses a function call',
  ImportExpression: 'uses a function call',
};

function keyName(p: Node): string | null {
  const k = p.key as Node;
  if (p.computed) return null;
  if (k.type === 'Identifier') return k.name as string;
  if (k.type === 'Literal' && (typeof k.value === 'string' || typeof k.value === 'number')) return String(k.value);
  return null;
}

function evaluate(n: Node): Lit {
  if (WRAPPERS.has(n.type)) return evaluate(n.expression as Node);
  switch (n.type) {
    case 'Literal':
      if (n.regex) return bad('is a regular expression');
      if (n.bigint !== undefined) return bad('is a big number');
      return n.value as string | number | boolean | null;
    case 'TemplateLiteral': {
      const q = n.quasis as { value: { cooked: string | null } }[];
      return (n.expressions as Node[]).length === 0 && q.length === 1 && q[0].value.cooked !== null ? q[0].value.cooked : bad('builds text from variables');
    }
    case 'UnaryExpression': {
      const arg = n.argument as Node;
      return n.operator === '-' && arg.type === 'Literal' && typeof arg.value === 'number' ? -arg.value : bad('uses an expression');
    }
    case 'ArrayExpression': {
      const els = n.elements as (Node | null)[];
      const out = els.map((e) => (e === null ? bad('has an empty slot') : e.type === 'SpreadElement' ? bad('uses a spread') : evaluate(e)));
      spans.set(out, { line: n.loc.start.line, endLine: n.loc.end.line });
      elementSpanList.set(out, els.map((e) => (e ? { line: e.loc.start.line, endLine: e.loc.end.line } : { line: n.loc.start.line, endLine: n.loc.end.line })));
      return out;
    }
    case 'ObjectExpression': {
      const out: Record<string, Lit> = Object.create(null) as Record<string, Lit>;
      const why: string[] = [];
      for (const p of n.properties as Node[]) {
        if (p.type !== 'Property') why.push('uses a spread');
        else if (p.kind !== 'init' || p.method) why.push('has a method');
        else {
          const k = keyName(p);
          if (k === null) why.push('uses a computed key');
          else out[k] = evaluate(p.value as Node);
        }
      }
      spans.set(out, { line: n.loc.start.line, endLine: n.loc.end.line });
      opaqueList.set(out, [...new Set(why)]);
      return out;
    }
    default:
      return bad(REASONS[n.type] ?? 'is not a plain value');
  }
}

function children(n: Node): Node[] {
  const out: Node[] = [];
  for (const [k, v] of Object.entries(n)) {
    if (k === 'loc' || k === 'range' || k === 'parent') continue;
    for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === 'object' && typeof (c as Node).type === 'string') out.push(c as Node);
  }
  return out;
}

/**
 * Every property named in `keys`, anywhere in the file, with its value read as a literal. JSON and JSONC are wrapped in parentheses so
 * comments and trailing commas parse and line numbers stay put. A parse error comes back as `error`; nothing is ever executed.
 */
export function findProperties(text: string, keys: readonly string[], json = false): { hits: Hit[]; error?: string } {
  const wanted = new Set(keys);
  const hits: Hit[] = [];
  const stack: string[][] = [];
  const scopeStack: Record<string, Lit>[] = [];
  const visit = (n: Node) => {
    let pushed = false;
    if (n.type === 'ObjectExpression') {
      // A spread or computed key is kept as a placeholder so a caller can tell the object holds more than its named keys.
      stack.push((n.properties as Node[]).map((p) => (p.type === 'Property' ? (keyName(p) ?? '...') : '...')));
      const scope: Record<string, Lit> = {};
      for (const p of n.properties as Node[]) {
        const k = p.type === 'Property' ? keyName(p) : null;
        if (k !== null && SCOPE_KEYS.includes(k)) scope[k] = evaluate(p.value as Node);
      }
      scopeStack.push(scope);
      pushed = true;
    }
    // A named helper call such as ESLint's globalIgnores([...]) is read through its first argument, as if it were a property of that name.
    if (n.type === 'CallExpression') {
      const callee = n.callee as Node;
      const args = n.arguments as Node[];
      if (callee.type === 'Identifier' && wanted.has(callee.name as string))
        hits.push({ key: callee.name as string, line: n.loc.start.line, endLine: n.loc.end.line, value: args[0] ? evaluate(args[0]) : bad('has no argument'), enclosing: stack.map((s) => [...s]), scopes: scopeStack.map((s) => ({ ...s })) });
    }
    if (n.type === 'Property') {
      const k = keyName(n);
      if (k !== null && wanted.has(k)) hits.push({ key: k, line: n.loc.start.line, endLine: n.loc.end.line, value: evaluate(n.value as Node), enclosing: stack.map((s) => [...s]), scopes: scopeStack.map((s) => ({ ...s })) });
    }
    for (const c of children(n)) visit(c);
    if (pushed) {
      stack.pop();
      scopeStack.pop();
    }
  };
  try {
    const src = json ? `(${(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)})` : text;
    visit(parse(src, { loc: true, range: true, jsx: false, comment: false, tokens: false }) as unknown as Node);
  } catch (e) {
    const msg = e instanceof RangeError ? 'is nested too deeply' : e instanceof Error ? e.message : 'could not be parsed';
    return { hits: [], error: sanitise(msg, 120) };
  }
  return { hits };
}
