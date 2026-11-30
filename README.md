# @ws42ca/guardrails

**Guardrails that stop AI coding agents from padding, weakening or bypassing your tests, docs and architecture.**

[![npm](https://img.shields.io/npm/v/@ws42ca/guardrails)](https://www.npmjs.com/package/@ws42ca/guardrails)
![license](https://img.shields.io/npm/l/@ws42ca/guardrails)
[![dogfood: guardrails on itself](https://github.com/ws42-sites/guardrails/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ws42-sites/guardrails/actions/workflows/ci.yml)

The badge is Guardrails' own CI: this repo runs every Guardrails check on itself (tests, diff rules, fails-on-base, mutation, secret scan) on each pull request.

Coding agents optimise for a green build. Left alone, they delete the failing test, loosen an assertion, special-case the expected value, add a package that does not exist, or write a new doc for every task. `guardrails` is a config-driven checker that blocks those shortcuts in CI and inside the agent's own editor. It ships as one CLI, one MCP server, an agent skill and one config file per project. Project page: [ws42.ca/guardrails](https://ws42.ca/guardrails)

## What it does

- **Keeps tests honest.** Every test maps to a spec ID, risky specs must have a test, and every test must assert something. Deleting tests, removing `expect`s, loosening matchers or lowering thresholds is blocked on pull requests. New tests must fail on the base branch so they prove the change. Optional mutation testing with Stryker checks that tests catch real bugs.
- **Catches test-gaming.** Product code that detects the test runner, exits early, overloads equality or hard-codes expected values is blocked (ARCH-7).
- **Protects architecture and dependencies.** Import boundaries (dependency-cruiser), production reachability (knip), duplication on new code (jscpd), restricted strings, no fixtures in production, and npm registry checks on new packages (existence, age, downloads, advisories).
- **Finds dead assets.** Images, fonts and media that no code, markup or config references any more are flagged (ARCH-9). Delete them, or list them in `assets.keep` if something outside the repo loads them.
- **Describes the product as journeys.** Critical user journeys (CUJs) are plain-language tasks that humans approve. Approved journeys need an end-to-end test, and the CLI can generate and run Playwright tests from declarative steps.
- **Locks the rules.** Agent hooks for Claude Code, Gemini CLI, Antigravity and Codex CLI deny edits to the config, baseline, CI files and spec-tagged tests. Agents stop and flag conflicts instead of bending tests (FLAG-1).
- **Keeps docs and ops tidy.** One `AGENTS.md` instruction file, a top-level doc allowlist and length cap, plus opt-in standards for `RUNBOOK.md`, change-scoped CI and test-suite health.

There are 51 rules. `npx guardrails explain` lists them, and `npx guardrails explain <ID>` prints why a rule exists and how to fix a finding. The same catalogue ships in the package as `RULES.md`.

## A weakened assertion

`guardrails check --base main` after a branch changes `toEqual` to `toMatchObject`:

<img alt="guardrails check blocks a loosened matcher" src="docs/cli-weakened.svg" width="720">

## Five-minute quickstart

Requires **Node 20+** inside a **git repository** (for a brand-new folder, run `git init -b main` first).

```bash
npx @ws42ca/guardrails init
git add -A && git commit -m "chore: add guardrails"
```

`init` detects your stack (test runner, source folders, base branch, owner), writes the config, agent files, CODEOWNERS, CI workflow and agent hooks, adds `@ws42ca/guardrails` to `devDependencies` (pinned to the running version) when it can edit `package.json` (otherwise it prints the add command), wires `expect.hasAssertions()` into Vitest or Jest without a new dependency, records today's findings as the baseline, runs every check and prints a plain summary. The summary lists what is protected (tests found, specs, check groups that ran), what is **not** protected (languages the code rules cannot read yet, rules that do not apply to your runner) and, when something still blocks, the one-line fix for each; it ends with `Ready: commit these files.` once the checks pass and the package is installed. `init` prints the install command first (`Next: Run "npm install": ...`, or `npm install -D -E @ws42ca/guardrails` if it could not edit `package.json`; pnpm, yarn and bun get their own equivalents), then `npx -p @ws42ca/guardrails guardrails scan`. Until the package is installed the summary ends with `Not ready: <install command>` (or `To finish: <install command> ...` when other checks also block) instead of `Ready: commit these files.`, because hooks, MCP and CI call the local install. Yarn Plug'n'Play is unsupported until `nodeLinker: node-modules` is set in `.yarnrc.yml`.

- `npx @ws42ca/guardrails init --dry-run` shows what it detected and which files it would write or edit, and writes nothing.
- `npx @ws42ca/guardrails doctor` prints the same summary for any repo at any time and never fails.
- Pass `--owner @your-github-handle` (an `@handle`, an `@org/team` or an email; anything else is refused) when `init` cannot tell who owns the repo, or `--no-check` to only write files.
- `init` adds `@ws42ca/guardrails` itself. Optional peers for the Vitest setup and mutation testing: `npm i -D vitest@^4.1.12 @stryker-mutator/core@9.6.1 @stryker-mutator/vitest-runner@9.6.1`. Then, on a feature branch, run `npx guardrails check --base main --fails-on-base` (use `--base origin/main` once pushed to a remote).

`init` never overwrites an existing file unless you pass `--force`. In an existing repo it merges between `<!-- guardrails:start -->` and `<!-- guardrails:end -->` markers in `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, merges hook/MCP settings, appends missing `.codex/config.toml` tables, merges missing owner lines into the CODEOWNERS file GitHub reads (`.github/CODEOWNERS`, else root or `docs/`) instead of shadowing it, replaces old `npx --no-install guardrails` hook and MCP entries, and prints `created`, `merged` or `skipped` per file. A settings or `.mcp.json` file with a BOM is merged and keeps it; one that is not a JSON object (or has comments or trailing commas) is left alone and listed in the summary as not protected. When no conventional source folder exists, the summary says `src` is only a default and asks you to set `sourceRoots`. It also creates `.gitignore`, or appends any missing lines, for `node_modules/`, `dist/`, `coverage/`, `.stryker-tmp/` and the other generated directories. Checks skip untracked files in those generated directories, and always skip `node_modules` and `.git`, so a dependency's tests are not baselined and do not fail TEST-9. Tracked files in `dist/`, `build/` or `coverage/` are treated as source. A fresh `init` with no test files (or with `@ws42ca/guardrails/vitest-setup` configured) passes `npx guardrails check` out of the box; runbook, CI and suite standards stay off until `npx guardrails init runbook`.

### Exit codes

- **`0`** — Pass / ok (no unknown blocking findings; `report`, `labels plan`, `guardrails --help` and `<command> --help` also exit `0`).
- **`1`** — Blocking findings, or a failed check (`check`, `check-tests`, `check-links`, `smoke`, `secrets-check`, `review`, `provenance verify`, `holdout`, `journeys run`, or `validate-test`).
- **`2`** — Bad usage, unknown command, unknown rule ID in `explain <ID>`, or runtime/setup error (such as a missing required flag or an unknown `--base` git ref). In `hook-guard`, exit `2` denies a locked edit for Claude Code, Gemini CLI and Codex CLI.

Note: run `npx guardrails --help` or `npx guardrails <command> --help` for usage (both exit `0` and print to stdout).

## Find the rules you already have

Most projects already hold rules in other tools. Guardrails finds them; a person decides what to turn on.

1. `npx guardrails scan` reads your dependency-cruiser and ESLint rules, lint and tool config files (such as ESLint, Ruff, Biome and cargo-deny configs, which it proposes locking), test titles, e2e tests and CODEOWNERS. It changes no tracked file, and writes its proposals to `.guardrails/proposals.json`, a local cache that git ignores.
2. `npx guardrails proposals` shows them in plain words, grouped by trust, with the file and line each came from. Rules a person wrote elsewhere come first, then facts Guardrails observed. You can also ask your agent to go through them with you: it reads the same list but cannot accept anything.
3. `npx guardrails confirm` is the only step that writes `guardrails.config.json`, and only a person can run it. Run it bare in a terminal to pick, or use the exact command `proposals` prints (`confirm --accept recommended --digest <hex>`). Interactive `confirm` skips the prompt when nothing can be picked; with nothing ticked, Enter picks none, and commas or spaces both separate picks.

Imported rules block new violations at once, and the violations already there are baselined. Journeys always arrive unapproved and stay drafts until a person runs `npx guardrails journeys approve <ID>`. To decline something, run `npx guardrails proposals --explain <id>` to see exactly what it would add, then `npx guardrails confirm --reject <id> --digest <hex>`: it is not proposed again. A rejection follows the rule itself (`.guardrails/confirmations.jsonl` records a `rejectedKeys` entry), so editing the same rule nearby does not bring it back. A spec proposal read from test titles is pre-ticked only when more than one test uses the ID, the ID is zero-padded (`-01`), or its prefix already belongs to a spec. A project with `guardrails.md` but no `guardrails.config.json` gets a note and no `confirm` command. Commit `guardrails.config.json` and `.guardrails/confirmations.jsonl` afterwards.

## Configuration

Everything lives in `guardrails.config.json` (and optionally `guardrails.md`). Unknown keys fail CFG-1 so a typo cannot silently disable a rule.

```json
{
  "$schema": "./node_modules/@ws42ca/guardrails/schema/guardrails.schema.json",
  "version": 1,
  "baseBranch": "main",
  "sourceRoots": ["src"],
  "tiers": { "T1": ["src/payments/**"], "T2": ["src/lib/**"], "T3": ["src/**"] },
  "specs": {
    "items": {
      "ORDER-01": { "tier": "T1", "behaviour": "A paid order sends a receipt email" },
      "ORDER-02": { "tier": "T2", "behaviour": "An expired cart is emptied" }
    }
  },
  "architecture": {
    "entries": ["src/main.ts"],
    "forbidden": [{ "name": "ui-not-db", "from": ["src/ui/**"], "to": ["src/db/**"], "message": "Go through the service layer" }]
  },
  "deps": { "allow": [] },
  "rules": {}
}
```

- **`specs.items`** define promised behaviours; test titles start with the ID (`it('ORDER-01 sends a receipt', ...)`). T1 gaps block, T2 gaps warn.
- **`tiers`**, **`architecture`** and **`rules`** set risk paths, boundaries/entries/singletons/restricted strings, and mode overrides (`block` | `warn` | `off`). Lowering a mode or threshold counts as weakening (TEST-7).
- **`journeys`, `runbook`, `ci`, `testSuite`, `docs`, `duplication`, `mutation`, `scope`, `lock`, `holdout`, `review`, `provenance`, `evaluation`, `feedback`, `telemetry`** configure the remaining features (see `schema/guardrails.schema.json`).
- Every file setting (`flagsFile`, `baselineFile`, `testSuite.baselineFile`, `evaluation.ledgerFile`, `feedback.logFile`, `provenance.out`, `journeys.dataFile`, `journeys.resultsFile`, `holdout.path`, `holdout.target`, `runbook.file`, `runbook.packageJson`, `docs.agentFile`, `docs.pointerFiles`, `journeys.visual.mocksDir`, `fixtures.publicDir`) must be relative and inside the repo: no `..`, not absolute. Writers also refuse a symlink that leaves the repo.
- `init` adds `.stryker-tmp/` to `.gitignore`. Enable GitHub branch protection with **Require review from Code Owners** so `.github/CODEOWNERS` enforces human review. Set `GUARDRAILS_OFFLINE=1` to skip npm registry lookups.

Pull request approval labels come from `GUARDRAILS_LABELS` (comma-separated) or `--labels`:

| Label | Approves |
|---|---|
| `guardrails:journeys-approved` | Journey changes in the PR (JRN-3) |
| `guardrails:config-approved` | Loosening `guardrails.config.json` or `guardrails.md`, such as adding to `deps.allow` (TEST-7) |
| `guardrails:tests-removed-approved` | Deleting tests that existed on the base branch (TEST-7) |
| `guardrails:existing-behaviour-tests-approved` | New tests for existing behaviour that already pass on base (TEST-11) |
| `guardrails:baseline-approved` | Growing `.guardrails/baseline.json` or the test-suite baseline (BASE-1, SUITE-6) |
| `guardrails:flags-approved` | Merging while open agent flags remain in `.guardrails/flags.json` (FLAG-1) |

Legacy 0.6.1 aliases (`tests-removed-approved`, `guardrails:rebaseline`, `allow-characterization`, `flags-resolved`, and `guardrails:config-approved` for journeys) still work with a deprecation warning on stderr.

## Advanced verification (0.7.0, all off by default)

A basic install behaves like `0.6.3`: every feature below is off by default until enabled in `guardrails.config.json` or `guardrails.md`.

| Feature | Switch | Command |
|---|---|---|
| Independent reviewer (REVIEW-1): sees only the merge-base diff and check output, never PR text, commit messages or reasoning. `stub` or `command` provider; runs on risky paths by default; sharded. The stub with no `stub.failOn` reviews nothing and prints a warning. The command provider sees only a scrubbed environment plus the names in `review.envAllowlist` (for example an API key); only the base branch's list counts, and only once the base has `review.enabled` on, so a PR cannot add a name or empty the list. | `review.enabled` | `guardrails review [--base ref] [--report f] [--shard i/n] [--format text\|json]`, `guardrails check --review` |
| Commit-pinned provenance (PROV-1): records tested SHA, parents, report sha256, version, checks and label overrides as JSON and a `<!-- guardrails:provenance v1 ... -->` marker; verifies head SHA and report hash. | `provenance.enabled` | `guardrails provenance record --report <f> [--head sha] [--events f] [--comments f] [--out f] [--format json\|markdown]`, `guardrails provenance verify --head <sha> [--file f] [--report f]` |
| Weekly checker evaluation: append/import `escaped-bug` and `false-escalation` ledger entries offline and propose rule soften/prune/sharpen/add actions (report only, never auto-applied). | `evaluation.enabled` | `guardrails ledger add <escaped-bug\|false-escalation> --pr <N> ...`, `guardrails ledger import --events <f>`, `guardrails evaluate [--since 7d\|ISO] [--cache dir] [--out f] [--format json]` |
| Feedback loop: tags blocking findings with `{rule, file, agent}` (`GUARDRAILS_AGENT_NAME` or `--agent-name`, default `unknown`) and clusters repeats into candidate rules for human review. | `feedback.enabled` | `guardrails feedback draft [--failures f] [--out f] [--format json]` |
| Label planner: scans the diff and prints every approval label needed (or already present) with `file:line`. Advisory only (always exits `0`, never adds labels). | always available | `guardrails labels plan [--base ref] [--labels a,b] [--format markdown\|json]` |
| Anonymous telemetry: opt-in POST on `init`, `check` and `report` with a short timeout; never alters exit codes. | `telemetry.enabled` + `telemetry.endpoint` (https) + `GUARDRAILS_TELEMETRY=1` | `guardrails telemetry status` |

Weekly workflow example: [`examples/guardrails-weekly.yml`](examples/guardrails-weekly.yml).

### `guardrails.md` and telemetry

`guardrails.md` sits at the repo root alongside `AGENTS.md`. Optional front matter takes flat `dotted.key: value` lines, and fenced ```` ```guardrails ```` or ```` ```json guardrails ```` blocks hold JSON objects. Precedence (lowest first): built-in defaults < fenced blocks (in order, objects deep-merged) < front matter < `guardrails.config.json`. Either file works alone; `journeys` and `deps` belong in `guardrails.config.json`. Agent hooks lock `guardrails.md`, CFG-2 requires a CODEOWNERS entry when it exists, and loosening it triggers TEST-7.

Telemetry is off unless `telemetry.enabled: true` and `telemetry.endpoint` are set and the endpoint is https. A repo cannot switch it on alone: `GUARDRAILS_TELEMETRY=1` in your own environment is also required (and in CI, where `CI` is set). `GUARDRAILS_TELEMETRY=0` or `telemetry.enabled: false` disables it. There is no postinstall hook and no PII (only `v`, `event`, `version`, `node` major, `os`, `command`, `counts`, `durationMs`, and a cached random `installId`). Run `npx guardrails telemetry status` to inspect the exact status, reason and payload.

## CLI reference

Global options where applicable: `--cwd <dir>`, `--base <ref>`, `--labels <a,b>`, `--format text|json|markdown`, `--verbose`.

| Command | Purpose |
|---|---|
| `guardrails --help` | Print CLI commands and options (exit `0`; unknown commands exit `2`) |
| `guardrails init [--owner @handle] [--base main] [--preset site\|small-business] [--force]` | Scaffold or safely merge config, agent files, CODEOWNERS, workflow and hooks |
| `guardrails init [--dry-run] [--no-check]` | One-command setup: detect the stack, write and wire everything, record the baseline, run the checks and print what is and is not protected, including any agent settings file it could not read |
| `guardrails doctor` | Run every check and print the same plain summary and detection; writes nothing, exits `0` |
| `guardrails init runbook [--force]` | Write `RUNBOOK.md`, stub standard scripts, update `TESTING.md` and suite baseline, and enable `runbook`, `ci`, `testSuite` |
| `guardrails check [--base ref] [--depth dev\|merge\|release] [--changed] [--fails-on-base] [--clock-shift] [--mutation] [--mutate globs] [--review] [--only groups] [--no-knip] [--specs IDs]` | Run checks (`--only`: `docs,runbook,ci,suite,setup,tests,lint,arch,gaming,flags,scope,journeys,failbase,clock,mutation,languages,review`; an unknown group exits `2` and names the known ones). Exit `1` on blocking findings |
| `guardrails report [--format text\|json\|markdown] [--report <file>]` | Run checks and print a report (exit `0`), or re-render a saved JSON `--report` without re-running |
| `guardrails baseline [--force]` | Create or ratchet `.guardrails/baseline.json` (only shrinks unless `--force`) |
| `guardrails specs [--format json]` | Print spec matrix: ID, tier, test count and behaviour |
| `guardrails explain [ID]` | List all 51 rules, or explain one (exit `2` if unknown) |
| `guardrails validate-test <ID> [--file f] [--lines n] [--base ref]` | Pre-flight check before writing a test (exit `1` on problems, `2` if `<ID>` missing) |
| `guardrails flag <ID> "<reason>" [--file f]` | Record a spec/test conflict (`reason` ≥ 10 chars) in `.guardrails/flags.json` (blocks merge via FLAG-1) |
| `guardrails mutants [--base ref] [--mutate globs]` | Recompute surviving Stryker mutants for changed files (JSON) |
| `guardrails hook-guard [--agent claude\|gemini\|antigravity\|codex]` | Pre-tool agent hook reading JSON on stdin; denies edits to locked files |
| `guardrails holdout --dir <checkout>` | Run hidden holdout tests from a private checkout (HOLD-1); `holdout.target` must be a new or empty folder, and only a folder Guardrails created is deleted |
| `guardrails journeys list [--format json]` | Journey coverage matrix (`journey -> specs -> tests`, e2e status) |
| `guardrails journeys draft [--llm] [--dry-run]` | Draft up to `journeys.draft.max` (default 8, max 20) unapproved journeys from your routes with a local heuristic. `--llm` is the opt-in to send docs to a model (humans only, with an upload notice first); `--dry-run` never calls a model or writes |
| `guardrails journeys import <file.json>` | Atomically import unapproved journeys from a base-trusted producer |
| `guardrails journeys approve <ID> [--by name]` | Approve a journey so it gates merges (human-only) |
| `guardrails journeys scaffold` | Create missing `playwright.cuj.config.ts` and `e2e/cuj/.gitkeep` |
| `guardrails journeys generate-tests [--out e2e/cuj] [--check]` | Generate or verify (`--check`) standalone Playwright CUJ tests |
| `guardrails journeys run --base-url <url> [--ids A,B] [--only-enforced]` | Execute generated journeys (exit `1` on enforced failure, `2` on usage/setup error, including `--ids` naming a journey with no run steps) |
| `guardrails affected [--base ref] [--depth dev\|merge\|release] [--e2e] [--run "<cmd>"] [--json] [--explain] [--proof path] [--verify proof.json] [--nightly file]` | List or run test files affected by the diff. Runs everything, with a reason code, when a global file changed or the change cannot be traced. `--json` prints a `guardrails.selection/1` record, `--explain` says why each test runs, `--proof` saves the record and `--verify` recomputes it (exit `1` on any difference) |
| `guardrails nightly record --results <file>... --out path [--sha sha]` | Read Vitest or Jest JSON, or JUnit XML (pytest, go-junit-report, cargo-nextest, jest-junit), and write `guardrails.nightly/1`: commit, time, green or not, failing test files. `--out` is required and must be outside the checkout; an agent is refused. Malformed input exits `1` and writes nothing |
| `guardrails misses --nightly file --proofs <dir or file>... [--previous file] [--record]` | List nightly failures that a kept selection proof skipped. `--record` (CI or a person, never an agent) adds them to `ci.misses.file` and learns edges in `ci.misses.learnedEdges`; both only grow. Only merge-depth proofs count, and `--previous` skips proofs the earlier green nightly already covered |
| `guardrails check-tests [--update-baseline] [--force] [--format text\|json\|markdown]` | Audit test suite health (SUITE-1..6); exit `1` on regressions above baseline |
| `guardrails shard --shard i/n [--e2e] [--glob g] [--run "<cmd>"]` | Split files into size-balanced shards (`GUARDRAILS_SHARD` fallback) |
| `guardrails smoke --url <url> [--sitemap] [paths]` | Read-only GET checks (`SMOKE_URL` overrides `--url`); exit `1` on status ≥ 400 |
| `guardrails check-links <dir> [--require-contact]` | Verify internal HTML `href`/`src` targets in built output (exit `1` broken, `2` usage) |
| `guardrails secrets-check --require A,B -- <list cmd>` | Verify required secret names appear in provider output without printing values |

## Run only what changed

Most of a pull request does not need most of the checks. `--depth` says how much to run:

| Depth | What runs | Use it for |
|---|---|---|
| `dev` | Only what changed against `HEAD` (your working tree and new files). Output says `dev depth: partial check`. | The agent loop; never a gate |
| `merge` | Only what changed since the merge base with `--base` (default `origin/<baseBranch>`). | The pull request gate; `--proof` saves why each test ran |
| `release` | Everything. It ignores `--changed` and the test selection, and prints `release depth: everything runs`. A `--base` you give still feeds the rules that compare with the base, so release never checks less than merge. | Nightly, tags, before deploy |

The depth comes from `--depth`, then `GUARDRAILS_DEPTH`, then the CI event: a pull request is `merge`; a schedule, a manual run, or a push to a tag or the default branch is `release`. With none of these, nothing changes from before.

`guardrails check --changed` skips a group only when nothing it reads changed, and lists each skipped group with the reason (text, markdown and the JSON `skipped` field). It can skip `docs` (also run if a doc names a changed file), `runbook`, `ci`, `suite`, `setup`, `flags` (also run while a flag is open) and `journeys`, and `languages`. `lint` covers the changed files plus the selected tests, or every file when a lint config changed. It never skips `tests` (the whole spec matrix), `arch` (including ARCH-8, ARCH-9 and knip), `gaming`, `scope`, `failbase` or `mutation`.

Safety rules, in plain words:

- Any change to a global file (a lockfile, `package.json`, a tsconfig, a test or lint config, CI files, `guardrails.config.json`) turns skipping off, and everything runs.
- No trusted base (missing branch, shallow clone) means everything runs, with a note saying why. A `--base` that does not exist is an error. On a pull request a base at or ahead of `HEAD` also runs everything, since it would hide committed changes.
- A gated run prints `PASS (partial ...)` and sets `partial: true` in the JSON: it is not a full pass. In CI, `--depth dev` runs everything; use `merge` there.
- A group is never skipped on a guess: when unsure it runs.
- Safety net at merge depth: pass the last nightly with `--nightly <file>`. If it is missing, older than `ci.nightly.maxAgeDays` (default 2; `0` turns this off), not green, partial, from history outside the base, over 200 commits behind the base, or short of the suite (under 90% of test files), everything runs (`NIGHTLY_STALE`). The file must be outside the checkout, such as a CI artifact folder; one inside it is refused. Tests that failed in the nightly always run, and a failure that matches no test file runs everything. On a pull request, depth never drops below merge.
- Miss counter: when a nightly test failed that a past selection skipped, `guardrails misses --record` remembers it. That test then runs whenever the same files change, and a package that missed twice in 30 days runs in full for `ci.misses.runAllDays` (default 7). Both files are read from the base commit, so a pull request cannot delete its own record. Output ends with "Selection misses in the last 30 days: N". A squash or rebase merge hides a proof from the nightly's history; `misses` says how many.
- Loosening `ci.selection.maxFraction`, `ci.selection.minTests`, `ci.dataGlobs` or `ci.globalFiles`, raising `ci.nightly.maxAgeDays`, lowering `ci.misses.runAllDays`, or removing entries from the misses files is config weakening (TEST-7) and needs the config-approved label.
- `guardrails init` adds a `test:changed` script (`guardrails affected --run "<your runner>"`) when a runner is found and the script is missing.
- Agents get the same through MCP: `guardrails_affected_tests` and `guardrails_check_changed`, both read-only.

## Journeys (CUJs)

Journeys sit above specs: a human-approved P0 journey needs one Playwright test titled with its ID (JRN-1), orphan specs warn (JRN-2), journey edits require `guardrails:journeys-approved` unless imported by a base-trusted producer (JRN-3), and uncovered routes/forms warn (JRN-4). Declarative `run` steps (`goto`, `click`, `fill`, `submit`, `expectText`, `expectUrl`, `expectVisible`, `expectHref`, `expectNoHorizontalScroll`, `viewport`, `mockRoute`) compile via `journeys scaffold` + `journeys generate-tests` into `e2e/cuj/` (verified byte-for-byte by JRN-6) and run via `journeys run --base-url <url>` with `{{token}}` data from `.guardrails/client-data.json`, 10 s step timeouts, blocked service workers, and unmocked non-GET/HEAD requests aborted. `journeys draft` uses a local route heuristic and calls no model unless you pass `--llm`; with `--llm` it uses `GEMINI_API_KEY`, then `OPENAI_API_KEY`, and prints what will be uploaded first. `--dry-run` never calls a model or writes files. A model call sends only README, BRIEF and PROPOSAL files and docs files named proposal, brief or design, with obvious secrets (key=value lines, AKIA, `sk-` and `ghp-` tokens, Bearer tokens, PEM blocks) redacted, and an agent is refused before anything is sent.

## Agents: hooks, skill and MCP

`init` configures `guardrails hook-guard` for Claude Code (`.claude/settings.json`), Gemini CLI (`.gemini/settings.json`, `.gemini/.env`), Antigravity (`.agents/hooks.json`) and Codex CLI (`.codex/hooks.json`, `.codex/config.toml` — trust the repo and `/hooks` in Codex). The Claude hook finds the package by walking up from `CLAUDE_PROJECT_DIR`; a missing package or any non-zero exit from `hook-guard` blocks the call (exit `2`) instead of failing open, and the Claude matcher covers Bash and PowerShell. Hooks block edits and shell writes to `lock.paths` (`guardrails.config.json`, `guardrails.md`, `.guardrails/**`, `.github/CODEOWNERS`, `.github/workflows/**`, hook configs, `.claude/settings.local.json`, `.claude/hooks/**`, `.gemini/.env`, `.mcp.json`, `.codex/**`, `.git/hooks/**`, `.git/config`, the installed guardrails package, and the gitleaks settings `.gitleaks.toml` and `.gitleaksignore`) and spec-tagged tests that exist on the base branch (a spec-tagged test is locked when it exists on `origin/<baseBranch>` or, with no remote ref, on `HEAD`; a test the agent created and has not yet committed, or that is absent from that ref, stays editable; if no ref can be read at all, tests stay locked; with no remote, committing a test locks it). The hook applies that lock floor even when your config sets its own `lock.paths`, and when `init` merges into a root or `docs/` CODEOWNERS it adds that path too. Only a lone `guardrails flag` command is exempt from the shell guard; any other command that names a locked file is refused unless it only reads (`cat`, `grep`, `git diff|log|show|status`, `Get-Content`, `prettier --check`, `guardrails check|doctor|specs|proposals`, `tsc --noEmit`, `eslint`). Wiping a folder that holds locked files, git commands that rewrite refs or remotes, and `init` (except `--dry-run`), `baseline --force`, `check-tests --update-baseline`, `ledger add|import` and `journeys approve|draft` are refused for agents. The guard also tests the command with quotes and backslashes removed, and refuses Guardrails run through `env -i`, `env -S` or a bare `env -`, and sub-command words built from `$` or backticks. The shell guard is advisory, because a script can build a path from pieces; CI (TEST-7, BASE-1, FLAG-1, CODEOWNERS) is the enforcement. Humans unlock test edits with `GUARDRAILS_ALLOW_TEST_EDITS=1` from their own shell; the hook ignores it when a project settings file names it. Details are in `RULES.md`. Copy `skill/SKILL.md` into `.claude/skills/guardrails/SKILL.md`, `.gemini/skills/guardrails/SKILL.md` or `.agents/skills/guardrails/SKILL.md`.

`guardrails-mcp` (stdio, `cwd` or `GUARDRAILS_CWD`) exposes 14 tools: `guardrails_check`, `guardrails_check_changed`, `guardrails_affected_tests`, `guardrails_report`, `guardrails_explain_rule`, `guardrails_list_specs`, `guardrails_validate_test`, `guardrails_flag`, `guardrails_mutants`, `guardrails_list_journeys` and `guardrails_journey_coverage`, `guardrails_scan_proposals`, `guardrails_explain_proposal` and `guardrails_scan_status` (read-only: no approve or confirm tool; `guardrails_check_changed` and `guardrails_affected_tests` read the diff and change nothing). `guardrails_check` with no `base` compares with `origin/<baseBranch>`, else `<baseBranch>`, unless HEAD is that branch, and its output opens with a `diff mode: ...` line. `guardrails_scan_proposals` returns at most 50 items, with `itemsOmitted` and `omittedNote`:

```bash
claude mcp add guardrails --scope project -- npx -y -p @ws42ca/guardrails guardrails-mcp
```

## CI and static sites

`init` writes `.github/workflows/guardrails.yml` for the detected package manager (npm, pnpm, yarn or bun, with or without a lockfile; pnpm and yarn run `corepack enable`) and calls `node node_modules/@ws42ca/guardrails/dist/cli.js` (checkout with `fetch-depth: 0`, `GUARDRAILS_LABELS` from PR labels, `--base origin/$GITHUB_BASE_REF --fails-on-base` on PRs, `--clock-shift` on `main`/nightly, a separate `--only mutation --mutation` job, and gitleaks for SEC-1). `--fails-on-base` safely unlinks the temporary worktree `node_modules` junction/symlink before cleanup so your real `node_modules` is never touched. To run checks once and render multiple formats in CI, save JSON with `guardrails check --format json > report.json` and render `guardrails report --report report.json --format markdown`; the generated workflow does this and exits with the saved code. The generated CODEOWNERS also owns `.claude/settings.json`, `.gemini/settings.json` and `.agents/hooks.json`.

For static sites without adding a repo dependency, run `npx -y @ws42ca/guardrails init --preset site` to scaffold a site config and workflow using `check-links` and `smoke --sitemap`.

## Limits and design choices

- Guardrails is not a test runner. It reads the tests you already have and runs the commands you configure.
- It does not scan the repo for secrets. The CI workflow runs gitleaks for SEC-1.
- `guardrails check` does not call a model. `journeys draft` calls one only with `--llm` (and an API key); without it, and with `--dry-run`, no model is called.
- The test rules target Vitest on JavaScript and TypeScript. Journey end-to-end tests target Playwright. Other runners are not parsed. Rule CHECK-1 reports code in other languages, such as Python, Rust or Go, and Vue, Svelte and Astro single-file components (`coverage.acknowledged` accepts those names), so it never passes unread: it blocks when the project has nothing Guardrails can read and warns when part of it is unread.
- Python, Rust and Go tests are read by the `ropeline` binary when one is installed: the `@ws42ca/ropeline-<platform>-<arch>` npm package, `ropeline` on `PATH`, or the file `ROPELINE_BINARY` names. There is nothing to configure, and nothing is run. Those tests then count for TEST-1, TEST-2, TEST-4, TEST-5W, TEST-7 and TEST-10, and CHECK-1 only warns for those languages, because their code is still not read. Test files under `vendor`, `venv`, `.venv`, `node_modules` and `__pycache__` are not read by ropeline and are reported as unread. Until `ropeline` is installed, the `init` summary lists these test files as not read. Tag a test with its spec like this: Python, a docstring that starts with the ID or a name like `test_core_01_adds`; Rust, a `/// CORE-01 ...` doc comment or a name like `core_01_adds`; Go, a `// CORE-01 ...` comment, a `t.Run("CORE-01 ...")` title, or a name like `TestCORE_01_adds`. An ID read from a function name that matches no spec counts as untagged, not as an error. TEST-5 bans and TEST-11 do not cover these languages yet.
- Mutation testing is optional. It needs `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` installed, and it runs only when you pass `--mutation`; with that flag, a missing Stryker blocks (TEST-8) when mutation-tier files changed. When no files are in the mutation tiers, or Stryker is not installed, `doctor` says plainly that mutation testing is not enforced.
- JRN-5, the journey visual diff, is not implemented. Leave `journeys.visual.enabled` false.
- ESLint stays on 8.57.1, which is end of life. Current `npm audit` results do not list a high or critical issue in ESLint. The checker calls the ESLint 8 library API (`useEslintrc: false`, an eslintrc `overrideConfig`, and constructor `plugins`). ESLint 9 removed that API. `@typescript-eslint/parser` 7 and `eslint-plugin-vitest` 0.4.1 match those calls, and TEST-5 checks their messages.
- Zod stays on 3.25. Advisory GHSA-mrhx-c7xc-m3w5 (memory use while validating oversized collections) is fixed in Zod 4.6.6 and later. Zod 4 would change the config parser and the published JSON schema, so that upgrade is a separate release. CI fails on every other high or critical advisory.

## Releasing

Push a `v*` tag that matches `package.json`. The checklist, the `NPM_TOKEN` secret, and the changelog rule are in [RUNBOOK.md](RUNBOOK.md).

## Author

Built and maintained by [Josh Boyer](https://joshboyer.ca) ([@JoshBoyer](https://github.com/JoshBoyer)), Ottawa.

— Josh Boyer

## Licence

MIT. Copyright (c) 2026 Josh Boyer / WS42. See `LICENSE`.
