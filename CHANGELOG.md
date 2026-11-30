# Changelog

All notable changes are documented here, following Keep a Changelog.
Version: 0.7.0 · Date: 2026-11-21

## [Unreleased]

### Security
- Agent hook: the command is also tested with quotes and backslashes removed (so `con""firm` is caught), Guardrails run through `env -i`, `env -S` or a bare `env -` is refused, and so are sub-command words built from `$` or backticks.
- Telemetry: a repo's own config can no longer switch it on. `GUARDRAILS_TELEMETRY=1` in your environment is also required, and the endpoint must be https.
- Text reports put a backslash in front of lines that start with `::` or `##[`, so repo-derived text cannot act as a CI workflow command; test titles in messages show on one line.
- `journeys draft` refuses agents before any model call, sends only README, BRIEF and PROPOSAL files and docs named proposal, brief or design, and redacts obvious secrets first.
- HOLD-1: a `holdout.target` that is a file or a non-empty folder is refused, only a folder Guardrails created is deleted, and an unsafe path is a violation instead of a crash.
- ARCH-7: also catches bracket access to `NODE_ENV` compared to `"test"`, a `NODE_ENV` alias compared to `"test"`, `"VITEST"` or `"JEST_WORKER_ID"` in `process.env`, `process.argv` naming vitest or jest, `globalThis.vi` or `jest`, and a bracketed `process` exit call.
- TEST-7: a modified test file with a space in its name no longer hides a weakened test.
- Scan: a rejected proposal stays rejected when the same rule is edited nearby, and a widened boundary rule is offered again.
- Agent hook: only a lone `guardrails flag` command skips the shell write guard (a backslash disqualifies it), and any other command that names a locked file is refused unless it only reads. PowerShell and cmd write verbs, `sed -i` variants, `sed w`, `git --output`, `xxd`, `awk system()`, `tar`, `patch` and `git apply` are treated as writes; backslash paths and symlinks resolve to the locked file, and on Windows and macOS, where the file system ignores case, other-case paths do too.
- Agent hook: wiping or moving a folder that holds locked files or existing spec tests (`rm -rf`, `mv`, `find -delete`, `git checkout -- .`, `git stash`, `git reset --hard`) is refused, including through globs.
- Agent hook: git commands that rewrite refs or remotes are refused, `.git/refs`, `.git/packed-refs` and `.git/HEAD` are locked, and the base ref is read from `refs/remotes/origin/<base>` so a local branch cannot shadow it.
- A spec-tagged test is locked only if it exists on the base branch, so a test the agent created itself can be fixed; with no base to compare against it stays locked.
- The agent hook now refuses `init` (except `--dry-run`), `baseline --force`, `check-tests --update-baseline`, `ledger add|import` and `journeys approve|draft`. The CLI itself refuses `init --force`, `baseline --force` and `check-tests --update-baseline --force` when `GUARDRAILS_AGENT` is set, and `--out` on `evaluate`, `feedback` and `provenance record` refuses locked paths.
- The default `lock.paths` also cover `.claude/settings.local.json`, `.claude/hooks/**`, `.gemini/.env`, `.mcp.json`, `.codex/**`, `.git/hooks/**`, `.git/config` and the installed guardrails package, even when a config lists its own `lock.paths`. `GUARDRAILS_ALLOW_TEST_EDITS` is ignored when a project settings file names it.
- Every file setting in the config must be relative and inside the repo, and writers refuse a symlink that leaves it. Paths are checked after resolving symlinks (realpath containment), so a symlinked folder inside the repo cannot point a config file, ledger, log, journeys file, baseline or holdout target outside it.
- A CODEOWNERS file that `init` merges into at the root or in `docs/` is now locked, because `init` adds that path to `lock.paths`.
- TEST-5: test file names with `[ ] { } ( )` are linted, comments no longer switch off the clock and random bans, and `skipIf` or `runIf` with a constant condition (a literal, `!0`, `void 0`, a literal comparison) is flagged as a disguised skip or an always-on gate.
- TEST-9: the setup file must contain an `expect.hasAssertions()` call outside comments (a file with `if (false)` or `false &&` is rejected; the file is not run), and only the root config or a package's own config is read.
- SUITE-6: the baseline may not grow per entry (counts, oversize files, `maxLines`), and a hand-edited per-file count is flagged.
- File listing and diffs: a `.gitattributes` `-diff` entry no longer hides a changed file, tracked files in `build/` or `dist/` are still checked, non-ASCII file names are listed, and a `--base` or `base` value starting with `-` is rejected. Bidi and control characters in file names are scrubbed from reports.
- ARCH-4: a package already installed on base is flagged when its source changes to git, URL, file or an npm alias (also `gitlab:`, `bitbucket:`, `gist:`, ssh, scp-style, `~/` and absolute paths), and any new `overrides`, `resolutions` or `pnpm.overrides` entry that points at a non-registry source is flagged. A newly added allowed name is flagged for git, URL or alias sources unless the same PR adds it to `deps.allow`.
- ARCH-7 and SCOPE-1 follow relative imports from product code into helper, fixture and test-folder files, so gaming signatures there are caught and their lines count as product lines (files in `fixtures.devOnly` are skipped). Test code that detects Stryker or the shifted clock is blocked.
- Reviewer settings (`review.enabled` and the rest) come from the base branch once it has `review.enabled` on, so a PR cannot switch review off or swap the reviewer; with the reviewer off or no config on base, the PR's own settings apply, and a base config that exists but cannot be read blocks the review.
- HOLD-1: holdout runs quote test file names and refuse names a shell cannot take safely.
- The reviewer diff re-reads files a `.gitattributes` `-diff` entry would hide.

