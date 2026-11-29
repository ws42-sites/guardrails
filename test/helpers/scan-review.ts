import { PROPOSALS_FORMAT, stamp, scanFileSchema, type Draft, type ScanFile, type Skipped } from '../../src/scan/schema.js';
import { EVIDENCE } from './scan-core.js';

export const DIGEST = 'ab'.repeat(32);

/** A valid proposals file built from drafts. */
export const fileOf = (drafts: Draft[], extra: { skipped?: Skipped[]; notes?: string[]; partial?: boolean } = {}): ScanFile =>
  scanFileSchema.parse({ format: PROPOSALS_FORMAT, revision: 'rev1', partial: false, notes: [], skipped: [], ...extra, proposals: drafts.map(stamp) });

export const ev = (path: string, line: number, excerpt: string) => ({ ...EVIDENCE, path, line, endLine: line, excerpt });
