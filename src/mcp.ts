#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { run } from './runner.js';
import { affectedTests, releaseSelection } from './affected.js';
import { buildProof } from './affected-proof.js';
import { type Depth, resolveDepth } from './depth.js';
import { toJson, toMarkdown, toText } from './report.js';
import { RULES, ruleInfo } from './rules.js';
import { loadConfig } from './config.js';
import { specMatrix } from './checks/tests.js';
import { validateTest } from './validate.js';
import type { CheckContext } from './types.js';
import { addFlag } from './flags.js';
import { survivingMutants } from './checks/mutation.js';
import { journeyMatrix } from './checks/journeys.js';
import { decided, isStaleAsync, mdOnly, readScan, scanRepoAsync, writeScan } from './scan/index.js';
import { explainText, numbered, reviewJson, type ReviewJson } from './scan/review.js';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (e: unknown) => ({ ...text(`error: ${e instanceof Error ? e.message : String(e)}`), isError: true });
const cwdArg = z.string().optional().describe('Project root. Defaults to the server working directory (or GUARDRAILS_CWD).');
const depthArg = z.enum(['dev', 'merge', 'release']).optional().describe('dev: changes against HEAD (partial). merge: changes against the base. release: everything, ignoring the base. Default: GUARDRAILS_DEPTH, then the CI event, then merge.');
const rootOf = (cwd?: string) => cwd ?? process.env.GUARDRAILS_CWD ?? process.cwd();

/** The project root, its config and the depth (explicit, else GUARDRAILS_DEPTH or the CI event; undefined when none applies), shared by the two change-scoped tools. */
function scopeOf(cwd: string | undefined, depth: Depth | undefined) {
  const root = rootOf(cwd);
  const cfg = loadConfig(root);
  return { root, cfg, depth: depth ?? resolveDepth(undefined, process.env, cfg.baseBranch)?.depth };
}

const git = (cwd: string, ...args: string[]): string | null => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/**
 * The ref diff mode compares against when the agent passes none: origin/<baseBranch>, else <baseBranch>, unless HEAD is that branch.
 * Without it a deleted or weakened test looks fine locally and fails only in CI.
 */
export function defaultBase(root: string): { base: string | null; note: string } {
  const off = (why: string) => ({ base: null, note: `diff mode: off (${why}). Deleted or weakened tests, baseline growth and new dependencies are not checked; pass base to turn it on.` });
  let branch: string;
  try {
    branch = loadConfig(root).baseBranch;
  } catch {
    return off('the config could not be read');
  }
  if (git(root, 'rev-parse', '--abbrev-ref', 'HEAD') === branch) return off(`you are on the base branch ${branch}`);
  for (const ref of [`origin/${branch}`, branch]) {
    if (git(root, 'rev-parse', '--verify', '--quiet', `refs/${ref.startsWith('origin/') ? 'remotes' : 'heads'}/${ref}`)) return { base: ref, note: `diff mode: ${ref} (the configured base branch; pass base to compare with something else)` };
  }
  return off(`the base branch ${branch} was not found`);
}

/** Biggest proposal list one tool response carries; the rest stay in the saved file and the CLI. */
export const MAX_ITEMS = 50;
function capItems(j: ReviewJson): ReviewJson & { itemsOmitted?: number; omittedNote?: string } {
  if (j.items.length <= MAX_ITEMS) return j;
  const n = j.items.length - MAX_ITEMS;
  // The ready-made commands cover every proposal, including the hidden ones, so withhold them: a person must not accept items nobody showed them.
  return {
    ...j, items: j.items.slice(0, MAX_ITEMS), itemsOmitted: n, commands: { recommended: null, pickExample: null },
    omittedNote: `${n} more proposals are not shown here. The confirm commands are left out because "recommended" would also accept the hidden ones. Ask the user to run "npx guardrails proposals" to see all of them.`,
  };
}

