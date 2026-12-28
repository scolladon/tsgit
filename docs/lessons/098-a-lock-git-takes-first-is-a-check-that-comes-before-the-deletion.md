---
subjects:
  - src/application/primitives/write-*.ts
  - src/application/primitives/atomic-write.ts
  - src/application/commands/sparse-checkout.ts
phases: [design, review]
kind: trap
trigger: a command changes the work tree first and writes a state file of the git directory last, and a design orders its refusals
evidence:
  - src/application/primitives/write-sparse-checkout.ts
  - test/integration/sparse-checkout-argument-checks-interop.test.ts
  - test/unit/application/primitives/write-sparse-checkout.test.ts
source: { run: sparse-checkout-argument-checks, phase: review, date: 2026-12-28 }
status: active
supersedes: []
last-verified: 2026-12-28
---
# 098 — A lock git takes first is a check that comes before the deletion

## Context

The design moved every check on the arguments of a cone `set` before the work tree changes. The
pattern file was still written last, in one call that took its lock, wrote and renamed. With
`info/sparse-checkout.lock` held by another process, or `info` not writable, the command deleted the
ignored files outside the cone and only then refused. git opens that lock before it touches the work
tree. The first fix then followed a linked pattern file by the text of its target, and for `info`
linked to `deep/info` with the file linked to `../HEAD` it wrote over `.git/HEAD`.

## Lesson

The write that ends a command can refuse too: a held lock, a directory that cannot be written, a link.
Each such refusal is a check, and it belongs before the first change that nothing can undo.

## How to apply

List every state file the command writes, and what can refuse each write.
Run git with each `.lock` held and each parent directory read-only, and compare the work tree, ignored files included.
Split the write in two: take the lock before the work tree changes, rename it after.
When the state file can be a link, refuse it at the lock unless its real path is resolved by the file system, never by its text.

## Evidence

`src/application/primitives/write-sparse-checkout.ts`: `withSparsePatternLock` and `refuseLinked`.
`test/integration/sparse-checkout-argument-checks-interop.test.ts`: the rows "a held pattern lock" and
"both locks held", and the rows where `info` stands as a file.
`test/unit/application/primitives/write-sparse-checkout.test.ts`: the linked pattern file.
