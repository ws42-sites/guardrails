import { describe, expect, it } from 'vitest';
import { checkSetup } from '../src/checks/setup.js';
import { repo } from './helpers/repo.js';

const testFile = { 'src/a.test.ts': "it('CORE-01 adds', () => { expect(add()).toBe(1) });" };
const rules = (files: Record<string, string>) => checkSetup(repo({ ...testFile, ...files }).remove('vitest.config.ts', 'vitest.setup.ts').ctx()).violations.map((v) => v.rule);
const real = 'beforeEach(() => { expect.hasAssertions(); });\n';

describe('SETUP-01 only a setup file that really runs satisfies TEST-9', () => {
  it('ignores a decoy vitest config in a plain folder', () => {
    expect(rules({ 'tools/vitest.config.ts': "export default { test: { setupFiles: ['@ws42ca/guardrails/vitest-setup'] } };" })).toEqual(['TEST-9']);
    expect(rules({ 'packages/a/package.json': '{}', 'packages/a/vitest.config.ts': "export default { test: { setupFiles: ['./s.ts'] } };", 'packages/a/s.ts': real })).toEqual([]);
  });

  it.each(['// expect.hasAssertions();\n', '/* expect.hasAssertions(); */\n', 'if (false) { beforeEach(() => expect.hasAssertions()); }\n'])('rejects a setup file that only fakes the call: %s', (body) => {
    expect(rules({ 'vitest.config.ts': "export default { test: { setupFiles: ['./s.ts'] } };", 's.ts': body })).toEqual(['TEST-9']);
  });
});
