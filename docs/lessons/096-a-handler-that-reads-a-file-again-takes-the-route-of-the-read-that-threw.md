---
subjects:
  - src/application/**
phases: [implementation, review]
kind: trap
trigger: a catch block reads the file again to tell why the first read threw
evidence:
  - src/application/primitives/ref-store.ts
  - test/unit/application/primitives/ref-store-long-path.test.ts
  - test/integration/raw-ref-name-interop.test.ts
source: { run: raw-ref-name-bytes, phase: validation, date: 2026-12-27 }
status: active
supersedes: []
last-verified: 2027-01-01
---
# 096 — A handler that reads a file again takes the route of the read that threw

## Context

git leaves a symbolic ref whose target is no ref name out of its walks. The files store throws for
such a ref, so a handler read the loose file again and turned the error into "missing" when the text
was symbolic. The first read follows a symbolic link. The handler opened the path without following
one, saw a link, and let the error through. `rev-list --all`, `describe` and `name-rev` then died on a
repository git reads. The rows covered a regular file only; a surviving mutant on the handler's early
return showed it.

## Lesson

An error can come from more than one route to the same bytes. A handler that takes one of them
answers for that one, and is silent about the others.

## How to apply

List the routes that throw the error: a regular file, a link, a packed entry, a slot of a cache.
Read again through the function the failing route used, or carry the text in the error.
Write one row for each route, and one for the error that must still go through on it.

## Evidence

`src/application/primitives/ref-store.ts`, `isSymrefToNoName` and `resolveFollowed`.
`test/unit/application/primitives/ref-store-long-path.test.ts`, "Then a link to a file holding one names
nothing either" and "Then a link to such a file stays broken too".
`test/integration/raw-ref-name-interop.test.ts`, "When it is a link to a file that holds a name git
refuses".
