import { symlinkSync } from 'node:fs';
import { BASE_CONFIG } from './repo.js';
import { stamp, type Draft, type Evidence, type Producer } from '../../src/scan/schema.js';


export const EVIDENCE: Evidence = { path: 'a.ts', line: 1, endLine: 1, hash: '0'.repeat(64), excerpt: 'x' };

const base = { source: 'observed' as const, confidence: 'high' as const, recommended: false, tool: 'fake', title: 'A plain sentence.', evidence: [EVIDENCE] };

export const specDraft = (id: string, over: Partial<Draft> = {}): Draft =>
  ({ ...base, kind: 'spec', fragment: { id, tier: 'T2', behaviour: `${id} behaves` }, ...over }) as Draft;
export const lockDraft = (path: string): Draft => ({ ...base, kind: 'lock.path', fragment: { path } });
export const tierDraft = (glob: string): Draft => ({ ...base, kind: 'tier', fragment: { tier: 'T3', glob } });
export const forbiddenDraft = (name: string, from: string[], to: string[]): Draft =>
  ({ ...base, kind: 'architecture.forbidden', fragment: { name, from, to, message: 'no' } });
export const journeyDraft = (id: string): Draft =>
  ({ ...base, kind: 'journey', fragment: { id, title: 'A user signs in and out', priority: 'P1', steps: ['open', 'sign in'], specs: [], routes: [] } });

export const fake = (name: string, proposals: Draft[], extra: object = {}): Producer => ({ name, run: () => ({ proposals, ...extra }) });
export const ids = (ds: Draft[]) => ds.map((d) => stamp(d).id);

/** A valid config copy with extra top-level sections merged in. */
export const config = (extra: object = {}) => ({ ...JSON.parse(JSON.stringify(BASE_CONFIG)), ...extra });

/** Directory junction on Windows, plain symlink elsewhere; neither needs elevation on Windows. */
export const linkDir = (target: string, path: string) => symlinkSync(target, path, 'junction');

/** A file symlink needs developer mode on Windows; report whether the attack could even be built here. */
export function linkFile(target: string, path: string): { made: boolean; code?: string } {
  try {
    symlinkSync(target, path, 'file');
    return { made: true };
  } catch (e) {
    return { made: false, code: (e as NodeJS.ErrnoException).code };
  }
}
