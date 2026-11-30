import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { bridgedLanguage, readBridged } from '../src/ropeline.js';
import { BASE_CONFIG } from './helpers/repo.js';

const FAKE = fileURLToPath(new URL('./helpers/audit-low-bridge-ropeline.mjs', import.meta.url));
const made: string[] = [];
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => {
  vi.unstubAllEnvs();
  while (made.length) rmSync(made.pop() as string, { recursive: true, force: true });
});

const tree = (files: string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-low-paths-'));
  made.push(dir);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), 'def test_core_01_x():\n    assert 1\n');
  }
  return dir;
};

describe('SPEC-01 Guardrails offers the same Python test files ropeline reads', () => {
  it('accepts bare test_ and _test stems and flags tests under folders ropeline never walks', () => {
    expect([bridgedLanguage('tests/_test.py'), bridgedLanguage('tests/test_.py'), bridgedLanguage('tests/test_ok.py'), bridgedLanguage('tests/notes.py')]).toEqual(['python', 'python', 'python', null]);
    const files = ['tests/test_ok.py', 'tests/vendor/test_v.py', 'tests/venv/test_w.py'];
    const read = readBridged(tree(files), parseConfig(BASE_CONFIG), files);
    if (!read || 'error' in read) throw new Error('expected a read');
    expect(read.unread.sort()).toEqual(['tests/vendor/test_v.py', 'tests/venv/test_w.py']);
    expect(read.partial['tests/vendor/test_v.py']).toContain('vendor');
    expect(read.partial['tests/test_ok.py']).toBeUndefined();
  });
});
