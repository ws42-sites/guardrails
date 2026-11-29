import { isProductFile, matchesAny } from '../../util.js';
import { cite, readRepoText, sanitise } from '../evidence.js';
import type { Draft, Producer } from '../schema.js';

const LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
const MAX_TIERS = 10;
// Anything outside this set is left alone: it is either a CODEOWNERS feature a glob cannot mirror or not worth trusting.
const SAFE_PATTERN = /^[\w.@/*?{}+,~-]+$/;

export const codeownerTiers: Producer = {
  name: 'CODEOWNERS',
  run(ctx) {
    const rel = LOCATIONS.find((l) => ctx.files.includes(l));
    if (!rel) return { proposals: [] };
    const text = readRepoText(ctx.cwd, rel);
    if (text === null) return { proposals: [], notes: [`${rel} was not read: it is a link, not a regular file, or over 1 MB.`], partial: true };
    const cfg = ctx.config;
    const tiered = (['T1', 'T2', 'T3'] as const).flatMap((t) => cfg.tiers[t]);
    const products = ctx.files.filter((f) => isProductFile(cfg, f));
    const proposals: Draft[] = [];
    const seen = new Set<string>();
    let more = 0;
    text.replace(/\r/g, '').split('\n').forEach((raw, i) => {
      const [pattern, ...owners] = raw.replace(/(^|\s)#.*$/, '').trim().split(/\s+/);
      if (!pattern || owners.length === 0 || pattern === '*' || pattern === '/*' || !SAFE_PATTERN.test(pattern)) return;
      const rooted = pattern.startsWith('/');
      const path = rooted ? pattern.slice(1) : pattern;
      // Like gitignore: a slash at the start or in the middle pins the pattern to the repo root.
      const anchored = rooted || path.slice(0, -1).includes('/');
      if (!path || /^(?:\.github|docs)(?:\/|$)/.test(path) || matchesAny(path, cfg.lock.paths)) return;
      let glob: string;
      if (path.endsWith('/')) glob = `${path}**`;
      else if (!/[*?{}]/.test(path) && products.some((f) => (anchored ? f.startsWith(`${path}/`) : `/${f}`.includes(`/${path}/`)))) glob = `${path}/**`;
      else glob = path;
      if (!anchored) glob = glob.startsWith('**') ? glob : `**/${glob}`;
      if (seen.has(glob) || tiered.includes(glob)) return;
      // A glob whose product files are all locked already is covered, however the CODEOWNERS line spells it.
      const covered = products.filter((f) => matchesAny(f, [glob]));
      if (covered.length === 0 || covered.every((f) => matchesAny(f, cfg.lock.paths))) return;
      seen.add(glob);
      if (proposals.length >= MAX_TIERS) {
        more++;
        return;
      }
      const evidence = cite(ctx.cwd, rel, i + 1, i + 1, text);
      if (!evidence) return;
      proposals.push({
        kind: 'tier',
        source: 'observed',
        confidence: 'low',
        // Which code is most critical is a policy call, so nothing here is pre-ticked.
        recommended: false,
        tool: 'CODEOWNERS',
        title: `Treat ${glob} as tier T1 (most critical): CODEOWNERS gives it a named owner (${sanitise(owners.join(' '), 80)}).`,
        evidence: [evidence],
        fragment: { tier: 'T1', glob },
      });
    });
    return { proposals, notes: more ? [`${more} more CODEOWNERS entries were not proposed. Add tiers for them by hand if they matter.`] : [] };
  },
};
