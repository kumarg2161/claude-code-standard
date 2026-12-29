Clarify the spec of the feature chosen by the router.

1. Pick the feature: the one the router chose, else the single feature with Status `DRAFT` from
   `"<plugin>/scripts/feature-status.sh"`. If several qualify, ask which.
2. Read `spec.md` and the constitution. Scan for gaps in: functional scope, data model, user interaction,
   non-functional limits, integrations, edge cases, constraints, terminology, completion signals.
   Existing `[NEEDS CLARIFICATION]` markers are mandatory questions.
3. Rank candidate questions by impact x uncertainty. Ask **at most 5 in total, one at a time**, using
   AskUserQuestion with 2-4 options and your recommended option first (label it "(Recommended)" and say why).
   Skip anything you can decide from the repo or the constitution.
4. After EACH answer, immediately edit `spec.md`: apply it to the affected section (requirements, stories,
   entities, edge cases), remove its marker, and append under `## Clarifications` / `### Session YYYY-MM-DD`:
   `- Q: <question> -> A: <answer>`. Replace contradicted text; do not leave both.
5. When done (or nothing worth asking): leave `Status: DRAFT` (the user's spec check sets `CLARIFIED`). Print a table
   of category -> Resolved / Deferred / Clear / Outstanding.
   If nothing was ambiguous say "No critical ambiguities" rather than inventing questions.
