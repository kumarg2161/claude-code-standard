# Changelog

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/). All four plugins share one version (lockstep).

## [Unreleased]

## [0.2.0] - 2026-12-29

### Production-readiness review (breaking)
- The PR script compares with the base branch on GitHub, so unpushed local commits are scanned and listed. It takes in
  commits others pushed to the batch first. The commit guard covers `git add && git commit` and `commit -a`, and scans on push.
- A package with its own manifest needs its own test command; added `.only`/`.skip` needs acceptance; gates run with `CI=1`.
- The review uses the model its agent file names (Opus) unless `--review-model` is given. Bold severities count.
- Login, payment and data-deletion wording is no longer `auto` without a written reason.
- A review that asked for changes is fixed on the next run; failed attempts keep a patch; an expired token stops the run.
- New: PR feedback and drop/redo steps, `bin/ccs-drop.mjs`, and `container`, `egress` and `prepare` settings in
  `.claude/ccs-run.json`. The CLI version in the image is pinned.
- A run where every task failed exits non-zero. A session with no reported cost is charged its cap.
- The Bash guard allows a plain `curl` to one local address, reading `.env.example`, and deleting `node_modules`, `dist` or
  `coverage`. The commit and push scans also cover staged-then-edited content, `git add -f`, refspecs and `git -C`.
- A project Dockerfile must be under `.claude/`, and the network proxy always runs on the toolkit's own image.
- A failing `prepare` is a red gate, not a lost feature. A run that could do nothing exits non-zero.

### After the first pilot
- Open review findings are listed in the report and the PR description.
- An approved feature with MEDIUM findings gets one fix round, kept only if the checks pass and it is approved again.
- The TypeScript backend guidance keeps framework client errors as 4xx.
- The reviewer is told which checks the runner ran and that it has no shell.

### Contained unattended runs (breaking)
- New `bin/ccs-contain.mjs` runs a batch in Docker: own clone, no host files or logins, network limited to listed hosts.
  `ccs-run.mjs` now needs `--allow-host` to run directly. The launchd template must point at `ccs-contain.mjs`.
- Progress is copied out during the run; `--recover <run-id>` imports a cut-off one. The import backs up any branch it
  rewinds and refuses commits holding the model credential.
- `ccs-pr.mjs` refuses to push secrets, and needs `--accept-sensitive` for workflow, hook or agent-settings changes.
- An account usage limit, empty credit or bad login stops a run at once without failing tasks.
- The PR summary names features the run did not accept, and `ccs-pr.mjs` needs `--accept-partial` to push their work.
- Review and verification agents are waited for. Added test-runner settings need acceptance. Yarn, pnpm lint and pytest
  commands are allowed, and `.env.example` can be edited.
- Contained runs work with Yarn, and the network has no host-side address on Docker 27.1 or later.
- Test detection no longer treats packages in the root `node_modules` as components of the project.
- Sessions and test commands get only an approved list of environment variables; add others with `passEnv`.

### Gate and recovery
- A changed component needs a test command. Changed test scripts or settings, or deleted tests, leave a feature out until
  `--accept-test-changes NNN`.
- A checkbox line that cannot be read, or a task without `deps:`, stops its feature and fails lint.
- A rejected commit leaves the feature out. Dependencies are installed for every lockfile. `verify.json` components merge
  with auto-detection.
- No review or fix sessions for a feature that cannot join the batch.
- API outages are retried and do not count against a task. Fix-session notes appear in the report and reach the next reviewer.
- Tell `/ccs-core:ccs` a human task is done, or ask why something was left out.
- The secret scan no longer applies its name-based rules to tests, fixtures and Markdown, and scans large commits quickly.

### Changed (breaking)
- **One entry point, `/ccs-core:ccs`.** It works out the next step, runs it, and stops only for questions, the spec check and
  approvals. Step instructions moved to `skills/ccs/steps/`. The first use sets up the repo.

| Old command (`/ccs-core:`) | Now |
|---|---|
| `ccs-init`, `ccs-specify`, `ccs-clarify`, `ccs-plan`, `ccs-tasks`, `ccs-analyze`, `ccs-approve` | `ccs <feature idea>` |
| `ccs-work`, `ccs-task-plan`, `ccs-testplan`, `ccs-implement`, `ccs-review`, `ccs-verify` | `ccs <bug or small change>` |
| `ccs-work-abandon`, `ccs-constitution` | ask `ccs` |
| `ccs-run-task`, `ccs-run-fix` | internal to the runner |

- **Overnight runs no longer push or open PRs.** Finished features collect on one local `ccs/batch-<run-id>` branch, built on top
  of each other. You raise one PR for it through `/ccs-core:ccs` (`bin/ccs-pr.mjs`). Features that are not clean stay on their
  own local branches; there are no draft PRs or `needs-human` labels any more. `--no-pr` does nothing.
