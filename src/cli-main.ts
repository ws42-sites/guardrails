import { relative, resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { checkLinks } from './links.js';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { run } from './runner.js';
import { toJson, toMarkdown, toText } from './report.js';
import { init, initRunbook, type InitNotes } from './init.js';
import { describeDetection, doctor, finishInit, installRemedy } from './summary.js';
import { secretsCheck, smoke } from './runbook-cmds.js';
import { affectedTests, releaseSelection } from './affected.js';
import { DEPTH_LABEL, resolveDepth } from './depth.js';
import { buildProof, explainLines, verifyProof } from './affected-proof.js';
import { auditSuite, byKind, ratchetSuite, readSuiteBaseline, regressions, suiteMarkdown, toBaseline, writeSuiteBaseline } from './test-suite.js';
import { shardFiles } from './shard.js';
import { RULES, ruleInfo } from './rules.js';
import { loadConfig } from './config.js';
import { mutationGap } from './mutation-gap.js';
import { readBaseline, ratchet, writeBaseline } from './baseline.js';
import { collect, baselineRules } from './runner.js';
import { specMatrix } from './checks/tests.js';
import { send, telemetryStatus } from './telemetry.js';
import { validateTest } from './validate.js';
import type { CheckContext, Report } from './types.js';
import { addFlag } from './flags.js';
import { survivingMutants } from './checks/mutation.js';
import { protectedOutput, runHookGuard, type Agent } from './hook.js';
import { runHoldout } from './holdout.js';
import { addDrafts, approveJourney, assertHuman, draftContext, draftJourneys, uploadNotice, presetDrafts } from './journeys.js';
import { generateTests } from './cuj-generate.js';
import { runJourneys, scaffoldJourneys } from './cuj-commands.js';
import { importJourneys } from './journeys-import.js';
import { journeyMatrix } from './checks/journeys.js';
import { listFiles } from './util.js';
import { runConfirm, runProposals, runScan } from './scan/cli.js';
import { buildNightly, isOutside, NightlyError, readNightly, resolveSha } from './nightly.js';
import { applyMisses, findMisses, loadProofs, readLearnedEdges, readMisses, readRatchetFile, writeRatchetFile } from './misses.js';

const HELP = `guardrails <command> [options]

Commands
  init [--dry-run] [--no-check]   One command setup: detect the stack, write config, agent files, CODEOWNERS, CI and test setup, record the baseline, run the checks and print what is and is not protected. --dry-run only shows what it would do
  doctor               Run every check on the repo and explain what is and is not protected. Writes nothing; always exits 0
  check-links <dir> [--require-contact]   Check built HTML references; exit 1 for broken links, 2 for bad usage
  smoke --url <u> [--sitemap] [paths]   Read-only GET of each path (default /); fails on a status >= 400. SMOKE_URL overrides --url
  secrets-check --require A,B -- <list cmd>   Fails unless every name appears in the provider's list output (never printed)
  affected [--base ref] [--depth dev|merge|release] [--e2e] [--run "<cmd>"] [--json] [--explain] [--proof <path>] [--verify <proof.json>]   Tests affected by the change (dependency graph); --run appends them to <cmd>, all of them when a global file changed or the change cannot be traced. --json prints guardrails.selection/1; --explain says why each test runs; --proof writes the JSON to a file; --verify recomputes a proof and exits 1 on any difference
  nightly record --results <file>... [--out <path>] [--sha <sha>]   Read test results (Vitest or Jest JSON, or JUnit XML from pytest, go-junit-report, cargo-nextest, jest-junit) and write guardrails.nightly/1: the commit, the time, whether the run was green, and which test files failed. Default --out guardrails.nightly.json. Malformed input exits 1 and writes nothing; over 50 MB or 200000 cases the record is marked partial and not green
  misses --nightly <nightly.json> --proofs <dir or file>... [--record]   Failed nightly test files that an earlier selection proof left out (a selection miss). --record (CI or a person, never an agent) adds them to the misses file and learns edges from them (ci.misses); both files only grow
  check-tests [--update-baseline] [--format text|json|markdown]   Test-suite audit (SUITE-1..6): banned patterns, 300-line cap, fixed sleeps, real clock in asserts, duplicate families, test/product ratio. Exit 1 on regressions vs the baseline
  shard --shard i/n [--e2e] [--glob g] [--run "<cmd>"]   Test files for shard i of n, balanced by size; --run appends them to <cmd>
  init runbook         Scaffold RUNBOOK.md, stub deploy/deploy:preview/rollback/smoke/secrets:check scripts, enable RUN-1..4
  check [--depth dev|merge|release] [--changed]   Run all checks. Exit 1 on blocking findings. --changed leaves out groups whose inputs did not change (docs, runbook, ci, suite, setup, flags, journeys, languages; lint covers the changed files and selected tests) and lists them with why; arch, gaming, scope, failbase and mutation always run
  scan [--json] [--all]   Find rules and journeys the project already has and save them as proposals in .guardrails/proposals.json (a local cache). Read-only: changes no tracked file
  proposals [--json] [--explain <id>] [--include-inferred]   Show what scan found, in plain words, with evidence and the exact confirm command
  confirm [--accept <ids|recommended>] [--reject <ids>] [--digest <hex>] [--by <name>]   Humans only: the one command that writes accepted proposals into guardrails.config.json
  review [--base ref] [--report file] [--shard i/n] [--format text|json]   Independent review; check --review enables it in checks.
  report               Run checks and print a report (--format text|json|markdown); --report <file> re-renders a saved JSON report without re-running
  provenance record --report f [--head sha] [--events f] [--comments f] [--out f] [--format json|markdown]
  provenance verify --head sha [--file f] [--report f]
  baseline             Write/ratchet the baseline (only shrinks; --force records everything current)
  specs                Print the spec matrix (ID, tier, tests)
  explain <RULE>       Explain a rule
  ledger add <kind> --pr <N> [--by <name>]   Record evidence; escaped-bug needs --issue; false-escalation needs --rule and --label
  ledger import --events <file>   Import evaluation events
  evaluate             Propose rule improvements (--since 7d|ISO, --cache dir)
  feedback draft       Draft candidate rules (--failures file)
  validate-test <ID>   Check a spec ID before writing a test
  telemetry status    Show opt-in status, reason and exact anonymous payload
  flag <ID> <reason>   Stop and flag a spec/test conflict for a human (--file f). Blocks merge (FLAG-1)
  labels plan [--base ref] [--labels a,b] [--format markdown|json]   Advisory approval-label summary
  mutants              Recompute surviving mutants for changed files (--base, --mutate)
  hook-guard           Agent hook: deny edits to locked files (--agent claude|gemini|antigravity|codex; JSON on stdin)
  holdout --dir <d>    Run hidden holdout tests from a private checkout (HOLD-1)
  journeys generate-tests [--out e2e/cuj] [--check] Generate or verify portable Playwright tests
  journeys scaffold    Create missing Playwright journey config
  journeys run --base-url <url> [--ids CUJ-A,CUJ-B] [--only-enforced]
  journeys list        Journey coverage matrix (journey -> specs -> tests, e2e)
  journeys draft       Draft up to journeys.draft.max (default 8) unapproved journeys from routes and mocks; --llm also sends docs to Gemini or OpenAI (needs GEMINI_API_KEY or OPENAI_API_KEY, humans only); --dry-run previews without any model call
  journeys import <file.json> Import journeys from a trusted producer (never approves)
  journeys approve <ID> Approve a journey (humans only; --by <name>)

Options
  --base <ref>         Diff mode against <ref> (default: origin/$GITHUB_BASE_REF on PRs)
  --depth <d>          check, affected: dev (changes vs HEAD, partial check), merge (changes vs the base; all fail-safe rules) or release (everything: ignores --base, --changed and selection). Default: $GUARDRAILS_DEPTH, then the CI event (pull request = merge; schedule, manual run, tag or default-branch push = release)
  --changed            check: skip groups whose inputs did not change (see check). Any global file (lockfile, package.json, tsconfig, test config, CI) that changed turns it off. Release depth ignores it
  --labels <a,b>       PR labels (default: $GUARDRAILS_LABELS)
  --clock-shift        Also run TEST-6 (suite with clock at +N years)
  --mutation           Also run TEST-8 (Stryker on mutation-tier files)
  --mutate <globs>     Restrict --mutation to matching files (comma list)
  --fails-on-base      Also run TEST-11 (new/changed tests must fail on base); needs --base
  --specs <IDs>        Spec IDs this task implements (SCOPE-1; default $GUARDRAILS_SPECS)
  --no-knip            Skip ARCH-3 reachability
  --only <groups>      Comma list: docs,runbook,ci,suite,setup,tests,lint,arch,gaming,flags,scope,journeys,failbase,clock,mutation,languages
  --format <f>         text (default) | json | markdown
  --cwd <dir>          Project root (default: current directory)
  --owner <@handle>    init: CODEOWNERS owner
  --preset <name>      init: site scaffold or starter journey drafts (small-business)
  --json               scan, proposals, affected: machine-readable output
  --results <file>     nightly record: a test report to read; repeat or list several
  --nightly <file>     misses: the guardrails.nightly/1 file to check. affected (merge depth): the last nightly; without a fresh green one everything runs. Keep it outside the checkout (a CI artifact folder)
  --previous <file>    misses: the nightly before this one; proofs it already covered are skipped
  --proofs <path>      misses: a folder or file of selection proofs; repeat or list several
  --record             misses: write the misses and learned edges (humans and CI only)
  --sha <sha>          nightly record: the commit the run tested (default HEAD)
  --proof <path>       affected: write the selection proof (JSON) to a file
  --verify <file>      affected: recompute a selection proof; exit 1 on any difference
  --all                scan: include proposals a person rejected before
  --explain <id>       proposals: explain one proposal (affected: --explain takes no value)
  --include-inferred   proposals: also show guesses
  --accept <ids>       confirm: comma list of IDs, or recommended
  --reject <ids>       confirm: comma list of IDs to stop proposing
  --digest <hex>       confirm: digest printed by npx guardrails proposals
  --by <name>          confirm, journeys approve: who decided (default: git user.name)
  --force              init: overwrite files; baseline: record all current violations
  --verbose            Show every finding
  -h, --help           Show help without running the command`;

const COMMANDS = [...new Set(HELP.split('Options')[0].split('\n').flatMap((line) => /^  ([a-z][a-z-]*)\s/.exec(line)?.[1] ?? []))];
const SUBCOMMANDS: Record<string, string[]> = {
  init: ['runbook'], provenance: ['record', 'verify'], ledger: ['add', 'import'], feedback: ['draft'],
  telemetry: ['status'], nightly: ['record'], labels: ['plan'], journeys: ['generate-tests', 'scaffold', 'run', 'list', 'draft', 'import', 'approve'],
};

// Every group runner.ts can select, plus the optional reviewer.
const ONLY_GROUPS = ['docs', 'runbook', 'ci', 'suite', 'setup', 'tests', 'lint', 'arch', 'gaming', 'flags', 'scope', 'journeys', 'failbase', 'clock', 'mutation', 'languages', 'review'];

function usageError(message: string, command = ''): number {
  console.error(`${message}\nRun "guardrails ${command ? `${command} ` : ''}--help" for usage.`);
  return 2;
}

/** --out writes wherever it is told; never onto a locked file (config, baselines, CI, hook settings). */
function lockedOut(cwd: string, out: string | undefined, command: string): number | null {
  if (!out) return null;
  const why = protectedOutput(cwd, loadConfig(cwd), out);
  return why ? usageError(`${command}: --out ${out} is a locked file (${why}). Choose another path.`, command) : null;
}

function commandHelp(command: string, subcommand?: string): string {
  const prefix = `${command}${subcommand ? ` ${subcommand}` : ''}`;
  const lines = HELP.split('\n').filter((line) => line.startsWith(`  ${prefix} `));
  return `Usage: guardrails ${prefix} [options]\n\n${lines.join('\n')}\n\nOptions${HELP.split('\nOptions')[1]}`;
}

function parseCliArgs() {
  // `affected --explain` is a plain flag; everywhere else --explain takes an id.
  const argv = process.argv.slice(2);
  const args = argv.includes('affected') ? argv.map((a) => (a === '--explain' ? '--explain-tests' : a)) : argv;
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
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
    },
  });
}

