# Autonomous runs: guardrails and what enforces them

`ccs-run.mjs` works through approved specs unattended and collects the finished features on a local batch branch. It
pushes nothing; a person raises the PR. This page lists every
guardrail, **what enforces it**, and **where it is tested**. "Enforced by the runner" means a script
does it, so a model cannot talk its way past it. It can still be tampered with by code that runs as the same user; see
Containment. "Enforced by the harness" means Claude Code's
permission system or a hook does it: it stops the direct command, not every way of reaching the same effect. "Instruction only" means the model is asked to behave and
nothing stops it. Those are marked, because they are the weak ones.

## The shape of a run

```
approved spec (committed on base)
  └─ batch branch ccs/batch-<run-id> (worktree .ccs/worktrees/batch), cut from base or continued
  └─ for each APPROVED feature, dependencies first:
       └─ worktree .ccs/worktrees/NNN-slug, branch ccs/NNN-slug, cut from the batch    <- main checkout never touched
       └─ for each runnable task (deps done, autonomy: auto):
            fresh `claude -p` with steps/run-task.md (plan -> red-first tests -> implement
                                                      -> change-reviewer -> change-verifier -> commit)
            runner reads: 04-verification.md VERDICT, git log, exit code. Not the model's summary.
            FAIL -> reset tree, fresh session with the failure evidence, max 3 attempts
       └─ final gate: runner executes the repo's test/typecheck/lint commands itself; red -> fresh fix session
       └─ independent review: fresh session (or Codex) sees spec + plan + contracts + diff only
       └─ CHANGES-REQUIRED with CRITICAL/HIGH -> fresh fix session -> gate -> new review (max 2 rounds)
       └─ APPROVED with MEDIUM -> one fix session -> gate -> review; kept only if all pass, else the approved commit is restored
       └─ clean -> fast-forward the batch.  Not clean -> left out, branch kept, reason recorded
  └─ always: ccs-reports/<run-id>.html written from the ledger

later, with you present: /ccs-core:ccs -> summary -> you confirm -> ccs-pr.mjs pushes the batch and opens one PR
```

## Containment

`bin/ccs-contain.mjs` is the way to run unattended. Permission rules cannot contain a run by themselves: sessions may run
`node` and the test suite, so code written by an agent can do whatever the user running it can do.

| In the container | Not in the container |
|---|---|
| Its own clone, made from a git bundle of the base and `ccs/*` branches | Your repository folder, home folder, SSH keys, cloud and `gh` logins |
| The plugins, read-only | Your Claude login and settings |
| A model credential, and any variable you list in `passEnv` | Every other variable |
| A network that reaches the Anthropic API, the npm registry and your `--egress` hosts | Everything else, including `github.com` |

Coming back, the host takes only `ccs/*` branches, the ledger, logs and batch state. A branch you changed or checked out
meanwhile is not overwritten. **What this does not do:** code inside can read the model credential and the repository,
and can send them to an allowed host; use a credential with a spend limit.

**The container protects your machine, not the verdict.** Agent code runs as the same user as the runner, so hostile or
badly wrong code could change the ledger, the batch branch or the review artifacts. The controls it cannot reach are on the
host and on GitHub: the import keeps a backup of anything it rewinds and refuses commits holding your model credential;
`ccs-pr.mjs` refuses secrets and holds workflow, hook and agent-settings files; and your review and required CI decide what
is merged. Read the whole diff before merging.

The proxy checks the TLS server name against the host list. The network is created without a host-side address (Docker
27.1 or later; an older Docker prints a warning). These were checked on Docker Desktop for macOS, not on Linux. Interactive work is not contained. `ccs-run.mjs` refuses to run outside the container without
`--allow-host`.

## Batch rules

- **Joins the batch:** no failed, blocked or unfinished task, gate green, no change to how code is tested, review APPROVED. Human tasks, and tasks that depend
  on them, do not count against a feature. They are listed in the report and the PR, and the reviewer is told about them.
- **Left out:** everything else, including a feature cut short by time or budget. The next run brings its branch up to date with
  the batch and continues. If nothing changed since its review, it is not reviewed again.
- **Dependencies:** `- **Depends on:** 001` in `spec.md`. The feature runs after 001 and is skipped unless 001 is in the batch or
  already in base. A dependency counts when everything in it that does not need a person is done.
- **Re-runs:** an unmerged batch is continued, after taking in commits others pushed to it and merging base into it. A
  conflict stops the run; merge by hand or pass `--new-batch`. A review made for one batch is not reused in another.
- **Dropping:** `ccs-drop.mjs NNN` (or `--redo`) takes one feature out of the batch by reverting its own commits, and keeps
  a copy under `refs/ccs-backup/`. It refuses when a later feature depends on it, and the PR then says the rest was not
  re-tested. "Merged" is decided by the task checkmarks on base, so squash merges are recognised.
