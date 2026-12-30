# Changelog

## [1.2.4] - 2026-12-29

### Performance
- Overlap independent GHCR and npm registry lookups during `audit()` and skip npm probes when the npm target is disabled (#30)
- Add bounded concurrent execution with per-destination ordering and non-replaying throttle backoff in `apply()` (use `--concurrency 1` for strictly serial staged rollouts) (#30)

## [1.2.3] - 2026-12-29

### Performance
- Replace global serial fetch locks and fixed source delays with a per-source reactive cooldown gate (`pausedUntil`, `resetCooldowns`, `parseRetryAfterMs`) supporting numeric and HTTP-date `Retry-After`, `429`, and GitHub `403` secondary rate limits while preserving immediate `GITHUB_RATE_LIMIT` errors on `x-ratelimit-remaining: 0` (#28)
- Run `readPackageJson` and `hasDockerfile` concurrently per repo in `audit()`, switch `hasDockerfile` to `HEAD`, query npm's compact `/latest` endpoint, and propagate `defaultBranch` on `scaffold-workflow` actions to eliminate redundant repo lookups (#28)

### Accessibility & Site
- Upgrade `site/` to `@mcptoolshop/site-theme` `^2.4.1`, add scoped dark/light a11y contrast tokens and `Search.astro` label sync, and add `test/site-a11y.test.ts` regression coverage (#27)

### Security & Tooling
- Update transitive `vite` devDependency lockfile to resolve `GHSA-p4f5-76q4-ffq7` and ratchet coverage floors (`lines 99`, `branches 95.05`, `functions 99.31`, `statements 98.62`) (#28)

## [1.2.2] - 2026-12-08

### Security
- Add OpenSSF Scorecard workflow, supply-chain action pinning, Dependabot configuration, and OpenSSF Best Practices hardening (#23, #24, #25)
- Upgrade `site/` dependencies (`astro` ^7.4.14, `@astrojs/starlight` ^0.43.2) to resolve audit vulnerabilities (#20)

### Tests & Tooling
- Add property-based fuzzing suite (`fast-check`) and strict ESLint / TypeScript checks (#21, #24)
- Pin `@dogfood-lab/atlas` to `1.28.0` and wire `typecheck` into `verify` (#21, #22)

## [1.2.1] - 2026-12-01

- fix(config,plan,apply): validate pruneRepo/issueRepo as GitHub repository names (#15) (#18)

## 1.2.0 (2026-11-07)

### Added
- `atlas/`: a generated map of the repository (its parts, the doors work enters through, what changes together), regenerated with `npx @dogfood-lab/atlas map` from `atlas/boundaries.yaml` and never edited by hand. CI's `test` job runs `atlas check`, pinned at `@dogfood-lab/atlas@1.24.0`, so the committed map cannot drift from the boundaries, and `atlas/**` joins both of its paths filters.

### Changed
- CI now runs on every pull request, so docs-only changes report their required check. Pushes stay limited to the paths that matter. Atlas is pinned at 1.24.0.

### Removed
- `--no-skip`, which `help` listed as "Hide skip actions from plan output" but nothing read. The plan table and markdown already leave skip actions out and show only their count, so the flag could only ever have changed `--json`.
- `--profile` and `--repo`, which were parsed and never used, and were not in `help`. Like any unknown flag they are now ignored, so a value placed before the command is read as the command and rejected.

### Fixed
- `prune` actions opened their issue on a repo named after the orphaned package, a repo that by construction does not exist (or is archived), so `apply` could only fail on them; the only test for it faked a 201. Prune issues now go to a tracking repo, set by the new config field `pruneRepo` (`.github` by default). The plan names that repo on every prune action (`issueRepo`, and in the details), and the issue title and body name the package.
- `--include-archived` was listed in `help` but never reached the audit, so archived repos were always dropped. With the flag, archived repos stay in the audit and their GHCR containers are matched to them instead of being listed as orphans. `audit` takes it, and so do `plan` and `apply` when they run their own audit. `plan` turns every action on an archived repo into a skip with the new `SkipReason` `archived`, because GitHub makes archived repos read-only and `apply` could only fail there.
- `apply --confirm` exited 0 however many of its actions failed, so a script could not tell a failed run from a clean one. It now exits 3 when some actions failed and some went through (`APPLY_PARTIAL`), because a re-run would file those issues again, and 2 when none went through (`APPLY_FAILED`). The per-action results still print, or go to `--out`, before the error. `help` lists the exit codes, which now match what `SHIP_GATE.md` already promised.

### Security
- devalue updated to 5.9.3 or later in the docs site, clearing GHSA-j22f-vq7h-c4qm and GHSA-mcm9-63f2-9j32. The published package is unchanged.
- vitest and @vitest/coverage-v8 3.2.7 → 5.0.1, clearing GHSA-82fw-gwwq-j7x9 (moderate, in @vitest/mocker, reached through both) that had turned CI's `npm audit --audit-level=moderate` step red. vite 8.3.0 now comes in as vitest's required peer. Dev dependencies only; the published package is unchanged.
- vitest and @vitest/coverage-v8 5.0.1 → 5.1.0 and tsup 8.5.1 → 9.0.0 (which brings esbuild 0.28.2), clearing GHSA-qxg6-89mg-rqv8 and GHSA-xp26-3454-mjgp (@vitest/mocker), GHSA-g7r4-m6w7-qqqr (esbuild), GHSA-68fv-2mgg-jv7q (source-map-js), GHSA-9jrq-w75r-8gcw, GHSA-rq7h-c2jc-7f22 and GHSA-vfpm-58rq-9qcg (vite), and the three launch-editor advisories, which drops out of the tree. Dev dependencies only; the published files are the same 19.

### Tests
- Coverage floor moved to the new reading: vitest 4 and later also count the branches inside functions no test calls, so the unchanged code and its 206 tests read lines 74.81, branches 71.02, functions 85.49, statements 76.07 (vitest 3: 79.57, 90, 82.81, 79.57). The floor sits on those numbers with no slack, and `autoUpdate` keeps ratcheting from there.
- Tests for the `diff` formatters (table, JSON, markdown), which had none, and for every CLI command driven through `main()`: help, version, audit, plan, apply and diff, with their `--from`, `--out`, `--format`, `--target` and `--limit` paths and the exit codes for input, auth, API, apply and unexpected errors. `main()` now takes its argv so the tests can run it in-process. 256 tests, up from 206, and the floor ratchets to lines 97.79, branches 88.69, functions 99.24, statements 97.13.

## 1.1.1 (2026-03-25)

### Added
- 3 version alignment tests (semver, >= 1.0.0, CLI --version match)

### Fixed
- SHA-pinned CI actions for supply-chain safety

## 1.1.0 (2026-03-19)

### Added

- `diff` command — compare two audit snapshots to surface new drift, resolved drift, worsened drift, new/removed repos, and orphan changes
- `diff` formatters: table (ANSI), JSON, Markdown
- `diff()` function exported from library API with full TypeScript types (`DiffResult`, `DiffEntry`, `DriftChange`)
- `--before <file>` CLI flag for diff's baseline snapshot
- `ahead` drift status — detects when published version is ahead of repo version (rollback or hotfix scenarios)
- `ahead` handling in plan (skip with medium risk) and formatters (↓ symbol in table, ⬇️ in markdown)

### Fixed

- Semver comparison bug where `cmp === -1` (published ahead of repo) was silently treated as `current` instead of `ahead`
- GHCR provider now uses shared `fetchGitHubPaginated` with auth, retry, and throttle (was manual pagination bypassing all infrastructure)
- npm registry queries now use abbreviated metadata endpoint (`application/vnd.npm.install.v1+json`) reducing bandwidth
- Removed dead code: `listContainerPackages`, `hasPublishWorkflow`, unused `workflowProfiles` config field
- CLI version now reads dynamically from package.json instead of hardcoded string
- Error codes `INPUT_INVALID_FILE` and `INPUT_FILE_NOT_FOUND` added to `SyncErrorCode` union

### Tests

- 66 tests across 9 test files (up from ~30)
- New test suites: diff (11 tests), apply (8), config (4), errors (7), format (10), auth (2)

## 1.0.3 (2026-03-02)

### Added

- VS Code extension detection in plan — repos with `vscode-extension` topic, `-vscode` suffix, or `vscode-` prefix are auto-skipped from npm publish with `skipReason: 'suspected-vscode-extension'` and `suggestedTarget: 'vscode-marketplace'`
- `SkipReason` type exported from library API

## 1.0.2 (2026-03-02)

### Added

- `--concurrency <n>` flag for parallel GitHub API requests (1-20, default: 5)
- `--from <file>` flag to load audit results from file (avoids re-running audit)
- `--out <file>` / `-o` flag to write output to file instead of stdout
- `--limit <n>` flag for wave batching (apply at most N actions per run)
- `--type` alias for `--target`
- `--json` shorthand for `--format json`
- `AuditOptions` and `ApplyOptions` exported from library API

## 1.0.1 (2026-03-02)

### Added

- Shipcheck gates (A-D hard, E soft — all passing)
- Threat model in README
- CHANGELOG.md included in npm tarball
- Landing page (site-theme)
- Translations (8 languages)
- Brand logo

## 1.0.0 (2026-03-02)

### Added

- `audit` command — scans GitHub org repos, checks npmjs + GHCR presence, builds drift matrix
- `plan` command — generates action plan from audit (publish, update, scaffold-workflow, prune)
- `apply` command — executes plan via GitHub issues + PRs (requires `--confirm`)
- Output formats: table (ANSI), JSON, Markdown
- Config file support (`registry-sync.config.json`)
- GitHub token auto-detection (`GITHUB_TOKEN` env var or `gh auth token`)
- Workflow templates for Node lib, Node CLI, and container publish
- Zero production dependencies