### Added
- `guardrails nightly record` turns Vitest or Jest JSON, or JUnit XML (pytest, go-junit-report, cargo-nextest, jest-junit), into `guardrails.nightly/1`; `guardrails misses` finds nightly failures a kept selection proof skipped, and `--record` (never an agent) saves them in `.guardrails/misses.json` and `.guardrails/learned-edges.json`. Both files only grow: shrinking them is config weakening (TEST-7).
- Merge-depth safety net for `affected`: with `--nightly <file>` the last nightly must be green, whole, newer than `ci.nightly.maxAgeDays` (default 2, `0` is off) and in the base history, or everything runs (`NIGHTLY_STALE`). A nightly inside the checkout is always refused (a merged pull request could have planted it); the nightly must also be within 200 commits of the base and cover 90% of the suite, and a failing name that matches no test file runs everything. The age limit and ratchet paths come from the base commit. Tests that failed in the nightly always run.
- Learned edges and a miss counter: tests a past selection missed run again when the same files change (edge kind `learned`), and a package with two misses in 30 days runs in full for `ci.misses.runAllDays` (`MISS_RATCHET`). Both files are read from the base commit. The proof records the nightly, the time used and the learned edges, and `--verify` recomputes with the recorded time (pass `--nightly`). Text output adds "Selection misses in the last 30 days: N". The CLI always uses the real clock, so no setting can make an old nightly look fresh. `nightly record` needs `--out` outside the checkout and refuses agents; `misses` counts only merge-depth proofs, takes `--previous`, and reports proofs a squash merge hides. On a pull request event the depth never drops below merge.
- `--depth dev|merge|release` on `check` and `affected` (flag, then `GUARDRAILS_DEPTH`, then the CI event). Dev compares the working tree with `HEAD` and says it is a partial check; merge compares with the base; release ignores `--base`, `--changed` and selection and runs everything (reason code `RELEASE_DEPTH`).
- `guardrails check --changed` skips the docs, runbook, ci, suite, setup, flags, journeys and languages groups when nothing they read changed, narrows lint to the changed files plus the selected tests, and lists every skipped group with its reason in the text, markdown and JSON reports. arch, gaming, scope, failbase, mutation and the spec matrix are never narrowed, and a global file, an unknown base or an open flag turns the skipping off or keeps the group running.
- Gated runs are labelled partial (`PASS (partial ...)`, `partial: true`); release depth keeps a given `--base` for diff rules; the setup and journeys groups also run when a runner-config-named setup file or the journey data file changes; `baseline` and `review` ignore `--changed`; a missing `--base` is a clear error; the change list is read with `-z`; CI-1 matches `related` and `affected` as whole words only.
- MCP tools `guardrails_affected_tests` and `guardrails_check_changed` (both read-only).
- `guardrails init` adds a `test:changed` script (`guardrails affected --run "<runner>"`) for vitest, jest, mocha or `node --test` projects that lack one.
- TEST-7: raising `ci.selection.maxFraction` or `ci.selection.minTests`, or removing a `ci.dataGlobs` or `ci.globalFiles` entry, is config weakening.
- `guardrails affected` no longer runs everything on every repo: package `exports` subpaths resolve, and a node: builtin or declared package is never a reason to run all. It now names why it chose all (`GLOBAL_FILE`, `UNRESOLVED_IMPORT`, `NO_OWNER` and others), handles data files (`ci.dataGlobs`), matches test text by path, name and stem (4+ characters, labelled as a mention), and falls back to all above `ci.selection.maxFraction` of a suite of `ci.selection.minTests` or more. `--json` prints a `guardrails.selection/1` proof, `--explain` says why each test runs, `--proof <path>` saves it and `--verify <proof.json>` recomputes it.
- ARCH-9 Unused assets: images, fonts, media and PDFs under `public/`, `static/` and `assets/` that no code, markup or config references are flagged (warn). Built paths such as `/avatars/avatar-${n}.png` keep their folder alive, favicons and `.well-known` are kept, and `assets.keep` and `assets.enabled` tune it. In diff mode the message says when the PR removed the last reference.
- `review.envAllowlist` lists extra environment variable names (such as an API key) that the command reviewer may see; the rest stays scrubbed. Only the base branch's list counts, and only once the base has `review.enabled` on, so a PR cannot add a name or empty the list.
- `guardrails doctor` and the `init` summary say "Mutation testing is NOT enforced" when the mutation tiers list no files or Stryker is not installed.
- Find rules you already have (`npx guardrails scan`, `npx guardrails proposals`, `npx guardrails confirm`). `scan` is read-only: it imports dependency-cruiser, ESLint, rule-file and CODEOWNERS rules and reads spec IDs and e2e tests from existing test titles, then saves advisory proposals, each with its repository revision, path and evidence, to `.guardrails/proposals.json` (a gitignored local cache). `proposals` shows them in plain words grouped by trust, and `proposals --explain <id>` shows what accepting would add. `confirm` is the only write into `guardrails.config.json`: humans only, bound to the digest that was reviewed, and it accepts only what a fresh scan reproduces. Imported boundary rules block new violations at once with existing violations baselined; journeys always land unapproved. A boundary rule is imported only when it translates exactly; the tool's own exclusions (dependency-cruiser exclude, doNotFollow and includeOnly; ESLint ignores and .eslintignore) carry over as exemptions, and anything that cannot be translated stays in its own tool and is listed. Agents can review proposals through the read-only MCP tools `guardrails_scan_proposals`, `guardrails_explain_proposal` and `guardrails_scan_status`, and the agent hook blocks them from running `confirm`. Decisions are logged to `.guardrails/confirmations.jsonl`. `guardrails review` is unchanged: it is still the independent reviewer.
- Python, Rust and Go tests count toward specs when the `ropeline` binary is installed (its npm platform package, `PATH`, or `ROPELINE_BINARY`); nothing to configure. They feed TEST-1, TEST-2, TEST-4, TEST-5W, TEST-7 and TEST-10, are compared with the base branch from git without a checkout, and CHECK-1 drops to a warning for those languages. A spec ID decoded from a function name that matches no spec counts as untagged. A binary that fails is a CHECK-1 finding.
- `coverage.acknowledged` lists languages the code rules cannot read that a code owner accepts. CHECK-1 then warns with a plain "not protected" line instead of blocking, and growing the list counts as weakening.
- `guardrails doctor` prints what is and is not protected, with the one-line fix for anything blocking.