- Constitution Article VII now says a run never pushes. Repos already set up keep their copy until amended.

### Added
- `- **Depends on:**` line in `spec.md`: the runner orders features by it and skips one whose dependency is missing.
- `--new-batch` runner flag.

### Removed
- Commands `ccs-start-task`, `ccs-review-code`, `ccs-review-security`, `ccs-design-api`, `ccs-design-database`,
  `ccs-estimate-effort`, `ccs-project-status`, `ccs-write-adr`; skills `devops`, `product-consult`, `proposal`.
- The `.ccs/handoff` exception in the Stop hook (testplan and implement no longer run on their own).

### Fixed
- **The secret scan blocked ordinary code** such as `passwordHash: user.passwordHash` or a class name containing `sk-`. In
  source files only quoted literals count, and a commit is judged on the lines it adds.
- **A red final gate left a feature stuck.** It now gets a fix session, and an old approval is not reused while the gate is red.
- Unattended sessions and gate commands no longer inherit database or cloud variables (`passEnv` in `.claude/ccs-run.json` opts
  in). The Bash guard denies `prisma migrate reset`, `prisma db push` and `drizzle-kit push/drop`.
- Stack packs installed from a marketplace are loaded in runs.
- A second run in the same repository is refused.
- The runner and report scripts did nothing when started through a symlink or a path with spaces.
- Large diffs are passed to the reviewer on stdin, not as a command argument.
- The launchd template takes your real `PATH`. The task template marks scaffolding as human work.
- Feature numbers also check remote branches.
- **Re-running a feature with no task left** could fail at the final gate because its log folder did not exist.
- A re-run no longer pays for a second review of an unchanged feature.

## [0.1.2] - 2026-12-28

### Fixed
- **Stop hook blocked standalone `ccs-testplan` and `ccs-implement`**: both are meant to stop before verification. They now
  write `.ccs/handoff`, which the hook honours until a newer verdict exists. `ccs-work` is still gated. Hook tests added.

## [0.1.1] - 2026-11-14

### Fixed
- **`tasks.md` template sample parsed as a real task**: `parseTasks()` now ignores HTML comments, so the example `T004` in
  `templates/tasks.md` no longer shows up as a fake task (duplicate-id lint errors, phantom task in `ccs-run`). The sample line
  is also indented so older parsers skip it. Regression tests added.

## [0.1.0] - 2026-11-09

First release of the plugin layout. Replaces the installer-based `base/` + `pipeline/` bundle.

### Added
- **`ccs-core`**: spec-driven commands (`ccs-init`, `constitution`, `specify`, `clarify`, `plan`, `tasks`, `analyze`, `approve`),
  single-task pipeline (`task-plan`, `testplan`, `implement`, `review`, `verify`, `work`), headless `ccs-run-task` / `ccs-run-fix`,
  `ccs-overnight`, `ccs-status-report`, agents (`change-reviewer`, `change-verifier`, `pr-reviewer`, `explore-codebase`, `security-reviewer`),
  safety hooks via `hooks.json`.
- **Autonomous runner** `bin/ccs-run.mjs`: worktree + branch per feature, fresh session per task, capped retries, runner-side gate,
  independent review (fresh Claude session; Codex attempted if installed, untested), fix loop, push of `ccs/*` only, draft/ready PR via `gh`.
- **HTML status report** rendered from an append-only ledger (`bin/ccs-report.mjs`), written even on SIGTERM.
- `ccs-lint` (deterministic `spec.md`/`tasks.md` checks) and a shared `tasks.md` parser.
- **Stack packs**: `ccs-backend-ts`, `ccs-web-react`, `ccs-mobile-rn` (skills, test recipes, constitution articles, init commands).
- Tests: 22 node tests, 21 hook cases (`tests/`); docs `AUTONOMY.md`, `PIPELINE.md`, `STACK-PACKS.md`.

### Fixed (relative to the old bundle)
- **Bash guard and sensitive-file guard failed open on macOS bash 3.2** (`${var^^}` aborted the hook with exit 0, allowing denied commands).
- `scan-secrets.sh` path was hardcoded to `~/.claude`; typecheck fallback used `npx`, which unattended runs deny.
- Skills never triggered (one-line descriptions); descriptions rewritten.

### Removed
- `install.sh`, `install.ps1`, `tools/*.sh`, `base/`, `pipeline/` (superseded by the plugins and `hooks.json`).

### Known gaps
- Not yet run on a real TypeScript/React/Expo monorepo, a real GitHub PR, the Codex reviewer, the marketplace install flow,
  the launchd template, or native Windows. See README "Status".

[Unreleased]: https://github.com/kumarg2161/claude-code-standard/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/kumarg2161/claude-code-standard/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/kumarg2161/claude-code-standard/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/kumarg2161/claude-code-standard/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/kumarg2161/claude-code-standard/releases/tag/v0.1.0
