---
subjects:
  - src/application/commands/internal/push-explicit-match.ts
---
# 1310 — A one-level ref is no push source candidate; with no candidate the old fallback stands

- **Status:** accepted
- **Date:** 2026-12-02
- **Design:** docs/design/push-up-to-date-hook-ambiguous-src.md (DC-3)

## Context

git counts source candidates only among local refs with at least two components below `refs/` (`one_local_ref`), so `refs/dup` and `refs/stash` are never candidates (rows B6b, B6g, B8b, B20). With zero candidates it falls back to an object name, which is how a lone `refs/dup` or `refs/stash` still pushes (B6a, B20b). Counting matches without the filter would refuse a branch named `stash`.

## Options considered

1. **Count among the filtered names; with zero, fall back to a unique match over every local name, then to the parsed source** (recommended).
2. Filtered names only, then the parsed source.
3. No filter.

## Decision

**Adopted: no trade-off** — the alternatives each fail a pinned row. Option 1. It keeps B6a and B20b green and fixes B6g and B8b; option 2 refuses B20b, option 3 refuses B6b and B20. The filter applies to the local side only: the destination side keeps one-level refs (B19).

## Consequences

### Positive

- Rows B6g and B8b, wrong on main, now match git.

### Negative

- None beyond the source pass itself.
