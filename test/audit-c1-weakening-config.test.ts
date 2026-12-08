import { expect, it } from 'vitest';
import { checkTests, compareConfigs } from '../src/checks/tests.js';
import { run } from '../src/runner.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const APPROVED = 'guardrails:config-approved';
const sound = "it('CORE-01 adds', () => { expect(1).toBe(1); expect(2).toBe(2); });\n";
const pkg = (test: string) => JSON.stringify({ name: 'x', scripts: { test } });
const runner = (body: string) => `export default { test: { ${body} } };\n`;
const flagged = (r: ReturnType<typeof repo>, labels: string[] = []) =>
  checkTests(r.ctx('main', labels)).violations.filter((v) => v.rule === 'TEST-7').map((v) => `${v.file}: ${v.message.split('. ')[0]}`);

it('MODE-01 a PR config that switches the weakening rules off cannot hide the weakening', async () => {
  const r = repo({ 'src/core/a.test.ts': sound, 'src/core/b.test.ts': sound.replace('CORE-01 adds', 'CORE-01 more') }).commit();
  r.remove('src/core/b.test.ts').write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, rules: { 'TEST-7': 'off', 'TEST-10': 'off' } }) });
  const blocked = await run({ cwd: r.dir, base: 'main', knip: false, only: ['tests'] });
  expect(blocked.findings.filter((f) => f.rule === 'TEST-7' && f.mode === 'block').map((f) => f.message)).toEqual(
    expect.arrayContaining([expect.stringContaining('deleted base test "CORE-01 more"'), expect.stringContaining('config loosened: rules.TEST-7: set to off')]));
  expect(blocked.findings.find((f) => f.rule === 'TEST-10')?.mode).toBe('warn');
  // A code owner's config-approved label is the one way to loosen the rules.
  const approved = await run({ cwd: r.dir, base: 'main', knip: false, only: ['tests'], labels: [APPROVED] });
  expect(approved.findings.filter((f) => f.rule === 'TEST-7').map((f) => f.mode)).toEqual([]);
});

it.each<{ name: string; files: Record<string, string>; expected: string }>([
  { name: 'package.json scripts.test', files: { 'package.json': pkg('true') }, expected: 'package.json: test runner loosened: scripts.test changed' },
  { name: 'a vitest exclude', files: { 'vitest.config.ts': runner("exclude: ['src/**'], setupFiles: ['./vitest.setup.ts']") }, expected: 'vitest.config.ts: test runner loosened: exclude now hides more tests' },
  { name: 'passWithNoTests', files: { 'vitest.config.ts': runner('passWithNoTests: true') }, expected: 'vitest.config.ts: test runner loosened: passWithNoTests turned on' },
  { name: 'a narrower include', files: { 'vitest.config.ts': runner("include: ['nothing/**']") }, expected: 'vitest.config.ts: test runner loosened: include now picks fewer tests' },
])('DIFF-03 changing $name needs the config-approved label', ({ files, expected }) => {
  const r = repo({ 'src/core/a.test.ts': sound, 'package.json': pkg('vitest run') }).commit();
  r.write(files);
  expect(flagged(r)).toEqual([expected]);
  expect(flagged(r, [APPROVED])).toEqual([]);
});

it('DIFF-03 tightening the runner config, and an unchanged one, stay quiet while a hollowed-out one does not', () => {
  const r = repo({ 'src/core/a.test.ts': sound, 'package.json': pkg('vitest run'), 'vitest.config.ts': runner("include: ['src/**'], exclude: ['a/**']") }).commit();
  r.write({ 'vitest.config.ts': runner("include: ['src/**', 'lib/**'], exclude: []") });
  const tighter = flagged(r);
  r.write({ 'package.json': pkg('echo ok') });
  expect(flagged(r)).toEqual(['package.json: test runner loosened: scripts.test changed']);
  expect(tighter).toEqual([]);
});

it('DIFF-03 emptying mutation.tiers counts as loosening', () => {
  expect(compareConfigs({ mutation: { tiers: ['T1'] } }, { mutation: { tiers: [] } })).toEqual(['mutation.tiers: removed "T1"']);
});
