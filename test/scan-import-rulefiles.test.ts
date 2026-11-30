import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codeownerTiers } from '../src/scan/importers/codeowners.js';
import { ruleFileLocks } from '../src/scan/importers/rulefiles.js';
import { proposalSchema, stamp } from '../src/scan/schema.js';
import { repo } from './helpers/repo.js';
import { BIDI, ESC, ctxFor } from './helpers/scan-import.js';

const locks = (files: Record<string, string>, extra: object = {}) => ruleFileLocks.run(ctxFor(repo(files), extra));
const paths = (out: ReturnType<typeof locks>) => out.proposals.map((p) => (p.kind === 'lock.path' ? p.fragment.path : ''));

const KNOWN: [string, string][] = [
  ['.eslintrc.json', 'eslint'],
  ['eslint.config.mjs', 'eslint'],
  ['.dependency-cruiser.js', 'dependency-cruiser'],
  ['.importlinter', 'import-linter'],
  ['.golangci.yml', 'golangci'],
  ['.golangci.toml', 'golangci'],
  ['deny.toml', 'cargo-deny'],
  ['clippy.toml', 'clippy'],
  ['.clippy.toml', 'clippy'],
  ['ruff.toml', 'ruff'],
  ['.ruff.toml', 'ruff'],
  ['biome.json', 'biome'],
  ['biome.jsonc', 'biome'],
  ['.stylelintrc.json', 'stylelint'],
  ['stylelint.config.js', 'stylelint'],
  ['.semgrep.yml', 'semgrep'],
];

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it.each(KNOWN)('SCAN-02 proposes locking %s as a %s rule file', (file, tool) => {
    const out = locks({ [file]: 'rules\n' });
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0]).toMatchObject({
      kind: 'lock.path',
      source: 'imported',
      confidence: 'high',
      recommended: true,
      tool,
      title: `Lock ${file} so agents can't weaken your ${tool} rules.`,
      fragment: { path: file },
      evidence: [{ path: file, line: 1, endLine: 1 }],
    });
    expect(proposalSchema.safeParse(stamp(out.proposals[0])).success).toBe(true);
  });

  it('SCAN-02 finds rule files at any depth', () => {
    expect(paths(locks({ 'packages/api/ruff.toml': 'x = 1\n', 'a/b/c/deny.toml': 'x = 1\n' }))).toEqual(['a/b/c/deny.toml', 'packages/api/ruff.toml']);
  });

  it('SCAN-02 leaves out files under fixtures, test helpers and vendor folders', () => {
    const out = locks({ 'fixtures/app/.eslintrc.json': '{}', 'test/data/biome.json': '{}', 'vendor/lib/ruff.toml': 'x = 1', 'src/__fixtures__/deny.toml': 'x = 1' });
    expect(out.proposals).toEqual([]);
  });

  it('SCAN-02 skips a rule file the config already locks', () => {
    const lock = { lock: { paths: ['guardrails.config.json', 'configs/**', 'biome.json'] } };
    const out = locks({ 'configs/.eslintrc.json': '{}', 'biome.json': '{}', 'ruff.toml': 'x = 1' }, lock);
    expect(paths(out)).toEqual(['ruff.toml']);
  });

  it('SCAN-02 skips an empty rule file quietly', () => {
    const out = locks({ 'ruff.toml': '  \n\n', 'deny.toml': 'x = 1' });
    expect(paths(out)).toEqual(['deny.toml']);
    expect(out.skipped).toEqual([]);
  });

  it('SCAN-02 lists shared manifests as skipped with the section line, never as a lock', () => {
    const out = locks({
      'pyproject.toml': '[project]\nname = "x"\n\n[tool.ruff.lint]\nselect = ["E"]\n\n[tool.importlinter]\nroot_package = "x"\n',
      'setup.cfg': '[metadata]\nname = x\n\n[importlinter]\nroot_package = x\n',
      'Cargo.toml': '[package]\nname = "x"\n\n[lints.rust]\nunsafe_code = "forbid"\n',
      'package.json': '{\n  "name": "x",\n  "eslintConfig": { "rules": {} }\n}\n',
      'web/pyproject.toml': '[project]\nname = "plain"\n',
    });
    expect(out.proposals).toEqual([]);
    const rows = (out.skipped ?? []).map((s) => [s.tool, s.evidence.path, s.evidence.line]);
    expect(rows).toEqual([
      ['Cargo lints', 'Cargo.toml', 4],
      ['eslint', 'package.json', 3],
      ['import-linter', 'pyproject.toml', 7],
      ['ruff', 'pyproject.toml', 4],
      ['import-linter', 'setup.cfg', 4],
    ]);
    expect((out.skipped ?? [])[0].reason).toContain('also holds other settings');
  });

  it('SCAN-02 does not read a symlinked rule file', () => {
    const r = repo({ 'real.toml': 'x = 1\n' });
    try {
      symlinkSync(join(r.dir, 'real.toml'), join(r.dir, 'deny.toml'));
    } catch {
      // No link rights on this machine: the file is simply absent, which must also yield nothing.
    }
    expect(ruleFileLocks.run(ctxFor(r)).proposals).toEqual([]);
  });

  it('SCAN-02 gives the same output on every run (rule files)', () => {
    const r = repo({ 'ruff.toml': 'x = 1', 'a/deny.toml': 'x = 1', 'pyproject.toml': '[tool.ruff]\nx = 1\n' });
    expect(JSON.stringify(ruleFileLocks.run(ctxFor(r)))).toBe(JSON.stringify(ruleFileLocks.run(ctxFor(r))));
  });
});

