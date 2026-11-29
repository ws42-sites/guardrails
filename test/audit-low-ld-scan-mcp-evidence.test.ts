import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRepoText } from '../src/scan/evidence.js';
import { scanRepo } from '../src/scan/index.js';
import { repo } from './helpers/repo.js';
import { config } from './helpers/scan-core.js';

// Counts every realpath of one folder, whichever variant the code calls.
const seen = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const note = (p: unknown) => { seen.paths.push(String(p)); };
  const realpathSync = Object.assign(
    (p: string, o?: object) => { note(p); return actual.realpathSync(p, o as never); },
    { native: (p: string, o?: object) => { note(p); return actual.realpathSync.native(p, o as never); } },
  );
  return { ...actual, default: { ...actual, realpathSync }, realpathSync };
});
afterEach(() => { seen.paths.length = 0; });

describe('ARCH-01 a scan resolves the repo root once, however many files it reads', () => {
  it('ARCH-01 thirty reads inside one scan cost at most two root lookups, and a read outside a scan still checks the root', () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/lib/f${i}.ts`, `export const v${i} = ${i};\n`]));
    const r = repo(files, config()).commit();
    const root = r.dir;
    let read = 0;
    scanRepo(root, {
      producers: [{ name: 'reader', run: (ctx) => { for (const f of ctx.files) if (readRepoText(root, f) !== null) read++; return { proposals: [] }; } }],
    });
    expect(read).toBeGreaterThanOrEqual(30);
    expect(seen.paths.filter((p) => p === root).length).toBeLessThanOrEqual(2);
    seen.paths.length = 0;
    readRepoText(root, 'src/lib/f1.ts');
    expect(seen.paths.filter((p) => p === root)).toHaveLength(1);
  });
});
