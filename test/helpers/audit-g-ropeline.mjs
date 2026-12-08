// A ropeline stand-in whose per-test fields come from the line above each Python def, as JSON in a comment,
// so one test can give base and head different skipped/cases/matchers without a Rust build.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [, , command, folder] = process.argv;
if (command !== 'tests' || !folder) process.exit(2);
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const files = [];
for (const path of walk(folder)) {
  const rel = relative(folder, path).split(sep).join('/');
  if (!/(^|\/)test_.+\.py$/.test(rel)) continue;
  const lines = readFileSync(path, 'utf8').split('\n');
  const tests = [];
  lines.forEach((line, i) => {
    const m = /^def (test\w*)\(/.exec(line);
    if (!m) return;
    const extra = /^# (\{.*\})$/.exec(lines[i - 1] ?? '');
    const o = extra ? JSON.parse(extra[1]) : {};
    const matchers = o.matchers ?? ['assertEqual'];
    tests.push({ title: m[1], suites: [], line: i + 1, spec: 'CORE-01', spec_source: 'doc', assertions: matchers.length, matchers, each: o.cases !== undefined, skipped: o.skipped === true, focused: o.focused === true, ...(o.cases !== undefined ? { cases: o.cases } : {}), hash: `h${m[1]}${JSON.stringify(o)}` });
  });
  if (tests.length) files.push({ path: rel, language: 'python', syntax_error: false, truncated: false, tests });
}
process.stdout.write(JSON.stringify({ format: 'ropeline.tests/1', revision: 'tree-fake', counts: {}, files }));