const OWNERS = [
  '# who owns what',
  '* @everyone',
  '/* @everyone',
  '/src/core/ @core-team',
  '/src/lib @lib-team',
  '/.github/ @ops',
  '/docs/ @writers',
  '/guardrails.config.json @o',
  '/scripts/ @ops',
  'src/util @utils # trailing comment',
  '/src/api/*.ts @api-team @other',
  '/src/odd[1]/ @nobody',
  '/src/lonely/',
].join('\n');
const SRC = { 'src/core/a.ts': 'export {};\n', 'src/lib/b.ts': 'export {};\n', 'src/util/c.ts': 'export {};\n', 'src/api/d.ts': 'export {};\n', 'scripts/run.sh': 'echo\n' };
const NO_TIERS = { tiers: { T1: [], T2: [], T3: [] } };
const owners = (files: Record<string, string>, extra: object = {}) => codeownerTiers.run(ctxFor(repo(files), extra));
const globs = (out: ReturnType<typeof owners>) => out.proposals.map((p) => (p.kind === 'tier' ? p.fragment.glob : ''));

describe('SCAN-02 Rules from dependency-cruiser and ESLint import exactly or are listed as unreadable, and rule files are proposed as locks', () => {
  it('SCAN-02 proposes a low-confidence, unticked T1 tier for owned product code and cites the line', () => {
    const out = owners({ ...SRC, '.github/CODEOWNERS': OWNERS }, NO_TIERS);
    expect(globs(out)).toEqual(['src/core/**', 'src/lib/**', 'src/util/**', 'src/api/*.ts']);
    expect(out.proposals[0]).toMatchObject({
      kind: 'tier',
      source: 'observed',
      confidence: 'low',
      recommended: false,
      tool: 'CODEOWNERS',
      title: 'Treat src/core/** as tier T1 (most critical): CODEOWNERS gives it a named owner (@core-team).',
      fragment: { tier: 'T1', glob: 'src/core/**' },
      evidence: [{ path: '.github/CODEOWNERS', line: 4, endLine: 4 }],
    });
    expect(out.proposals[2].title).toContain('(@utils)');
    expect(out.proposals[3].title).toContain('(@api-team @other)');
    expect(proposalSchema.safeParse(stamp(out.proposals[0])).success).toBe(true);
  });

  it('SCAN-02 skips catch-alls, .github and docs, locked paths, no-owner lines, unsafe patterns and non-product paths', () => {
    const out = owners({ ...SRC, '.github/CODEOWNERS': OWNERS }, { ...NO_TIERS, lock: { paths: ['src/lib/**', 'guardrails.config.json'] } });
    expect(globs(out)).toEqual(['src/core/**', 'src/util/**', 'src/api/*.ts']);
  });

  it('SCAN-02 anchors a CODEOWNERS pattern with a slash in the middle to the repo root', () => {
    const files = { 'src/ui/a.ts': 'export {};\n', 'pkg/src/ui/b.ts': 'export {};\n', 'pkg/ui/c.ts': 'export {};\n', '.github/CODEOWNERS': 'src/ui @a\nui/ @b\n' };
    expect(globs(owners(files, NO_TIERS))).toEqual(['src/ui/**', '**/ui/**']);
  });

  it('SCAN-02 skips a glob that is already in a tier', () => {
    const out = owners({ ...SRC, '.github/CODEOWNERS': OWNERS });
    expect(globs(out)).toEqual(['src/util/**', 'src/api/*.ts']);
  });

  it('SCAN-02 uses the first CODEOWNERS location that exists', () => {
    const files = { ...SRC, 'CODEOWNERS': '/src/api/ @root\n', 'docs/CODEOWNERS': '/src/core/ @docs\n' };
    const r = repo(files);
    r.remove('.github/CODEOWNERS');
    expect(globs(codeownerTiers.run(ctxFor(r, NO_TIERS)))).toEqual(['src/api/**']);
  });

  it('SCAN-02 caps proposals at ten and notes how many were left out', () => {
    const files: Record<string, string> = {};
    const lines: string[] = [];
    for (let i = 1; i <= 13; i++) {
      const n = String(i).padStart(2, '0');
      files[`src/f${n}/x.ts`] = 'export {};\n';
      lines.push(`/src/f${n}/ @team${n}`);
    }
    const out = owners({ ...files, '.github/CODEOWNERS': lines.join('\n') }, NO_TIERS);
    expect(out.proposals).toHaveLength(10);
    expect(globs(out)[9]).toBe('src/f10/**');
    expect(out.notes).toEqual([expect.stringContaining('3 more CODEOWNERS entries were not proposed')]);
  });

  it('SCAN-02 strips terminal escapes from the owners shown in the title', () => {
    const out = owners({ ...SRC, '.github/CODEOWNERS': `/src/api/ @a${ESC}[31mb\n` }, NO_TIERS);
    expect(out.proposals[0].title).toBe('Treat src/api/** as tier T1 (most critical): CODEOWNERS gives it a named owner (@ab).');
    expect(JSON.stringify(out)).not.toContain(ESC);
  });

  it('SCAN-02 locks only paths of plain characters; any other name is skipped with a clean reason', () => {
    const odd = ['src[a]/ruff.toml', 'x{y}/deny.toml', 'pkg!/clippy.toml', 'a b/ruff.toml'];
    // A bidi name is listed now that git paths are read with -z. It yields no lock and a skip reason that never echoes the name.
    const out = locks({ [`evil${BIDI}/biome.json`]: 'x = 1\n', 'ok-dir_1.2/@s+t/ruff.toml': 'x = 1\n', ...Object.fromEntries(odd.map((f) => [f, 'x = 1\n'])) });
    expect(paths(out)).toEqual(['ok-dir_1.2/@s+t/ruff.toml']);
    expect(out.skipped).toHaveLength(odd.length + 1);
    expect((out.skipped ?? []).every((x) => x.reason.includes('is not locked because its name holds characters Guardrails cannot lock safely'))).toBe(true);
    expect(JSON.stringify(out.skipped)).not.toContain(BIDI);
  });

  it('SCAN-02 does not read a symlinked CODEOWNERS', () => {
    const r = repo({ ...SRC, 'real-owners': '/src/api/ @a\n' });
    r.remove('.github/CODEOWNERS');
    let linked = true;
    try {
      symlinkSync(join(r.dir, 'real-owners'), join(r.dir, 'CODEOWNERS'));
    } catch {
      linked = false; // No link rights on this machine: the file is simply absent, which must also yield nothing.
    }
    const out = codeownerTiers.run(ctxFor(r, NO_TIERS));
    expect(out.proposals).toEqual([]);
    expect(linked ? out.partial : true).toBe(true);
  });

  it('SCAN-02 gives the same output on every run (code owners)', () => {
    const r = repo({ ...SRC, '.github/CODEOWNERS': OWNERS });
    expect(JSON.stringify(codeownerTiers.run(ctxFor(r, NO_TIERS)))).toBe(JSON.stringify(codeownerTiers.run(ctxFor(r, NO_TIERS))));
  });
});