- **Small fixes are never run unattended.** The runner reads `specs/NNN-slug/` only, not `specs/adhoc/`.

## The morning after

1. Read `ccs-reports/latest.html`: what is in the batch, what was left out and why.
2. Fix left-out work on its branch if you like; the next run reviews it again.
3. Type `/ccs-core:ccs`, check the summary, confirm. One PR opens, or the open one is updated.
4. Review and merge it (a merge commit keeps the next pull clean), then pull the base branch.

## Guardrails

| Guardrail | Enforced by | Notes |
|---|---|---|
| Only `APPROVED` specs run, read from the **base branch** | Runner | The final approval in `/ccs-core:ccs` is what sets it; specs must be committed on base. Tested: unapproved spec skipped and reported. |
| One worktree and branch per feature, plus one for the batch; the base branch never moves | Runner (`git worktree add -b ccs/...`) | Tested: `main` SHA unchanged, main checkout files untouched, `git status` clean. |
| A run pushes nothing and never calls `gh` | Runner (it has no push or PR code), plus deny rules for the model | Tested: no `ccs/*` branch on origin and no `gh` call after a run. |
| Only a `ccs/batch-*` branch can be pushed; never the base; never force; never merged | `ccs-pr.mjs`, run only after you confirm | Tested: another branch name is refused; a merged batch is not raised again. The confirmation in `/ccs` is **instruction only**. |
| The model is not meant to push, call `gh` or merge | Harness: `permissions.deny` in `templates/run-settings.json` (`git push*`, `gh *`, `git merge*`, `git branch*` ...) plus the hook | These match the plain commands. A form such as `git -C . push`, or a script run by `node`, gets past them. What prevents a push in a contained run is that there is no GitHub login and no route to GitHub. |
| No installs, no `npx`/`dlx`, no `curl`/`wget`, no cloud/docker/eas | Harness deny list; the Bash guard also asks on `npx` | A new dependency is a human decision. The runner installs from the lockfile itself, once. |
| Hooks stay on | Runner never passes `--bare` (bare skips hooks) | Tested: no call carries `--bare`. Plugin hooks: Bash guard, sensitive-file guard, secret scan on commit and on Stop, verification gate. |
| Bash guard works on macOS | Fixed: it used bash-4 syntax and **failed open on bash 3.2** | `tests/hooks.sh` runs under `/bin/bash` and asserts exit 2 on dangerous commands. |
| Only approved variables reach sessions and gate commands | Runner (`bin/lib/env.mjs`) | `PATH`, `HOME`, locale, proxy, Node and package-manager settings; sessions also get the model provider's. Anything else a test needs goes in `.claude/ccs-run.json` under `passEnv`. The ledger records removed names, never values. Dependency install keeps the full environment except the model credential. Tested. |
| Destructive Prisma and Drizzle commands | Bash guard | `prisma migrate reset`, `prisma db push`, `drizzle-kit push/drop`. A `package.json` script that wraps one is **not** seen. Tested. |
| One run at a time per repository | Runner (`.ccs/run.lock`) | A lock left by a killed run is taken over. Tested. |
| A red gate is repaired or reported | Runner | The failing output goes to a fresh fix session before any review, within `--review-rounds`. Not for a feature that cannot join the batch anyway. Tested. |
| A MEDIUM fix cannot make an approved feature worse | Runner | Anything short of a green gate and a new approval restores the approved commit. The extra session and review cost money. Tested with a fake. |
| Open review findings are shown | Report and `ccs-pr.mjs` | Listed from the latest kept review. The text is the reviewer's. Tested. |
| A changed component needs a test command | Runner | A lint or typecheck alone does not pass, and a root script does not cover a package with its own manifest (list it in `verify.json` if it really does). It checks that a command ran, not that it tests the change. Tested. |
| Changed test scripts, runner config, `verify.json`, deleted tests or added `.only`/`.skip` need a person | Runner | Left out until `--accept-test-changes NNN`. It looks at known file names; edits **inside** a test file, such as removed assertions, are not detected: read them in the PR. Tested. |
| Secrets and self-running files are not pushed unasked | `ccs-pr.mjs`, on your machine, compared with the base on GitHub | Secrets in any commit that would be pushed block it. Workflow, hook, editor and agent-settings files need `--accept-sensitive`; work the run did not accept needs `--accept-partial`. Tested. |
| Unreadable task lines stop the feature | Runner and `ccs-lint` | A checkbox line that is not a task, or a task without `deps:`. Tested. |
| A rejected commit is not ignored | Runner | The feature is left out with git's message. Hooks are never skipped. Tested. |
| Commits and pushes made in a session are scanned first | Bash guard | A command that stages and commits at once is judged on everything it could take; `git push` scans unpushed commits. A file written and committed by one command is only caught at push. Tested. |
| Outages do not count as failures | Runner | Retries after 1, 5 and 15 minutes, within `--until`. Recognised from the CLI's error status and text. Tested with a fake; an invalid token was tried with the real CLI. |
| Unattended permissions are not widened by your personal settings | Runner passes `--setting-sources project,local` | Add `--user-settings` to opt back in. Deny rules beat allow rules from any source regardless. |
| Fresh context per task, per fix, per review | Runner (new `claude -p`, no `--resume`/`--continue`) | Tested. Reviews also pass `--no-session-persistence`. |
| Reviewer never sees implementer notes | Runner: prompt excludes `specs/*/tasks/**`, review session denies `Read(**/specs/**/tasks/**)` | Deny rules on Read are best-effort for Grep/Glob. The prompt also forbids it. |
| Status comes from files, exit codes and git, not the model | Runner | DONE needs: `VERDICT: PASS` + a new commit + clean tree + exit ok. Tested: "no commit" and "FAIL verdict" are FAILED. |
| A suite with zero assertions is not PASS | `change-verifier` agent | **Instruction only** (agent prompt). The runner's gate checks exit codes, not assertion counts. |
| Budget | `--max-budget-usd` per session (harness) + total budget (runner) | Cost figures are client-side estimates. A session can overshoot slightly before it is stopped. One that reports no cost is charged its cap. Tested: budget stop. |
| Time box | Runner `--until`; per-task timeout with SIGINT, then SIGTERM, then SIGKILL of the process group | Tested: `SIGTERM` mid-task. Runs stop **starting** work at the deadline; a running task may finish up to its timeout. |
| Retry caps and stop on repeated failure | Runner: 3 attempts per task, 2 review rounds, stop after 3 failures in a row | A timeout is not retried. |
| A report always exists | Runner `finally` + signal handlers + `exit` handler | Tested: SIGTERM mid-task still produces the report. SIGKILL of the runner itself cannot be caught; the ledger is append-only, so `ccs-status-report` can rebuild the report afterwards. |
| The report is not written by the model | Report is rendered from the ledger by code; all values HTML-escaped; no scripts | Tested incl. script-injection text in task titles and errors. |
| A cut-off contained run keeps its progress | Runner in the container, `ccs-contain.mjs` | Copied out every 30 seconds; `--recover <run-id>` if the host process was killed. Tested with a fake docker. |
| Reports and scratch never land in a PR | `.ccs/` and `ccs-reports/` go in `.git/info/exclude` (shared by worktrees) | Tested: `git status` clean in the main checkout after a run. |
| Tasks that need judgment are never run | `autonomy: human` in `tasks.md`; `ccs-lint` rejects risky wording on an `auto` task unless a reason is written | Lint is keyword-based: it will miss a risky task that does not use the words. Review the `auto` list at final approval. |