### Changed
- `journeys draft` no longer calls a model by default: it drafts from routes with the local heuristic. Pass `--llm` (humans only) to send docs to a model; an upload notice prints first. `--dry-run` is unchanged.
- `hook-guard` no longer loads the checks, ESLint or the TypeScript compiler, because `src/cli.ts` is now a thin entry that loads only the hook for `hook-guard`.
- `init` is one command that ends with a passing check. It detects the stack (Vitest, Jest, Mocha or node:test; npm, pnpm, Cargo and Go workspaces; Python, Go and Rust), writes runner-aware settings and source roots, and wires "every test must assert" for Vitest or Jest with small text edits that skip comments, or prints the one-line fix when a config is too unusual to edit. It then records the baseline (never when an agent runs it), runs the checks and prints a summary. `init --dry-run` writes nothing; `init --no-check` skips the baseline and checks.
- TEST-9 covers Jest (`setupFilesAfterEnv`). Mocha and node:test projects are not checked, and a project with no detectable runner keeps the Vitest check.
- CFG-2 no longer accepts the `@OWNER` placeholder. `init` uses only a real owner (`--owner`, or an existing CODEOWNERS line) and suggests one from the git remote.
- ARCH-3 skips knip when there is no package.json or no entry file to start from, instead of reporting a crash.

