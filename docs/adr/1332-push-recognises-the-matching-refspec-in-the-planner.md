---
subjects:
  - src/application/commands/internal/push-refspecs.ts
  - src/application/commands/internal/refspec.ts
---
# 1332 — `push` recognises the matching refspec `:` / `+:` in the planner, not in `parseRefspec`

- **Status:** accepted
- **Date:** 2026-12-05
- **Design:** docs/design/push-matching-refspec.md (DC-1)

## Context

git 2.56.1 accepts `:` and `+:` as a push refspec meaning "push matching branches". tsgit's `parseRefspec` refuses both with `REFSPEC_INVALID` "destination must not be empty" before any plan is built. `parseRefspec` is also called by `remoteAdd` (to validate a fetch refspec), by `push-sources.ts` and by `finalizePushRefspecs`; `fetch` uses a separate parser.

## Options considered

1. **Recognise the exact strings `:` and `+:` in `planPushRefspecs`, before `parseRefspec`; leave `parseRefspec` unchanged** (recommended).
2. Make `parseRefspec` return a matching shape.
3. Add a `parsePushRefspec` wrapper used only by the planner.

## Decision

**Adopted: no trade-off.** The matching flag is push-only grammar. Option 2 leaks it into every `ParsedRefspec` consumer and would make `remoteAdd` accept `fetch: ':'`. Option 3 is option 1 behind a wrapper type with one caller.

## Consequences

### Positive

- `remoteAdd`, `push-sources.ts` and fetch keep their current behaviour.

### Negative

- `remoteAdd({ fetch: ':' })` still refuses where git accepts `remote.<n>.fetch = :`; that gap is outside this change.
