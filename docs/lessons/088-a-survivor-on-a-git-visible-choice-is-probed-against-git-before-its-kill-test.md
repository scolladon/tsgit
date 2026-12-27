---
subjects:
  - src/application/**
  - .claude/workflow/mutation.md
  - src/domain/**
phases: [validation]
kind: gotcha
trigger: a surviving mutant drops a sort, or changes which value a branch hands to a hook, a result field or a file
evidence:
  - test/integration/sparse-checkout-kept-directory-order-interop.test.ts
  - test/integration/hooks-coverage-interop.test.ts
  - src/application/commands/internal/apply-sparse-checkout.ts
  - test/integration/rebase-patch-id-interop.test.ts
  - test/unit/domain/objects/charset.test.ts
  - test/unit/domain/objects/commit-text.test.ts
  - test/integration/ref-transaction-interop.test.ts
source: { run: merge-conflict-over-ignored-directory, phase: validation, date: 2026-12-21 }
status: active
supersedes: []
last-verified: 2026-12-27
---
# 088 — A survivor on a git-visible choice is probed against git before its kill test

## Context

Two of the run's survivors were not test gaps. Dropping `.sort()` from the cone cleanup's kept
directories survived: the code sorted `a` before `a-b`, while git warns about `a-b/` first,
in the byte order of `<dir>/`. The mutant was closer to git than the code. Rewriting
`draftSourceOf` to always pass `merge` survived as well. git passes `commit CHERRY_PICK_HEAD`
for a cherry-pick stop with no `MERGE_MSG`, and the message path alone for a revert. A kill
test written from the code would have pinned both defects.

## Lesson

A survivor shows that a choice is unpinned. It does not show that the code's choice is git's.

## How to apply

When a survivor changes an order, or what a hook, a result field or a state file receives,
probe git (2.56, scrubbed env) on input that tells the two choices apart, before writing the test.
When git disagrees with the code, fold the fix with an interop row that is red first; the kill follows.
When git agrees, write the unit kill test as usual.

## Evidence

`test/integration/sparse-checkout-kept-directory-order-interop.test.ts`: the `a`/`a-b` and
`a`/`a.b` rows, red on the UTF-16 sort in `src/application/commands/internal/apply-sparse-checkout.ts`.
`test/integration/hooks-coverage-interop.test.ts`: the prepare-commit-msg rows for each marker
standing with no `MERGE_MSG`, red on the old `draftSourceOf`.
`test/integration/rebase-patch-id-interop.test.ts`: the two rows of an empty file turned into a symlink.
Four survivors sat on the binary test of a type change; git takes one patch id for the pair of sides,
where the code weighed two blocks and dropped a commit git stops on.

Refreshed 2026-12-25: two survivors in `src/domain/objects`, git probed first and in agreement both
times, so each got a unit row. `test/unit/domain/objects/charset.test.ts`, "a label that names
UTF-8 by another alias and bytes that are not UTF-8": git prints such a commit raw.
`test/unit/domain/objects/commit-text.test.ts`, "another header before the encoding header": git
converts wherever the header stands.

Refreshed 2026-12-27: two survivors in `src/application/primitives/ref-store.ts`, and git disagreed with the
code both times. `test/integration/ref-transaction-interop.test.ts`, "a packed-refs file claiming the
sorted trait over two refs in the wrong order": git names the first line, the code named the smallest.
The other one is the subject of lesson 096.