### Fixed
- `check --only` with an unknown group now exits 2 and lists the known groups, instead of running nothing.
- CFG-2 rejects a CODEOWNERS owner that is not an `@handle`, an `@org/team` or an email, and names it. A malformed suite baseline is a CFG-1 finding that names the file, and a checker that crashes on odd input is a CHECK-1 finding instead of a stack trace.
- `init --dry-run` and `--no-check` list each agent settings file they could not read.
- A truncated `ropeline` listing now blocks under CHECK-1 like a failed read. `check --base` skips the base read of Rust, Python and Go tests when none of them changed.
- TEST-6: the shifted clock keeps `Date` subclasses working and `Intl.DateTimeFormat` `format` stays the same function on each access.
- `init --owner` is refused unless it is an `@handle`, an `@org/team` or an email. Settings and MCP files with a BOM are merged and keep it, and a file that is not a JSON object is reported as not protected instead of skipped.
- The `init` summary lists Python, Go and Rust test files as not read until `ropeline` is installed, and says when `src` is only a default because no source folder was found.
- The generated workflow runs `check --format json` once and renders from the saved JSON. The sharded full-suite template rejects a non-numeric or zero shard count. The generated CODEOWNERS also owns `.claude/settings.json`, `.gemini/settings.json` and `.agents/hooks.json`.
- `--base` checks read base test files in one batch and parse each test source once per run (a 300-file repo went from about 30 s to about 3 s).
- ARCH-7 no longer flags `expect.extend` with matchers imported from an npm package (the Testing Library recipe); local and inline matchers are still flagged.
- TEST-5 lints a product file only when it contains `stryker disable`, so an unparseable product file without that text no longer gets a "could not lint" finding.
- TEST-8: with `--mutation`, a missing Stryker blocks when mutation-tier files changed, an empty mutation tier is called out, and a truncated Stryker or vitest report fails with a message that names the rule.
- TEST-6: a clock-shift run of a command that is not Node-based reports `not-applicable` instead of a pass, and the shifted clock now covers `Date.prototype.constructor` and argument-less `Intl.DateTimeFormat` formatting.
- CI-1 recognises pnpm, yarn and bun `test` and `jest` runs and ignores a nightly step under `if: false` or `continue-on-error`. An invalid `package.json` or suite baseline now gives an error that names the file.
- RUN-1 counts only `npm run` commands written in code and ignores HTML comments. RUN-2 rejects stub scripts (`true`, `:`, `exit 0`). RUN-3 sees pnpm, yarn and bun deploys, `wrangler deploy`, `kubectl apply`, `helm upgrade`, `terraform apply`, `gcloud deploy` and `aws s3 cp`, ignores echo-only and non-blocking smoke steps, and catches a deploy hidden in command substitution.
- DOC-1 treats `.markdown`, `.adoc` and `.org` as docs, and DOC-2 flags an empty `AGENTS.md`, a pointer file over 200 characters, and an `AGENTS.md` that shrinks by more than half in diff mode. `secrets-check` matches whole listed names only.
- `journeys run --ids` exits 2 for a journey with no run steps. The reviewer prints a warning when the stub provider has no `stub.failOn`.
- Python test names and folders now match what `ropeline` reads: bare `test_` and `_test` stems are found, and test files under `vendor`, `venv`, `.venv`, `node_modules` and `__pycache__` are reported as unread instead of silently ignored.
- MCP `guardrails_check` with no `base` now compares with `origin/<baseBranch>` (else `<baseBranch>`) and says so on its first line; `guardrails_scan_proposals` returns at most 50 items and says how many were left out.
- Scan: spec proposals from test titles are pre-ticked only when more than one test uses the ID, the ID is zero-padded, or its prefix already belongs to a spec. Interactive `confirm` skips the prompt when nothing can be picked. A `guardrails.md`-only project gets a note and no `confirm` command. dependency-cruiser `(^|/)name(/|$)` excludes are translated, an `allowed` list is reported as skipped, and an ESLint zone whose files are all ignored is skipped.
- A drafted journey warns when several tests carry its ID or its e2e file is outside `journeys.e2eGlobs`.
- `init` adds `@ws42ca/guardrails` to `devDependencies` (pinned to the running version) when it can edit `package.json`, otherwise it prints the add command. It prints the install command first (`Next: ...`, then the scoped `npx -p @ws42ca/guardrails guardrails scan`). `doctor` and the init summary list the install command first (`Not ready: ...` when the checks pass, `To finish: ...` when other findings also block) until the package is installed. Yarn Plug'n'Play counts as not installed.
- Hooks, MCP and CI call the local install (`node .../dist/cli.js`, or `npx --no-install -p @ws42ca/guardrails guardrails ...`) instead of the unscoped `npx guardrails`, which could run a foreign package. The Claude hook walks up from `CLAUDE_PROJECT_DIR` and blocks the call (exit 2) if the package is missing. The Gemini, Codex and Antigravity hooks use `npx --no-install -p @ws42ca/guardrails`, and whether a failed hook blocks depends on that agent. Re-running `init` replaces the old entries.
- The Claude hook matcher now includes PowerShell and NotebookEdit.
- The default `lock.paths` now include the root `CODEOWNERS` and `docs/CODEOWNERS` as well as `.github/CODEOWNERS`, and the lock-floor paths. The generated CODEOWNERS also owns `/.mcp.json`, `/.codex/` and an existing `/.claude/settings.local.json`.
- `init` merges owner lines into the CODEOWNERS file GitHub reads (`.github/`, root or `docs/`) instead of creating a `.github/CODEOWNERS` that shadows it.
- The generated workflow follows the detected package manager (npm, pnpm, yarn, bun, with or without a lockfile), using `corepack enable` for pnpm and yarn.
- CHECK-1 reports Vue, Svelte and Astro files as unread languages.
- ARCH-1 keeps the whole name of a boundary rule that contains a colon (such as `dependency-cruiser:no-ui-to-db`); it used to keep only the part before the colon, so two such rules could share one baseline entry. Baselined violations of colon-named rules need one `guardrails baseline` run.
- `check` no longer prints PASS for code it could not read. New rule CHECK-1 lists Python, Rust, Go and other files the rules cannot parse. It blocks when the project has no JavaScript or TypeScript that Guardrails reads, so "tests: 0" can't masquerade as a pass, and warns when only part of the project is unread. A checker that crashes (knip for ARCH-3, jscpd for ARCH-8, the base worktree for TEST-11) is now a CHECK-1 finding at that rule's mode instead of a metric line under PASS. CHECK-1 is never baselined. A code owner can accept the gap by setting it to `warn`.
- ARCH-8 used to report `duplication: error` whenever new code had no copies, because jscpd writes no report in that case. It now reports `duplication.newCode: 0%`, and only a failed jscpd exit counts as an error.
- File listing skips untracked files in generated directories (`node_modules`, `dist`, and the rest of the skip list) and always skips `node_modules` and `.git`; tracked files in `dist/`, `build/` or `coverage/` are treated as source. `guardrails init` creates `.gitignore`, or appends the missing lines. A fresh install no longer baselines dependency files or fails TEST-9 because of them.

