Verify the active work item.

## 1. Load the pointer only

Read `.ccs/active` for the task directory (`<task-dir>`). Do not run the checks yourself and do not form a view on
whether the change is correct — that is the subagent's job, and it must reach the verdict from
process exit codes rather than from having watched the work happen.

## 2. Dispatch

Launch the `change-verifier` subagent with exactly this prompt:

```
Verify task <task-dir>.

Read <task-dir>/01-plan.md and <task-dir>/02-test-plan.md.
Run every check. Write <task-dir>/04-verification.md.

Your verdict comes from exit codes and test output only. Do not read the diff and do not
reason about whether the code looks correct.
```

Call the Agent tool with `run_in_background: false`: this step needs the result before anything else happens.
Do not continue, commit, edit files or end your turn until `04-verification.md` exists. If the agent was started in the
background anyway, wait for it to finish.

## 3. On the result

Read `04-verification.md` and report the verdict line and the per-AC table in chat.

- `VERDICT: PASS` — every AC covered by a check that passed, no MANUAL gaps left unstated
- `VERDICT: FAIL` — one or more checks failed
- `VERDICT: BLOCKED` — checks could not run (environment, missing fixture, unresolved runner)

A `BLOCKED` is not a `PASS`. A suite that exits 0 having executed zero assertions is `BLOCKED`.

If the verdict is not PASS, fix and re-run this step. Do not edit the artifact to change the verdict,
and do not report the work complete on the strength of a partial run.
