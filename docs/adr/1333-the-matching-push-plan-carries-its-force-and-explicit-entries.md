---
subjects:
  - src/application/commands/internal/push-refspecs.ts
  - src/application/commands/push.ts
---
# 1333 — The `matching` push plan carries its force and the explicit refspecs written beside it

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/push-matching-refspec.md (DC-2)

## Context

git 2.56.1 lets `:` sit beside explicit refspecs (`push origin : main:refs/heads/y`). Explicit entries are matched first and each claims its resolved destination; the matching expansion skips every branch an explicit entry claimed. Any explicit entry suppresses the "No refs in common" refusal. `+:` forces every matched ref, and the force wins when `:` and `+:` are both written. `PushRefspecPlan` today is a union of `explicit`, `fixed` and a payload-less `matching`.

## Options considered

1. **The `matching` variant carries `force` plus the explicit `refspecs` / `written` beside it; `push.default=matching` is that variant with empty lists** (recommended).
2. `explicit` gains an optional `matching?: Force`, and `push.default=matching` keeps the bare `matching` variant.
3. Collapse the union into one record `{ refspecs, written, matching }`.

## Decision

**Adopted: no trade-off.** Option 1 keeps one matching path for both entry points, and the existing `kind` checks keep their meaning. Option 2 makes two matching paths every consumer must handle. Option 3 rewrites every planner and its tests for no behaviour.

## Consequences

### Positive

- `assertRefsInCommon` (ADR-1311) refuses only a matching plan with no explicit entry, which is exactly where git's remote-ref list can be empty.

### Negative

- `finalizePushRefspecs` must exclude the destinations the explicit entries claim before expanding.