export async function main(): Promise<number> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try { parsed = parseCliArgs(); }
  catch (error) { return usageError(error instanceof Error ? error.message : String(error)); }
  const { values, positionals } = parsed;
  const [cmd, arg, ...rest] = positionals;
  if (cmd && !COMMANDS.includes(cmd)) return usageError(`Unknown command: ${cmd}.`);
  if (!cmd || values.help) { console.log(cmd ? commandHelp(cmd, SUBCOMMANDS[cmd]?.includes(arg) ? arg : undefined) : HELP); return 0; }
  if (cmd !== 'labels' && SUBCOMMANDS[cmd] && arg && !SUBCOMMANDS[cmd].includes(arg)) return usageError(`Unknown ${cmd} subcommand: ${arg}.`, cmd);
  const variadic = ['nightly', 'misses', 'smoke', 'secrets-check', 'flag', 'ledger', 'journeys', 'labels'];
  if (!variadic.includes(cmd) && rest.length) return usageError(`Unexpected argument: ${rest[0]}.`, cmd);
  const noArguments = ['doctor', 'affected', 'check-tests', 'shard', 'check', 'report', 'review', 'scan', 'proposals', 'confirm', 'baseline', 'specs', 'evaluate', 'mutants', 'hook-guard', 'holdout'];
  if (noArguments.includes(cmd) && arg) return usageError(`Unexpected argument: ${arg}.`, cmd);
  if (['provenance', 'ledger', 'feedback', 'telemetry', 'nightly'].includes(cmd) && !arg) return usageError(`${cmd}: a subcommand is required.`, cmd);
  // A typo in --only would otherwise skip every group and report PASS, so a required gate could run nothing.
  const unknownOnly = values.only?.split(',').map((g) => g.trim()).find((g) => !ONLY_GROUPS.includes(g));
  if (unknownOnly !== undefined) return usageError(`Unknown --only group: "${unknownOnly}". Known groups: ${ONLY_GROUPS.join(', ')}.`, cmd);
  const cwd = values.cwd ?? process.cwd();
  const base = values.base ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null);
  const labels = (values.labels ?? process.env.GUARDRAILS_LABELS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  // The depth flag, then GUARDRAILS_DEPTH, then the CI event. A typo is an error: it must not quietly narrow a run.
  let picked: ReturnType<typeof resolveDepth> = null;
  try {
    let branch = 'main';
    try { branch = loadConfig(cwd).baseBranch; } catch { /* a broken config is reported by the command itself */ }
    if (cmd === 'check' || cmd === 'report' || cmd === 'affected') picked = resolveDepth(values.depth, process.env, branch);
  } catch (error) { return usageError(error instanceof Error ? error.message : String(error), cmd); }
  // A depth guessed from the CI event only matters to `check` when --changed asks for gating: today's plain check stays as it is.
  const checkDepth = picked && !(picked.source === 'ci' && !values.changed) ? picked.depth : undefined;
  // Depth and --changed shape only `check` and `report`. Every other caller of the runner (baseline, review) must see the whole repo:
  // a group left out reports nothing, and the baseline ratchet would read its entries as fixed and delete them.
  const gateOpts = { depth: checkDepth, changed: values.changed };
  const opts = { review: values.review, cwd, base, labels, clockShift: values['clock-shift'], mutation: values.mutation, knip: !values['no-knip'], only: values.only?.split(','), mutate: values.mutate?.split(','),
    failsOnBase: values['fails-on-base'], specs: (values.specs ?? process.env.GUARDRAILS_SPECS)?.split(',').map((x) => x.trim()).filter(Boolean) };

  switch (cmd) {
    case 'affected': {
      const cfg = loadConfig(cwd);
      if (values.verify) {
        const diffs = await verifyProof(cwd, cfg, values.verify, { nightly: values.nightly });
        if (!diffs.length) { console.log(`affected: ${values.verify} reproduces`); return 0; }
        console.error([`affected: ${values.verify} does not reproduce:`, ...diffs.map((d) => `  ${d}`)].join('\n'));
        return 1;
      }
      // A depth guessed from the CI event is ignored here unless --changed asks for it, as in `check`: a plain `affected` selects as before.
      const depth = checkDepth;
      // dev is for a local working tree; on a CI checkout HEAD is the commit under test, so select against the base as merge does.
      const devInCi = depth === 'dev' && process.env.GITHUB_ACTIONS === 'true';
      // dev: the working tree against HEAD. release: no base and no selection, so every test runs.
      // Merge depth: the last nightly must vouch for the base, or everything runs. The CLI always uses the real clock:
      // no override exists, so nothing can make an old nightly look fresh. Tests inject `now` through affectedTests.
      const now = new Date();
      if (values.nightly && depth !== 'merge') console.error('affected: --nightly is only used at merge depth');
      const a = depth === 'release' ? releaseSelection(cwd, cfg)
        : await affectedTests(cwd, cfg, depth === 'dev' && !devInCi ? 'HEAD' : base ?? `origin/${cfg.baseBranch}`, depth === 'merge' ? { merge: { nightly: values.nightly, now } } : {});
      if (devInCi) console.error('dev depth is for a local working tree; in CI the selection is measured from the base');
      else if (depth === 'dev' || depth === 'release') console.error(DEPTH_LABEL[depth]);
      const list = values.e2e ? a.e2e : a.tests;
      const proof = buildProof(a);
      if (values.proof) {
        const refused = lockedOut(cwd, values.proof, 'affected');
        if (refused !== null) return refused;
        writeFileSync(resolve(cwd, values.proof), `${JSON.stringify(proof, null, 2)}\n`);
      }
      console.error(a.all ? `affected: all (${a.reason})` : `affected: ${a.changed.length} changed file(s) -> ${list.length} test file(s)`);
      if (a.merge?.missesLast30Days != null) console.error(`Selection misses in the last 30 days: ${a.merge.missesLast30Days}`);
      // With --run, stdout belongs to the runner, so the report goes to stderr.
      const say = values.run ? console.error : console.log;
      if (values.json) say(JSON.stringify(proof, null, 2));
      else if (values['explain-tests']) for (const line of explainLines(a, values.e2e)) say(line);
      else if (!values.run) for (const f of list) console.log(f);
      if (!values.run) return 0;
      if (!list.length) { console.error('affected: nothing to run'); return 0; }
      // Stream the runner's output: suites can print more than a pipe flushes before exit.
      const r = spawnSync(`${values.run} ${list.map((f) => JSON.stringify(f)).join(' ')}`, { cwd, shell: true, stdio: 'inherit' });
      return r.status ?? 1;
    }
    case 'nightly': {
      const inputs = [...(values.results ?? []), ...(arg === 'record' ? rest : [])];
      // The status is a CI artifact. Written inside the checkout it could be committed, and the next pull request would trust it.
      if (!values.out) return usageError('nightly record: --out <path> is required. Write it outside the checkout (a CI artifact folder).', cmd);
      if (!isOutside(relative(resolve(cwd), resolve(cwd, values.out)).replace(/\\/g, '/'))) return usageError(`nightly record: --out ${values.out} is inside the repository. Write it outside the checkout (a CI artifact folder).`, cmd);
      const refused = lockedOut(cwd, values.out, 'nightly record');
      if (refused !== null) return refused;
      try { assertHuman(process.env, 'guardrails nightly record'); } catch (error) { console.error(`nightly record: ${error instanceof Error ? error.message : String(error)}`); return 1; }
      try {
        const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
        const n = buildNightly({ cwd, inputs, sha: resolveSha(cwd, values.sha), now: new Date() }, pkg.version);
        writeFileSync(resolve(cwd, values.out), `${JSON.stringify(n, null, 2)}
`);
        console.log(`nightly: ${n.green ? 'green' : 'not green'}${n.partial ? ' (partial: a size cap was hit)' : ''}, ${n.counts.files} test file(s), ${n.failing.length} failing, recorded at ${n.sha.slice(0, 12)}`);
        return 0;
      } catch (error) {
        if (!(error instanceof NightlyError)) throw error;
        console.error(`nightly record: ${error.message}`);
        return 1;
      }
    }
    case 'misses': {
      if (!values.nightly || !values.proofs?.length) return usageError('misses: --nightly <file> and --proofs <dir or file> are required.', cmd);
      const cfg = loadConfig(cwd);
      try {
        // Only CI or a person records misses: an agent that could would also be able to hide them.
        if (values.record) assertHuman(process.env, 'guardrails misses --record');
        const nightly = readNightly(readFileSync(resolve(cwd, values.nightly), 'utf8'));
        if (!nightly) { console.error(`misses: ${values.nightly} is not a valid guardrails.nightly/1 file`); return 1; }
        const { proofs, ignored } = loadProofs(cwd, [...values.proofs, ...(arg ? [arg] : []), ...rest]);
        const previous = values.previous ? readNightly(readFileSync(resolve(cwd, values.previous), 'utf8')) : null;
        if (values.previous && !previous) { console.error(`misses: ${values.previous} is not a valid guardrails.nightly/1 file`); return 1; }
        const stats = { notMergeDepth: 0, outsideHistory: 0, alreadyCovered: 0 };
        const found = findMisses(cwd, nightly, proofs, { previous, stats });
        // A squash or rebase merge makes new commits, so those proofs cannot be tied to the nightly: say so rather than count zero.
        if (stats.outsideHistory) console.error(`misses: ${stats.outsideHistory} proof(s) are for commits that are not in the nightly's history (a squash or rebase merge does this), so any miss they hide cannot be found`);
        if (stats.notMergeDepth) console.error(`misses: ${stats.notMergeDepth} proof(s) were not merge-depth selections and were not counted`);
        if (ignored) console.error(`misses: ${ignored} file(s) were not valid selection proofs and were ignored`);
        if (!found.length) console.log(`misses: none (${nightly.failing.length} failing test file(s), ${proofs.length} proof(s) checked)`);
        for (const m of found) console.log(`miss: ${m.test} failed in the nightly; the selection for ${m.head.slice(0, 12)} skipped it (${m.changed.length} changed file(s): ${m.changed.slice(0, 5).join(', ')}${m.changed.length > 5 ? ', ...' : ''})`);
        if (!values.record || !found.length) return 0;
        const { file: mf, learnedEdges: lf, runAllDays } = cfg.ci.misses;
        const ledger = readRatchetFile(cwd, mf, readMisses);
        const learned = readRatchetFile(cwd, lf, readLearnedEdges);
        const next = applyMisses(cwd, ledger, learned, found, runAllDays);
        writeRatchetFile(cwd, mf, next.ledger);
        writeRatchetFile(cwd, lf, next.learned);
        console.log(`misses: recorded ${next.added} new miss(es) in ${mf}; ${next.learned.edges.length} learned edge(s), ${next.learned.runAll.length} run-everything window(s) in ${lf}`);
        return 0;
      } catch (error) {
        console.error(`misses: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    case 'check-tests': {
      const cfg = loadConfig(cwd);
      const ts = cfg.testSuite;
      if (values['update-baseline'] && values.force) assertHuman(process.env, 'guardrails check-tests --update-baseline --force');
      const audit = auditSuite(cwd, cfg, listFiles(cwd));
      const old = readSuiteBaseline(cwd, ts.baselineFile);
      if (values['update-baseline']) {
        const cur = toBaseline(audit, ts.maxLines);
        const next = old && !values.force ? ratchetSuite(old, cur) : cur;
        writeSuiteBaseline(cwd, ts.baselineFile, next);
        console.log(`${ts.baselineFile}: ${Object.entries(next.byKind).map(([k, n]) => `${k} ${n}`).join(', ')}; ratio ${next.totals.ratio}${old && !values.force ? ' (ratcheted)' : ' [recorded]'}`);
        return 0;
      }
      const regs = regressions(audit, old);
      if (values.format === 'json') console.log(JSON.stringify({ totals: audit.totals, byKind: byKind(audit), regressions: regs, packages: audit.packages, biggest: audit.biggest, families: audit.families, findings: audit.findings }, null, 2));
      else process.stdout.write(suiteMarkdown(audit, regs, !!old));
      return regs.length ? 1 : 0;
    }
    case 'shard': {
      const cfg = loadConfig(cwd);
      const [i, n] = (values.shard ?? process.env.GUARDRAILS_SHARD ?? '1/1').split('/').map(Number);
      const list = shardFiles(cwd, cfg, listFiles(cwd), i, n, { e2e: values.e2e, globs: values.glob?.split(',') });
      console.error(`shard ${i}/${n}: ${list.length} test file(s)`);
      if (!values.run) { for (const f of list) console.log(f); return 0; }
      if (!list.length) return 0;
      return spawnSync(`${values.run} ${list.map((f) => JSON.stringify(f)).join(' ')}`, { cwd, shell: true, stdio: 'inherit' }).status ?? 1;
    }
    case 'check-links': {
      if (!arg || rest.length) return usageError('check-links: pass one built directory.', cmd);
      const r = checkLinks(resolve(cwd, arg), { requireContact: values['require-contact'] });
      for (const problem of r.broken) console.log(`${problem.file}:${problem.line} -> ${problem.target}`);
      if (r.contactMissing) console.log('index.html:1 -> missing tel: or mailto: contact link');
      return r.ok ? 0 : 1;
    }
    case 'smoke': {
      const url = process.env.SMOKE_URL || values.url;
      if (!url) return usageError('smoke: pass --url or set SMOKE_URL.', cmd);
      const r = await smoke(url, positionals.slice(1), 15_000, { sitemap: values.sitemap });
      for (const l of r.lines) console.log(l);
      return r.ok ? 0 : 1;
    }
    case 'secrets-check': {
      const names = (values.require ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const sep = process.argv.indexOf('--');
      const cmdLine = sep >= 0 ? process.argv.slice(sep + 1).join(' ') : '';
      if (!names.length || !cmdLine) return usageError('secrets-check: --require A,B -- <provider list command>.', cmd);
      const r = secretsCheck(names, cmdLine, cwd);
      console.log(r.ok ? `ok: ${names.length} required secret names present` : `missing: ${r.missing.join(', ')}`);
      return r.ok ? 0 : 1;
    }
    case 'init': {
      const started = Date.now();
      if (arg === 'runbook') {
        const rb = initRunbook({ cwd, force: values.force });
        for (const f of rb.written) console.log(`wrote   ${f}`);
        for (const f of rb.skipped) console.log(`skipped ${f}`);
        console.log('Next: wire each stub script to the real command (or add runbook.na with a reason), then "guardrails check --only runbook".');
        await send('init', { command: 'init', counts: { block: 0, warn: 0 }, durationMs: Date.now() - started }, { cwd });
        return 0;
      }
      if (values.force) assertHuman(process.env, 'guardrails init --force');
      const json = values.format === 'json';
      const say = (line = '') => { if (!json) console.log(line); };
      const dry = !!values['dry-run'];
      const notes: InitNotes = { remedies: [] };
      let r;
      try { r = init({ cwd, owner: values.owner, base: values.base, force: values.force, preset: values.preset, dryRun: dry, notes }); }
      catch (error) { console.error(`init failed: ${error instanceof Error ? error.message : String(error)}`); return 1; }
      if (dry) {
        if (notes.detection) for (const line of describeDetection(notes.detection)) say(line);
        for (const f of r.written) say(`would ${r.merged?.includes(f) ? 'edit  ' : 'create'} ${f}`);
        for (const f of r.skipped) say(`would skip   ${f} (exists, nothing to add)`);
        for (const f of r.unreadable ?? []) say(`would not edit ${f} (not valid JSON, so no hooks would be added; fix it, then run init again)`);
        for (const x of notes.remedies) say(`Manual step: ${x}`);
        say('Dry run: nothing was written.');
        if (json) console.log(JSON.stringify({ dryRun: true, detection: notes.detection, written: r.written, merged: r.merged ?? [], skipped: r.skipped, unreadable: r.unreadable ?? [], remedies: notes.remedies }, null, 2));
        return 0;
      }
      for (const f of r.written) say(`${r.merged?.includes(f) ? 'merged ' : 'created'} ${f}`);
      if (values.preset && values.preset !== 'site') {
        assertHuman(process.env, 'guardrails init --preset');
        const added = addDrafts(cwd, presetDrafts(values.preset, listFiles(cwd)));
        say(`journeys: added ${added.length} unapproved drafts from ${values.preset} (${added.join(', ')}). Edit, link specs, then "npx guardrails journeys approve <ID>".`);
      }
      for (const f of r.skipped) say(`skipped ${f} (exists, nothing to add; --force to overwrite)`);
      await send('init', { command: 'init', counts: { block: 0, warn: 0 }, durationMs: Date.now() - started }, { cwd });
      if (values['no-check'] || values.preset === 'site') {
        for (const f of r.unreadable ?? []) say(`not edited ${f} (not valid JSON, so no hooks were added; fix it, then run init again)`);
        for (const x of notes.remedies) say(`Manual step: ${x}`);
        const install = installRemedy(cwd);
        if (install) say(`Next: ${install}`);
        say(`${install ? 'Then' : 'Next'}: add specs to guardrails.config.json, run "guardrails baseline", then "guardrails check".`);
        if (json) console.log(JSON.stringify({ written: r.written, merged: r.merged ?? [], skipped: r.skipped, unreadable: r.unreadable ?? [], remedies: notes.remedies }, null, 2));
        return 0;
      }
      const done = await finishInit({ cwd, detection: notes.detection, remedies: notes.remedies, knip: !values['no-knip'] });
      say();
      for (const line of [...done.notes, ...done.lines]) say(line);
      // A bare "npx guardrails" can resolve to an unrelated package, so the install comes first and the scan hint names the scoped package.
      const install = installRemedy(cwd);
      if (install) say(`Next: ${install}`);
      say(`${install ? 'Then' : 'Next'}: run npx -p @ws42ca/guardrails guardrails scan to find rules and journeys your project already has.`);
      if (json) console.log(JSON.stringify({ ok: done.ok, written: r.written, merged: r.merged ?? [], skipped: r.skipped, baselined: done.baselined, detection: notes.detection, summary: done.lines, remedies: done.remedies }, null, 2));
      return 0;
    }
    case 'doctor': {
      const d = await doctor({ cwd, knip: !values['no-knip'] });
      const gap = mutationGap(cwd, loadConfig(cwd));
      if (gap) d.lines = [...d.lines, gap];
      if (values.format === 'json') console.log(JSON.stringify({ ok: d.ok, detection: d.detection, summary: d.lines, remedies: d.remedies, ...(gap ? { mutationEnforced: false } : {}) }, null, 2));
      else console.log([...describeDetection(d.detection), '', ...d.lines].join('\n'));
      return 0;
    }
    case 'check':
    case 'report': {
      const started = Date.now();
      const saved = cmd === 'report' && values.report;
      const r: Report = saved ? JSON.parse(readFileSync(resolve(cwd, values.report as string), 'utf8')) as Report : await run({ ...opts, ...gateOpts });
      if (!saved) await send(cmd, { command: cmd, counts: r.counts, durationMs: Date.now() - started }, { cwd });
      const fmt = values.format ?? (cmd === 'report' ? 'text' : 'text');
      console.log(fmt === 'json' ? toJson(r) : fmt === 'markdown' ? toMarkdown(r) : toText(r, { verbose: values.verbose }));
      return cmd === 'check' && !r.ok ? 1 : 0;
    }
    case 'proposals': return runProposals(cwd, { json: values.json, explain: values.explain, includeInferred: values['include-inferred'] });
    case 'scan': return runScan(cwd, { json: values.json, all: values.all });
    case 'confirm': return runConfirm(cwd, { accept: values.accept, reject: values.reject, digest: values.digest, by: values.by, tty: !!(process.stdin.isTTY && process.stdout.isTTY) });
    case 'review': {
      const { review } = await import('./review/index.js');
      const config = loadConfig(cwd);
      const testOutput = values.report || !config.review.enabled ? [] : (await collect(opts)).violations;
      const result = await review(cwd, config, { base, report: values.report, shard: values.shard, testOutput });
      console.log(values.format === 'json' ? JSON.stringify(result, null, 2) : [result.verdict, ...result.findings.map((f) => `${f.file}:${f.line ?? ''} ${f.message}`), ...('reason' in result ? [result.reason] : [])].join('\n'));
      return result.verdict === 'fail' ? 1 : 0;
    }
    case 'baseline': {
      if (values.force) assertHuman(process.env, 'guardrails baseline --force');
      const config = loadConfig(cwd);
      const { violations } = await collect({ ...opts, base: null, clockShift: false, mutation: false });
      const old = readBaseline(cwd, config.baselineFile);
      const first = old.entries.length === 0;
      const r = ratchet(old, violations, first || !!values.force, baselineRules(config.rules));
      writeBaseline(cwd, config.baselineFile, r.baseline);
      console.log(`${config.baselineFile}: ${r.baseline.entries.length} entries (${r.removed} removed, ${r.added} added)${first ? ' [initial]' : ''}`);
      if (r.added && !first) console.log('Baseline grew: CI will block this (BASE-1) unless a code owner adds the guardrails:baseline-approved label.');
      return 0;
    }
    case 'provenance': {
      const refused = arg === 'record' ? lockedOut(cwd, values.out, 'provenance record') : null;
      if (refused !== null) return refused;
      const { record, marker, verify } = await import('./provenance.js');
      const { readFileSync } = await import('node:fs');
      const config = loadConfig(cwd).provenance;
      if (arg === 'record' && values.report) {
        const read = (file: string) => JSON.parse(readFileSync(resolve(cwd, file), 'utf8'));
        const result = record({ cwd, provenance: config, report: values.report, head: values.head, env: process.env,
          out: values.out, labels, events: values.events ? read(values.events) : [], comments: values.comments ? read(values.comments) : [] });
        console.log(values.format === 'markdown' ? `Provenance: ${result.ok ? 'pass' : 'fail'} at ${result.testedSha}\n${marker(result)}` : JSON.stringify(result, null, 2));
        return 0;
      }
      if (arg === 'verify' && values.head) {
        const result = verify(resolve(cwd, values.file ?? config.out), values.head, values.report ? resolve(cwd, values.report) : undefined);
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
      }
      return usageError('provenance: record requires --report; verify requires --head.', cmd);
    }
    case 'specs': {
      const config = loadConfig(cwd);
      const ctx: CheckContext = { cwd, config, base: null, labels: [], options: { clockShift: false, mutation: false, knip: false } };
      const rows = specMatrix(ctx);
      if (values.format === 'json') console.log(JSON.stringify(rows, null, 2));
      else for (const r of rows) console.log(`${r.id.padEnd(14)} ${r.tier}  ${String(r.tests.length).padStart(2)} tests  ${r.behaviour}`);
      return 0;
    }
    case 'ledger': {
      if (arg === 'add') {
        if (!rest[0] || !values.pr) return usageError('ledger add: <kind> and --pr are required.', cmd);
        if (!['escaped-bug', 'false-escalation'].includes(rest[0])) return usageError('ledger add: kind must be escaped-bug or false-escalation.', cmd);
        if (rest[0] === 'escaped-bug' && !values.issue) return usageError('ledger add escaped-bug: --issue is required.', cmd);
        if (rest[0] === 'false-escalation' && (!values.rule || !values.label)) return usageError('ledger add false-escalation: --rule and --label are required.', cmd);
      }
      const { ledgerAdd, ledgerImport } = await import('./evaluate.js');
      const { readFileSync } = await import('node:fs');
      const config = loadConfig(cwd);
      const file = resolve(cwd, config.evaluation.ledgerFile);
      if (arg === 'import' && values.events) {
        const entries = ledgerImport(JSON.parse(readFileSync(resolve(cwd, values.events), 'utf8')), config);
        console.log(JSON.stringify({ added: entries.filter((entry) => ledgerAdd(file, entry)).length }));
      } else if (arg === 'add') {
        const entry = { kind: rest[0], pr: Number(values.pr), at: new Date().toISOString(), by: values.by,
          ...(rest[0] === 'escaped-bug' ? { issue: Number(values.issue), rules: values.rule ? values.rule.split(',') : [] }
            : { rule: values.rule, label: values.label, reason: values.reason }) };
        console.log(JSON.stringify({ added: ledgerAdd(file, entry) }));
      } else return usageError('ledger: add <kind> --pr N | import --events file.', cmd);
      return 0;
    }
    case 'evaluate': {
      const refused = lockedOut(cwd, values.out, 'evaluate');
      if (refused !== null) return refused;
      const { evaluateCached } = await import('./evaluate.js');
      const { writeFileSync } = await import('node:fs');
      const result = evaluateCached(cwd, RULES.map(({ id, mode }) => ({ id, mode })), loadConfig(cwd), { since: values.since, now: new Date(), cache: values.cache });
      const output = values.format === 'json' ? JSON.stringify(result, null, 2) : result.markdown;
      if (values.out) writeFileSync(resolve(cwd, values.out), output);
      else console.log(output);
      return 0;
    }
    case 'feedback': {
      const refused = lockedOut(cwd, values.out, 'feedback');
      if (refused !== null) return refused;
      const { feedbackDraft } = await import('./feedback.js');
      const { writeFileSync } = await import('node:fs');
      const config = loadConfig(cwd);
      const result = feedbackDraft(resolve(cwd, values.failures ?? config.feedback.logFile), config.feedback.minRepeats);
      const output = values.format === 'json' ? JSON.stringify(result, null, 2) : result.markdown;
      if (values.out) writeFileSync(resolve(cwd, values.out), output);
      else console.log(output);
      return 0;
    }
    case 'explain': {
      const info = arg ? ruleInfo(arg.toUpperCase()) : undefined;
      if (arg && !info) return usageError(`Unknown rule: ${arg}.`, cmd);
      if (!info) {
        for (const r of RULES) console.log(`${r.id.padEnd(8)} ${r.mode.padEnd(5)} ${r.title}`);
        return 0;
      }
      console.log(`${info.id}: ${info.title}\nDefault mode: ${info.mode}${info.diffOnly ? ' (diff mode only)' : ''}\nWhy: ${info.why}\nFix: ${info.fix}`);
      return 0;
    }
    case 'telemetry': {
      if (arg !== 'status' || rest.length) return usageError('telemetry: expected status.', cmd);
      console.log(JSON.stringify(telemetryStatus('check', { command: 'check', counts: { block: 0, warn: 0 }, durationMs: 0 }, { cwd }), null, 2));
      return 0;
    }
    case 'validate-test': {
      if (!arg) return usageError('validate-test: a spec ID is required.', cmd);
      const r = validateTest({ cwd, specId: arg, testFile: values.file, plannedLines: values.lines ? Number(values.lines) : undefined, base });
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    case 'labels': {
      try {
        if (arg !== 'plan' || rest.length) throw new Error('usage: guardrails labels plan [--base ref] [--labels a,b] [--format markdown|json]');
        if (values.format && !['markdown', 'json'].includes(values.format)) throw new Error('labels plan: format must be markdown or json');
        const { planLabels, toMarkdown: labelMarkdown } = await import('./label-planner.js');
        const config = loadConfig(cwd);
        const plan = await planLabels({ cwd, config, base: base ?? `origin/${config.baseBranch}`, labels, options: { clockShift: false, mutation: false, knip: false } });
        console.log(values.format === 'json' ? JSON.stringify(plan, null, 2) : labelMarkdown(plan));
      } catch (error) {
        console.error(`labels plan advisory: ${error instanceof Error ? error.message : String(error)}`);
      }
      return 0;
    }
    case 'flag': {
      const reason = rest.join(' ');
      if (!arg || !reason) return usageError('flag: a spec ID and reason are required.', cmd);
      const config = loadConfig(cwd);
      const f = addFlag(cwd, config.flagsFile, { specId: arg, file: values.file ?? '', reason, by: process.env.GUARDRAILS_AGENT });
      console.log(`Flagged ${f.id} on ${f.specId} in ${config.flagsFile}. STOP work on this spec; a human must resolve it (merge is blocked by FLAG-1).`);
      return 0;
    }
    case 'mutants': {
      const config = loadConfig(cwd);
      const ctx: CheckContext = { cwd, config, base, labels, options: { clockShift: false, mutation: true, knip: false, mutate: opts.mutate } };
      console.log(JSON.stringify(survivingMutants(ctx), null, 2));
      return 0;
    }
    case 'hook-guard': return runHookGuard((values.agent ?? 'claude') as Agent);
    case 'journeys': {
      const config = loadConfig(cwd);
      if (arg === 'generate-tests') {
        try { const changed = generateTests(cwd, config, values.out, values.check); console.log(changed.length + ' generated CUJ files updated'); return 0; }
        catch (error) { console.error(error instanceof Error ? error.message : error); return 1; }
      }
      if (arg === 'scaffold') { for (const file of scaffoldJourneys(cwd)) console.log('wrote ' + file); return 0; }
      if (arg === 'run') {
        if (!values['base-url']) return usageError('journeys run: --base-url is required.', cmd);
        const result = runJourneys(cwd, config, { baseUrl: values['base-url'], ids: values.ids?.split(',').map((s) => s.trim()), onlyEnforced: values['only-enforced'] });
        for (const line of result.lines) console.log(line);
        return result.code;
      }
      if (arg === 'list' || !arg) {
        const ctx: CheckContext = { cwd, config, base: null, labels: [], options: { clockShift: false, mutation: false, knip: false } };
        const rows = journeyMatrix(ctx);
        if (values.format === 'json') console.log(JSON.stringify(rows, null, 2));
        else for (const j of rows) console.log(`${j.id.padEnd(16)} ${j.priority} ${j.status.padEnd(8)} ${j.title}\n${''.padEnd(26)}specs: ${j.specs.map((x) => `${x.id}(${x.tests})`).join(' ') || '-'}  e2e: ${j.e2e.join(', ') || '-'}`);
        return 0;
      }
      if (arg === 'draft') {
        // Docs leave the machine only with --llm: the owner sees what goes where before the model is called.
        if (values.llm && !values['dry-run']) {
          assertHuman(process.env, 'guardrails journeys draft --llm');
          const notice = uploadNotice(draftContext(cwd, loadConfig(cwd)), process.env);
          if (notice) console.log(notice);
        }
        const r = await draftJourneys(cwd, { dryRun: Boolean(values['dry-run']), upload: Boolean(values.llm) });
        if (values['dry-run']) { console.log(JSON.stringify({ via: r.via, drafts: r.drafts }, null, 2)); return 0; }
        assertHuman(process.env, 'guardrails journeys draft (writing)');
        const added = addDrafts(cwd, r.drafts);
        console.log(`Drafted ${added.length} journeys via ${r.via} (approved: false): ${added.join(', ') || 'none new'}. Review them in guardrails.config.json, then "npx guardrails journeys approve <ID>".`);
        return 0;
      }
      if (arg === 'import') {
        if (!rest[0]) return usageError('journeys import: a JSON file is required.', cmd);
        try {
          const changed = importJourneys(cwd, resolve(cwd, rest[0]));
          console.log(`Imported ${changed.length} journeys: ${changed.join(', ') || 'unchanged'}`);
          return 0;
        } catch (e) { console.error(e instanceof Error ? e.message : e); return 1; }
      }
      if (arg === 'approve') {
        const id = rest[0];
        if (!id) return usageError('journeys approve: a journey ID is required.', cmd);
        const by = approveJourney(cwd, id, { by: values.by });
        console.log(`Approved ${id} (approvedBy: ${by}). It now gates merges (JRN-1).`);
        return 0;
      }
      return usageError('journeys: expected a subcommand.', cmd);
    }
    case 'holdout': {
      if (!values.dir) return usageError('holdout: --dir is required.', cmd);
      const r = runHoldout(cwd, loadConfig(cwd), values.dir);
      for (const x of r.violations) console.log(`BLOCK ${x.rule} ${x.message}`);
      console.log(`holdout: ${r.ran} hidden tests ran, ${r.violations.length} problems`);
      return r.violations.length ? 1 : 0;
    }
    default:
      return usageError(`Unknown command: ${cmd}.`);
  }
}
