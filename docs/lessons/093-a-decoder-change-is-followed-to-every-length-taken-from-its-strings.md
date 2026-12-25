---
subjects:
  - src/domain/objects/**
  - src/application/primitives/internal/verify-commit-signature.ts
  - src/application/commands/internal/merge-message.ts
phases: [design, implementation, review]
kind: trap
trigger: a change swaps the decoder that turns object bytes into the strings a parser returns
evidence:
  - src/application/commands/internal/merge-message.ts
  - src/application/primitives/internal/verify-commit-signature.ts
  - test/integration/merge-message-interop.test.ts
  - test/integration/archive-export-interop.test.ts
source: { run: commit-text-encoding, phase: implementation, date: 2026-12-24 }
status: active
supersedes: []
last-verified: 2026-12-25
---
# 093 — A decoder change is followed to every length taken from its strings

## Context

The commit and tag parsers stopped writing U+FFFD for a byte that is not UTF-8 and kept the byte
as an escape. Every suite was green. A probe then merged a signed tag whose armor held such a
byte: the verifier received a payload of 125 bytes where git hands it 129, and a signature file
holding `ef bf bd`. The merge measured the payload by encoding the signature text again, and
`export-subst` staged a commit signature the same way.

## Lesson

A string from the parser has the byte length of its source only under the encoder that matches
the parser. Code that encodes that string again, measures it, or writes it for another program
depends on the decoder, even when it never names it.

## How to apply

List every place that encodes, measures or writes a string the parser returned: search for the encoder and for byte lengths.
For each, build the input with a byte that is not UTF-8 and compare the bytes that leave with git's.
Where the bytes go to another program, give both tools a stub that keeps its input and its files.

## Evidence

`src/application/commands/internal/merge-message.ts` and
`src/application/primitives/internal/verify-commit-signature.ts`: the payload length and the
staged signature go through the escape encoder.
`test/integration/merge-message-interop.test.ts`, "a signed tag whose armor is not one plain
block", the row "an armor holding bytes that are not UTF-8".
`test/integration/archive-export-interop.test.ts`, "Then both tools hand it the armor byte for byte".
