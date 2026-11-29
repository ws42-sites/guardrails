import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { confirmProposals, type ConfirmOptions } from '../../src/scan/confirm.js';
import { scanRepo, writeScan } from '../../src/scan/index.js';
import type { Draft, Producer } from '../../src/scan/schema.js';
import { BASE_CONFIG, repo } from './repo.js';
import { fake } from './scan-core.js';

export const NOW = new Date('2026-01-02T03:04:05.000Z');

/** A committed repo whose proposals were scanned and "reviewed": the file is on disk and the digest is the one a human would be shown. */
export function reviewed(drafts: Draft[], config: object = BASE_CONFIG, files: Record<string, string> = {}, producers?: Producer[]) {
  const r = repo(files, config).commit();
  const prods = producers ?? [fake('fake', drafts)];
  const file = scanRepo(r.dir, { producers: prods });
  const { digest } = writeScan(r.dir, file);
  return { r, producers: prods, file, digest };
}

/** Confirm as a human: an empty env, a fixed name and a fixed clock. */
export const confirm = (dir: string, opts: Partial<ConfirmOptions> & Pick<ConfirmOptions, 'accept' | 'digest'>) =>
  confirmProposals(dir, { by: 'Josh', env: {}, now: () => NOW, ...opts });

export const readText = (dir: string, rel: string): string | null => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : null);
export const configJson = (dir: string) => JSON.parse(readFileSync(join(dir, 'guardrails.config.json'), 'utf8'));
