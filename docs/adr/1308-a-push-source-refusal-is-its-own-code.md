---
subjects:
  - src/domain/commands/error.ts
  - src/application/commands/push.ts
---
# 1308 — A push source refusal is its own code, mirroring the destination refusal

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/push-up-to-date-hook-ambiguous-src.md (DC-1)

## Context

git 2.56.1 checks every push source before it connects and refuses a source that matches more than one local ref (`error: src refspec dup matches more than one`) or none (`does not match any`), one line per source in refspec order, then `failed to push some refs`, exit 1. tsgit has a destination refusal, `PUSH_REFSPEC_UNMATCHED { url, unmatched: [{ dst, reason }] }`, and no source one: an ambiguous source is pushed, a missing one throws `REF_NOT_FOUND` after connecting.

## Options considered

1. **A new `PUSH_SRC_REFSPEC_UNMATCHED { url, unmatched: [{ src, reason: 'ambiguous' | 'no-match' }] }`, with an exported `PushUnmatchedSource` entry type** (recommended).
2. Widen the `PUSH_REFSPEC_UNMATCHED` entries into a `{ side: 'src' | 'dst' }` union.
3. Reuse `PUSH_REFSPEC_UNMATCHED` with a `src-ambiguous` reason, the source carried in `dst`.

## Decision

**Ratified by the user: option 1.** The new code mirrors its destination sibling field for field; `url` is anonymized the same way. git's lines are rebuilt from `unmatched` in the interop test (ADR-249). A returning `push` now throws, so the commit is breaking (D-3).

## Consequences

### Positive

- Callers that read `PUSH_REFSPEC_UNMATCHED.dst` keep compiling.
- Every bad source is reported, in refspec order, before any connection.

### Negative

- A missing source changes code from `REF_NOT_FOUND` to `PUSH_SRC_REFSPEC_UNMATCHED`: a breaking change for callers matching on the old code.
