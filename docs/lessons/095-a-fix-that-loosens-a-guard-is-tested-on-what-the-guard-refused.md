---
subjects:
  - src/domain/**
phases: [implementation, review]
kind: trap
trigger: a fix removes a cap or relaxes a check so that a valid input it wrongly refused gets through
evidence:
  - src/domain/refs/reftable/reftable-writer.ts
  - test/unit/domain/refs/reftable/reftable-writer.test.ts
  - src/domain/reflog/reflog-format.ts
  - test/unit/domain/reflog/reflog-format.test.ts
  - src/application/commands/internal/fsck/roots.ts
  - test/integration/alternates-gc-fsck-interop.test.ts
  - src/application/primitives/internal/tracked-raw-names.ts
  - test/unit/application/commands/raw-name-before-removal.test.ts
source: { run: raw-reflog-subjects, phase: review, date: 2026-12-25 }
status: active
supersedes: []
last-verified: 2026-12-28
---
# 095 — A fix that loosens a guard is tested on what the guard refused

## Context

Two review fixes each let a valid input through and each opened a defect. The variable-length
integer writer shifted, which cut a time past 32 bits. It was changed to divide, and a time of
Infinity then looped until the array reached its limit. The reflog parser took the first TAB of a
line as the end of the committer, which lost a name that holds a TAB. It was changed to look past
the first `>`, and a corrupt line then gave an entry whose fields came from its message. The rows
added with each fix covered the valid input only, and the next review cycle found both.

## Lesson

A cap or a strict rule often stops more than the case that made it look wrong. The fix is a new
behaviour for every input the old form refused, not only for the one that was reported.

## How to apply

Before the change, list what the old form refused or bounded: too large, not finite, negative, corrupt, missing.
Write one row for each beside the row of the valid input, and state which ones must still be refused.
Where a loop loses its bound, name what ends it now.

## Evidence

`src/domain/refs/reftable/reftable-writer.ts`, `encodeLogTime`, and
`test/unit/domain/refs/reftable/reftable-writer.test.ts`, "a log entry whose time is not a whole
number from 0 to 2^53 - 1": the refusal that replaced the bound of the shift.
`src/domain/reflog/reflog-format.ts`, `messageTab`, and
`test/unit/domain/reflog/reflog-format.test.ts`, "a line with no bracket in its identity, and two
pairs in its message": the corrupt line that parsed.

Refreshed 2026-12-27: `src/application/commands/internal/fsck/roots.ts`, `resolveTip` — a review fix let a
symbolic ref with an unreadable target count as no value, for every reader of a listed ref. gc is one
of them, and it would have deleted the commits behind a target the permissions hide.
`test/integration/alternates-gc-fsck-interop.test.ts` holds the row that pins the refusal.

Refreshed 2026-12-27: `src/application/primitives/internal/tracked-raw-names.ts`, `createTrackedRawProbe` —
reads began to let through file names that are not UTF-8, which every walk had skipped. Commands that
remove a directory nobody forced then judged such a file under its decoded name, took it for a tracked
or an ignored one, and deleted it. `test/unit/application/commands/raw-name-before-removal.test.ts` holds
one row per command, "Then it counts as content to keep".
