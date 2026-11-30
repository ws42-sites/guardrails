export type Depth = 'dev' | 'merge' | 'release';
export const DEPTHS: readonly Depth[] = ['dev', 'merge', 'release'];
export type DepthSource = 'flag' | 'env' | 'ci';

export const DEPTH_LABEL: Record<Depth, string> = {
  dev: 'dev depth: partial check',
  merge: 'merge depth: only what changed since the base runs',
  release: 'release depth: everything runs',
};

const parse = (value: string, where: string): Depth => {
  const d = DEPTHS.find((x) => x === value.trim());
  if (!d) throw new Error(`${where} "${value}" is not a depth. Use one of: ${DEPTHS.join(', ')}.`);
  return d;
};

/**
 * Which depth this run is. The flag wins, then GUARDRAILS_DEPTH, then the CI event: a pull request is a merge gate;
 * a schedule, a manual dispatch, or a push to a tag or the default branch is a release run. Anything else is null,
 * which leaves today's behaviour alone. Throws on a value that is not a depth, so a typo cannot quietly narrow a run.
 */
export function resolveDepth(flag: string | undefined, env: NodeJS.ProcessEnv, baseBranch: string): { depth: Depth; source: DepthSource } | null {
  const event = env.GITHUB_EVENT_NAME;
  // A pull request is a merge gate. A step that ran the change's own code could set GUARDRAILS_DEPTH=dev to skip the
  // nightly and miss checks, so on a pull request event nothing narrows the depth below merge.
  const floor = (d: Depth): Depth => (d === 'dev' && (event === 'pull_request' || event === 'pull_request_target') ? 'merge' : d);
  if (flag !== undefined) return { depth: floor(parse(flag, '--depth')), source: 'flag' };
  if (env.GUARDRAILS_DEPTH) return { depth: floor(parse(env.GUARDRAILS_DEPTH, 'GUARDRAILS_DEPTH')), source: 'env' };
  if (event === 'pull_request' || event === 'pull_request_target') return { depth: 'merge', source: 'ci' };
  if (event === 'schedule' || event === 'workflow_dispatch') return { depth: 'release', source: 'ci' };
  if (event === 'push') {
    const ref = env.GITHUB_REF ?? '';
    if (env.GITHUB_REF_TYPE === 'tag' || ref.startsWith('refs/tags/') || ref === `refs/heads/${baseBranch}`) return { depth: 'release', source: 'ci' };
  }
  return null;
}
