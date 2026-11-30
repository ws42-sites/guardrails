import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkTests, compareConfigs } from '../src/checks/tests.js';
import { init } from '../src/init.js';
import { testChangedCommand, withScript } from '../src/init-install.js';
import { fresh } from './helpers/fresh-repo.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

beforeEach(() => {
  vi.stubEnv('GUARDRAILS_AGENT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const TAB = String.fromCharCode(9);
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');
const scripts = (dir: string) => (JSON.parse(read(dir, 'package.json')) as { scripts?: Record<string, string> }).scripts ?? {};
const app = (extra: object) => ({ 'package.json': `${JSON.stringify({ name: 'demo', version: '1.0.0', ...extra }, null, 2)}${LF}`, 'src/a.ts': `export const a = 1;${LF}` });

describe('INIT-01 init adds a test:changed script that runs only the affected tests', () => {
  it.each([
    ['vitest', { devDependencies: { vitest: '^2.0.0' } }, 'guardrails affected --run "vitest run"'],
    ['jest', { devDependencies: { jest: '^29.0.0' } }, 'guardrails affected --run "jest"'],
    ['mocha', { devDependencies: { mocha: '^10.0.0' } }, 'guardrails affected --run "mocha"'],
    ['node:test', { scripts: { test: 'node --test' } }, 'guardrails affected --run "node --test"'],
  ])('INIT-01 a %s project gets its own runner in the script', (_name, extra, expected) => {
    const dir = fresh(app(extra));
    const res = init({ cwd: dir, owner: '@o' });
    expect([scripts(dir)['test:changed'], res.written.includes('package.json')]).toEqual([expected, true]);
  });

  it('INIT-01 an existing test:changed script is left alone, and a second run adds nothing', () => {
    const own = fresh(app({ devDependencies: { vitest: '^2.0.0' }, scripts: { 'test:changed': 'vitest --changed' } }));
    init({ cwd: own, owner: '@o' });
    expect(scripts(own)['test:changed']).toBe('vitest --changed');
    const again = fresh(app({ devDependencies: { vitest: '^2.0.0' } }));
    init({ cwd: again, owner: '@o' });
    expect(scripts(again)['test:changed']).toBe('guardrails affected --run "vitest run"');
    expect(init({ cwd: again, owner: '@o' }).written).toEqual([]);
  });

  it('INIT-01 no runner means no script, so nothing is wired to a command that cannot run', () => {
    const dir = fresh(app({}));
    init({ cwd: dir, owner: '@o' });
    expect(scripts(dir)['test:changed']).toBeUndefined();
    expect(testChangedCommand(null)).toBeNull();
  });

  it('INIT-01 the script is spliced in without reformatting the owner file (CRLF and tabs stay)', () => {
    const lines = ['{', `${TAB}"name": "demo",`, `${TAB}"scripts": {`, `${TAB}${TAB}"build": "tsc"`, `${TAB}},`, `${TAB}"devDependencies": {`, `${TAB}${TAB}"vitest": "^2.0.0"`, `${TAB}}`, '}', ''];
    const dir = fresh({ ...app({}), 'package.json': lines.join(CR + LF) });
    init({ cwd: dir, owner: '@o' });
    const after = read(dir, 'package.json');
    expect([scripts(dir).build, scripts(dir)['test:changed'], after.includes(`${TAB}${TAB}"build": "tsc",${CR}${LF}${TAB}${TAB}"test:changed"`), after.replaceAll(CR + LF, '').includes(LF)]).toEqual(['tsc', 'guardrails affected --run "vitest run"', true, false]);
  });

  it('INIT-01 withScript adds a scripts block when there is none and refuses a scripts value that is not an object', () => {
    expect(JSON.parse(withScript(`{"name":"x"}${LF}`, 'test:changed', 'c') as string)).toEqual({ name: 'x', scripts: { 'test:changed': 'c' } });
    expect([withScript('{"scripts":"no"}', 'test:changed', 'c'), withScript('{"scripts":{"test:changed":"x"}}', 'test:changed', 'c'), withScript('[]', 'test:changed', 'c')]).toEqual([null, null, null]);
  });
});

describe('DIFF-03 loosening the change-scoping config counts as weakening', () => {
  const before = { ci: { selection: { maxFraction: 0.6, minTests: 20 }, dataGlobs: ['**/fixtures/**', '**/*.snap'], globalFiles: ['package.json', '.nvmrc'] } };
  const changes = (after: object) => compareConfigs(before, after as never);

  it('DIFF-03 raising ci.selection.maxFraction or minTests is loosening, lowering them is not', () => {
    expect(changes({ ci: { ...before.ci, selection: { maxFraction: 0.9, minTests: 50 } } })).toEqual(['ci.selection.maxFraction: 0.6 -> 0.9', 'ci.selection.minTests: 20 -> 50']);
    expect(changes({ ci: { ...before.ci, selection: { maxFraction: 0.4, minTests: 5 } } })).toEqual([]);
  });

  it('DIFF-03 removing a ci.dataGlobs or ci.globalFiles entry is loosening, adding one is not', () => {
    expect(changes({ ci: { ...before.ci, dataGlobs: ['**/fixtures/**'], globalFiles: ['package.json'] } })).toEqual(['ci.dataGlobs: removed "**/*.snap"', 'ci.globalFiles: removed ".nvmrc"']);
    expect(changes({ ci: { ...before.ci, dataGlobs: [...before.ci.dataGlobs, 'golden/**'], globalFiles: [...before.ci.globalFiles, 'Makefile'] } })).toEqual([]);
  });

  it('DIFF-03 a PR that raises the selection limit in guardrails.config.json blocks until a code owner approves', () => {
    const r = repo({}, { ...BASE_CONFIG, ci: { selection: { maxFraction: 0.5 } } }).commit();
    r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, ci: { selection: { maxFraction: 1 } } }) });
    const hits = (labels: string[]) => checkTests(r.ctx('main', labels)).violations.filter((v) => v.rule === 'TEST-7').map((v) => v.message.split('. ')[0]);
    expect(hits([])).toEqual(['config loosened: ci.selection.maxFraction: 0.5 -> 1']);
    expect(hits(['guardrails:config-approved'])).toEqual([]);
  });
});
