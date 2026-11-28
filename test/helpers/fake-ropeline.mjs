// A stand-in for the ropeline binary in Guardrails' own tests: same command line and output format,
// with a few regexes instead of real parsers, so the bridge can be tested without a Rust build.
// FAKE_ROPELINE_FAIL=1 makes it fail the way a broken binary would; FAKE_ROPELINE_JSON prints canned output.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

if (process.env.FAKE_ROPELINE_FAIL === '1') {
  process.stderr.write('ropeline: simulated failure\n');
  process.exit(1);
}
const [, , command, folder] = process.argv;
if (command !== 'tests' || !folder) process.exit(2);
// FAKE_ROPELINE_JSON names a file whose ropeline.tests/1 output is printed as is, for shapes the regexes cannot make.
if (process.env.FAKE_ROPELINE_JSON) {
  process.stdout.write(readFileSync(process.env.FAKE_ROPELINE_JSON, 'utf8'));
  process.exit(0);
}

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  const s = statSync(path);
  // Like ropeline: dot-folders and files over 1 MB are not read.
  return s.isDirectory() ? (name.startsWith('.') ? [] : walk(path)) : s.size > 1_000_000 ? [] : [path];
});
const nameId = (name) => {
  const m = /^(?:test_?)?([A-Za-z][A-Za-z0-9]*)_(\d{2,})(?:_|$)/i.exec(name);
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
};
const titleId = (text) => /^\[?([A-Za-z][\w]*-\d+)\]?[\s:]/.exec(`${text.trim()} `)?.[1] ?? null;
const PATTERNS = {
  python: { file: /^(test_.+|.+_test)\.py$/, test: /^\s*def (test\w*)\(/, doc: /^\s*"""(.*?)(""")?$/, assert: /\bassert\b/g },
  rust: { file: /\.rs$/, test: /^\s*fn (\w+)\(/, doc: /^\s*\/\/\/ ?(.*)$/, assert: /\bassert\w*!/g },
  go: { file: /^[^_.].*_test\.go$/, test: /^func (Test\w*)\(\w+ \*testing\.T\)/, doc: /^\/\/ ?(.*)$/, assert: /\bt\.(Error|Errorf|Fatal|Fatalf)\(/g },
};

const files = [];
for (const path of walk(folder)) {
  const rel = relative(folder, path).split('\\').join('/');
  const language = Object.keys(PATTERNS).find((l) => PATTERNS[l].file.test(rel.split('/').pop()));
  if (!language) continue;
  const p = PATTERNS[language];
  const lines = readFileSync(path, 'utf8').split('\n');
  const tests = [];
  lines.forEach((line, i) => {
    const m = p.test.exec(line);
    if (!m || (language === 'rust' && !/#\[test\]/.test(lines[i - 1] ?? ''))) return;
    const body = [];
    for (let j = i + 1; j < lines.length && !p.test.exec(lines[j]) && !/#\[test\]/.test(lines[j]); j++) body.push(lines[j]);
    const docLine = language === 'python' ? lines[i + 1] : lines[i - (language === 'rust' ? 2 : 1)];
    const doc = docLine && p.doc.exec(docLine) ? titleId(p.doc.exec(docLine)[1]) : null;
    const name = nameId(m[1]);
    const assertions = body.join('\n').match(p.assert)?.length ?? 0;
    tests.push({ title: m[1], suites: [], line: i + 1, spec: doc ?? name, spec_source: doc ? 'doc' : name ? 'name' : null, assertions, matchers: Array(assertions).fill('assert'), each: false, skipped: false, focused: false, hash: `h${i}:${body.join('').length}` });
  });
  if (tests.length) files.push({ path: rel, language, syntax_error: false, truncated: false, tests });
}
process.stdout.write(JSON.stringify({ format: 'ropeline.tests/1', revision: 'tree-fake', counts: {}, files }));
