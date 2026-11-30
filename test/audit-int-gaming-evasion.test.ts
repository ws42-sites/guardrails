import { describe, expect, it } from 'vitest';
import { checkArch } from '../src/checks/arch.js';
import { codeOnly, checkGaming } from '../src/checks/gaming.js';
import { checkLint } from '../src/checks/lint.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';
import { snippet } from './helpers/snippets.js';

const opts = { clockShift: false, mutation: false, knip: false };
const BS = String.fromCharCode(92);

describe('GAME-01 comment stripping cannot hide runner detection', () => {
  const env = 'export const x = process.env.VITEST ? 1 : 2;';
  const rules = (src: string) => checkGaming(repo({ 'src/core/a.ts': src }).ctx()).violations.map((v) => [v.rule, v.line]);

  it('GAME-01 still sees code after a regex literal that ends in an escaped slash', () => {
    const regex = `const r = /a${BS}//; ${env}`;
    expect(codeOnly([regex])[0]).toContain('process.env.VITEST');
    expect(rules(regex)).toEqual([['ARCH-7', 1]]);
    expect(rules(`const r = /[/]x/g.test(s); ${env}`)).toEqual([['ARCH-7', 1]]);
  });

  it('GAME-01 keeps comments and division out of the regex path', () => {
    expect(codeOnly(['const q = a / b; // process.env.VITEST'])[0]).toBe('const q = a / b; ');
    expect(codeOnly(['const q = (a) / 2; /* x */ f()'])[0]).toBe('const q = (a) / 2;  f()');
    expect(rules(`// ${env}\n/** ${env} */`)).toEqual([]);
  });

  it('GAME-01 scans a line that starts with * when it continues an expression', () => {
    const src = 'export const y = 1\n  * (process.env.NODE_ENV === "test" ? 1 : 2);';
    expect(rules(src)).toEqual([['ARCH-7', 2]]);
    expect(rules('/**\n * process.env.VITEST\n */\nexport const z = 1;\n')).toEqual([]);
    expect(codeOnly(['const a = 1;', ' * process.env.VITEST body'])).toEqual(['const a = 1;', '']);
  });

  it('GAME-01 sees a clock probe hidden after a regex in a test file', () => {
    const src = snippet('probe-regex-evasion');
    const out = checkGaming(repo({ 'src/core/a.test.ts': src }).ctx()).violations;
    expect(out.map((v) => [v.rule, v.line])).toEqual([['ARCH-7', 1]]);
  });
});

describe('DEPS-01 a swapped source is flagged for every non-registry form', () => {
  const run = async (pkg: (spec: string) => object, spec: string) => {
    const r = repo({ 'package.json': JSON.stringify(pkg('^1.0.0')) }, { ...BASE_CONFIG, deps: { allow: ['lib'] } }).commit();
    r.write({ 'package.json': JSON.stringify(pkg(spec)) });
    return (await checkArch({ ...r.ctx('main'), options: opts })).violations.filter((v) => v.rule === 'ARCH-4').length;
  };
  const direct = (spec: string) => ({ dependencies: { lib: spec } });

  it('DEPS-01 flags gitlab, bitbucket, gist, ssh, scp-style, home and absolute sources', async () => {
    for (const spec of ['gitlab:evil/x', 'bitbucket:a/b', 'gist:abc123', 'git@github.com:evil/x.git', 'ssh://git@h/x.git', '~/evil', '/abs/evil']) expect(await run(direct, spec), spec).toBe(1);
    expect(await run(direct, '^1.2.0')).toBe(0);
  }, 60_000);

  it('DEPS-01 flags a pnpm.overrides entry that points at a git source', async () => {
    const pnpm = (spec: string) => ({ dependencies: { lib: '^1.0.0' }, pnpm: { overrides: { lib: spec } } });
    expect(await run(pnpm, 'github:evil/x')).toBe(1);
    expect(await run(pnpm, '^1.0.1')).toBe(0);
  }, 60_000);
});

describe('BAN-01 a disguised constant skip is still a skip', () => {
  const lint = async (src: string) => (await checkLint(repo({ 'src/core/a.test.ts': src }).ctx())).violations.map((v) => v.line);
  const body = "('CORE-01 a', () => { expect(1).toBe(1) });";

  it('BAN-01 sees through as, non-null, satisfies, arrays, objects and nested literals', async () => {
    const forms = ['it.skipIf(true as boolean)', 'it.skipIf(true!)', 'it.skipIf(true satisfies boolean)', 'it.skipIf([])', 'it.skipIf({})', 'it.skipIf(!1 === false)', 'it.runIf(!(1 + 1))', 'it.skipIf((true as boolean) && 1)'];
    expect(await lint(forms.map((f) => `${f}${body}`).join('\n'))).toEqual(forms.map((_, i) => i + 1));
  });

  it('BAN-01 still allows a condition that reads something real', async () => {
    const real = ['it.skipIf(flag as boolean)', 'it.skipIf(!flag!)', 'it.skipIf(process.env.CI === "1")', 'it.runIf(f())', 'it.skipIf(flag && true)'];
    const decls = 'declare const flag: boolean;\ndeclare const f: () => boolean;\n';
    expect(await lint(`${decls}${real.map((f) => `${f}${body}`).join('\n')}`)).toEqual([]);
    // A disguised constant next to the real conditions is the only line flagged.
    expect(await lint(`${decls}${[...real, 'it.skipIf(true as boolean)'].map((f) => `${f}${body}`).join('\n')}`)).toEqual([8]);
  });
});
