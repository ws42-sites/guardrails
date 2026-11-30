import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { review } from '../src/review/index.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const REVIEW = { enabled: true, onlyWhenRisky: false, stub: { failOn: ['WEAKEN'] } };
/** A repo with the reviewer on main, then a PR branch the caller edits. */
function pr(settings: object = REVIEW) {
  const r = repo({ 'src/auth/login.ts': 'export const a = 1;\n' }, { ...BASE_CONFIG, review: settings }).commit('base');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: r.dir, stdio: 'pipe' });
  git('branch', '-M', 'main');
  git('checkout', '-q', '-b', 'pr');
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'pr'); };
  return { r, commit };
}

describe('REVIEW-02 an oversized diff cannot hide a change from the reviewer', () => {
  it('REVIEW-02 fails closed when the diff was truncated and still reviews one that fits', async () => {
    const { r, commit } = pr({ ...REVIEW, maxDiffBytes: 400 });
    r.write({ 'aaa-generated.txt': `${'x'.repeat(2000)}\n`, 'src/auth/login.ts': 'export const a = 1; // WEAKEN\n' });
    commit();
    const cut = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect(cut.verdict).toBe('fail');
    expect(cut.findings[0]?.message).toMatch(/maxDiffBytes/);
    // The same change under the default limit still gets the stub verdict.
    const roomy = pr();
    roomy.r.write({ 'aaa-generated.txt': `${'x'.repeat(2000)}\n`, 'src/auth/login.ts': 'export const a = 1; // WEAKEN\n' });
    roomy.commit();
    const fits = await review(roomy.r.dir, loadConfig(roomy.r.dir), { base: 'main' });
    expect(fits.verdict === 'fail' && fits.findings[0]?.file).toBe('src/auth/login.ts');
  });
});

describe('REVIEW-01 the reviewer settings come from the base branch, not the PR', () => {
  it('REVIEW-01 judges a PR that loosens review.stub.failOn by the base reviewer', async () => {
    const { r, commit } = pr();
    const loosened = { ...BASE_CONFIG, review: { ...REVIEW, stub: { failOn: [] } } };
    r.write({ 'guardrails.config.json': JSON.stringify(loosened), 'src/auth/login.ts': 'export const a = 1; // WEAKEN\n' });
    commit();
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect([out.verdict, out.findings[0]?.file]).toEqual(['fail', 'src/auth/login.ts']);
  });
});
