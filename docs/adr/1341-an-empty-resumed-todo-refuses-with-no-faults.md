---
subjects:
  - src/application/commands/rebase.ts
---
# 1341 — An empty resumed todo refuses as an invalid todo with no faults

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/rebase-todo-out-of-range-commit.md (review round)

## Context

git's `--continue` and `--skip` on a not-started rebase whose todo holds no line refuse with `error: no commits parsed.`, exit 1, state untouched. tsgit finished the rebase and moved the branch to onto.

## Options considered

1. **`REBASE_TODO_INVALID` with an empty `faults` list** (ratified).
2. A new `REBASE_TODO_EMPTY` code.
3. `INVALID_OPTION` (`interactive`, `no commits parsed`).

## Decision

**Ratified by the user.** The refusal is git's todo-parse refusal with no faulty line; one code covers both. Option 2 adds a union member; option 3 blames an option the caller never passed.

## Consequences

### Positive

- No new error member.

### Negative

- A caller tells the two cases apart by `faults.length`.
