# claude-code-standard

A spec-driven, autonomous delivery toolkit for Claude Code, tuned for **TypeScript backend, React web and
React Native mobile** in a monorepo. You write and approve a spec; a time-boxed unattended run implements it
task by task, has a fresh session review it independently, collects the finished features on one local branch, and writes an
HTML status report. You raise one PR for that branch and merge it yourself.

```
/ccs-core:ccs: idea -> spec -> [your answers] -> [spec check] -> plan -> tasks -> analyze -> [APPROVE]
     -> ccs-run: worktree per feature -> fresh session per task (red-first, review, verify, commit)
     -> runner gate -> independent review (fresh Claude or Codex) -> fix loop -> added to the local batch branch
     -> ccs-reports/latest.html
     -> you: /ccs-core:ccs -> one PR for the batch -> review -> merge
```

## Layout

| Plugin | Role |
|---|---|
| `plugins/ccs-core` | Stack-agnostic: the `ccs` entry point, runner (`bin/ccs-run.mjs`, contained by `bin/ccs-contain.mjs`), PR script (`bin/ccs-pr.mjs`), reviewer agents, report, safety hooks |
| `plugins/ccs-backend-ts` | TypeScript API skills (`ts-backend`, `api-design`, `db-design`), Vitest + supertest recipes |
| `plugins/ccs-web-react` | React skills, RTL + MSW recipes, opt-in Playwright |
| `plugins/ccs-mobile-rn` | React Native / Expo skills, jest-expo + RNTL recipes, opt-in Maestro |

Packs hold only stack knowledge and meet core through three project files, so adding Flutter or FastAPI later
touches nothing in core: see [`docs/STACK-PACKS.md`](docs/STACK-PACKS.md).

## Install

Requires: Claude Code >= 2.1.3xx (uses `--permission-prompts`), Node >= 20, git, jq, python3; Docker for unattended runs; `gh`
(authenticated) only to raise the PR.

```bash
# In Claude Code:
/plugin marketplace add /path/to/claude-code-standard
/plugin install ccs-core@claude-code-standard
/plugin install ccs-backend-ts@claude-code-standard    # whichever stacks you use
```

Commands appear namespaced. You mainly need one: `/ccs-core:ccs`.
Try it without installing: `claude --plugin-dir plugins/ccs-core --plugin-dir plugins/ccs-backend-ts`.

> **Migrating from the old installer** (`install.sh`, `install.ps1`, `base/`, `pipeline/`, removed in this version): hooks now register
> through the plugin's `hooks.json`. If you ran the old installer, remove its hook entries from `~/.claude/settings.json`, or every hook fires twice.

## Build a product with it

| Command | When |
|---|---|
| `/ccs-core:ccs <what you want>` | Start a feature or a small fix, or change a project rule |
| `/ccs-core:ccs` | Resume unfinished work, raise the PR for overnight work, or show status |
| `/ccs-core:ccs T003 is done` | Check and tick a task only a person could do, so the tasks after it can run |
| `/ccs-core:ccs why was 002 left out?` | Understand a blocked or left-out feature, record your decision, let the next run retry |
| `/ccs-core:ccs address the PR comments` | Fix review feedback on the batch PR, with a failing test first |
| `/ccs-core:ccs drop 002` (or `rebuild 002`) | Take a feature out of the batch; a copy is kept |
| `/ccs-core:ccs-overnight` | After approving a feature: preflight, dry run and the command that starts a run |
| `/ccs-core:ccs-status-report` | Rebuild the report of a run |

The first use sets up the repo and runs each installed pack's init. For a feature you are stopped three times: questions, a
check of the spec, and final approval. A small fix stops once, at plan approval.

## Overnight runs

The run is a Node script you start in a terminal, not a slash command, because it takes hours and must outlive your Claude
session. `/ccs-core:ccs-overnight` checks readiness and prints the line to run; it can also prepare a macOS launchd schedule.

```bash
caffeinate -i node <plugin>/bin/ccs-contain.mjs --until 07:00 --budget-usd 40
```

