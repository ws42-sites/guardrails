import { expect, it } from 'vitest';
import { checkLanguages } from '../src/checks/unchecked.js';
import { ConfigError, parseConfig } from '../src/config.js';
import { compareConfigs } from '../src/checks/tests.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const ack = (acknowledged: string[]) => ({ ...BASE_CONFIG, coverage: { acknowledged } });
const languages = (files: Record<string, string>, config: object) =>
  checkLanguages(repo(files, config).ctx()).violations.map((v) => ({ file: v.file, maxMode: v.maxMode, message: v.message }));

it('CFG-01 accepts known language names in any case and defaults to none', () => {
  expect(parseConfig(BASE_CONFIG).coverage.acknowledged).toEqual([]);
  expect(parseConfig(ack(['python', 'C/C++', 'C#'])).coverage.acknowledged).toEqual(['python', 'C/C++', 'C#']);
});

it.each([
  [ack(['Cobol']), /coverage\.acknowledged\.0: unknown language \(CFG-1\); allowed: Python, Rust, Go/],
  [{ ...BASE_CONFIG, coverage: { acknowledged: [], extra: 1 } }, /coverage: Unrecognized key\(s\) in object: 'extra'/],
  [{ ...BASE_CONFIG, coverage: { acknowledged: 'Python' } }, /coverage\.acknowledged: Expected array/],
])('CFG-01 rejects bad coverage config %#', (raw, message) => {
  expect(() => parseConfig(raw)).toThrow(ConfigError);
  expect(() => parseConfig(raw)).toThrow(message);
});

it('CFG-01 turns an acknowledged unread language into a loud warning and leaves others blocking', () => {
  const files = { 'app/main.py': 'x = 1\n', 'app/util.py': 'y = 2\n', 'cmd/run.go': 'package main\n' };
  const [go, py] = languages(files, ack(['PYTHON']));
  expect(py).toEqual({
    file: 'app/',
    maxMode: 'warn',
    message: "2 Python files are not protected: Guardrails' code rules read JavaScript and TypeScript only (acknowledged in coverage.acknowledged).",
  });
  // Nothing readable and Go not acknowledged: still a block, so a PASS cannot mean nothing was checked.
  expect(go.maxMode).toBeUndefined();
  expect(go.message).toContain('found none to check here');
  // An acknowledgement for one language never excuses another.
  expect(languages({ 'main.rs': 'fn main() {}\n' }, ack(['Python']))[0].maxMode).toBeUndefined();
});

it.each([
  [{}, { coverage: { acknowledged: ['Python'] } }, ['coverage.acknowledged: added "Python"']],
  [{ coverage: { acknowledged: ['Python'] } }, { coverage: { acknowledged: ['Python', 'Go'] } }, ['coverage.acknowledged: added "Go"']],
  [{ coverage: { acknowledged: ['Python', 'Go'] } }, { coverage: { acknowledged: ['Python'] } }, []],
])('DIFF-03 treats growing coverage.acknowledged as weakening %#', (before, after, expected) => {
  expect(compareConfigs(before, after)).toEqual(expected);
});
