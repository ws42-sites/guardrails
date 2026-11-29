import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scanRepo, writeScan } from '../src/scan/index.js';
import { repo } from './helpers/repo.js';
import { confirm } from './helpers/scan-confirm.js';
import { config } from './helpers/scan-core.js';

const RULE = (to: string) => `    { name: 'no-ui', severity: 'error', from: { path: '^src/ui/' }, to: { path: '${to}' } }`;
const CRUISER = (to: string, top = '') => `${top}module.exports = {\n  forbidden: [\n${RULE(to)}\n  ],\n};\n`;
const boundaries = (dir: string) => scanRepo(dir).proposals.filter((p) => p.kind === 'architecture.forbidden');

describe('ARCH-01 a decision about an imported boundary follows the rule, not the lines around it', () => {
  it('ARCH-01 a rejected boundary stays rejected after a comment line is added above it', async () => {
    const r = repo({ '.dependency-cruiser.cjs': CRUISER('^src/db/') }, config()).commit();
    const first = scanRepo(r.dir);
    const boundary = first.proposals.filter((p) => p.kind === 'architecture.forbidden');
    expect(boundary).toHaveLength(1);
    const { digest } = writeScan(r.dir, first);
    await confirm(r.dir, { accept: [], reject: [boundary[0].id], digest });
    expect(boundaries(r.dir)).toEqual([]);
    r.write({ '.dependency-cruiser.cjs': CRUISER('^src/db/', '// owned by the platform team\n') });
    expect(boundaries(r.dir)).toEqual([]);
  });

  it('ARCH-01 an accepted rule that is later widened is offered again as a change', async () => {
    const r = repo({ '.dependency-cruiser.cjs': CRUISER('^src/db/') }, config()).commit();
    const first = scanRepo(r.dir);
    const { digest } = writeScan(r.dir, first);
    await confirm(r.dir, { accept: [first.proposals.find((p) => p.kind === 'architecture.forbidden')?.id as string], digest });
    expect(boundaries(r.dir)).toEqual([]);
    r.write({ '.dependency-cruiser.cjs': CRUISER('^src/(db|cache)/') });
    const again = boundaries(r.dir);
    expect(again).toHaveLength(1);
    expect(again[0].kind === 'architecture.forbidden' && again[0].fragment.to).toEqual(['src/db/**', 'src/cache/**']);
  });
});

describe('SPEC-01 Rust, Python and Go test titles are read by ropeline once while the files are unchanged', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'guardrails-count-'));
    const fake = pathToFileURL(join(process.cwd(), 'test', 'helpers', 'fake-ropeline.mjs')).href;
    // Counts each launch, then behaves exactly like the fake binary.
    writeFileSync(join(dir, 'counting.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.ROPELINE_RUNS, 'x');\nawait import(${JSON.stringify(fake)});\n`);
    vi.stubEnv('ROPELINE_BINARY', join(dir, 'counting.mjs'));
    vi.stubEnv('ROPELINE_RUNS', join(dir, 'runs.txt'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const runs = () => {
    try { return readFileSync(join(dir, 'runs.txt'), 'utf8').length; } catch { return 0; }
  };

  it('SPEC-01 repeated scans share one ropeline read until a test file changes', () => {
    const r = repo({ 'tests/test_core.py': 'def test_formats():\n    """NEWID-02 formats text"""\n    assert 1 == 1\n' }, config()).commit();
    scanRepo(r.dir);
    scanRepo(r.dir);
    expect(runs()).toBe(1);
    r.write({ 'tests/test_core.py': 'def test_formats():\n    """NEWID-02 formats text, twice"""\n    assert 1 == 1\n    assert 2 == 2\n' });
    scanRepo(r.dir);
    expect(runs()).toBe(2);
  });
});