**The run happens in a container.** It executes code an agent just wrote, so it gets its own clone of the repo, never your
home folder or logins, and a network that reaches only `api.anthropic.com`, `registry.npmjs.org` and `registry.yarnpkg.com` (add more with
`--egress host,host`). Branches and the report come back to your repo when it ends. Progress is copied out as it goes; if
the run is cut off, the work saved so far is imported, or take it back with `--recover <run-id>`. Start Docker first, and give it a model
credential: `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, set in the environment or in a
private file passed with `--credential-file`. The image holds Node 22, git, python3, npm, pnpm and yarn, and a pinned
Claude Code CLI. `ccs-run.mjs` runs the same work directly on your machine, only if you pass `--allow-host`.

A project sets what it needs in `.claude/ccs-run.json`, committed so the whole team gets the same:

```json
{
  "prepare": "pnpm exec prisma generate",
  "egress": ["binaries.prisma.sh"],
  "passEnv": ["TEST_*"],
  "container": { "node": "24", "dockerfile": ".claude/ccs/Dockerfile" }
}
```

`prepare` runs after the dependency install and before each gate; what it writes must be git-ignored. A project
Dockerfile lives under `.claude/`, so a change to it is held for a person, and starts with `ARG CCS_BASE` and
`FROM ${CCS_BASE}`. The network proxy never runs on it. There is no database in the container.

1. Approved specs are read from the base branch. A batch branch, `ccs/batch-<run-id>`, is cut from it.
2. Features run one at a time, dependencies first. Each gets a `ccs/NNN-slug` branch and worktree cut from the batch, so it
   can use the code of the features before it.
3. A feature joins the batch when every task that does not need a person is done, every changed component has its own test
   command and its tests pass, it did not change how code is tested (including adding `.only` or `.skip`), and the review
   is APPROVED. A package with its own `package.json` is not covered by a root script such as `pnpm -r test`.
   If the approval still has MEDIUM findings, one fix round is tried; it is kept only if the checks pass and a new review
   approves, otherwise the approved version stays. Open findings are listed in the report and the PR.
   Otherwise it stays on its own local branch, the report says why, and features that depend on it are skipped.
4. Nothing is pushed. In the morning `/ccs-core:ccs` shows the batch and, when you confirm, pushes it and opens one PR. It
   compares against the base branch on GitHub, so local commits that travel with the PR are listed and checked too. It
   refuses to push secrets, and asks you separately about workflow, hook and agent-settings files. Commits a colleague
   pushed to the batch are taken in first.
5. Until that PR is in the base branch, later runs keep adding to the same batch.

**Why one PR.** A PR per feature meant a dependent feature had to wait for a merge, and each PR ran your GitHub Actions on
opening and again when updated before merging. The price: the PR is bigger, you merge or reject it as a whole, and the work
exists only on your machine until you raise it.

**Merge it with a merge commit if you can**, then pull the base branch. Approved specs are committed locally, so after a squash
merge a plain pull conflicts on `tasks.md`; use `git pull --no-rebase -X theirs`.

### Runner flags

| Flag | What it does | Default |
|---|---|---|
| `--until 07:00` (or `+8h`, `+90m`) | Stops starting new work at this time | no limit |
| `--budget-usd N` | Cap on the whole run | 20 |
| `--task-budget-usd N` | Cap per task attempt or fix session | 5 |
| `--review-budget-usd N` | Cap per review | 3 |
| `--task-timeout-min N` | Time limit per task attempt or fix session | 45 |
| `--max-attempts N` | Tries per task | 3 |
| `--review-rounds N` | Fix rounds after a review; 0 also turns off the MEDIUM fix round | 2 |
| `--features 001,002` | Runs only these approved features | all approved |
| `--base BRANCH` | Branch to start from and raise the PR against | repo default |
| `--new-batch` | Starts a new batch from base, leaving the old one in place | off |
| `--dry-run` | Shows what would run; spends nothing | off |
| `--accept-test-changes 001` | Accepts that this feature changed test scripts or settings, or deleted tests, after you looked | off |
| `--model M`, `--review-model M` | Models for the work and the review | Claude's default; review uses the model named in `agents/pr-reviewer.md` (Opus) |
| `--reviewer auto\|claude\|codex` | Who reviews | `auto`: Codex if installed |

A rate limit or API outage is waited out (1, 5, then 15 minutes) and does not count against a task. An account usage limit,
empty credit or bad login stops the run at once, also without counting.

Less common: `--repo`, `--outage-waits`, `--no-install`, `--plugin-dir`, `--no-auto-plugin-dirs`, `--user-settings`, `--claude-bin`, `--codex-bin`,
`--run-id`. `--no-pr` is still accepted and does nothing.

`--budget-usd` exists because nobody is watching: a task can be tried three times, then reviewed and fixed. Costs are
client-side estimates, so a run can go slightly over. A session that is cut off reports no cost and is charged its whole
budget; a task that hits its own cap is not retried.

Read [`docs/PIPELINE.md`](docs/PIPELINE.md) before your first spec: **acceptance-criteria quality decides everything
downstream.** Read [`docs/AUTONOMY.md`](docs/AUTONOMY.md) before your first unattended run: it lists each guardrail,
what enforces it, and which ones are only instructions.

## Working as a team

- **One run owner per repository.** The batch and the run ledger live on the machine that ran them. Colleagues can push
  fixes to the batch branch; they are merged in before the next run or push.
- **Use the same version.** Install from the same marketplace source and tag, and check `/plugin` when behaviour differs.
- **If the base branch only takes PRs,** approved specs still have to reach it: commit them on a branch, merge that PR,
  pull, then run. Specs left unpushed travel with the batch PR and are listed in it.
- **Merge approved specs before a run.** Pull the base branch first, and push new specs soon: feature numbers are checked
  against what you have fetched, not against a colleague's unpushed work.
- **Protect the base branch on GitHub:** require a pull request, required CI checks and at least one human approval. The
  toolkit cannot set this up or enforce it, and it is the control that does not depend on any model or script here.
- **A person reads every batch PR**, including changes to tests. The automated review is a model and does not replace it.
- **Keep production credentials out of reach.** The container protects your files and logins from unattended runs;
  interactive `/ccs-core:ccs` work still runs as you. See `docs/AUTONOMY.md`.
- **Keep these with people:** product decisions, auth and payments, shared-database migrations, new dependencies, visual
  design, device testing, CI/CD and operations. The toolkit does not deploy or monitor anything.

## The report

`ccs-reports/<run-id>.html` (and `latest.html`), written even if the run is killed. Generated from an append-only
ledger by code, so no model writes it (in a contained run the ledger comes from inside the container, which agent code
could tamper with): outcome and stop reason, spend vs budget, the batch branch, which features are in or left out and why, review verdicts,
per-task status/attempts/verdict/time/cost/commit, error excerpts, what is unproven or human-only, and next actions.
`/ccs-core:ccs-status-report` regenerates it from any ledger. It is git-excluded so it never lands in a PR.

## Status: what is verified and what is not

**Verified (automated, in `tests/`):** 100 node tests and 93 hook cases (`node --test tests/*.test.mjs`,
`/bin/bash tests/hooks.sh`), with a fake `claude`, `gh` and `docker` around real git.

**Verified with the real model (2026-12-28, one pilot):** a small Express API, four unattended tasks in the container, all
done at the first attempt, review approved, one PR raised from the batch. About $2.18 of estimated cost. The review found a
real bug that it rated MEDIUM; the changes since then (finding visibility, a MEDIUM fix round) have only run with a fake.

**Verified once by hand in real Docker (macOS, Docker 29):** isolation probes run as hostile test code (no direct network,
no host files or extra variables, unlisted and fronted hosts refused), pnpm and Yarn 4 installs through the proxy,
Vitest with supertest in the gate, and stop, Ctrl-C, container kill and `--recover`. The model was a fake.

**Verified once by hand with the real model in 0.1.0, before the single entry point and batch branch (cost about $0.7):** a dependency-free fixture, two tasks, both PASS with red-first
evidence, a fresh-session review that stayed out of the implementer's notes, `main` untouched, plugin hooks firing headless
(audit-log `DENY` entry from the Bash guard). All four plugins pass `claude plugin validate`.

**Verified once by hand in real Docker with a fake model (2026-12-29):** a pnpm monorepo with a package that has no tests
(held back), a project Dockerfile on Node 24, `prepare`, an extra allowed host with another one blocked, and an invalid
token stopping the run.

**Not verified yet:**
- A contained run **on Linux**. The CI workflow runs the tests there, not Docker.
- The `/ccs-core:ccs` router, `pr-feedback.md` and `drop.md` as the model follows them.
- A real-model run against a **TypeScript monorepo** with React or Expo, a database, several features, or a failure path.
- The stack packs are written from convention, not exercised.
- The **Codex reviewer** path, marketplace-installed packs in a real run, and the **launchd** template.

## Known limits

- `autonomy: auto` safety rests on `ccs-lint`'s keyword check plus your review at final approval. It can miss a risky task.
- A task can exceed its budget slightly before the harness stops it; cost figures are client-side estimates.
- The runner stops *starting* work at `--until`; a running task may finish up to `--task-timeout-min`.
- A batch is one PR: you cannot merge one of its features without the others.
- Code in a contained run can still read the model credential and the repo, and reach the allowed hosts. It runs as the
  same user as the runner, so it could also forge the ledger or the batch: **treat a batch as unreviewed until you read it.**
- Packages that need a sibling built first (`dist`) need that build in `prepare` or in their test command.
- There is no database in the container: repository code, migrations and SQL only meet fakes. The PR says so.
- A run uses your local base branch and does not fetch. Pull it after merging, or the next run keeps adding to the old batch.
- Compound shell commands (`a; b`) do not match allow rules and are denied. See `docs/AUTONOMY.md`.

## Versioning and releasing

One lockstep [SemVer](https://semver.org/) version across all four plugins (`plugins/*/.claude-plugin/plugin.json`); history in
[`CHANGELOG.md`](CHANGELOG.md). `tests/version.test.mjs` fails if the versions drift or the changelog lacks the current version.

```bash
# 1. describe changes under "## [Unreleased]" in CHANGELOG.md (the bump refuses an empty section)
node scripts/bump-version.mjs patch        # or minor | major | X.Y.Z   (--dry-run to preview)
git diff                                   # review
git commit -am "chore(release): vX.Y.Z" && git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin main --follow-tags
```
Claude Code only offers an update to installed users when the `version` in `plugin.json` changes, so **always bump before pushing a change you want others to receive.**
Pre-1.0: breaking changes bump the minor version.

## Developing

```bash
node --test tests/*.test.mjs && /bin/bash tests/hooks.sh
for p in plugins/*; do (cd $p && claude plugin validate .); done
```
Shell scripts stay bash-3.2 safe (macOS): no `${var^^}`, `mapfile`, `readlink -f`. The Bash-guard bug that failed open on macOS
came from exactly that. Changes to `ccs-core` affect everyone: open a PR.
