import { expect, it } from 'vitest';
import { checkSetup } from '../src/checks/setup.js';
import { repo } from './helpers/repo.js';

const details = (r: ReturnType<typeof repo>) => checkSetup(r.ctx()).violations.map(({ rule, file, message }) => ({ rule, file, message }));
const testFile = { 'src/a.test.ts': "it('CORE-01 adds', () => { expect(add()).toBe(1) });" };
// Drop the helper's Vitest setup first so a case controls exactly which runner files exist.
const noVitest = (files: Record<string, string>) => repo(testFile).remove('vitest.config.ts', 'vitest.setup.ts').write(files);
const hasAssertions = 'beforeEach(() => { expect.hasAssertions(); });\n';
const jestMissing = (file: string) => ({
  rule: 'TEST-9',
  file,
  message: 'no Jest setup file calls expect.hasAssertions(). Add a setup file containing `beforeEach(() => { expect.hasAssertions(); });` to setupFilesAfterEnv.',
});

it.each([
  ['config file text', { 'jest.config.js': "module.exports = { setupFilesAfterEnv: ['<rootDir>/jest.setup.js'] };", 'jest.setup.js': hasAssertions }, []],
  ['package.json key', { 'package.json': '{"jest":{"setupFilesAfterEnv":["./jest.setup"]}}', 'jest.setup.ts': hasAssertions }, []],
  ['setup without the call', { 'jest.config.js': "module.exports = { setupFilesAfterEnv: ['./jest.setup.js'] };", 'jest.setup.js': 'beforeEach(() => {});\n' }, [jestMissing('jest.config.js')]],
  ['no setupFilesAfterEnv at all', { 'jest.config.ts': 'export default {};' }, [jestMissing('jest.config.ts')]],
  ['jest dependency only', { 'package.json': '{"devDependencies":{"ts-jest":"29"}}' }, [jestMissing('package.json')]],
])('SETUP-01 checks Jest through setupFilesAfterEnv: %s', (_name, files, expected) => {
  expect(details(noVitest(files))).toEqual(expected);
});

it.each([
  ['does not apply to a Mocha config', { '.mocharc.json': '{}' }, []],
  ['does not apply to a Mocha dependency', { 'package.json': '{"devDependencies":{"mocha":"10"}}' }, []],
  ['does not apply to a node:test script', { 'package.json': '{"scripts":{"test":"node --test test/"}}' }, []],
  ['keeps the Vitest check when Vitest sits beside Mocha', { 'vitest.config.ts': 'export default {}', '.mocharc.json': '{}' }, ['TEST-9']],
])('SETUP-01 %s', (_name, files, expected) => {
  expect(details(noVitest(files)).map((v) => v.rule)).toEqual(expected);
});

it.each([
  ['/guardrails.config.json @OWNER\n/.github/ @OWNER\n/.guardrails/ @OWNER\n', 1],
  ['* @OWNER @real\n', 0],
])('SETUP-02 does not count the @OWNER placeholder as an owner %#', (body, count) => {
  const found = details(repo({ '.github/CODEOWNERS': body })).filter((v) => v.rule === 'CFG-2');
  expect(found).toHaveLength(count);
  if (count) expect(found[0]).toEqual({ rule: 'CFG-2', file: '.github/CODEOWNERS', message: 'still has the @OWNER placeholder. Run "guardrails init --owner @you" or put a real owner in CODEOWNERS.' });
});
