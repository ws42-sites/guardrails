# Changelog

All notable changes are documented here, following Keep a Changelog.
Version: 0.7.0 · Date: 2026-11-21

## [Unreleased]

### Security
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
- Find rules you already have (`npx guardrails scan`, `npx guardrails proposals`, `npx guardrails confirm`). `scan` is read-only: it imports dependency-cruiser, ESLint, rule-file and CODEOWNERS rules and reads spec IDs and e2e tests from existing test titles, then saves advisory proposals, each with its repository revision, path and evidence, to `.guardrails/proposals.json` (a gitignored local cache). `proposals` shows them in plain words grouped by trust, and `proposals --explain <id>` shows what accepting would add. `confirm` is the only write into `guardrails.config.json`: humans only, bound to the digest that was reviewed, and it accepts only what a fresh scan reproduces. Imported boundary rules block new violations at once with existing violations baselined; journeys always land unapproved. A boundary rule is imported only when it translates exactly; the tool's own exclusions (dependency-cruiser exclude, doNotFollow and includeOnly; ESLint ignores and .eslintignore) carry over as exemptions, and anything that cannot be translated stays in its own tool and is listed. Agents can review proposals through the read-only MCP tools `guardrails_scan_proposals`, `guardrails_explain_proposal` and `guardrails_scan_status`, and the agent hook blocks them from running `confirm`. Decisions are logged to `.guardrails/confirmations.jsonl`. `guardrails review` is unchanged: it is still the independent reviewer.
- Python, Rust and Go tests count toward specs when the `ropeline` binary is installed (its npm platform package, `PATH`, or `ROPELINE_BINARY`); nothing to configure. They feed TEST-1, TEST-2, TEST-4, TEST-5W, TEST-7 and TEST-10, are compared with the base branch from git without a checkout, and CHECK-1 drops to a warning for those languages. A spec ID decoded from a function name that matches no spec counts as untagged. A binary that fails is a CHECK-1 finding.
- `coverage.acknowledged` lists languages the code rules cannot read that a code owner accepts. CHECK-1 then warns with a plain "not protected" line instead of blocking, and growing the list counts as weakening.
- `guardrails doctor` prints what is and is not protected, with the one-line fix for anything blocking.
- `mutation.ignoreStatic` (off by default) stops static mutants rerunning the whole suite. A static mutant sits in module-level code, such as a config schema, and Stryker runs every test against each one; a schema-heavy file can outlast any CI job. With the option on, each static mutant runs only against the tests that ran its code, and one that no test ran is skipped. TEST-8 shows how many each file skipped, and turning the option on counts as config weakening (TEST-7).

### Changed
- `hook-guard` no longer loads the checks, ESLint or the TypeScript compiler, because `src/cli.ts` is now a thin entry that loads only the hook for `hook-guard`.
- `init` is one command that ends with a passing check. It detects the stack (Vitest, Jest, Mocha or node:test; npm, pnpm, Cargo and Go workspaces; Python, Go and Rust), writes runner-aware settings and source roots, and wires "every test must assert" for Vitest or Jest with small text edits that skip comments, or prints the one-line fix when a config is too unusual to edit. It then records the baseline (never when an agent runs it), runs the checks and prints a summary. `init --dry-run` writes nothing; `init --no-check` skips the baseline and checks.
- TEST-9 covers Jest (`setupFilesAfterEnv`). Mocha and node:test projects are not checked, and a project with no detectable runner keeps the Vitest check.
- CFG-2 no longer accepts the `@OWNER` placeholder. `init` uses only a real owner (`--owner`, or an existing CODEOWNERS line) and suggests one from the git remote.
- ARCH-3 skips knip when there is no package.json or no entry file to start from, instead of reporting a crash.

### Fixed
- `TEST-11` finds `it.each` results whose filled-in value holds a newline (a file body, say). Before, such a passing test was reported as failing on the branch.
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
