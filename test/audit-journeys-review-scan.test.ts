import { afterEach, describe, expect, it, vi } from 'vitest';

// Counts reads of the one big test file, so a scan that re-reads it per hit is caught.
const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: ((p: unknown, ...rest: unknown[]) => {
      if (String(p).endsWith('a.test.ts')) reads.n++;
      return (fs.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync,
  };
});

import { affectedTests } from '../src/affected.js';
import { parseConfig } from '../src/config.js';
import { testSpecs } from '../src/scan/producers/specs.js';
import { listFiles } from '../src/util.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

afterEach(() => { reads.n = 0; });

describe('SPEC-01 scan reads each test file once however many hits it holds', () => {
  it('SPEC-01 cites a popular spec ID from at most two reads of its test file', () => {
    const body = Array.from({ length: 200 }, (_, i) => `describe('EXTRA-01 g${i}', () => { it('EXTRA-01 case ${i}', () => { expect(1).toBe(1); }); });`).join('\n');
    const r = repo({ 'tests/a.test.ts': `${body}\n` });
    const out = testSpecs.run({ cwd: r.dir, config: parseConfig(BASE_CONFIG), files: listFiles(r.dir), revision: 'test' });
    expect(out.proposals[0].evidence).toHaveLength(3);
    expect(reads.n).toBeLessThanOrEqual(2);
  });
});

describe('CI-02 affected runs everything when an import cannot be resolved', () => {
  it('CI-02 selects the test behind a tsconfig paths alias', async () => {
    const r = repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'src/lib.ts': 'export const lib = 1;\n',
      'test/c.test.ts': "import { lib } from '@/lib';\nvoid lib;\n",
    }).commit();
    r.write({ 'src/lib.ts': 'export const lib = 2;\n' });
    const out = await affectedTests(r.dir, r.ctx().config, 'HEAD');
    expect(out.all || out.tests.includes('test/c.test.ts')).toBe(true);
  });
});
