---
description: Preflight and print the exact command (and optional launchd schedule) to start a time-boxed autonomous run. Does not start it.
argument-hint: [until HH:MM] [budget USD]
---

Prepare an autonomous run: $ARGUMENTS

This command never starts the run itself (it can take hours and must outlive this session). It checks, asks, and prints.

1. **Preflight** (run each, report PASS/FAIL, stop on any FAIL with the fix):
   - `claude --version`; `node --version` (>= 20); `git rev-parse --show-toplevel`; `jq --version`; `python3 --version`;
     `docker info` (the run happens in a container; start Docker if this fails)
   - A model credential for the container: `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) is set,
     or the user has a `--credential-file`. Never print its value or write it yourself.
   - `gh auth status` and `git remote get-url origin`: only needed later, to raise the PR. Report them, do not stop on them.
   - Run `git fetch -q` (say so if it fails). If `git rev-list --count HEAD..@{upstream}` is then above 0, warn that the local base is behind: the run would miss what was merged.
   - Current branch is the integration branch and `git status --porcelain` is empty: the runner branches from the
     **committed** base, so approved specs must be committed there.
   - `"${CLAUDE_PLUGIN_ROOT}/scripts/feature-status.sh"`: list features. Only `APPROVED` ones will run; say which are not and why.
   - `.claude/verify.json` or `detect-verify.sh` yields a `test` row for every component the approved tasks use.
2. **Dry run.** Run `node "${CLAUDE_PLUGIN_ROOT}/bin/ccs-run.mjs" --dry-run` and show what would run, what is human-only, and what
   is blocked by dependencies. It spends nothing and writes `ccs-reports/latest.html`.
3. **Ask** (AskUserQuestion) for the end time (`07:00`, `+8h`), and the total budget in USD (suggest `(tasks x 2) + 5`). Defaults come from `$ARGUMENTS`.
4. **Print** one copy-paste command, e.g.
   `caffeinate -i node "<abs path>/bin/ccs-contain.mjs" --until 07:00 --budget-usd 40`
   (`caffeinate -i` keeps a Mac awake on macOS). Explain the guarantees in 5 lines: it runs in a container with its own clone and limited network
   (add hosts with `--egress`), hooks stay on, nothing is pushed,
   finished features collect on one local `ccs/batch-*` branch, per-task fresh sessions, review by a fresh session or Codex, and an HTML report is written even if
   the run is killed.
5. **Schedule (optional).** If asked, fill `${CLAUDE_PLUGIN_ROOT}/templates/ccs-overnight.plist` (replace `__NODE__`, `__RUNNER__`, `__REPO__`,
   `__HOUR__`, `__MINUTE__`, `__ARGS__`, `__PATH__`) into `~/Library/LaunchAgents/com.ccs.overnight.plist` (`__RUNNER__` is `bin/ccs-contain.mjs`; `__ARGS__` must include
   `--credential-file <path>`, a file only the user can read, which the user creates) and print the
   `launchctl bootstrap gui/$(id -u) <plist>` command for the user to run. Do not load it yourself. Warn that the runner path contains the plugin
   version, so the schedule must be regenerated after a plugin update.
   launchd does not read your shell profile, so `__PATH__` must be built now: the directories of
   `command -v node claude git jq python3 docker` (skip what is missing), without duplicates, then
   `/usr/bin:/bin`. A Node version manager puts `node` in a versioned folder: regenerate after upgrading Node. A scheduled
   run also has none of your shell's exported variables.
6. **Morning:** the report is `ccs-reports/latest.html`; logs are in `.ccs/runs/<run-id>/logs/`. Raise the one PR with `/ccs-core:ccs`.
