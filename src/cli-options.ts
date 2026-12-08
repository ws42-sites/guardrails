// The CLI's options. The agent hook reads the same table to tell an option's value from the sub-command, so the
// two cannot drift apart. No imports: the hook loads this on every agent command.
export const CLI_OPTIONS = {
    out: { type: 'string' }, check: { type: 'boolean' }, 'base-url': { type: 'string' }, depth: { type: 'string' }, changed: { type: 'boolean' }, ids: { type: 'string' }, 'only-enforced': { type: 'boolean' },
    sitemap: { type: 'boolean' }, 'require-contact': { type: 'boolean' },
    base: { type: 'string' }, labels: { type: 'string' }, 'clock-shift': { type: 'boolean' }, mutation: { type: 'boolean' },
    'no-knip': { type: 'boolean' }, 'no-check': { type: 'boolean' }, only: { type: 'string' }, format: { type: 'string' }, cwd: { type: 'string' },
    json: { type: 'boolean' }, all: { type: 'boolean' }, explain: { type: 'string' }, 'explain-tests': { type: 'boolean' }, proof: { type: 'string' }, verify: { type: 'string' }, 'include-inferred': { type: 'boolean' }, accept: { type: 'string' }, reject: { type: 'string' }, digest: { type: 'string' },
    owner: { type: 'string' }, force: { type: 'boolean' }, verbose: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    lines: { type: 'string' }, file: { type: 'string' }, mutate: { type: 'string' },
    'fails-on-base': { type: 'boolean' }, specs: { type: 'string' }, agent: { type: 'string' }, dir: { type: 'string' },
    preset: { type: 'string' }, by: { type: 'string' }, 'dry-run': { type: 'boolean' }, llm: { type: 'boolean' }, url: { type: 'string' }, require: { type: 'string' }, e2e: { type: 'boolean' }, run: { type: 'string' }, 'update-baseline': { type: 'boolean' }, shard: { type: 'string' }, glob: { type: 'string' },
    review: { type: 'boolean' }, report: { type: 'string' }, tested: { type: 'string' }, head: { type: 'string' }, overrides: { type: 'string' }, since: { type: 'string' }, pr: { type: 'string' }, issue: { type: 'string' }, rule: { type: 'string' }, label: { type: 'string' }, reason: { type: 'string' },
    events: { type: 'string' }, results: { type: 'string', multiple: true }, proofs: { type: 'string', multiple: true }, nightly: { type: 'string' }, previous: { type: 'string' }, record: { type: 'boolean' }, sha: { type: 'string' }, comments: { type: 'string' }, cache: { type: 'string' }, failures: { type: 'string' }, 'agent-name': { type: 'string' },
} as const;
