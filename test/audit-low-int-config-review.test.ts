import { describe, expect, it, vi } from 'vitest';
import { review } from '../src/review/index.js';
import { config, tree } from './helpers/review.js';

// The command reports "pass" only when the named variable reached it, so a result shows what the reviewer saw.
const sees = (name: string) => `node -e "process.stdout.write(JSON.stringify(process.env.${name}?{verdict:'pass',findings:[]}:{verdict:'fail',findings:[{file:'a.ts',message:'${name} missing'}]}))"`;

describe('REVIEW-02 a PR cannot widen the reviewer environment when the base never enabled review', () => {
  it('REVIEW-02 drops the head allowlist when the base has no config at all', async () => {
    vi.stubEnv('CI_SECRET', 'secret-1');
    const head = config({ provider: 'command', command: sees('CI_SECRET'), envAllowlist: ['CI_SECRET'] });
    const r = tree({ 'a.ts': 'new' });
    const out = await review(r.dir, head, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out.verdict).toBe('fail');
  });

  it('REVIEW-02 drops the head allowlist when the base has review disabled', async () => {
    vi.stubEnv('CI_SECRET', 'secret-1');
    const head = config({ provider: 'command', command: sees('CI_SECRET'), envAllowlist: ['CI_SECRET'] });
    const baseJson = JSON.stringify({ version: 1, review: { enabled: false } });
    const r = tree({ 'a.ts': 'new' }, '', { 'guardrails.config.json': baseJson });
    const out = await review(r.dir, head, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out.verdict).toBe('fail');
  });
});
