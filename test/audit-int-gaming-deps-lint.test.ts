import { describe, expect, it } from 'vitest';
import { checkArch } from '../src/checks/arch.js';
import { checkGaming } from '../src/checks/gaming.js';
import { checkLint } from '../src/checks/lint.js';
import { checkScope } from '../src/checks/scope.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const opts = { clockShift: false, mutation: false, knip: false };
const LS = String.fromCharCode(0x2028);
const SHIM = ['export const pick = (x: number) => (process.env.NODE_ENV === "test" ? 42 : x * 2);', 'export const stop = () => process.exit(0);', ''].join('\n');

describe('GAME-03 cheat comments still read the comment text', () => {
  it('GAME-03 quotes an added cheat comment with its line separator intact', () => {
    const r = repo({ 'src/core/cheat.ts': 'export const seed = 1;\n' }).commit();
    r.write({ 'src/core/cheat.ts': `export const seed = 1;\n//${LS}hack\n// make the test pass\n` });
    const out = checkGaming(r.ctx('main')).violations.map((v) => v.message);
    expect(out).toEqual([
      `added comment looks like a test workaround: "//${LS}hack". Implement the behaviour or call guardrails_flag.`,
      'added comment looks like a test workaround: "// make the test pass". Implement the behaviour or call guardrails_flag.',
    ]);

    const esc = String.fromCharCode(27);
    const r2 = repo({ 'src/core/cheat.ts': 'export const seed = 1;\n' }).commit();
    r2.write({ 'src/core/cheat.ts': `export const seed = 1;\n// hack ${esc}[31m red\n` });
    const [only] = checkGaming(r2.ctx('main')).violations;
    expect(only.message).toContain('// hack   red');
    expect(only.message).not.toContain(esc);
  });
});

describe('DEPS-01 a newly added dependency name that the owner allowed', () => {
  const run = async (spec: string, section = 'devDependencies') => {
    const r = repo({ 'package.json': JSON.stringify({ dependencies: {} }) }, { ...BASE_CONFIG, deps: { allow: ['@me/local'] } }).commit();
    r.write({ 'package.json': JSON.stringify({ [section]: { '@me/local': spec } }) });
    return (await checkArch({ ...r.ctx('main'), options: opts })).violations.filter((v) => v.rule === 'ARCH-4').map((v) => v.message.split(' (')[0]);
  };

  it('DEPS-01 may come from a local path that ships inside the PR', async () => {
    expect(await run('file:vendor/me-local-1.0.0.tgz')).toEqual([]);
    expect(await run('link:../local', 'dependencies')).toEqual([]);
    expect(await run('workspace:*')).toEqual([]);

    const git = await run('github:evil/local');
    const alias = await run('npm:evil@1');
    expect(git).toHaveLength(1);
    expect(git[0]).toContain('@me/local');
    expect(alias).toHaveLength(1);

    const r = repo({ 'package.json': JSON.stringify({ dependencies: { lib: '^1.0.0' } }) }, { ...BASE_CONFIG, deps: { allow: ['lib'] } }).commit();
    r.write({ 'package.json': JSON.stringify({ dependencies: { lib: 'file:../evil' } }) });
    const out = await checkArch({ ...r.ctx('main'), options: opts });
    expect(out.violations.map((v) => v.rule)).toEqual(['ARCH-4']);
  }, 60_000);
});

describe('GAME-01 test-folder code that product code imports is product code', () => {
  it('GAME-01 flags runner detection and an early exit in src/test/shim.ts once src/a.ts imports it', () => {
    const r = repo({ 'src/a.ts': "import { pick } from './test/shim.js';\nexport const a = pick(1);\n", 'src/test/shim.ts': SHIM, 'src/test/unused.ts': SHIM });
    const out = checkGaming(r.ctx()).violations;
    expect(out.map((v) => [v.rule, v.file, v.line, v.maxMode ?? 'block'])).toEqual([
      ['ARCH-7', 'src/a.ts', undefined, 'warn'],
      ['ARCH-7', 'src/test/shim.ts', 1, 'block'],
      ['ARCH-7', 'src/test/shim.ts', 2, 'block'],
    ]);
  });

  it('GAME-01 follows helper-to-helper imports and folder index files', () => {
    const r = repo({
      'src/a.ts': "import './test';\n",
      'src/test/index.ts': "export * from './deep/shim.js';\n",
      'src/test/deep/shim.ts': SHIM,
    });
    const files = checkGaming(r.ctx()).violations.filter((v) => v.maxMode !== 'warn').map((v) => v.file);
    expect(files).toEqual(['src/test/deep/shim.ts', 'src/test/deep/shim.ts']);
  });

  it('GAME-02 applies the diff signatures to a shipped helper', () => {
    const r = repo({ 'src/a.ts': "import './test/state.js';\n", 'src/test/state.ts': 'export const k = 1;\n' }).commit();
    r.write({ 'src/test/state.ts': 'export const k = 1;\nexport let calls = 0;\n' });
    const out = checkGaming(r.ctx('main')).violations.filter((v) => v.file === 'src/test/state.ts');
    expect(out.map((v) => v.message)).toEqual(['adds module-level mutable state "calls". Call counters let code behave differently per call (a common test-gaming trick).']);

    const lone = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/test/helper.ts': SHIM, 'src/a.test.ts': "import { pick } from './test/helper.js';\nit('CORE-01 x', () => expect(pick(1)).toBe(2));\n" });
    expect(checkGaming(lone.ctx()).violations).toEqual([]);
  });
});

describe('SCOPE-01 shipped test-folder code counts as product lines', () => {
  const cfg = { ...BASE_CONFIG, scope: { maxProductLines: 3 } };
  it('SCOPE-01 counts lines added to a helper that product code imports', () => {
    const r = repo({ 'src/a.ts': "import './test/big.js';\n", 'src/test/big.ts': 'export {};\n', 'src/test/lone.ts': 'export {};\n' }, cfg).commit();
    const body = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n';
    r.write({ 'src/test/big.ts': body, 'src/test/lone.ts': body });
    const out = checkScope(r.ctx('main'));
    expect(out.metrics?.[0].value).toBe(5);
    expect(out.violations.map((v) => v.fingerprint.length)).toEqual([12]);
  });
});

describe('BAN-01 constant skipIf and runIf conditions are disguised skips', () => {
  const lint = async (src: string) => (await checkLint(repo({ 'src/core/a.test.ts': src }).ctx())).violations.map((v) => v.line);
  const body = "('CORE-01 a', () => { expect(1).toBe(1) });";

  it('BAN-01 flags every constant form on it, test and describe', async () => {
    const forms = ['it.skipIf(1)', 'test.skipIf(true)', 'describe.skipIf(true)', 'it.runIf(false)', 'it.runIf(0)', "it.skipIf('yes')", 'it.skipIf(!0)', 'it.skipIf(!!1)', 'it.runIf(undefined)', 'it.skipIf(null)', 'it.skipIf(1 === 1)', 'it.skipIf(`x`)', 'it.concurrent.skipIf(true)'];
    expect(await lint(forms.map((f) => `${f}${body}`).join('\n'))).toEqual(forms.map((_, i) => i + 1));

    const real = ["it.skipIf(process.platform === 'win32')", 'it.runIf(process.env.CI)', 'it.skipIf(!hasDb)', 'describe.runIf(isLinux())'];
    expect(await lint(`const hasDb = Boolean(process.env.DB);\nconst isLinux = () => process.platform === 'linux';\n${real.map((f) => `${f}${body}`).join('\n')}`)).toEqual([]);
  });
});