### Changed
- SUITE-1 to SUITE-5 now audit test files under `legacy`, `archive`, `vendor` and `out`; only `node_modules`, `dist`, `build`, `coverage`, `__fixtures__`, `.wrangler`, `.astro` and `.next` are skipped. Repos that relied on the old skip must add the folder to `testSuite.exclude` on upgrade.
- The default `lock.paths` include `.gitleaks.toml` and `.gitleaksignore`. Gitleaks reads both from the repo, so an agent could otherwise add its own exception and get past SEC-1.
- README states that 0.7.0 has shipped, shows a check that blocks a loosened matcher, and lists what Guardrails does not do.
- Development dependencies: Vitest `^4.1.12` (Node 20) and Stryker 9.6.1. CI checks the README rule count and host list, rejects "planned" wording for released versions, treats DOC-1 as a failure, smoke-tests the quickstart from `npm pack`, and fails `npm audit` on high or critical advisories other than the documented Zod 3 exception.
- Tag publishes fail when `NPM_TOKEN` is missing instead of skipping, and the GitHub release notes are the changelog section for that version.

## [0.7.0] - 2026-11-21

Targeted as `0.7.0` rather than `0.6.x` because `0.6.3` is already on npm and this release adds opt-in rules, commands and config keys. Everything new is off by default, so a basic install behaves like `0.6.3`.

