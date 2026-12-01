---
subjects:
  - src/application/commands/rebase.ts
---
# 1300 — rebase exposes no empty option

- **Status:** accepted
- **Date:** 2026-11-30
- **Design:** docs/design/interactive-rebase-empty-pick-stop.md (DC-3)

## Context

git offers `--empty=drop|keep|stop`. Its defaults are `drop` for a flat rebase and `stop` for
`-i`. The defect is that tsgit's interactive run does neither.

## Options considered

1. **No option: interactive runs always stop, flat runs always drop** (recommended).
2. An `empty` option on interactive runs only.
3. An `empty` option on both.

## Decision

**Adopted-as-recommended (no trade-off):** no caller asked for the option, and the defect is
the default behaviour. The `drop` and `keep` rows are pinned in the design for a later request
(an ADR-1170 feature gap).

## Consequences

### Positive

- No new surface or bundle size.

### Negative

- A caller needing `--empty=keep` on `-i` still cannot express it.
