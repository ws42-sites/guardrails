import { SOURCE_EXT, matchesAny } from '../../util.js';
import { canonicalJson, sha256 } from '../schema.js';

/** Most exemption globs one config may add to a rule; past this the list is too long to read in a proposal. */
export const MAX_EXEMPT = 50;

/** Guardrails only judges source files, so only they decide whether an exemption touches a rule. */
export const sourceFiles = (files: readonly string[]): string[] => files.filter((f) => SOURCE_EXT.test(f));
export const anyMatch = (files: readonly string[], globs: readonly string[]): boolean => files.some((f) => matchesAny(f, globs));

/** Eight hex characters of what a rule says, so the same rule keeps the same name however the config is reordered. */
export const stableId = (from: readonly string[], to: readonly string[]): string => sha256(canonicalJson({ from, to })).slice(0, 8);

export const list = (gs: readonly string[]): string => (gs.length <= 3 ? gs.join(', ') : `${gs.slice(0, 3).join(', ')} and ${gs.length - 3} more`);
export const union = (...lists: (readonly string[] | undefined)[]): string[] => [...new Set(lists.flatMap((l) => l ?? []))];

/** The fixed folder or file text a glob starts with, before its first wildcard. */
const literalPrefix = (g: string): string => g.split(/[*?{[]/)[0];

/**
 * True when a rooted exemption glob could reach files the rule glob covers, whether or not those files exist today (a generated or
 * gitignored folder is absent from the scan but appears after a build). A glob that starts with a wildcard says nothing about
 * where it applies, so only the files that exist can decide it.
 */
export const mayOverlap = (ruleGlobs: readonly string[], exemptions: readonly string[]): boolean =>
  exemptions.some((e) => {
    const pe = literalPrefix(e);
    return pe !== '' && ruleGlobs.some((r) => { const pr = literalPrefix(r); return pr.startsWith(pe) || pe.startsWith(pr); });
  });
