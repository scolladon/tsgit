---
subjects:
  - src/application/commands/rebase.ts
  - src/domain/rebase/**
  - src/application/commands/internal/commit-hooks.ts
phases: [implementation, review]
kind: trap
trigger: a fix turns part of a message or a file into comment lines, or drops them, and a config key decides later how that text is cleaned
evidence:
  - test/integration/rebase-squash-cleanup-interop.test.ts
  - src/application/commands/rebase.ts
source: { run: pick-message-bytes, phase: review, date: 2026-12-29 }
status: active
supersedes: []
last-verified: 2026-12-29
---
# 102 — A fold that rewrites a text is run under every value of the key that cleans it

## Context

git comments out the `squash!` subject of a squash member, so review folded that in. The rows
were green with the key unset. The last squash still stripped comment lines in every mode, so
under `commit.cleanup = whitespace` a group whose lines all read as comments came out empty.
The rebase stopped where git finishes it. An older ruling had recorded the strip as harmless.

## Lesson

A text and the rule that cleans it make one behaviour. Changing the text moves the cases where
the rule is wrong, and a gap that changed nothing before can now block the command.

## How to apply

List the keys and options that clean, cut or skip the text after the step you changed.
Run the new shape against git under each value and with the key unset.
Add one text that the cleaning empties entirely, and compare the refusal as well.
Read again each ruling or recorded divergence that calls the later step harmless.

## Evidence

`test/integration/rebase-squash-cleanup-interop.test.ts`: the rows under "Given only comment lines".
`src/application/commands/rebase.ts`: `commitGroup` takes its cleaning from its caller.
