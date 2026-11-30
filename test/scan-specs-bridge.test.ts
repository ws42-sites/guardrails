import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { testSpecs } from '../src/scan/producers/specs.js';
import type { ScanContext } from '../src/scan/schema.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo, type Repo } from './helpers/repo.js';

// The fake stands in for the Rust binary exactly as in the ropeline bridge tests.
const FAKE = fileURLToPath(new URL('./helpers/fake-ropeline.mjs', import.meta.url));
beforeEach(() => vi.stubEnv('ROPELINE_BINARY', FAKE));
afterEach(() => vi.unstubAllEnvs());

const ctxOf = (r: Repo): ScanContext => ({ cwd: r.dir, config: parseConfig(BASE_CONFIG), files: listFiles(r.dir), revision: 'test' });
const idOf = (p: { fragment: unknown }) => (p.fragment as { id: string }).id;
const py = ['def test_newid_01_works():', '    assert 1 == 1', '', 'def test_formats():', '    """LIB2-01 formats text"""', '    assert 1 == 1', ''].join('\n');

describe('SCAN-03 Spec IDs already used in tests and existing e2e tests become spec and draft journey proposals', () => {
  it('SCAN-03 trusts IDs from a doc comment and marks IDs decoded from a function name as low confidence', () => {
    const r = repo({ 'tests/test_core.py': py });
    const out = testSpecs.run(ctxOf(r));
    const byId = Object.fromEntries(out.proposals.map((p) => [idOf(p), p]));
    expect(Object.keys(byId)).toEqual(['LIB2-01', 'NEWID-01']);
    expect([byId['LIB2-01'].confidence, byId['LIB2-01'].recommended]).toEqual(['high', true]);
    expect([byId['NEWID-01'].confidence, byId['NEWID-01'].recommended]).toEqual(['low', false]);
    expect(byId['NEWID-01'].detail).toContain('decoded from a test name');
    expect((byId['LIB2-01'].fragment as { behaviour: string }).behaviour).toBe('Behaviour covered by tests tagged LIB2-01');
    expect(byId['LIB2-01'].evidence[0]).toMatchObject({ path: 'tests/test_core.py', line: 4 });
    expect(out.partial).toBeUndefined();
  });

  it('SCAN-03 reads a Go comment ID as explicit and leaves out specs already in the config', () => {
    const go = ['package x', '', '// GOID-01 parses input', 'func TestParse(t *testing.T) {', '\tt.Error("x")', '}', '', '// LIB-01 known', 'func TestKnown(t *testing.T) {', '\tt.Error("x")', '}', ''].join('\n');
    const r = repo({ 'pkg/x_test.go': go });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals.map((p) => [idOf(p), p.confidence])).toEqual([['GOID-01', 'high']]);
  });

  it('SCAN-03 reports a partial scan and names the languages when ropeline is not installed', () => {
    vi.stubEnv('ROPELINE_BINARY', `${FAKE}.missing`);
    const r = repo({ 'tests/test_core.py': py, 'src/lib/a.test.ts': `import { it, expect } from 'vitest';\nit('JSX-01 still read', () => { expect(1).toBe(1); });\n` });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals.map(idOf)).toEqual(['JSX-01']);
    expect(out.partial).toBe(true);
    expect(out.notes).toHaveLength(1);
    expect(out.notes?.[0]).toMatch(/^Python tests were not read because ropeline is not installed/);
  });

  it('SCAN-03 reports a partial scan when ropeline fails', () => {
    vi.stubEnv('FAKE_ROPELINE_FAIL', '1');
    const r = repo({ 'tests/test_core.py': py });
    const out = testSpecs.run(ctxOf(r));
    expect(out.proposals).toEqual([]);
    expect(out.partial).toBe(true);
    expect(out.notes?.[0]).toContain('Python tests were not read because ropeline failed');
  });
});
