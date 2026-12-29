---
name: ccs
description: The single entry point for the ccs workflow. Takes a feature idea or a small fix from request to verified change, resumes unfinished work, and amends project rules.
argument-hint: "[what you want | small: ... | feature: ... | empty to resume]"
disable-model-invocation: true
---

# ccs

Request: $ARGUMENTS

You are the router. Work out where things stand, run the next step, and keep going until you reach a **stop** or the end.
The user should never have to type a step name.

Steps are files in `<plugin>/skills/ccs/steps/`, where `<plugin>` is `${CLAUDE_PLUGIN_ROOT}`. Read a step file when
you reach it, not before, and follow it. Wherever a step file says `<plugin>`, use that path.

## 1. First use

If `.specify/memory/constitution.md` is missing, do `init.md` first, then carry on with the request.

## 2. What is being asked

| Request | Do |
|---|---|
| Empty | Resume (section 3) |
| Raise or update the PR for overnight work | Section 5 |
| Address review comments on that PR, or ask for a change to it | `pr-feedback.md` |
| Drop a feature, or have it built again | `drop.md` |
| Add, change or relax a project rule | `constitution.md` |
| Drop or park the current work | `abandon.md` |
| Says a human task is finished ("T001 is done") | `done.md` |
| Asks about a blocked, failed or left-out feature | `recover.md` |
| Continue or approve something already started | Resume (section 3), on that item |
| New work, or a task id from a `tasks.md` | Choose a route below |

**Small fix or feature?** A small fix touches a few files, adds no new contract and needs no new user story. A task id from
`tasks.md` also goes this way, unless the request says it is already done. Anything else is a feature. Say which you chose and why in one line. A request starting
`small:` or `feature:` decides it. If a small fix turns out to be bigger while planning, say so and switch to a feature.

- Small fix: `small-fix.md`
- Feature: section 4, starting at `specify.md`

## 3. Resume

First run `node "<plugin>/bin/ccs-pr.mjs" --summary`. If a batch is waiting, show it and offer section 5. If it lists
features under "Left out by the run", or `.ccs/batch.json` has a non-empty `leftOut`, offer `recover.md` for them.

Then run `"<plugin>/scripts/feature-status.sh"` and check `.ccs/active`. Unfinished work is:
- a feature whose Status is `DRAFT`, `CLARIFIED` or `PLANNED`
- a small fix or task named in `.ccs/active`, unless its `04-verification.md` says `VERDICT: PASS`

If there are several, ask which one. For a feature, continue at its row in section 4. For `.ccs/active`, read the files in
that directory and continue `small-fix.md` at the first step not yet done: a plan `AWAITING-APPROVAL` is shown again for
approval.

If nothing is unfinished, show the feature list with status. For each `APPROVED` feature, say whether it is in the
waiting batch, still has `autonomy: auto` tasks open (run `/ccs-core:ccs-overnight`) or has only human tasks left (list them).
Then stop.

## 4. Feature route

| State | Next step |
|---|---|
| No spec yet | `specify.md` |
| `DRAFT` | `clarify.md`, then the **spec check** |
| `CLARIFIED` | `plan.md` |
| `PLANNED`, no `tasks.md` | `tasks.md` |
| `PLANNED`, `analysis.md` missing, older than its inputs, or `NOT-READY` | `analyze.md` |
| `PLANNED`, `analysis.md` ends `VERDICT: READY` | `approve.md` (**final approval**) |
| `APPROVED` | Done here. Say to run `/ccs-core:ccs-overnight` |

If analysis says `NOT-READY`, fix the findings with the step that owns them and analyze again, at most twice. If it still is
not ready, or a fix needs a product decision, show the findings and ask.

## 5. Raise the PR

Overnight runs collect finished features on a local batch branch and push nothing. Show
`node "<plugin>/bin/ccs-pr.mjs" --summary`, including what was left out, and ask with AskUserQuestion: "Raise the PR" or
"Not yet". Only on "Raise the PR" run `node "<plugin>/bin/ccs-pr.mjs"` and give the user the link. Never merge it.
If it refuses because files can run by themselves (workflows, hooks, agent settings), show their diff and ask the user
about those files specifically. Add `--accept-sensitive` only on their yes. If it refuses because the batch holds work
the run did not accept, explain which and why (`recover.md`); add `--accept-partial` only on their yes. If it reports a secret, do not work around it.

## Stops

Stop only for these. Between them, continue without asking whether to proceed.

1. **Questions** that `clarify.md`, `plan.md` or `task-plan.md` ask.
2. **Spec check** (features). Show the user stories, requirements, constraints, assumptions and `Depends on`, and give the path to
   `spec.md`. Ask with AskUserQuestion: "Spec is right" or "Needs changes". Only on "Spec is right" set `Status: CLARIFIED`.
3. **Final approval** (features), in `approve.md`. It covers the spec, plan and tasks.
4. **Plan approval** (small fixes), in `small-fix.md`.
5. Anything a step says needs a human.

If the user asks for changes at a stop, edit the document, set the spec `Status` back to match what has to be redone
(`DRAFT` for the spec, `CLARIFIED` for the plan, `PLANNED` for tasks), and continue from there.

At each stop, say in a line that `/ccs-core:ccs` resumes this if they leave.
