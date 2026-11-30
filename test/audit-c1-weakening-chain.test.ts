import { expect, it } from 'vitest';
import { checkTests } from '../src/checks/tests.js';
import { run } from '../src/runner.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const sound = "it('CORE-01 adds', () => { expect(1).toBe(1); expect(2).toBe(2); });\n";
const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: 'x', scripts });
const flagged = (r: ReturnType<typeof repo>, labels: string[] = []) =>
  checkTests(r.ctx('main', labels)).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.message.split('. ')[0]);

it.each([
  { name: 'a script that scripts.test calls', edit: { 'test:unit': 'true' }, expected: 'test runner loosened: scripts.test:unit changed' },
  { name: 'a pretest hook', edit: { pretest: 'echo skipped' }, expected: 'test runner loosened: scripts.pretest changed' },
  { name: 'a script two calls deep', edit: { 'test:core': 'true' }, expected: 'test runner loosened: scripts.test:core changed' },
])('DIFF-03 hollowing out $name needs the config-approved label', ({ edit, expected }) => {
  const base = { test: 'npm run test:unit', 'test:unit': 'pnpm run test:core', 'test:core': 'vitest run', pretest: 'tsc --noEmit' };
  const r = repo({ 'src/core/a.test.ts': sound, 'package.json': pkg(base) }).commit();
  r.write({ 'package.json': pkg({ ...base, ...edit }) });
  expect(flagged(r)).toEqual([expected]);
  expect(flagged(r, ['guardrails:config-approved'])).toEqual([]);
});

it('MODE-01 a PR config cannot lift the floor by naming a label already on the PR', async () => {
  const r = repo({ 'src/core/a.test.ts': sound, 'src/core/b.test.ts': sound.replace('CORE-01 adds', 'CORE-01 more') }).commit();
  r.remove('src/core/b.test.ts').write({
    'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, labels: { configApproved: 'enhancement' }, rules: { 'TEST-7': 'off' } }),
  });
  const res = await run({ cwd: r.dir, base: 'main', knip: false, only: ['tests'], labels: ['enhancement'] });
  expect(res.findings.filter((f) => f.rule === 'TEST-7' && f.mode === 'block').map((f) => f.message)).toEqual(
    expect.arrayContaining([expect.stringContaining('deleted base test "CORE-01 more"')]));
});