### Added
- Independent reviewer (`guardrails review`, `guardrails check --review`, rule REVIEW-1). Sees only the merge-base diff and check output—never author reasoning, PR descriptions or commit messages—via a typed provider (`stub` or `command`), fails closed, runs on risky paths by default (`review.onlyWhenRisky`), and shards with `--shard i/n`. Off unless `review.enabled` is true.
- Commit-pinned provenance (`guardrails provenance record --report <file>`, `guardrails provenance verify --head <sha>`, rule PROV-1). Records tested SHA, commit parents, report sha256, guardrails version, checks and override labels (who, when, why) as JSON plus a `<!-- guardrails:provenance v1 ... -->` marker, and fails verification on an untested head or altered report. Off unless `provenance.enabled` is true.
- Checker evaluation (`guardrails ledger add|import`, `guardrails evaluate`): offline `.guardrails/ledger.jsonl` tracking `escaped-bug` and `false-escalation` evidence, with cached weekly soften/prune/sharpen/add proposals that are never auto-applied (`examples/guardrails-weekly.yml`). Off unless `evaluation.enabled` is true.
- Feedback loop (`guardrails feedback draft`): tags blocking findings with `{rule, file, agent}` (`GUARDRAILS_AGENT_NAME` or `--agent-name`, default `unknown`) into `feedback.logFile` and clusters repeats into candidate lint rules for human review. Off unless `feedback.enabled` is true.
- Label planner (`guardrails labels plan [--base ref] [--labels a,b] [--format markdown|json]`): statically scans the diff and open flags to summarise needed (and already present) approval labels with `file:line`. Advisory only (always exits `0`, never adds labels).
- `guardrails.md` config format (`template/guardrails.md`): optional `dotted.key: value` front matter and fenced `guardrails` / `json guardrails` JSON blocks merged below `guardrails.config.json`. Locked by agent hooks, covered by CFG-2 and TEST-7 weakening checks, copied into `--fails-on-base` worktrees, and exempt from DOC-1 at the repo root.
- Opt-in anonymous telemetry (`telemetry.enabled` + `telemetry.endpoint`; disabled by `GUARDRAILS_TELEMETRY=0`, and in `CI` also requires `GUARDRAILS_TELEMETRY=1`) plus `guardrails telemetry status`.
- `guardrails report --report <file>` re-renders a saved JSON report as text, markdown or JSON without re-running the checks.
- Reusable workflow inputs `label-plan` (default `true`, advisory), `review`, `review-shards`, `provenance` (default `false`) and `mutation-shards` (default `'["1/1"]'`, saving per-shard Stryker incremental caches even on failure), plus `scripts/ci-weight.mjs`.

