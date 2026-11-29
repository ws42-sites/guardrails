import { describe, expect, it } from 'vitest';
import { run } from '../src/runner.js';
import { toMarkdown, toText } from '../src/report.js';
import { repo } from './helpers/repo.js';

// CI-02: when check --changed limits lint to the changed files, the report says so, so a reader never mistakes
// a narrowed lint run for a full one. A full run names nothing.

const base = {
  'package.json': '{"name":"app"}\n',
  'src/core/a.ts': 'export const a = 1;\n',
  'src/core/a.test.ts': "import { a } from './a';\nit('CORE-01 adds', () => { expect(a).toBe(1); });\n",
  'src/core/b.ts': 'export const b = 2;\n',
};

describe('CI-02 a narrowed lint run is named in the report', () => {
  it('CI-02 says lint covered only changed files and selected tests, in text, markdown and JSON, and a full run does not', async () => {
    const r = repo(base).commit().write({ 'src/core/a.ts': 'export const a = 1; // v2\n' });
    const gated = await run({ cwd: r.dir, knip: false, changed: true, base: 'HEAD', env: {} });
    const full = await run({ cwd: r.dir, knip: false });
    expect([gated.partial, gated.narrowed, full.narrowed]).toEqual([true, ['lint'], undefined]);
    expect([toText(gated).includes('lint limited to changed files and selected tests'), toText(full).includes('lint limited')]).toEqual([true, false]);
    expect(toMarkdown(gated)).toContain('Lint covered only the changed files and the selected tests.');
  });
});
