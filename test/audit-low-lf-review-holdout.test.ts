import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runHoldout } from '../src/holdout.js';
import { review } from '../src/review/index.js';
import { createReviewer } from '../src/review/provider.js';
import { config, fakeSpawn, input, tree } from './helpers/review.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

describe('REVIEW-01 an enabled reviewer that cannot find anything says so', () => {
  it('REVIEW-01 warns on stderr for the stub provider with no failOn, and keeps the pass result unchanged', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const r = tree({ 'a.ts': 'new' });
    const result = await review(r.dir, config(), { base: 'base' });
    const said = write.mock.calls.map((c) => String(c[0])).join('');
    write.mockRestore();
    expect(result).toEqual({ verdict: 'pass', findings: [] });
    expect(said).toContain('stub provider and no stub.failOn');
  });
});

describe('REVIEW-02 the command reviewer sees only the variables the owner allows', () => {
  it('REVIEW-02 forwards listed variables such as an API key and nothing else', async () => {
    vi.stubEnv('REVIEW_API_KEY', 'key-1');
    vi.stubEnv('OTHER_SECRET', 'nope');
    let seen: NodeJS.ProcessEnv = {};
    const fake = fakeSpawn((child) => { child.stdout.write('{"verdict":"pass","findings":[]}'); child.emit('close', 0); });
    const cfg = { ...config({ provider: 'command', command: 'review-code' }).review, envAllowlist: ['REVIEW_API_KEY', 'NOT_SET'] };
    const out = await createReviewer(cfg, (command, options) => { seen = options.env; return fake.spawn(command, options); }).review(input);
    vi.unstubAllEnvs();
    expect(out).toEqual({ verdict: 'pass', findings: [] });
    expect([seen.REVIEW_API_KEY, 'OTHER_SECRET' in seen, 'NOT_SET' in seen]).toEqual(['key-1', false, false]);
  });
});

describe('HOLD-01 holdout never deletes a folder it did not create', () => {
  const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  const hidden = () => {
    const dir = mkdtempSync(join(tmpdir(), 'guardrails-hidden-'));
    mkdirSync(join(dir, 'core'));
    writeFileSync(join(dir, 'core/a.test.ts'), 'x');
    return dir;
  };

  it('HOLD-01 leaves an existing target folder alone and reports it', () => {
    const r = repo({ 'keep/precious.ts': 'real work' }, { ...BASE_CONFIG, holdout: { specs: [], target: 'keep' } });
    sh(r.dir, 'add', '-A');
    const out = runHoldout(r.dir, r.ctx().config, hidden());
    expect([out.ran, out.violations.map((v) => v.message)]).toEqual([0, [expect.stringContaining('already exists and is not empty')]]);
    expect(existsSync(join(r.dir, 'keep/precious.ts'))).toBe(true);
  });

  it('HOLD-01 reports a holdout.path that links outside the holdout checkout instead of copying from it', () => {
    const r = repo({}, { ...BASE_CONFIG, holdout: { specs: [], path: 'link/inner' } });
    const dir = hidden();
    const outside = mkdtempSync(join(tmpdir(), 'guardrails-outside-'));
    mkdirSync(join(outside, 'inner'));
    symlinkSync(outside, join(dir, 'link'), 'junction');
    const out = runHoldout(r.dir, r.ctx().config, dir);
    expect([out.ran, out.violations.map((v) => v.message)]).toEqual([0, [expect.stringContaining('holdout.path is unsafe')]]);
  });
});
