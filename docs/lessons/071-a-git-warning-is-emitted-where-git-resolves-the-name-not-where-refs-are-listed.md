---
subjects:
  - src/application/commands/internal/push-sources.ts
  - src/application/commands/internal/local-push-refs.ts
phases: [implementation, review]
kind: trap
trigger: a fold copies a git warning (ignoring dangling symref, refname is ambiguous) into a helper that lists or reads refs for every call
evidence:
  - test/unit/application/commands/push.test.ts
  - test/unit/application/commands/internal/local-push-refs.test.ts
source: { run: push-up-to-date-hook-ambiguous-src, phase: review, date: 2026-12-02 }
status: active
supersedes: []
last-verified: 2026-12-05
---
# 071 — A git warning is emitted where git resolves the name, not where refs are listed

## Context

Review proved that push counted a dangling symref as a source candidate. The fold dropped such
symrefs in `readLocalPushRefs` and warned `ignoring dangling symref <ref>` there, because that is
where the symref was detected. git never warns while it lists refs: `expand_ref` warns only when a
refspec's source falls back to a name whose candidate is that symref, once per refspec. tsgit then
warned on every push in a repository holding any dangling ref, such as a stale
`refs/remotes/origin/HEAD`, and warned once where git warns twice (`dang:a dang:b`). The next review
cycle caught it.

## Lesson

A warning belongs to the call that resolves a name. The helper that finds the condition is not
that call. Detecting the condition and reporting it are separate steps, and git places each one
on its own.

## How to apply

Before you place a copied git warning, probe git with a command that meets the condition but does not name it. Git must stay silent there.
Also probe one command that names it twice, to see whether git warns per use or once.
Keep listing helpers side-effect free. Emit the warning at the resolution step, reusing `warnSkipped` from refname-ambiguity.ts.
Pin a silent row (the condition present, another source pushed) next to the warning row.

## Evidence

`test/unit/application/commands/push.test.ts`: describe "Given a dangling symref beside the branch pushed" (both rows).
`test/unit/application/commands/internal/local-push-refs.test.ts`: "Then the dangling symref is no name and listing warns
nothing".