## Permission rules match simple commands

Allow rules such as `Bash(npm run *)` match a single command. A compound like `npm run test 2>&1; echo EXIT=$?` is not matched and is **denied**
(seen in the first real run; the model simply retried with the plain command). That is the safe direction, and `--permission-prompts none`
means it fails fast instead of waiting. If your repo needs a compound form, add an explicit rule in `.claude/ccs-run.json`.

## What a run will not do

Deploy, publish, run migrations against anything but a local database, change CI workflows
(`Edit(.github/workflows/**)` is denied), touch `.env` or keys, install packages, push, or open a PR. Mobile simulators and device E2E (Maestro/Detox) are not available
unattended; those checks are `MANUAL` and show up under "Not proven" in the report.

## What it cannot guarantee

- **A PASS means the plan's acceptance criteria had checks that passed.** It does not mean the
  spec was right. Weak acceptance criteria produce a confident, worthless PASS (see `PIPELINE.md`).
- **The independent review is a model.** Fresh context reduces shared blind spots; it does not
  remove them. Human review of the PR is still the last gate.
- **Codex review is untested** on the machine this was built on (Codex was not installed). It is
  attempted only when `codex` is on PATH and always falls back to a fresh Claude session; the
  report names the reviewer that actually produced the verdict.
- **`--setting-sources project,local`** skips your user settings, so the runner passes each plugin with `--plugin-dir`:
  sibling `ccs-*` folders of a checkout, and enabled `ccs-*` plugins from `claude plugin list --json`. The run prints
  what it loaded and records it in the ledger.
- **A run with `--allow-host` is not contained.** Code run by an agent can read and send anything your user can, including
  `~/.aws/credentials` and your GitHub login. Use `ccs-contain.mjs`, or a machine and account that hold nothing you care about.
