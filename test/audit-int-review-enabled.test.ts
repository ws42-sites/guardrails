import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { review } from '../src/review/index.js';
import { BASE_CONFIG, repo } from './helpers/repo.js';

const REVIEW = { enabled: true, onlyWhenRisky: false, stub: { failOn: ['WEAKEN'] } };
const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });

function pr(review: object, headReview: object) {
  const r = repo({ 'src/a.ts': 'export const a = 1;\n' }, { ...BASE_CONFIG, review });
  r.commit('base');
  sh(r.dir, 'branch', '-M', 'main');
  sh(r.dir, 'checkout', '-q', '-b', 'pr');
  r.write({ 'guardrails.config.json': JSON.stringify({ ...BASE_CONFIG, review: headReview }), 'src/a.ts': 'export const a = 1; // WEAKEN\n' });
  sh(r.dir, 'add', '-A');
  sh(r.dir, 'commit', '-q', '-m', 'pr');
  return r;
}

describe('REVIEW-02 a PR cannot switch off a review the base branch turned on', () => {
  it('REVIEW-02 still runs the reviewer when the PR sets review.enabled to false', async () => {
    const r = pr(REVIEW, { ...REVIEW, enabled: false });
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect(out.verdict).toBe('fail');
  });

  it('REVIEW-02 stays skipped when neither base nor PR enables review', async () => {
    const r = pr({ ...REVIEW, enabled: false }, { ...REVIEW, enabled: false });
    const out = await review(r.dir, loadConfig(r.dir), { base: 'main' });
    expect(out.verdict).toBe('skipped');
    // Skipping needs both sides off: once base has it on, the same PR is reviewed.
    const on = pr(REVIEW, { ...REVIEW, enabled: false });
    expect((await review(on.dir, loadConfig(on.dir), { base: 'main' })).verdict).toBe('fail');
  });
});