### Changed
- In this repo's CI, pushes to `main` mutation-test only changed files, PR and full mutation runs shard 6 ways (`mutation-shards`), and full-repo mutation runs only on nightly and manual triggers.
- `guardrails.md` is included in the default `lock.paths`, and `hook-guard` resolves project roots from either `guardrails.config.json` or `guardrails.md`.
- `guardrails --help`, `-h` and `<command> --help` print usage to stdout and exit `0`. Usage errors, unknown commands and unknown `explain` rule IDs print to stderr and exit `2`. Blocking findings still exit `1`.
- Journey and config Zod schemas in `src/config.ts` are built lazily on first use, so mutation testing of that file no longer reconstructs the schemas for every mutant.
- README five-minute quickstart, exit-code table, TESTING.md and the agent skill now match current CLI behaviour and the 0.7.0 plan.

### Fixed
- `TEST-7` pairs base and head tests that share a title by position, so unchanged `it.each` or duplicate-title test families are no longer misreported as weakened.

## [0.6.3] - 2026-11-20

### Fixed
- `guardrails check --fails-on-base` now unlinks the base worktree's `node_modules` link before removing the worktree, so cleanup no longer deletes the checkout's real `node_modules` directory (Windows junctions and POSIX symlinks).

## [0.6.2] - 2026-11-19

### Added
- `guardrails init` now works in a repository that already has agent instruction files, so guardrails can be brought in partway through a project. Nothing outside the guardrails markers is ever changed, and a second run adds nothing.
  - An existing `AGENTS.md` gets the guardrails rules appended between `<!-- guardrails:start -->` and `<!-- guardrails:end -->`. A later run replaces only what sits between those markers.
  - An existing `CLAUDE.md` or `GEMINI.md` gets a one-line pointer to `AGENTS.md`, inside the same markers, unless it already mentions `AGENTS.md` or is a symlink to it.
  - An existing `.github/CODEOWNERS` gets the guardrails owner lines (config, `.guardrails/`, workflows, CODEOWNERS, `AGENTS.md`) appended only where that path has no line yet.
  - A file whose markers are broken (a start without an end) is left alone and reported as skipped.
  - Line endings of the existing file (LF or CRLF) are kept.
- `init` output says whether each file was `created`, `merged` or `skipped`. The library `init()` result has a new `merged` list: the files in `written` that were added into an existing file.

### Changed
- The `AGENTS.md` template wraps its Guardrails section in the same markers, so a file created by `init` can be updated by a later run.
- `--force` is unchanged: it overwrites the whole file.
- `CLAUDE.md` and `GEMINI.md` must stay a one-line pointer (DOC-2). If yours holds other content, `check` still asks you to move it into `AGENTS.md`.

## [0.6.1] - 2026-11-19

### Changed
- Every approval label now follows `guardrails:<what it approves>-approved`, so a code owner can see what they are signing off:

  | Old label | New label | Approves |
  |---|---|---|
  | `guardrails:config-approved` (for journeys) | `guardrails:journeys-approved` | The journey changes in the PR (JRN-3) |
  | `guardrails:config-approved` (for config) | `guardrails:config-approved` (unchanged) | Loosening `guardrails.config.json` (TEST-7 config part) |
  | `tests-removed-approved` | `guardrails:tests-removed-approved` | Deleting base-branch tests (TEST-7) |
  | `allow-characterization` | `guardrails:existing-behaviour-tests-approved` | New tests that lock in existing behaviour and already pass on base (TEST-11) |
  | `guardrails:rebaseline` | `guardrails:baseline-approved` | The baseline may grow (BASE-1, SUITE-6) |
  | `flags-resolved` | `guardrails:flags-approved` | Open flags stop blocking (FLAG-1) |

