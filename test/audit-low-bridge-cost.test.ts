import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { readBridged, readBridgedAt } from '../src/ropeline.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const FAKE = fileURLToPath(new URL('./helpers/audit-low-bridge-ropeline.mjs', import.meta.url));
const made: string[] = [];
let log = '';
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'guardrails-low-cost-'));
  made.push(dir);
  log = join(dir, 'runs.log');
  vi.stubEnv('ROPELINE_BINARY', FAKE);
  vi.stubEnv('AUDIT_LOW_LOG', log);
});
afterEach(() => {
  vi.unstubAllEnvs();
  while (made.length) rmSync(made.pop() as string, { recursive: true, force: true });
});
const runs = (): string[][] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);
const cfg = parseConfig(BASE_CONFIG);

describe('SPEC-01 the bridge keeps only the latest read per folder', () => {
  it('runs the binary again when an old file stamp comes back, because the older entry was evicted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guardrails-low-memo-'));
    made.push(dir);
    const file = join(dir, 'tests/test_a.py');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'def test_core_01_x():\n    assert 1\n');
    const stampAt = (seconds: number) => utimesSync(file, seconds, seconds);
    const read = () => readBridged(dir, cfg, ['tests/test_a.py']);
    stampAt(1_000_000);
    read();
    read();
    expect(runs().length).toBe(1);
    stampAt(2_000_000);
    read();
    stampAt(1_000_000);
    read();
    expect(runs().length).toBe(3);
  });
});

describe('DIFF-01 the base read copies only the files worth parsing', () => {
  it('leaves out Rust files that cannot hold a test, and skips the binary when none is left', () => {
    const r = repo({
      'src/plain.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
      'src/core.rs': '#[test]\nfn adds() { assert_eq!(1, 1); }\n',
      'tests/test_x.py': 'def test_core_01_x():\n    assert 1\n',
    }).commit();
    expect('error' in (readBridgedAt(r.dir, cfg, 'HEAD') ?? {})).toBe(false);
    expect(runs()).toEqual([['src/core.rs', 'tests/test_x.py']]);

    const only = repo({ 'src/plain.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n' }).commit();
    const read = readBridgedAt(only.dir, cfg, 'HEAD');
    expect(read && !('error' in read) ? read.byFile : null).toEqual({});
    expect(runs().length).toBe(1);
  });
});
