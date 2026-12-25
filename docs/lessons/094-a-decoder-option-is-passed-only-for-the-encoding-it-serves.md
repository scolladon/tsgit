---
subjects:
  - src/domain/objects/charset.ts
  - src/domain/pretty/reencode.ts
phases: [implementation, review]
kind: gotcha
trigger: code builds a platform text decoder for a label a repository chooses and passes it an option
evidence:
  - src/domain/objects/charset.ts
  - test/unit/domain/objects/charset.test.ts
source: { run: commit-text-encoding, phase: review, date: 2026-12-24 }
status: active
supersedes: []
last-verified: 2026-12-25
---
# 094 — A decoder option is passed only for the encoding it serves

## Context

The charset reader built every decoder with `fatal` and `ignoreBOM`, so that a byte order mark
stays a character of the text. Under Node 22, a `windows-1252` decoder built with `ignoreBOM`
drops a leading FF byte, so a commit in that charset lost its first character. A round-trip
property found it at the gate of the third review round, on about 8 runs in 100.

## Lesson

An option that means nothing for an encoding is not neutral on every runtime. `ignoreBOM` has a
meaning for UTF-8 and UTF-16 only; a single-byte charset must not receive it.

## How to apply

Build the decoder plain first, read its `encoding`, and add an option only for the encodings the option is defined for.
For each charset family the code accepts, pin a row whose first byte is FF and a row whose first bytes spell a byte order mark.
Run those rows under every Node major of the CI matrix before the decoder is called done.

## Evidence

`src/domain/objects/charset.ts`, `strictDecoder`: `ignoreBOM` is set only when the decoder's `encoding` is `utf-8`.
`test/unit/domain/objects/charset.test.ts`: the `windows-1252` and `cp1252` rows that start with byte FF.
