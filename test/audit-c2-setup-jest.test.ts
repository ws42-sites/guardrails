import { describe, expect, it } from 'vitest';
import { checkSetup } from '../src/checks/setup.js';
import { repo } from './helpers/repo.js';

const testFile = { 'src/a.test.ts': "it('CORE-01 adds', () => { expect(add()).toBe(1) });" };
const jest = (files: Record<string, string>) => checkSetup(repo({ ...testFile, ...files }).remove('vitest.config.ts', 'vitest.setup.ts').ctx()).violations.map((v) => v.rule);
const cfg = "module.exports = { setupFilesAfterEnv: ['./s.ts'] };";
const real = 'beforeEach(() => { expect.hasAssertions(); });\n';

describe('SETUP-01 a Jest setup file must really call expect.hasAssertions', () => {
  it.each(['// expect.hasAssertions();\n', '/* expect.hasAssertions(); */\n', 'if (false) { beforeEach(() => expect.hasAssertions()); }\n'])('rejects a Jest setup that only fakes the call: %s', (body) => {
    expect(jest({ 'jest.config.js': cfg, 's.ts': body })).toEqual(['TEST-9']);
  });

  it('accepts a real call, and ignores a decoy Jest config in a plain folder', () => {
    expect(jest({ 'jest.config.js': cfg, 's.ts': '// expect.hasAssertions();\n' })).toEqual(['TEST-9']);
    expect(jest({ 'jest.config.js': cfg, 's.ts': real })).toEqual([]);
    expect(jest({ 'jest.config.js': '', 'tools/jest.config.js': cfg, 's.ts': real })).toEqual(['TEST-9']);
  });
});
