import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../src/config.js';
import { review } from '../src/review/index.js';
import { config, tree } from './helpers/review.js';

// The command reports "pass" only when the named variable reached it, so a result shows what the reviewer saw.
const sees = (name: string) => `node -e "process.stdout.write(JSON.stringify(process.env.${name}?{verdict:'pass',findings:[]}:{verdict:'fail',findings:[{file:'a.ts',message:'${name} missing'}]}))"`;
const baseJson = (review: object) => JSON.stringify({ version: 1, review: { enabled: true, onlyWhenRisky: false, ...review } });

describe('REVIEW-01 review.envAllowlist is part of the config schema', () => {
  it('REVIEW-01 defaults to an empty list', () => {
    expect(parseConfig({ version: 1 }).review).toMatchObject({ envAllowlist: [] });
  });

  it('REVIEW-01 accepts plain variable names', () => {
    expect(parseConfig({ version: 1, review: { envAllowlist: ['ANTHROPIC_API_KEY', '_x1'] } }).review).toMatchObject({ envAllowlist: ['ANTHROPIC_API_KEY', '_x1'] });
  });

  it.each(['1BAD', 'A=B', 'has space', '', 'A-B', 'A;rm'])('REVIEW-01 rejects the name %j', (name) => {
    // A good name is accepted, so the throw below is about this name and not about an unknown key.
    expect(parseConfig({ version: 1, review: { envAllowlist: ['GOOD_NAME'] } }).review.envAllowlist).toEqual(['GOOD_NAME']);
    expect(() => parseConfig({ version: 1, review: { envAllowlist: [name] } })).toThrow();
  });
});

describe('REVIEW-02 the allowlist comes from the base branch config', () => {
  it('REVIEW-02 forwards a listed variable to the command reviewer', async () => {
    vi.stubEnv('REVIEW_API_KEY', 'key-1');
    const command = sees('REVIEW_API_KEY');
    const cfg = config({ provider: 'command', command, envAllowlist: ['REVIEW_API_KEY'] });
    // The base must have enabled review and listed the name; a PR alone cannot vouch for its own allowlist.
    const r = tree({ 'a.ts': 'new' }, '', { 'guardrails.config.json': baseJson({ provider: 'command', command, envAllowlist: ['REVIEW_API_KEY'] }) });
    const out = await review(r.dir, cfg, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out).toEqual({ verdict: 'pass', findings: [] });
  });

  it('REVIEW-02 does not forward a variable that is not listed', async () => {
    vi.stubEnv('REVIEW_API_KEY', 'key-1');
    vi.stubEnv('UNLISTED_KEY', 'key-2');
    const command = sees('UNLISTED_KEY');
    const cfg = config({ provider: 'command', command, envAllowlist: ['REVIEW_API_KEY'] });
    // The base lists another name, so the reviewer runs; the unlisted variable must still be missing from its environment.
    const r = tree({ 'a.ts': 'new' }, '', { 'guardrails.config.json': baseJson({ provider: 'command', command, envAllowlist: ['REVIEW_API_KEY'] }) });
    const out = await review(r.dir, cfg, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out).toEqual({ verdict: 'fail', findings: [{ file: 'a.ts', message: 'UNLISTED_KEY missing' }] });
  });

  it('REVIEW-02 a PR that adds a name to the list does not get it forwarded', async () => {
    vi.stubEnv('OTHER_SECRET', 'nope');
    const command = sees('OTHER_SECRET');
    const head = config({ provider: 'command', command, envAllowlist: ['OTHER_SECRET'] });
    const r = tree({ 'a.ts': 'new' }, '', { 'guardrails.config.json': baseJson({ provider: 'command', command }) });
    const out = await review(r.dir, head, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out.verdict).toBe('fail');
  });

  it('REVIEW-02 a PR that empties the list keeps what the base allowed', async () => {
    vi.stubEnv('REVIEW_API_KEY', 'key-1');
    const command = sees('REVIEW_API_KEY');
    const head = config({ provider: 'command', command });
    const r = tree({ 'a.ts': 'new' }, '', { 'guardrails.config.json': baseJson({ provider: 'command', command, envAllowlist: ['REVIEW_API_KEY'] }) });
    const out = await review(r.dir, head, { base: 'base' });
    vi.unstubAllEnvs();
    expect(out).toEqual({ verdict: 'pass', findings: [] });
  });
});