export function createServer(): McpServer {
  const server = new McpServer({ name: 'guardrails', version: VERSION });

  server.registerTool('guardrails_check', {
    description: 'Run the guardrails checks (docs, tests, ESLint bans, architecture). Call before every commit. Returns PASS/FAIL with what to fix. Without base it compares with the configured base branch (origin/<baseBranch>, else <baseBranch>) and says which; on the base branch itself diff mode is off and the output says so.',
    inputSchema: {
      cwd: cwdArg,
      base: z.string().optional().describe('Git ref for diff mode (e.g. origin/main). Enables budget, weakening and new-dependency checks.'),
      only: z.array(z.enum(['docs', 'runbook', 'ci', 'suite', 'setup', 'tests', 'lint', 'arch', 'gaming', 'flags', 'scope', 'journeys', 'failbase', 'clock', 'mutation', 'languages'])).optional(),
      clockShift: z.boolean().optional().describe('Also rerun the test suite with the clock shifted (slow).'),
    },
  }, async ({ cwd, base, only, clockShift }) => {
    try {
      const root = rootOf(cwd);
      const chosen = base === undefined ? defaultBase(root) : { base, note: `diff mode: ${base} (as asked)` };
      const r = await run({ cwd: root, base: chosen.base, only, clockShift, knip: !only || only.includes('arch') });
      return text(`${chosen.note}
${toText(r)}`);
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_affected_tests', {
    description: 'Read-only: which test files a change can affect, as the guardrails.selection/1 proof JSON (decision selected or all, a reason code, and per-test why). Run only the selected tests; when decision is all, run everything. Changes nothing in the project.',
    inputSchema: { cwd: cwdArg, base: z.string().optional().describe('Git ref to compare with (default: the configured base branch). Ignored at dev and release depth.'), depth: depthArg },
  }, async ({ cwd, base, depth }) => {
    try {
      const { root, cfg, depth: resolved } = scopeOf(cwd, depth);
      const d = resolved ?? 'merge';
      const a = d === 'release' ? releaseSelection(root, cfg) : await affectedTests(root, cfg, d === 'dev' ? 'HEAD' : base ?? defaultBase(root).base ?? `origin/${cfg.baseBranch}`);
      return text(JSON.stringify(buildProof(a), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_check_changed', {
    description: 'Read-only: run the guardrails checks on what changed (check --changed). Groups whose inputs did not change are skipped and listed with the reason; arch, gaming, scope, failbase and mutation always run, and any global file change runs everything. Returns the findings and the skipped groups as JSON.',
    inputSchema: { cwd: cwdArg, base: z.string().optional().describe('Git ref to compare with (default: the configured base branch). Ignored at dev and release depth.'), depth: depthArg },
  }, async ({ cwd, base, depth }) => {
    try {
      const { root, depth: d } = scopeOf(cwd, depth);
      const chosen = base === undefined ? defaultBase(root) : { base, note: `diff mode: ${base} (as asked)` };
      const r = await run({ cwd: root, base: chosen.base, depth: d ?? (chosen.base ? 'merge' : 'dev'), changed: true });
      return text(JSON.stringify({
        note: chosen.note, ok: r.ok, counts: r.counts, depth: r.depth ?? null, skipped: r.skipped ?? [], ran: r.ran ?? [],
        findings: r.findings.filter((f) => !f.known).map(({ rule, mode, file, line, message }) => ({ rule, mode, file, line, message })),
      }, null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_report', {
    description: 'Full guardrails report as JSON or markdown (for a PR comment).',
    inputSchema: { cwd: cwdArg, base: z.string().optional(), format: z.enum(['json', 'markdown']).default('markdown') },
  }, async ({ cwd, base, format }) => {
    try {
      const r = await run({ cwd: rootOf(cwd), base: base ?? null });
      return text(format === 'json' ? toJson(r) : toMarkdown(r));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_explain_rule', {
    description: 'Explain a guardrails rule ID (e.g. TEST-7): why it exists and how to fix a violation. Omit id to list all rules.',
    inputSchema: { id: z.string().optional() },
  }, async ({ id }) => {
    if (!id) return text(RULES.map((r) => `${r.id} (${r.mode}): ${r.title}`).join('\n'));
    const r = ruleInfo(id.toUpperCase());
    return r ? text(`${r.id}: ${r.title}\nmode: ${r.mode}${r.diffOnly ? ' (diff only)' : ''}\nwhy: ${r.why}\nfix: ${r.fix}`) : fail(`unknown rule ${id}`);
  });

  server.registerTool('guardrails_list_specs', {
    description: 'List spec IDs (behaviours) with tier and how many tests reference each. Use an existing ID for new tests.',
    inputSchema: { cwd: cwdArg, tier: z.enum(['T1', 'T2', 'T3']).optional() },
  }, async ({ cwd, tier }) => {
    try {
      const root = rootOf(cwd);
      const ctx: CheckContext = { cwd: root, config: loadConfig(root), base: null, labels: [], options: { clockShift: false, mutation: false, knip: false } };
      const rows = specMatrix(ctx).filter((r) => !tier || r.tier === tier);
      return text(JSON.stringify(rows.map((r) => ({ id: r.id, tier: r.tier, behaviour: r.behaviour, tests: r.tests.length })), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_validate_test', {
    description: 'Call BEFORE writing a test: checks the spec ID exists, the per-ID test cap, the test file path, and the test budget for the current diff.',
    inputSchema: {
      cwd: cwdArg,
      specId: z.string().describe('Spec ID the test will start with, e.g. REVIEW-03'),
      testFile: z.string().optional(),
      plannedLines: z.number().int().nonnegative().optional().describe('Approximate lines of test code you plan to add'),
      base: z.string().optional(),
    },
  }, async ({ cwd, specId, testFile, plannedLines, base }) => {
    try {
      return text(JSON.stringify(validateTest({ cwd: rootOf(cwd), specId, testFile, plannedLines, base: base ?? null }), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_flag', {
    description: 'STOP and flag: call this when a test conflicts with the spec, seems impossible, or would need a hack to pass. Records the conflict for a human (merge stays blocked until they resolve it). Never change code or tests just to satisfy a test.',
    inputSchema: {
      cwd: cwdArg,
      specId: z.string().describe('Spec ID the conflict is about, e.g. REVIEW-03'),
      file: z.string().describe('Test or source file involved'),
      reason: z.string().min(10).describe('What conflicts and why; what a human must decide'),
    },
  }, async ({ cwd, specId, file, reason }) => {
    try {
      const root = rootOf(cwd);
      const f = addFlag(root, loadConfig(root).flagsFile, { specId, file, reason, by: 'mcp' });
      return text(`Flagged ${f.id} (${specId}). Stop working on this spec and report the flag to the user. Merge is blocked (FLAG-1) until a human resolves it.`);
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_mutants', {
    description: 'Recompute surviving mutants (Stryker) for changed mutation-tier files: file, line, mutator, replacement. Use them to write assertions that kill real behaviour changes. The CI gate recomputes the score itself; never report a score.',
    inputSchema: { cwd: cwdArg, base: z.string().optional(), files: z.array(z.string()).optional().describe('Globs to restrict to') },
  }, async ({ cwd, base, files }) => {
    try {
      const root = rootOf(cwd);
      const ctx: CheckContext = { cwd: root, config: loadConfig(root), base: base ?? null, labels: [], options: { clockShift: false, mutation: true, knip: false, mutate: files } };
      return text(JSON.stringify(survivingMutants(ctx), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_list_journeys', {
    description: 'List Critical User Journeys (CUJs): ID, title, priority, steps, routes, specs and whether a human approved them. Read-only. Only approved journeys gate merges; agents cannot add or approve journeys (ask the owner).',
    inputSchema: { cwd: cwdArg, approvedOnly: z.boolean().optional() },
  }, async ({ cwd, approvedOnly }) => {
    try {
      const items = Object.entries(loadConfig(rootOf(cwd)).journeys.items).filter(([, j]) => !approvedOnly || j.approved);
      return text(JSON.stringify(items.map(([id, j]) => ({ id, ...j })), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_journey_coverage', {
    description: 'Journey coverage matrix: each journey with its specs (unit test counts), its e2e test(s) and status (draft, missing, covered, pass, fail). Read-only. An approved P0/P1 journey needs exactly one e2e test titled with its ID (JRN-1).',
    inputSchema: { cwd: cwdArg },
  }, async ({ cwd }) => {
    try {
      const root = rootOf(cwd);
      const ctx: CheckContext = { cwd: root, config: loadConfig(root), base: null, labels: [], options: { clockShift: false, mutation: false, knip: false } };
      return text(JSON.stringify(journeyMatrix(ctx), null, 2));
    } catch (e) { return fail(e); }
  });

  // The scan tools only read. There is deliberately no tool that confirms or writes config: a person runs `npx guardrails confirm`.
  server.registerTool('guardrails_scan_proposals', {
    description: 'Find rules and journeys the project already has and list them as numbered proposals (at most 50 are returned; the result says how many were left out). Read-only apart from refreshing the gitignored cache .guardrails/proposals.json. You cannot accept anything: show the proposals to the user and hand them the confirm command from the result to run themselves.',
    inputSchema: { cwd: cwdArg, refresh: z.boolean().default(true).describe('Rescan the project (default). False reads the saved list when one exists.'), includeInferred: z.boolean().optional().describe('Also list guessed proposals (none are ticked).') },
  }, async ({ cwd, refresh, includeInferred }) => {
    try {
      const root = rootOf(cwd);
      const saved = refresh ? null : readScan(root);
      const opts = { includeInferred, mdOnly: mdOnly(root) };
      if (saved) return text(JSON.stringify(capItems(reviewJson(saved.file, saved.digest, opts)), null, 2));
      // The async scan hands the event loop back between producers, so the server keeps answering while it works.
      const file = await scanRepoAsync(root);
      const { digest } = writeScan(root, file);
      return text(JSON.stringify(capItems(reviewJson(file, digest, opts)), null, 2));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_explain_proposal', {
    description: 'Explain one proposal from the current list in plain words: its evidence, what accepting would add to guardrails.config.json, and why it is or is not ticked. Read-only.',
    inputSchema: { cwd: cwdArg, id: z.string().describe('Proposal ID such as p-0123456789ab') },
  }, async ({ cwd, id }) => {
    try {
      const saved = readScan(rootOf(cwd));
      if (!saved) throw new Error('There is no proposal list yet. Call guardrails_scan_proposals first.');
      return text(explainText(saved.file, id));
    } catch (e) { return fail(e); }
  });

  server.registerTool('guardrails_scan_status', {
    description: 'Is the saved proposal list current? Returns its digest, whether the project changed since (stale), pending and decided counts, and journeys still waiting for a person to approve. Read-only.',
    inputSchema: { cwd: cwdArg },
  }, async ({ cwd }) => {
    try {
      const root = rootOf(cwd);
      const saved = readScan(root);
      const items = saved ? numbered(saved.file, { includeInferred: true }) : [];
      const seen = decided(root);
      const stale = saved ? await isStaleAsync(root, saved.digest) : false;
      const unapprovedJourneys = Object.entries(loadConfig(root).journeys.items).filter(([, j]) => !j.approved).map(([id]) => id);
      return text(JSON.stringify({
        exists: !!saved,
        digest: saved?.digest ?? null,
        stale,
        pending: {
          recommended: items.filter((p) => p.recommended).length,
          notTicked: items.filter((p) => !p.recommended && p.source !== 'inferred').length,
          inferred: items.filter((p) => p.source === 'inferred').length,
        },
        decided: { accepted: seen.accepted.size, rejected: seen.rejected.size },
        unapprovedJourneys,
      }, null, 2));
    } catch (e) { return fail(e); }
  });

  return server;
}

const isMain = process.argv[1] && /mcp\.(js|ts)$/.test(process.argv[1]);
if (isMain) {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
