Drop a feature, or clear it so it is built again.

1. Find the feature. Say what state it is in (`node "<plugin>/bin/ccs-pr.mjs" --summary`, `"<plugin>/scripts/feature-status.sh"`).
   If its work is already merged into the base branch, this does not apply: revert it with a PR instead.
2. Ask with AskUserQuestion: "Drop it" (never build it), "Build it again" (keep the spec), or "Cancel". For "Build it
   again", first ask what was wrong and record the answer in `spec.md` under `## Clarifications`, then commit.
3. Run `node "<plugin>/bin/ccs-drop.mjs" NNN` (add `--redo` to build it again). Show its output, including where the old
   work is kept. If it stops because of a conflict, explain which later feature depends on it. Do not force it.
4. If a PR was open for the batch, tell the user it needs to be closed or raised again. Never do that unasked.
