---
subjects:
  - src/application/commands/rebase.ts
---
# 1340 — A resumed not-started reword uses the commit's own message

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (review round)

## Context

`run` takes reword and squash messages as data. When a todo line is faulty, tsgit leaves git's not-started state, whose bytes have no place for a message. A todo repaired by hand or by `git rebase --edit-todo`, then resumed with `continue`, rewords with the commit's own message, as tsgit does for any reword line it reads from disk: the library has no editor.

## Options considered

1. **Document it: a resumed reword or squash uses the message the commit carries** (ratified).
2. Persist the supplied messages in a tsgit-private file under `rebase-merge/`.
3. Refuse a not-started todo holding a reword or squash line.

## Decision

**Ratified by the user.** Option 2 writes a file git never writes. Option 3 makes tsgit unable to resume a git-made state git resumes. tsgit's own route after a refusal is `abort()` then `run()` with fixed instructions.

## Consequences

### Positive

- The not-started state stays git's bytes.

### Negative

- A caller who repairs the todo file and continues loses the messages passed to `run`.
