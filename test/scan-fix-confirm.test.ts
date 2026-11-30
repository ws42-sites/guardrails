import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { BASE_CONFIG } from './helpers/repo.js';
import { confirm, configJson, readText, reviewed } from './helpers/scan-confirm.js';
import type { Draft } from '../src/scan/schema.js';
import { forbiddenDraft, lockDraft, tierDraft } from './helpers/scan-core.js';

const rec = (d: Draft): Draft => ({ ...d, recommended: true });

// guardrails.md holds the owner's own lock paths, tier globs and boundary rule; the JSON holds none of them.
const MD = [
  '---',
  'lock.paths: ["docs/**"]',
  'tiers.T3: ["src/legacy/**"]',
  'architecture.forbidden: [{"name":"owner-rule","from":["src/a/**"],"to":["src/b/**"],"message":"owner"}]',
  '---',
  '# Rules',
  '',
].join('\n');

describe('CONFIRM-02 confirm adds without overwriting, validates the config, baselines imported rules and logs every decision', () => {
  it('CONFIRM-02 keeps the lock paths, tier globs and boundary rules the owner wrote in guardrails.md', async () => {
    const drafts = [lockDraft('.eslintrc.json'), tierDraft('src/new/**'), forbiddenDraft('imp:one', ['src/c/**'], ['src/d/**'])].map(rec);
    const { r, digest, producers } = reviewed(drafts, { version: 1, sourceRoots: ['src'], specs: BASE_CONFIG.specs }, { 'guardrails.md': MD });
    await confirm(r.dir, { accept: ['recommended'], digest, producers });
    const cfg = loadConfig(r.dir);
    expect(cfg.lock.paths).toEqual(expect.arrayContaining(['docs/**', '.eslintrc.json']));
    expect(cfg.tiers.T3).toEqual(['src/legacy/**', 'src/new/**']);
    expect(cfg.architecture.forbidden.map((f) => f.name)).toEqual(['owner-rule', 'imp:one']);
  });

  it('CONFIRM-02 keeps both boundary rules when two accepted rules share a name', async () => {
    const drafts = [forbiddenDraft('eslint:zone:1', ['src/a/**'], ['src/b/**']), forbiddenDraft('eslint:zone:1', ['src/c/**'], ['src/d/**'])].map(rec);
    const { r, digest, producers } = reviewed(drafts);
    const res = await confirm(r.dir, { accept: ['recommended'], digest, producers });
    const rules = configJson(r.dir).architecture.forbidden;
    expect(res.accepted).toHaveLength(2);
    expect(rules.map((x: { to: string[] }) => x.to[0]).sort()).toEqual(['src/b/**', 'src/d/**']);
    expect(new Set(rules.map((x: { name: string }) => x.name)).size).toBe(2);
  });

  it('CONFIRM-02 says the digest is missing, not that the proposals changed, and writes nothing', async () => {
    const { r, file, producers } = reviewed([lockDraft('.eslintrc.json')]);
    await expect(confirm(r.dir, { accept: [file.proposals[0].id], digest: '', producers })).rejects.toThrow('needs the digest from npx guardrails proposals');
    expect(readText(r.dir, '.guardrails/confirmations.jsonl')).toBeNull();
  });

  it('CONFIRM-02 refuses "recommended" when nothing is recommended and logs nothing', async () => {
    const { r, file, digest, producers } = reviewed([rec(lockDraft('.eslintrc.json'))]);
    expect(file.proposals[0].recommended).toBe(true);
    const quiet = reviewed([lockDraft('.eslintrc.json')]);
    await expect(confirm(quiet.r.dir, { accept: ['recommended'], digest: quiet.digest, producers: quiet.producers })).rejects.toThrow('Nothing is recommended');
    expect(readText(quiet.r.dir, '.guardrails/confirmations.jsonl')).toBeNull();
    expect((await confirm(r.dir, { accept: ['recommended'], digest, producers })).accepted).toHaveLength(1);
  });
});
