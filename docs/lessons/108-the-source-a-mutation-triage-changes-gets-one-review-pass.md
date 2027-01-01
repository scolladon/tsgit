---
subjects:
  - src/application/**
  - src/domain/**
  - .claude/workflow/mutation.md
phases: [validation]
kind: trap
trigger: the triage of surviving mutants changes source after the review has converged
evidence:
  - src/application/primitives/internal/gitlink-head.ts:429
  - test/unit/application/primitives/internal/gitlink-head.test.ts:772
  - test/integration/submodule-gitfile-interop.test.ts:3618
source: { run: mv-submodule-move, phase: validation, date: 2027-01-01 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 108 — The source a mutation triage changes gets one review pass

## Context

The review of the submodule move had converged on its four dimensions. The triage of 74 surviving
mutants then changed source in three commits: it removed code it judged redundant, reshaped a few
functions and fixed one latent defect. No reviewer had read that delta. One read-only pass over it
found a regression. To kill a mutant, a `.git` link whose place cannot be resolved had become a
broken checkout, and `status` and `add` of the whole superproject then threw where git answers.
The same pass found an equivalence mark whose proof was false.

## Lesson

A triage writes new source under a narrower gate than the one the change passed: the unit suites
of the bucket, and no reviewer. The mutation score cannot see a wrong answer that a new test pins.

## How to apply

After the triage, diff the source from the commit the review converged on.
Hand that diff to one reviewer, with each claim of the triagers as a numbered item to check.
Follow an answer that changed kind to every consumer of it, and pin it against git.
Run the bucket again after the fixes.

## Evidence

`src/application/primitives/internal/gitlink-head.ts:429`, `linkedCheckout`: the arm answers no
checkout again.
`test/unit/application/primitives/internal/gitlink-head.test.ts:772`, the row `a .git link` of
"through more links than git follows".
`test/integration/submodule-gitfile-interop.test.ts:3618`, "a .git link the host follows": red
with `NOT_A_REPOSITORY` before the fix.