- Error and fix messages now say plainly what the code owner is approving.
- New config key `labels.journeysApproved` (default `guardrails:journeys-approved`).

### Deprecated
- The old label names still work in this release as aliases and print a warning on stderr naming the new label. `guardrails:config-approved` still approves journeys (JRN-3) with a warning. The aliases will be removed in a later release.

### Migration
1. Create the new labels in each repository that uses guardrails (labels are never created for you).
2. Replace the old labels on open pull requests, then delete the old labels.
3. If you set custom names under `labels` or `tests.testsRemovedLabel`, nothing changes for those keys, except that `labels.journeysApproved` is new: a journeys change now needs it, or the deprecated `guardrails:config-approved` alias.

## [0.6.0] - 2026-11-19

### Added
- Codex CLI support: `init` writes `.codex/config.toml` (MCP server and `GUARDRAILS_AGENT=codex` for Codex's shell) and `.codex/hooks.json`; `guardrails hook-guard --agent codex` guards shell commands and `apply_patch`. Existing `config.toml` files are only appended to.
- The hook locks `.codex/hooks.json` and `.codex/config.toml` by default and finds the project root from a subfolder.

### Fixed
- A fresh `init` followed by `check` now passes: the template no longer enables the runbook and CI standards that `init` does not scaffold. `init runbook` still opts in.
- `journeys draft --dry-run` never calls Gemini or OpenAI; it previews the route heuristic.
- The MCP server reports the package version instead of a hardcoded `0.1.0`.
- RULES.md lists every never-baselined rule (SUITE-1 to 6 were missing) and JRN-5 comes before JRN-6.
- README and CLI help state the real journeys draft count (up to `journeys.draft.max`, default 8, at most 20).

### Removed
- `holdout.repo` (it was never read; `holdout.path` and `guardrails holdout --dir` are how a checkout is supplied).

### Changed
- Package renamed to `@ws42ca/guardrails` (first public npm name).
- TEST-9 accepts both `@ws42ca/guardrails/vitest-setup` and the legacy `@ws42/guardrails/vitest-setup`.
- The init template workflow (`template/.github/workflows/guardrails.yml`) now runs the installed package instead of a reusable workflow in a private repository.

## [0.5.0] - 2026-11-15

### Added
- Suite auditing with `guardrails check-tests` (SUITE-1..6), a committed baseline that blocks regressions, and test/product ratio reporting.
- Optional shard helper and sharded full-suite workflow; suite policy in TESTING.md.

## [0.4.x] - 2026-11-15

### Added
- Change-scoped CI (CI-1), `guardrails affected`, `test:changed` and `test:full`, with nightly and predeploy full-suite safety nets.

### Changed
- Clock-shift checks moved off pull requests; affected runs stream runner output.

### Fixed
- Affected selection includes tests that name changed files and respects CI test scope.
- Named-file runner commands and `test-*` helpers are recognised as focused runs.

## [0.3.x] - 2026-11-15

### Added
- Runbook standard (RUN-1..4), `guardrails init runbook`, smoke and secrets-check helpers.
- Top-level documentation allowlist and runtime documentation globs.

### Fixed
- Deploy detection ignores dry-run builds and recognises Node-invoked Wrangler deploys.
- Stray runbook detection excludes tickets merely mentioning deployment.

## [0.2.0] - 2026-11-15

### Added
- Anti-cheating checks: tests fail on base, test-gaming detection, stop-and-flag, test locks, hidden holdouts, duplication, npm registry checks and secrets scanning.

## [0.1.0] - 2026-11-15

### Added
- TypeScript package scaffold, core checks, rules catalogue, strict configuration, baseline ratchet and reports.
- Guardrails command-line interface and stdio Model Context Protocol (MCP) server.
- README, testing policy, agent skill, repository template and reusable workflow.
- Assertion setup enforcement, CODEOWNERS protection and test-count drop warnings.
