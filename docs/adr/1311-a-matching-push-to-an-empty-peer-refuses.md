---
subjects:
  - src/domain/commands/error.ts
  - src/application/commands/push.ts
---
# 1311 — A matching push to a peer with no refs refuses after the hook

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/push-up-to-date-hook-ambiguous-src.md (DC-4)

## Context

A matching push (`push.default=matching`, or `:`) to a peer that advertises no ref runs `pre-push`, then git refuses `No refs in common and none specified; doing nothing.`, `failed to push some refs`, exit 1, before its send gates (rows A15, A15b, A13, A13b). tsgit returns `[]`.

## Options considered

1. **Fold with a new `PUSH_NO_REFS_IN_COMMON { url }`, thrown after the hook and before the send gates** (recommended).
2. A row in `docs/known-divergences.md`, no new code.
3. Fold with `PUSH_DEFAULT_NOTHING`.

## Decision

**Ratified by the user: option 1.** D-3 binds: a refusal mismatch in `negotiateAndSend`, which the change edits. The new code is the change's one extra public item under the net-zero cap. `PUSH_DEFAULT_NOTHING` names `push.default=nothing`, a different condition.

## Consequences

### Positive

- A matching push to an empty peer refuses as git does, after the hook and before the hash-algorithm gate.

### Negative

- One more public error code; a returning `push` now throws (breaking, D-3).
