import { describe, expect, it } from 'vitest';
import { checkLint } from '../src/checks/lint.js';
import { violation } from '../src/util.js';
import { repo } from './helpers/repo.js';

const BIDI = String.fromCharCode(0x202e);
const ESC = String.fromCharCode(27);
// Fixture text: a skipped test inside a file with a hostile name.
const skipped = "it.skip('CORE-01 a', () => { expect(1).toBe(1) });\n";

describe('BAN-01 hostile file names never reach violation output raw', () => {
  it('BAN-01 scrubs bidi and escape characters from violation file and message but keeps the fingerprint stable', () => {
    const raw = `tests/evil${BIDI}${ESC}[31m.test.ts`;
    const v = violation('TEST-1', raw, `bad ${raw}\nsecond line`, 'k');
    expect(v.file).not.toMatch(/[\u202e\u001b]/);
    expect(v.message).not.toMatch(/[\u202e\u001b]/);
    expect(v.message).toContain('\nsecond line');
    expect(v.fingerprint).toBe(violation('TEST-1', raw, 'other', 'k').fingerprint);
    expect(v.fingerprint).not.toBe(violation('TEST-1', 'tests/evil.test.ts', 'other', 'k').fingerprint);
  });

  it('BAN-01 still lints a bidi-named test file and reports it with a clean name', async () => {
    const r = repo({ 'tests/a.test.ts': skipped }).commit();
    r.write({ [`tests/evil${BIDI}.test.ts`]: skipped });
    const files = (await checkLint(r.ctx())).violations.map((x) => x.file);
    expect(files.some((f) => f.startsWith('tests/evil') && f.endsWith('.test.ts'))).toBe(true);
    expect(files.join('\n')).not.toContain(BIDI);
  });
});
