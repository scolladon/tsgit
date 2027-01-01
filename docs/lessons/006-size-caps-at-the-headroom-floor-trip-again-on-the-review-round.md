---
subjects:
  - .size-limit.json
  - tooling/verify-tarball.sh
  - docs/design/bundle-size-optimization.md
phases: [implementation, review, validation]
kind: gotcha
trigger: check:size is red on a branch whose caps were already raised earlier on the same branch
evidence:
  - .size-limit.json
  - docs/design/bundle-size-optimization.md
  - tooling/verify-tarball.sh
source: { run: gc-size-lying-loose-blob, phase: review, date: 2026-10-21 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 006 — Size caps at the headroom floor trip again on the review round

## Context

The size caps are raised by convention to the measurement rounded up to the next 0.1 kB, which
leaves 3 to 40 bytes of headroom. The feature crossed four caps and the user approved a raise;
the review round then added two small helpers (+155 B gzip on the full library) and crossed
three caps a second time within two hours, costing a second approval. A stale `dist/` can fake
the same red by hundreds of kilobytes, so the first question is always whether the build is
clean. The worktree-ref-store run (2026-11-08) took the other branch of the rule: the user
chose a raise at the implementation gate, the review rounds then added 211, 171 and 100 B
gzip over three caps and a second raise followed, while a stale `dist/` faked a 580 kB
tarball overrun in between until `rm -rf dist .wireit` brought it back to 49 B under the cap.

## Lesson

With the headroom the convention leaves, any code a review round adds will cross a cap again.
The raise belongs after the review round, in one approval that lists every failing row, unless
the feature is already over by far more than a review round can add. A clean build
(`rm -rf dist .wireit`) is the measurement; a `main` baseline built the same way attributes the
delta.

## How to apply

Before any cap question, rebuild from a clean `dist/` and `.wireit`, and measure `main` the same way.
Raise once, after the review round converges, unless the feature is over by hundreds of bytes.
List every failing row in the one question; expect ~50 B gzip per small helper and ~30 B per error-union member.
Record each raise in the design's raise section and the tarball cap's comment, with the attribution.

## Evidence

`.size-limit.json` — the rows raised twice on this branch.
`docs/design/bundle-size-optimization.md` — the two raise blocks of the gc size-lying change.
`tooling/verify-tarball.sh` — the cap block's attribution lines.
`docs/design/bundle-size-optimization.md` — the pathspec-glob-dialect raises: a plan part raised the caps before the review round, and the review fixes crossed three rows again by 26–47 B ("Size-limit raise — the embedded-repository review fixes").
`.size-limit.json` — on the git 2.56 follow-up, `check:size` inside an incremental `npm run validate` reported
`Full library` over by 231 kB and `Chunks: primitives` over by 112 kB: the previous build's chunk files were
still in `dist/` beside the new ones and the chunk globs summed both. `rm -rf dist .wireit` then measured the
true rows (1.4 kB and 670 B over) and the caps were raised once, after the review round, from those numbers.
`.size-limit.json` — on the rev-parse corrupt-input change, `check:size` went red by 48–115 B after an early part and by hundreds of bytes after the last; the raise waited for a clean build and a `main` baseline, landed once with 0.3 kB of headroom on the user's call, held through three review cycles and a refactor, and was tightened to the measurement after the mutation triage, the last step that touches `src/`.
`docs/design/bundle-size-optimization.md` — the grep blob-target raise ("Size-limit raise — grep blob targets"): one raise at the implementation gate on a clean build, three review cycles landed under it, and a red `check:size`/`check:tarball` after the Stryker run measured green once `rm -rf dist .wireit` rebuilt it.
`tooling/verify-tarball.sh` — the checkout remote-branch guess raised the caps once after implementation (1555 → 1557 KiB), and the review folds crossed three rows and the tarball again (1557 → 1559 KiB), then a refactor's one export crossed the full library by 12 B (436.0 → 436.1 kB): each raise on a clean `rm -rf dist .wireit` build.

`.size-limit.json` — the commit text encoding change raised `Chunks: domain` once at the
implementation gate (139 → 139.3 kB, 149 B over on a clean build), and the second review round
crossed it again together with the tarball (139.5 kB, 1638 → 1639 KiB).

`.size-limit.json` and `tooling/verify-tarball.sh` — the submodule move raised three rows on a
clean build after its last part, then again after each of its two review rounds, and the tarball
once (1688 → 1689 KiB). Each gate met the caps, so each raise was needed for a green gate; the
record is one table in the design's size section.
