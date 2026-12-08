import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UNREADABLE, elementSpans, findProperties, isUnreadable, opaqueOf, spanOf, unreadableReason, type Lit } from '../src/scan/literal.js';
import { repo } from './helpers/repo.js';

const first = (text: string, key = 'k', json = false) => {
  const r = findProperties(text, [key], json);
  if (!r.hits[0]) throw new Error(`no hit: ${r.error}`);
  return r.hits[0];
};
const reason = (v: Lit) => (isUnreadable(v) ? unreadableReason(v) : null);

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 evaluates plain literals, templates without variables, negatives, arrays and objects', () => {
    const h = first("x = { k: { s: 'a', t: `b`, n: 3, m: -2, y: true, z: false, nl: null, 'q-r': [1, 'two'], 7: 'num' } };");
    expect(h.value).toEqual({ s: 'a', t: 'b', n: 3, m: -2, y: true, z: false, nl: null, 'q-r': [1, 'two'], 7: 'num' });
    expect(h.line).toBe(1);
  });

  it('SCAN-02 sees through as, satisfies and non-null wrappers', () => {
    expect(first("export default { k: ['a'] as const, j: 1 } satisfies object;").value).toEqual(['a']);
  });

  it.each([
    ['a variable', 'k: someVar', 'uses a variable'],
    ['a function call', 'k: build()', 'uses a function call'],
    ['member access', 'k: a.b', 'reads a property of something else'],
    ['a regex literal', 'k: /abc/', 'is a regular expression'],
    ['a template with variables', 'k: `a${b}`', 'builds text from variables'],
    ['a function', 'k: () => 1', 'is a function'],
    ['a condition', 'k: a ? 1 : 2', 'uses a condition'],
    ['a shorthand property', 'k', 'uses a variable'],
  ])('SCAN-02 marks %s as unreadable with a reason', (_l, prop, why) => {
    const v = first(`x = { ${prop} };`).value;
    expect(isUnreadable(v)).toBe(true);
    expect(reason(v)).toBe(why);
    expect(Object.getOwnPropertySymbols(v)).toEqual([UNREADABLE]);
  });

  it('SCAN-02 keeps literal siblings readable when another member is not', () => {
    const v = first("x = { k: [1, f(), ...rest, , 'ok'] };").value;
    expect(Array.isArray(v) && v.map(reason)).toEqual([null, 'uses a function call', 'uses a spread', 'has an empty slot', null]);
    const o = first("x = { k: { a: 1, ...spread, [key]: 2, m() {}, get g() { return 1; }, b: 'fine' } };").value;
    expect(o).toMatchObject({ a: 1, b: 'fine' });
    expect(opaqueOf(o).sort()).toEqual(['has a method', 'uses a computed key', 'uses a spread']);
  });

  it('SCAN-02 reports lines for the property, for objects and for each array element', () => {
    const text = "x = {\n  k: [\n    { a: 1 },\n    {\n      b: 2,\n    },\n    'str',\n  ],\n};\n";
    const h = first(text);
    expect([h.line, h.endLine]).toEqual([2, 8]);
    expect(spanOf(h.value)).toEqual({ line: 2, endLine: 8 });
    expect(elementSpans(h.value)).toEqual([
      { line: 3, endLine: 3 },
      { line: 4, endLine: 6 },
      { line: 7, endLine: 7 },
    ]);
  });

  it('SCAN-02 finds the property anywhere in the file, in source order, with the keys around it', () => {
    const r = findProperties("a = { k: 1, n: { files: ['x'], k: 2 } };\nb = [{ k: 3 }];\n", ['k']);
    expect(r.hits.map((h) => [h.value, h.line])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect(r.hits[1].enclosing).toEqual([['k', 'n'], ['files', 'k']]);
  });

  it('SCAN-02 reads JSON and JSONC with comments, trailing commas and a byte-order mark, keeping line numbers', () => {
    const text = '// top comment\n{\n  /* block */\n  "k": [\n    "a", // why\n    "b",\n  ],\n}\n';
    const h = first(String.fromCharCode(0xfeff) + text, 'k', true);
    expect(h.value).toEqual(['a', 'b']);
    expect([h.line, h.endLine]).toEqual([4, 7]);
    expect(elementSpans(h.value)[1]).toEqual({ line: 6, endLine: 6 });
  });

  it('SCAN-02 returns an error string for a parse error instead of throwing', () => {
    for (const [text, json] of [['x = { k: ', false], ['{ "k": ', true], ['}}}', false], ['', true]] as const) {
      const r = findProperties(text, ['k'], json);
      expect(r.hits).toEqual([]);
      expect(typeof r.error).toBe('string');
    }
  });

  it('SCAN-02 does not stop at deeply nested input', () => {
    const r = findProperties(`x = { k: ${'['.repeat(20000)}${']'.repeat(20000)} };`, ['k']);
    expect(typeof r.error === 'string' || r.hits.length === 1).toBe(true);
  });

  it('SCAN-02 never runs code in the file it reads', () => {
    const r = repo();
    const marker = join(r.dir, 'pwned.txt');
    const body = [
      `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');`,
      `new Function("process.exit(2)")();`,
      `eval("process.exit(3)");`,
      `import('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(marker)}, 'y'));`,
      `process.exit(1);`,
      `module.exports = { k: require('fs').readFileSync('/etc/passwd', 'utf8'), j: process.exit(4) };`,
    ].join('\n');
    const h = first(body);
    expect(existsSync(marker)).toBe(false);
    expect(reason(h.value)).toBe('uses a function call');
  });
});
