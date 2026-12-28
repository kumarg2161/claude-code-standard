A person says they finished a human task: record it, so the tasks that depend on it can run.

1. Find the feature and task. If a task id exists in more than one feature, ask which. Read its block in `specs/NNN-slug/tasks.md`.
2. Stop and say why if: the task is already `[x]`; it is not `autonomy: human`; or a task in its `deps:` is not `[x]`.
3. Check that the current branch is the one specs are approved on, and show `git status`.
4. Run each AC's `check:` command and show the real result. For a check that cannot be run here (a device, a visual judgement),
   ask the user with AskUserQuestion whether they verified it. Never mark a failed check as passed.
5. Only if every AC passed or was confirmed: change that one line from `- [ ]` to `- [x]`. Ask whether to commit the
   user's uncommitted work for this task with it. Commit as `chore(tasks): mark Txxx done (by a person)`, ending with the
   attribution line your session instructions give. Do not push.
6. Say which tasks can now run, and to start a run with `/ccs-core:ccs-overnight`.
