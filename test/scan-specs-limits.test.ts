import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { testSpecs } from '../src/scan/producers/specs.js';
import { proposalSchema, stamp, type ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

const FAKE = fileURLToPath(new URL('./helpers/fake-ropeline.mjs', import.meta.url));
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => vi.unstubAllEnvs());

const ctxOf = (r: Repo): ScanContext => ({ cwd: r.dir, config: parseConfig(BASE_CONFIG), files: listFiles(r.dir), revision: 'test' });
const idOf = (p: { fragment: unknown }) => (p.fragment as { id: string }).id;
const py = ['def test_flow():', '    """FIXT-01 sample data"""', '    assert 1 == 1', ''].join('\n');

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 counts astral characters the way the schema does, so an emoji behaviour is not dropped', () => {
    const emoji = String.fromCodePoint(0x1f600).repeat(250);
    const r = repo({ 'src/lib/a.test.ts': `import { it, expect } from 'vitest';\nit(${JSON.stringify(`EMO-01 ${emoji}`)}, () => { expect(1).toBe(1); });\n` });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals).toHaveLength(1);
    expect((out.proposals[0].fragment as { behaviour: string }).behaviour.length).toBeLessThanOrEqual(300);
    expect(proposalSchema.safeParse(stamp(out.proposals[0])).success).toBe(true);
  });

  it('SCAN-03 ignores bridged fixture and e2e files the way it ignores them in TypeScript', () => {
    const r = repo({ 'fixtures/test_sample.py': py, 'e2e/test_flow.py': py.replace('FIXT', 'E2EP'), 'tests/test_real.py': py.replace('FIXT', 'REAL') });
    expect(testSpecs.run(ctxOf(r)).proposals.map(idOf)).toEqual(['REAL-01']);
  });

  it('SCAN-03 neither reads nor reports Rust files that hold no tests', () => {
    vi.stubEnv('ROPELINE_BINARY', `${FAKE}.missing`);
    const r = repo({ 'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n' });
    const out = testSpecs.run(ctxOf(r));
    expect([out.proposals, out.notes, out.partial]).toEqual([[], undefined, undefined]);
  });

  it('SCAN-03 still reports Rust tests as unread when ropeline is missing', () => {
    vi.stubEnv('ROPELINE_BINARY', `${FAKE}.missing`);
    const r = repo({ 'src/lib.rs': '#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() { assert_eq!(1, 1); }\n}\n' });
    const out = testSpecs.run(ctxOf(r));
    expect(out.partial).toBe(true);
    expect(out.notes?.[0]).toMatch(/^Rust tests were not read/);
  });
});
