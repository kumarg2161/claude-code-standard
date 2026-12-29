Get a blocked, failed or left-out feature moving again.

0. `git for-each-ref refs/ccs-incoming` lists work a contained run could not apply because the branch had changed or was
   checked out. Show it, and with the user's yes merge it into `ccs/<name>` from a worktree, then delete the ref.
1. Collect the facts, do not guess them: `leftOut` in `.ccs/batch.json`, and the newest `.ccs/runs/*/ledger.jsonl`
   (`task_end` with status `BLOCKED` or `FAILED`, `fix_note`, `gate`, `feature_end`). Logs are beside the ledger.
2. For each affected feature, explain in plain words what stopped it and what it needs. If nothing needs a decision
   (a run that stopped on time, budget or an outage), say that the next run continues it.
3. Where a decision is needed, ask with AskUserQuestion, then record it:
   - **Blocked task or `NEEDS-HUMAN` note:** add the decision to `spec.md` under `## Clarifications` and update the
     requirement or task it changes. Keep `Status: APPROVED` only if the user confirms the change needs no new planning.
   - **Task the run cannot do:** mark it `autonomy: human (reason: ...)`.
   - **Test settings changed:** show the change with `git diff <base>...ccs/NNN-slug -- <files>`. If the user accepts it,
     give them the run command with `--accept-test-changes NNN`. Never accept it yourself.
   - **Merge conflict or rejected commit:** show the error and the worktree path; fix it with the user.
   - **A contained run was cut off** and `.ccs/contain/<run-id>/` still exists: take its work back with
     `node "<plugin>/bin/ccs-contain.mjs" --recover <run-id>`.
   - **Not worth finishing, or built wrong:** `drop.md`.
4. Run `node "<plugin>/bin/ccs-lint.mjs" specs/NNN-slug`, then commit the spec changes locally, ending with the
   attribution line your session instructions give. Do not push.
