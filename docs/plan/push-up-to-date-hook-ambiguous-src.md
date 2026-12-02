# Plan — push-up-to-date-hook-ambiguous-src

> Source: design doc docs/design/push-up-to-date-hook-ambiguous-src.md · Rulings: ADR-1308 (DC-1 A:
> new `PUSH_SRC_REFSPEC_UNMATCHED { url, unmatched: [{ src, reason }] }`), ADR-1309 (DC-2 A: collect
> `no-match` beside `ambiguous`, before connecting), ADR-1310 (DC-3 A: one-level refs are no
> candidate; with zero candidates the old fallback stands), ADR-1311 (DC-4 A: new
> `PUSH_NO_REFS_IN_COMMON { url }` after the hook, before the gates), ADR-1312 (DC-5 A: `fixed`
> plans carry `written`; the 32.16 default-push ledger row is removed). Out of scope, no part
> touches them: the `:` matching refspec (still `REFSPEC_INVALID`), expression sources (`dup~0`,
> `dup^{commit}`), the "not a full refname" destination refusal, B6e/B6f, the `:.have` ledger row,
> a `.have`-only advertisement.
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

## Sizing rules

- Every part costs a full agent lifecycle (spin-up, zero-context rebuild, gate) — it
  must earn it. No standalone test-only parts for FEATURE code: coverage/interop/property
  tests fold into the implementation part whose code they exercise. EXCEPTION:
  test-infra-only and docs-only parts (tooling config, test helpers, fixtures,
  harness/ADV/property suites, docs/prose) with no `src/` delta ARE standalone — they
  have no implementation part to fold into.
- A part that would be a pure test pass over already-landed code merges into its
  neighbour.
- A part should land in ~100 tool calls. More than ~5 RED→GREEN cycles, or more than 6
  files in its `### Context` block, is two parts. What counts is a path in backticks:
  backtick the files the part CREATES or EDITS, and write read-only reference paths in
  plain text.

## Shared facts (every part reads this first)

Conventions. Tests: `describe('Given …')` > `describe('When …')` > `it('Then …')` (or the
2-level `describe('Given …, When …')` shortcut when one expectation lives under the When),
`// Arrange` / `// Act` / `// Assert`. The system under test is the FUNCTION, bound to `sut`
(`const sut = push;` then `await sut(…)`): never bind `sut` to a result (the test-pyramid check
`sutBindsResult` fails). A `describe.each` / `it.each` table is a named `const` declared above
the call (`const SOURCE_ROWS: ReadonlyArray<…> = [...]; describe.each(SOURCE_ROWS)(…)`): the
test-pyramid check flags an inline `describe.each<{…}>([…])('Given …')`. Error data is asserted
via try/catch (or `.catch((err: unknown) => err)`) on `.data` with `toEqual` on the whole object,
never `toThrow(Class)` alone. No call-count spies (lesson 011): assert on `hooks.calls` contents,
`requests`, peer refs and tracking refs. No ADR / backlog / design-row ids (B12c, A15, DC-4, 32.16
…) in source or test text — describe the situation in words. No suppression comments of any
kind (`@ts-ignore`, `biome-ignore`, `v8 ignore`, new `Stryker disable`, new `secretlint-disable`).
100% coverage; every conjunct of a new guard gets its own row. Functions under 20 lines, early
returns, no boolean parameters, named constants for git's message stems.

TDD discipline. Write each RED, run it, see it fail for the stated reason, then write the code.
A test that already passes at its step is a GUARD (say why), never RED. Never write an interop
row's code before the row has been seen red.

Tooling. Implementer agents have no MCP tools: read with `sed -n` line ranges, edit with Edit.
The rtk hook rewrites `grep` / `cat` / `npx vitest --version`; use `rtk proxy grep …` for raw
grep and keep the gate commands as written. A command whose output may pass ~100 lines writes
to a scratch file; read back only the lines that matter. Line numbers below are approximate
(verified on d3c68760 + the design/ADR commits); re-locate by symbol name.

Probe protocol (any git or tsgit probe). Run in a `mktemp -d` throwaway, never the worktree:
`GIT_*` scrubbed, `HOME` = a fresh temp dir, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, `tag.gpgsign=false`. tsgit probe: a `run.mjs` importing
`<worktree>/src/index.node.ts`, run as
`node --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs run.mjs`
(the transpile hook; never the Node type stripper). macOS has no `timeout`.

### Code map today

| File | Symbol | Today |
|---|---|---|
| src/application/commands/push.ts | `pushViaSession` (~259) | head → config → `resolvePushRemote` → `resolveRemoteUrl` → `planPushRefspecs` → `remote` → `openGitSession` → `negotiateAndSend(ctx, opts, remote, url, plan, session)` |
| same | `negotiateAndSend` (~283) | `discoverReceivePackRefs` → `targetRefspecs` → `resolveAllRefspecs` → `movers` filter → `movers.length === 0 ? [] : refreshingOnUnpackFailure(() => pushMovers(…), refresh)` → `refresh()` |
| same | `targetRefspecs(ctx, plan, adv, url)` (~308) | `written = plan.kind === 'explicit' ? plan.written : []`; `finalizePushRefspecs`; `matchExplicitTargets(ctx, { refspecs, written }, adv, url)` |
| same | `pushMovers` (~344) | the only caller of `runPrePushHook`, then `sendUpdates` |
| same | `explicitOutcome(parsed, written, local, names)` (~373), `matchExplicitTargets` (~397), `NO_LOCAL_REFS` (~420), `logUnmatched` (~422) | `matchExplicitTargets` reads `readLocalPushRefs(ctx)` when `written` is non-empty; destination errors logged via `ctx.logger?.error?.(message, { dst, reason })` then `throw pushRefspecUnmatched(anonymizeRemoteUrl(url), unmatched)` |
| same | `runPrePushHook(ctx, noVerify, remoteName, url, movers)` (~450) | builds `''` stdin for an empty list; unchanged |
| same | `locateRefspec` (~541) | `resolveRef(ctx, parsed.src)`: the `REF_NOT_FOUND` a missing source throws today, after discovery |
| same | `sendUpdates(ctx, session, adv, movers, remote, opts, url)` (~717) | first lines: `assertPeerAlgorithm(…, 'push')`, `resolveSignedPushMode`, `parsePushCertNonce`, `resolveSigningIntent`, then `settleBeforeSending(ctx, adv, movers, opts, remote.name)`; `accepted.length === 0` → `applyReportStatus(ctx, settled, [], …)` without a POST |
| same | `settleBeforeSending` (~772) | first line throws `atomicPushUnsupported(remoteName)` when `opts.atomic === true` and no `ATOMIC` capability |
| same | `HAVE_LINE = '.have'` (~875) | module constant |
| src/application/commands/internal/push-explicit-match.ts | `LocalPushRefs`, `ExplicitMatch`, `REFS_PREFIX`, `writtenSides`, `uniqueMatch`, `guessRef`, `defaultDestination`, `matchExplicitPush(raw, parsed, local, remoteNames)` | `matched = uniqueMatch(written.src, local.names)`; `src = matched ?? parsed.src` — two matches fall back to `parsed.src` (the ambiguity bug) |
| src/application/commands/internal/push-delete-target.ts | `refspecMatches(dst, names)` | git's `count_refspec_match` (strong beats weak); read-only |
| src/application/commands/internal/local-push-refs.ts | `readLocalPushRefs(ctx)` | `names` = every ref under refs/, `symrefs` incl. `HEAD`; read-only |
| src/application/commands/internal/push-refspecs.ts | `PushRefspecPlan`, `planCurrent` (~89), `planUpstream` (~138), `planSimple` (~161, two `fixed` returns), `finalizePushRefspecs` | `fixed` has no `written` |
| src/application/primitives/resolve-ref.ts | `resolveRefOrMissing(ctx, name)` | `undefined` on a missing chain; throws `INVALID_REF` etc. otherwise |
| src/domain/commands/error.ts | union member `PUSH_REFSPEC_UNMATCHED` (~567), `PushUnmatchedRefspec` (~1751), `pushRefspecUnmatched` (~1758) | factories are NOT barrel-exported; the entry type is |

### Public surface (decided here)

- `PUSH_SRC_REFSPEC_UNMATCHED` and `PUSH_NO_REFS_IN_COMMON` (members of the public error-data
  union) and the entry type `PushUnmatchedSource` are **PUBLIC**. Gates, all pre-paid in Part 1:
  the union in src/domain/commands/error.ts; the message switch in src/domain/error.ts
  (compiler-enforced); the exhaustiveness switch in test/unit/domain/exhaustiveness.ts; the
  `export type` block of src/domain/commands/index.ts (beside `PushUnmatchedRefspec`);
  `reports/api.json` regenerated with `npm run docs:json` (a prepush gate, not a validate gate).
  The factories `pushSourceUnmatched` / `pushNoRefsInCommon` stay unexported from the barrel,
  like `pushRefspecUnmatched`. Doc rows (docs/use/errors.md, docs/use/commands/push.md) land in
  Part 5.
- `matchPushSource`, `SourceMatch`, `MatchedSource` (push-explicit-match.ts), the `written` field
  of the `fixed` plan, and every new helper in push.ts are **INTERNAL**: no barrel, no doc, no
  api.json delta. knip treats test files as entries (vitest plugin), so a test-only consumer
  keeps an export alive between parts.

### Requirement map

R1 → Part 3 · R2 → Part 3 · R3 → Part 3 (code from Part 1) · R4 → Part 2 (explicit plans) and
Part 4 (fixed plans), code from Part 1 · R5 → Part 2 (GUARD rows: destination matching
unchanged) and Part 4 (C1/C2) · R6 → Part 2 (GUARD rows) · R7 → Part 2 (matching plan skips the
pass: GUARD).

Part order and why it stays green: Part 1 adds the codes with no caller (tests only). Part 2
introduces the source pass and the `CheckedPlan` value `negotiateAndSend` receives; Part 3
rewrites `negotiateAndSend`'s body on top of it; Part 4 widens the pass to `fixed` plans (it
needs Part 2's pass and must not run before it, or a fixed plan's `written` would reach the old
matcher). Parts 2–4 all edit push.ts and push.test.ts (plan-lint overlap warnings are expected):
push.ts is the one module the flow lives in.

Phase-boundary reminders (not parts): the backlog tick for 32.16 is the documentation phase's.
After review/refactoring, if push.ts moved again, re-measure the caps Part 6 raised.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | What a zero-candidate source carries as `ref` (the value `defaultDestination` / `guessRef` read) | A: the unique match over EVERY local name (one-level refs included), i.e. exactly today's `matched` · B: `undefined`, as the design sketch says | A | A keeps every zero-candidate row byte-identical to today: with a lone "refs/dup", `push dup` still defaults its destination to "refs/dup" (B6e, out of scope). B silently turns B6e into a push of "refs/heads/dup" — a behaviour change in an out-of-scope row, unpinned |
| DC-P2 | Message and log lines of `PUSH_NO_REFS_IN_COMMON` | A: message `failed to push some refs to '<url>'` (git's closing `error:` line, as the destination sibling), no logger line · B: message `No refs in common and none specified; doing nothing.` · C: A plus a `ctx.logger.error` of git's two explanatory lines | A | ADR-249: git's fixed explanatory lines are rebuilt from the code in the interop test; the sibling codes already use the failed-to-push line as message. C adds a display string the code already names |
| DC-P3 | How the interop suites capture `pre-push` | A: each clone gets its own `.git/hooks/pre-push` shell script that writes its args then its stdin to a log beside the clone; suites skip on win32 (precedent: test/integration/checkout-unborn-switch-interop.test.ts) · B: move the suites to test/integration/posix-only/ · C: a `node` hook script | A | A is the existing hook-interop pattern; B removes them from the default integration project, which the part gate runs; C adds a node startup per push and a second spawn path |

## Part 1 — the source-refusal and no-refs-in-common error codes

### Context

Commit type `feat(push):` — two new public refusal codes, no caller yet (Parts 2 and 3 throw
them). Both codes and `PushUnmatchedSource` are PUBLIC (Shared facts → Public surface).

Files created / edited:
- `src/domain/commands/error.ts`:
  - union: after the `PUSH_REFSPEC_UNMATCHED` member (~567–571) add
    `{ readonly code: 'PUSH_SRC_REFSPEC_UNMATCHED'; readonly url: string; readonly unmatched: ReadonlyArray<PushUnmatchedSource> }`
    and `{ readonly code: 'PUSH_NO_REFS_IN_COMMON'; readonly url: string }`.
  - after `PushUnmatchedRefspec` / `pushRefspecUnmatched` (~1745–1761):
    `export interface PushUnmatchedSource { readonly src: string; readonly reason: 'ambiguous' | 'no-match' }`
    with a JSDoc naming git's two lines (`src refspec <src> matches more than one`,
    `src refspec <src> does not match any`); factory
    `pushSourceUnmatched(url, unmatched): TsgitError` with a `// Refusal:` comment in the
    sibling's style (every source checked before connecting; nothing is sent, no hook);
    factory `pushNoRefsInCommon(url): TsgitError` (a matching push to a peer that advertises no
    ref, after the hook and before the send gates).
- `src/domain/error.ts` — message switch (~844): both new cases return
  `failed to push some refs to '${data.url}'` (DC-P2 A). Put them beside
  `PUSH_REFSPEC_UNMATCHED`; if the two arms read identically, group the `case` labels on one
  `return`.
- `src/domain/commands/index.ts` — add `PushUnmatchedSource` to the `export type { … } from './error.js'`
  block, alphabetical (after `PushUnmatchedRefspec`).
- `test/unit/domain/exhaustiveness.ts` — two `case` labels beside `'PUSH_REFSPEC_UNMATCHED'` (~291).
- `test/unit/domain/commands/error.test.ts` — two data rows modelled on
  'Given the pushRefspecUnmatched error helper' (~2757).
- `test/unit/domain/error.test.ts` — two message rows modelled on
  `describe('pushRefspecUnmatched error')` (~2035).

Generated, not hand-edited: reports/api.json via `npm run docs:json` (commit the whole diff; the
typedoc id churn is normal).

Read-only: docs/adr/1308-a-push-source-refusal-is-its-own-code.md, docs/adr/1311-a-matching-push-to-an-empty-peer-refuses.md.

### TDD steps

1. RED (commands/error.test.ts) 'Given the pushSourceUnmatched error helper, When called with a
   url and two entries, Then data carries code, url and each entry in order' (entries
   `{ src: 'nope', reason: 'no-match' }`, `{ src: 'dup', reason: 'ambiguous' }`) — fails: the
   import is undefined (not a function); `check:types` also reports the missing export.
2. RED (same) 'Given the pushNoRefsInCommon error helper, When called with a url, Then data is
   `{ code, url }`' — fails the same way.
3. RED (domain/error.test.ts) one message row per helper: `.message` is
   `PUSH_SRC_REFSPEC_UNMATCHED: failed to push some refs to 'https://example.com/r.git'` and
   `PUSH_NO_REFS_IN_COMMON: failed to push some refs to 'https://example.com/r.git'` — fails:
   helpers missing.
4. GREEN — union members, interface, factories, message cases, exhaustiveness cases, barrel
   type export.
5. REFACTOR — none expected. Then `npm run docs:json` and commit reports/api.json with the part.

### Gate

```
npx vitest run test/unit/domain/commands/error.test.ts test/unit/domain/error.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/commands/error.ts src/domain/error.ts src/domain/commands/index.ts test/unit/domain/exhaustiveness.ts test/unit/domain/commands/error.test.ts test/unit/domain/error.test.ts && npm run check:spelling
```

### Commit

`feat(push): add the PUSH_SRC_REFSPEC_UNMATCHED and PUSH_NO_REFS_IN_COMMON refusal codes`

## Part 2 — check every push source before connecting

### Context

Commit type `fix(push)!:` (an ambiguous source that returned now throws; a missing source moves
from `REF_NOT_FOUND` after connecting to `PUSH_SRC_REFSPEC_UNMATCHED` before it). Scope: explicit
plans only (`fixed` plans join in Part 4; `matching` plans never run the pass).

Files created / edited:
- `src/application/commands/internal/push-explicit-match.ts`:
  - `isPushCandidate(name)` (module-private): `name.indexOf('/', REFS_PREFIX.length) !== -1`
    (git's `one_local_ref`: a ref one level below refs/ is no candidate). JSDoc says why.
  - `export interface MatchedSource { readonly src: string; readonly ref: string | undefined }`.
  - `export type SourceMatch = { kind: 'matched'; src; ref: string } | { kind: 'ambiguous'; src } | { kind: 'fallback'; src; candidate: string; ref: string | undefined }`
    (all fields `readonly`). For `ambiguous` and `fallback`, `src` is the source AS WRITTEN
    (`writtenSides(raw).src`, force mark dropped) — the text git's line names.
  - `export const matchPushSource = (raw, parsed, local): SourceMatch`:
    candidates = `refspecMatches(written.src, local.names.filter(isPushCandidate))`;
    `> 1` → `ambiguous`; `=== 1` → `matched` with `src = ref = candidates[0]`; `0` →
    `fallback` with `ref = uniqueMatch(written.src, local.names)` (DC-P1 A) and
    `candidate = ref ?? parsed.src`. (Under DC-P1 B the fallback's `ref` is `undefined`
    instead, and the Step 1 fallback rows expect `ref: undefined`.)
  - `matchExplicitPush(raw, parsed, local, remoteNames)` becomes
    `matchExplicitPush(raw, parsed, source: MatchedSource, local, remoteNames)`: drop its
    `matched` / `src` lines; use `source.ref` where it read `matched` and `source.src` where it
    read `src`. Nothing else in the body changes.
- `src/application/commands/push.ts`:
  - new `interface CheckedSource { readonly written: string; readonly source: MatchedSource }`
    and `interface CheckedPlan { readonly plan: PushRefspecPlan; readonly local: LocalPushRefs; readonly sources: ReadonlyArray<CheckedSource | undefined> }`
    (`sources` is index-aligned with the plan's refspecs; `undefined` for a delete or an
    unwritten refspec). Carrying `written` inside the entry means `matchExplicitTargets` reads
    one index-aligned list, so no unreachable "written but no source" branch exists. This
    bundles the design's `plan` + `sources` so `negotiateAndSend` keeps 6 parameters.
  - new `writtenRefspecs(plan): ReadonlyArray<string>` — `plan.kind === 'explicit' ? plan.written : []`
    (the line now inside `targetRefspecs`; Part 4 widens it).
  - new `matchPushSources(ctx, plan, url): Promise<CheckedPlan>`: when `writtenRefspecs(plan)`
    is empty return `{ plan, local: NO_LOCAL_REFS, sources: [] }` without reading refs (R7);
    else `readLocalPushRefs(ctx)` once, then for each refspec in order: a delete → `undefined`;
    else `matchPushSource(written[at], parsed, local)`; a `fallback` is resolved with
    `resolveRefOrMissing(ctx, candidate as RefName)` (an invalid name still throws
    `INVALID_REF`, now before connecting) and becomes `{ reason: 'no-match' }` when it returns
    `undefined`, else `{ written, source: { src: candidate, ref } }` (a `matched` verdict becomes
    `{ written, source: { src, ref } }`). Collect every `PushUnmatchedSource` in refspec
    order; if any: log each with `logUnmatchedSource` and
    `throw pushSourceUnmatched(anonymizeRemoteUrl(url), unmatched)`. Split into helpers under
    20 lines each (one per-refspec checker returning `MatchedSource | PushUnmatchedSource | undefined`
    or a small tagged union; a collector).
  - new `logUnmatchedSource(ctx, { src, reason })` mirroring `logUnmatched`:
    `src refspec ${src} matches more than one` / `src refspec ${src} does not match any`,
    `ctx.logger?.error?.(message, { src, reason })`. The two stems are named constants or
    template helpers, not inline literals duplicated.
  - `pushViaSession`: call `matchPushSources(ctx, plan, url)` after `planPushRefspecs` and
    `remote`, BEFORE `openGitSession`; pass the `CheckedPlan` to `negotiateAndSend` in place of
    `plan`.
  - `negotiateAndSend(ctx, opts, remote, url, checked, session)` and
    `targetRefspecs(ctx, checked, adv, url)`: `matchingLocalHeads` / `finalizePushRefspecs` read
    `checked.plan`; `matchExplicitTargets(ctx, refspecs, checked, adv, url)` (or with
    `refspecs` folded into one argument value) no longer calls `readLocalPushRefs` and drops the
    `ExplicitTargets` interface: per index, a delete → `deleteOutcome`; `checked.sources[at]`
    `undefined` → `{ parsed }`; else `explicitOutcome(parsed, entry, checked.local, names)`
    passing `entry.written` and `entry.source` to `matchExplicitPush`.
  - imports: `pushSourceUnmatched`, `type PushUnmatchedSource` from the domain error module;
    `matchPushSource`, `type MatchedSource` from push-explicit-match.js.
- `test/unit/application/commands/internal/push-explicit-match.test.ts` — new
  `describe('matchPushSource')` block; adapt the three existing `matchExplicitPush` blocks to
  the new `source` argument (build it with `matchPushSource` from the same `LOCAL` fixture and
  narrow to `matched`/`fallback`, or pass `{ src, ref }` literals that equal today's values).
- `test/unit/application/commands/internal/push-explicit-match.properties.test.ts` — NEW,
  fast-check, lens 2 of .claude/workflow/property-testing.md (compositional matcher), style of
  test/unit/application/commands/internal/remote-url.properties.test.ts; `numRuns: 100`.
- `test/unit/application/commands/push.test.ts` — new top-level
  `describe('push — source matching')` placed after `describe('push — delete refspec')`
  (~2121–2516). Reuse `createMemoryContext`, `seedCommit`, `seedRepo` (writes any ref path as
  a loose file, so one-level refs and tags seed directly), `writeOriginConfig`, `fakeServer`,
  `CLEAN_REPORT`, `MemoryHookRunner`. Logger: `{ error: (text: string) => errors.push(text) }`.
  Anonymized URL: write the config with `url = https://user@example.com/r.git` (userinfo
  without a password: no secretlint directive needed) and expect `https://example.com/r.git`.
- `test/integration/push-ambiguous-source-interop.test.ts` — NEW. Pattern of
  test/integration/push-tracking-refs-interop.test.ts (`setUp` building a `base` repo, two
  clones `ours` / `theirs`, bare `peer.git` (served by `backendTransport(peerRoot)`,
  `http.receivepack true`) and `twin.git` (theirs' origin, a path)). `@proves` header with
  `surface: push`, `bucket: cross-tool-interop`, `unique:` one line. `base` gets two commits
  (`a`, `b`) so HEAD~1 exists; peers get `main`. Per-row seed commands (`git update-ref`,
  `git tag`, `git branch`) run identically in both clones. Compare: tsgit's logger lines plus
  `failed to push some refs to '<twin>'` against git's `error: ` lines (strip the prefix, as
  test/integration/push-delete-interop.test.ts does), and `for-each-ref` of both peers. Helpers
  from interop-helpers.ts: `GIT_AVAILABLE`, `git`, `runGit`, `tryRunGitWithExit`. The one
  hook row writes a `pre-push` script that creates a marker file and exits 0; skip the suite on
  win32 (DC-P3 A).

Read-only: docs/adr/1309-push-checks-every-source-before-connecting.md, docs/adr/1310-one-level-refs-are-no-push-source-candidate.md; design matrix B.

### TDD steps

1. RED (push-explicit-match.test.ts) table `SOURCE_ROWS` for `matchPushSource`, each row
   `{ label, names, raw, expected }` (symrefs: an empty Map unless the row says otherwise):
   - branch + tag "dup", `dup:x` → `{ kind: 'ambiguous', src: 'dup' }`; same with `+dup:x` →
     `src: 'dup'`; same with `dup` alone → ambiguous;
   - branch "dup" + "refs/remotes/dup" → matched the branch; tag + remote-tracking → matched
     the tag (strong beats weak);
   - branch "dup" + one-level "refs/dup" → matched the branch; branch "stash" + "refs/stash" →
     matched the branch;
   - one-level "refs/dup2" + tag "dup2" → matched the tag; one-level "refs/dup" +
     "refs/remotes/dup" → matched "refs/remotes/dup";
   - one-level "refs/dup" only → `{ kind: 'fallback', src: 'dup', candidate: 'refs/dup', ref: 'refs/dup' }`;
     "refs/stash" only, `stash:refs/heads/t` → fallback to "refs/stash";
   - "refs/heads/HEAD" only, `HEAD:refs/heads/y` → matched "refs/heads/HEAD"; plus
     "refs/tags/HEAD" → ambiguous `src: 'HEAD'`;
   - nothing named "nope", `nope:x` → fallback `candidate: 'refs/heads/nope'`, `ref: undefined`;
     `HEAD` with no such ref → fallback `candidate: 'HEAD'`;
   - the offset row: names "refs/a" and "refs/a/b", raw `a` → "refs/a" is no candidate,
     "refs/a/b" does not match `a`, so fallback with `ref: 'refs/a'` (kills an
     `isPushCandidate` offset mutant: with offset 0 or 4 "refs/a" would count).
   Fails: `matchPushSource` is not exported (TypeError: not a function).
2. RED (push.test.ts, new `describe('push — source matching')`) and RED (interop, new file) —
   the one-level filter rows, written now so they are seen red before Step 3 fixes them:
   - unit: one-level "refs/dup2" at tip + tag "dup2" at parent, `refspecs: ['dup2:refs/heads/q']`
     against a peer holding only main → `pushedRefs[0].newId` is the parent — fails: today
     `REF_NOT_FOUND` ("refs/dup2" and the tag are both strong, so `uniqueMatch` falls back to
     "refs/heads/dup2");
   - unit: one-level "refs/dup" at tip + "refs/remotes/dup" at parent, `['dup:refs/heads/x']` →
     `newId` is the parent — fails: today it pushes the tip (strong beats weak);
   - interop: the same two shapes (git side: `git update-ref refs/dup2 HEAD`, `git tag dup2 HEAD~1`;
     `git update-ref refs/dup HEAD`, `git update-ref refs/remotes/dup HEAD~1`), both tools push
     and the peers' `for-each-ref` are equal — fail for the same reasons.
3. GREEN — `isPushCandidate`, `MatchedSource`, `SourceMatch`, `matchPushSource`; change
   `matchExplicitPush` to take `source`; adapt its three existing test blocks; in push.ts,
   `explicitOutcome` calls `matchPushSource` itself for now and maps `matched` →
   `{ src, ref }`, `fallback` → `{ src: candidate, ref }`, `ambiguous` →
   `{ src: parsed.src, ref: undefined }` (today's behaviour for two matches; Step 7 replaces
   this inline build). Steps 1 and 2 turn green; every existing push.test.ts and
   `matchExplicitPush` row stays green.
4. GUARD (properties file) — written after Step 3, so it passes: (a) adding a one-level
   "refs/<n>" (n from the written source) to names never changes a verdict whose kind is
   `matched` or `ambiguous`; (b) for any names containing "refs/heads/<n>", adding
   "refs/tags/<n>" gives `ambiguous`; (c) the verdict is invariant under a shuffle of `names`
   (`fc.shuffledSubarray` with full length, or sort/reverse). Arbitraries: short lowercase
   ref-component strings (`fc.stringMatching(/^[a-z]{1,6}$/)`), prefixes drawn from
   refs/heads/, refs/tags/, refs/remotes/, refs/. Do not re-implement the matcher in the
   property.
5. RED (push.test.ts, same describe), one `it` each, all with a
   `MemoryHookRunner` and a logger, asserting `.data`, `errors`, `hooks.calls` and `requests`:
   - branch + tag "dup", `refspecs: ['dup:x']` → `{ code: 'PUSH_SRC_REFSPEC_UNMATCHED', url: 'https://example.com/r.git', unmatched: [{ src: 'dup', reason: 'ambiguous' }] }`,
     `errors` = `['src refspec dup matches more than one']`, `hooks.calls` empty, `requests`
     empty (not even the discovery GET) — fails: today it pushes "refs/heads/x" from the branch;
   - config `url = https://user@example.com/r.git`, same push → `url` anonymized — fails the
     same way;
   - `['nope:x', 'dup:y']` → entries `[nope no-match, dup ambiguous]` and both log lines in that
     order; `['dup:y', 'nope:x']` → the reverse — fails: today `REF_NOT_FOUND` after discovery;
   - `['nope:x']` alone → `[{ src: 'nope', reason: 'no-match' }]`, `requests` empty — fails:
     today `REF_NOT_FOUND`;
   - peer advertising "refs/heads/dup" and "refs/tags/dup", local branch + tag "d2",
     `['main:dup', 'd2:x']` → only the source entry (code SRC, no dst entry) — fails: today
     `PUSH_REFSPEC_UNMATCHED` for "dup";
   - `[':nope', 'd2:x']` (peer lacks "nope") → only the source entry — fails: today the delete's
     `PUSH_REFSPEC_UNMATCHED`;
   - the logger context: `ctx.logger.error` receives
     `('src refspec dup matches more than one', { src: 'dup', reason: 'ambiguous' })` — assert
     the recorded arguments (a `vi.fn()` with `toHaveBeenCalledWith` is an argument assertion,
     not a count), as 'Given a destination the remote advertises ambiguously' (~2280) does —
     fails: nothing is logged today.
   Every row fails at this step: Step 3's inline build still pushes an ambiguous source as
   "refs/heads/<src>" and leaves a missing one to `locateRefspec`.
6. RED (interop, same file) rows, as a named const table where the shape repeats:
   - branch + tag "dup", `dup:x` and `dup` → tsgit `PUSH_SRC_REFSPEC_UNMATCHED`, git exit 1,
     error lines equal, peers equal and unchanged — fails: tsgit pushes;
   - `dup:x main:y` with a hook in both clones → both refuse, no marker file in either clone,
     peers unchanged — fails: tsgit pushes both;
   - `nope:x dup:y` → both lines in refspec order — fails: tsgit `REF_NOT_FOUND`;
   - peers seeded with "refs/heads/dup" + "refs/tags/dup", local "d2" branch + tag,
     `main:dup d2:x` → only the source line — fails: tsgit reports the destination;
   - "refs/heads/HEAD" (HEAD~1) + "refs/tags/HEAD", `HEAD:refs/heads/v` → ambiguous `HEAD` —
     fails: tsgit pushes.
7. GREEN — `CheckedPlan`, `writtenRefspecs`, `matchPushSources` + helpers, `logUnmatchedSource`,
   the `pushViaSession` call before `openGitSession`, `targetRefspecs` / `matchExplicitTargets`
   / `explicitOutcome` reading the checked sources (Step 3's inline build removed). Steps 5
   and 6 turn green.
8. GUARD (interop) — rows that pass today and must stay: `refs/heads/dup:x` (full name pushes
   the branch), branch "dup" + one-level "refs/dup" with `dup:refs/heads/y` (the branch), branch
   "stash" (HEAD~1) + "refs/stash" with `stash:refs/heads/s` (the branch; create "refs/stash"
   with `git update-ref`), "refs/stash" only with `stash:refs/heads/t` (the stash commit).
9. GUARD (push.test.ts) — `push.default=matching` with two branches (the existing
   'push — matching mode' row) still pushes without reading sources; the existing delete rows
   (`describe.each` ~2211) still report `PUSH_REFSPEC_UNMATCHED` when no source fails. Run the
   whole push.test.ts file.
10. REFACTOR — functions under 20 lines; no duplicated message stems; no trace of Step 3's
    inline build.

### Gate

```
npx vitest run test/unit/application/commands/internal/push-explicit-match.test.ts test/unit/application/commands/internal/push-explicit-match.properties.test.ts test/unit/application/commands/push.test.ts test/integration/push-ambiguous-source-interop.test.ts test/integration/push-delete-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/push-explicit-match.ts src/application/commands/push.ts test/unit/application/commands/internal/push-explicit-match.test.ts test/unit/application/commands/internal/push-explicit-match.properties.test.ts test/unit/application/commands/push.test.ts test/integration/push-ambiguous-source-interop.test.ts && npm run check:spelling
```

### Commit

`fix(push)!: check every push source before connecting and refuse an ambiguous one, as git does`

## Part 3 — run pre-push and the send gates on every push, and refuse a matching push to an empty peer

### Context

Commit type `fix(push)!:` (a push that returned `[]` now throws `HOOK_FAILED`,
`SIGNED_PUSH_UNSUPPORTED`, `ATOMIC_PUSH_UNSUPPORTED`, the object-format refusal, or
`PUSH_NO_REFS_IN_COMMON`). git's order on every push past ref matching:
match refs → pre-push (unless `noVerify`) → no-refs-in-common → hash-algorithm gate → `--signed`
gate → `--atomic` gate → send if anything moves → refresh tracking refs. A refusal at any step
leaves the tracking refs alone.

Files created / edited:
- `src/application/commands/push.ts`:
  - `negotiateAndSend(ctx, opts, remote, url, checked, session)` (Part 2 shape): after
    `resolveAllRefspecs` and the `movers` filter, call
    `runPrePushHook(ctx, opts.noVerify ?? false, remote.name, url, movers)` unconditionally;
    then `assertRefsInCommon(checked.plan, adv, url)`; then
    `const intent = await assertSendable(ctx, adv, opts, remote.name)`; then send; then
    `refresh()` exactly as today. `refresh` is only ever called after the gates, so a hook or
    gate refusal leaves the tracking refs alone.
  - send: `refreshingOnUnpackFailure(() => sendUpdates(…, intent), refresh)`. Drop the
    `movers.length === 0 ? [] :` ternary: with no movers `sendUpdates` reaches
    `accepted.length === 0` and returns `applyReportStatus(ctx, [], [], …)` without a POST,
    and `applyReportStatus` (~961) loops over `settled`, so an empty list returns `[]`
    (verified while planning). Kept, the ternary would be an equivalent-mutant site.
  - new `assertRefsInCommon(plan, adv, url): void` — throws
    `pushNoRefsInCommon(anonymizeRemoteUrl(url))` when `plan.kind === 'matching'` and every
    `adv.refs` entry is a `HAVE_LINE` (none other). An empty peer's advertisement
    (`capabilities^{}` only) must parse to an empty `adv.refs` — Step 7's unit row confirms it.
  - new `assertSendable(ctx, adv, opts, remoteName): Promise<SigningIntent>` — the three lines
    moved out of `sendUpdates` (`assertPeerAlgorithm`, `resolveSignedPushMode` +
    `parsePushCertNonce` + `resolveSigningIntent`) and then the atomic check moved out of
    `settleBeforeSending` (`opts.atomic === true && !adv.capabilities.includes(ATOMIC)` →
    `atomicPushUnsupported(remoteName)`), in that order (signed before atomic).
  - `sendUpdates` gains an `intent: SigningIntent` parameter and drops its gate lines;
    `settleBeforeSending` drops its atomic-capability line and its now-unused `remoteName`
    parameter (it keeps the `delete-refs` judgement and `failAtomicPush`).
  - delete `pushMovers` (its two calls are now inline). Update the `runPrePushHook` JSDoc: it
    runs on every push past ref matching, with an empty stdin when nothing moves.
  - import `pushNoRefsInCommon`.
- `test/unit/application/commands/push.test.ts` — new top-level
  `describe('push — nothing to send')` after `describe('push — hooks')` (~4077–4239). Reuse
  `writeOriginConfig` (fetch `+refs/heads/*:refs/remotes/origin/*`), `fakeServer`
  (`advertisedRefs: []` builds the `capabilities^{}` sentinel; `advertisedCaps` overrides the
  default `['report-status', 'ofs-delta', 'atomic', 'delete-refs']`), `MemoryHookRunner`
  (`new MemoryHookRunner({ 'pre-push': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'declined' } })`).
  HOOK_FAILED data shape: `{ code: 'HOOK_FAILED', hook: 'pre-push', exitCode: 1, stderr: 'declined' }`
  (see 'Given a pre-push hook that exits non-zero' ~4078). Tracking-ref presence: read
  "refs/remotes/origin/main" with `resolveRefOrMissing` or the ref store, as the
  remote-tracking describe (~4275) does. Matching config: append `[push]\n  default = matching\n`
  as 'push — matching mode' (~2984) does, then `__resetConfigCacheForTests()`.
- `test/integration/push-pre-push-nothing-to-send-interop.test.ts` — NEW. Same two-clone
  `setUp` shape as Part 2's interop file (base with one commit `a`, clones `ours`/`theirs`,
  `peer.git` over http-backend, `twin.git` as theirs' origin). Options per row: whether the
  peers get `main` (empty peers for the empty-peer row; only a branch "other" for the
  no-common-heads row), peer config (`receive.advertiseAtomic false`), clone config
  (`push.default matching`). Hook: `installHook(clone, exitCode)` writes
  `#!/bin/sh\n{ printf '%s\n' "$1" "$2"; cat; } > "<clone>.hook.log"\nexit <code>\n`, mode 755.
  Read each log after its tool's push, then replace line 2 (the URL) with `<url>` before
  comparing. Skip on win32 (DC-P3 A). `@proves` header (`surface: push`,
  `bucket: cross-tool-interop`).

Read-only: docs/adr/1311-a-matching-push-to-an-empty-peer-refuses.md; design matrix A and §2.

### TDD steps

1. RED (interop, new file) every row below, each hook-logged in both clones; all fail today
   because tsgit returns `[]` without running the hook:
   - main up to date, passing hook → both logs `origin`, `<url>`, empty stdin; tsgit `[]`, git
     exit 0;
   - failing hook, "refs/remotes/origin/main" deleted first in both clones → tsgit `HOOK_FAILED`,
     git exit 1, the tracking ref absent in both;
   - `push.default=matching`, peers holding only "other", local only "main" → both logs, tsgit
     `[]`, git exit 0;
   - `--atomic` / `atomic: true` against `receive.advertiseAtomic false` peers → both logs,
     tsgit `ATOMIC_PUSH_UNSUPPORTED`, git exit 128;
   - `push.default=matching` to empty peers → both logs, tsgit `PUSH_NO_REFS_IN_COMMON`, git
     exit 1 with stderr containing `No refs in common and none specified; doing nothing.`, both
     peers still without refs.
   The first three turn green at Step 4, the last two at Step 8.
2. RED (unit) 'Given main up to date and a pre-push hook, When push runs, Then the hook runs once
   with origin and the url and an empty stdin, and pushedRefs is empty' —
   `hooks.calls.map(({ name, args, stdin }) => ({ name, args, stdin }))` equals
   `[{ name: 'pre-push', args: ['origin', 'https://example.com/r.git'], stdin: '' }]`
   (`HookRequest` in src/ports/hook-runner.ts also carries `hooksDir` / `workDir` / `gitDir`) —
   fails: today `hooks.calls` is empty.
3. RED (unit) 'Given main up to date, its tracking ref missing and a failing hook, When push
   runs, Then HOOK_FAILED and the tracking ref stays missing' — fails: today it returns `[]` and
   writes the tracking ref.
4. GREEN — unconditional `runPrePushHook`; `pushMovers` removed.
5. GUARD (unit) 'Given main up to date, a failing hook and noVerify, Then pushedRefs is empty and
   the hook never ran' — passes: `runPrePushHook` returns early on `noVerify`.
6. RED (unit) rows, each with main up to date and its tracking ref missing:
   - `signed: 'yes'`, no `push-cert` advertised → `SIGNED_PUSH_UNSUPPORTED { remote: 'origin' }`,
     `hooks.calls` has the one pre-push request, tracking ref still missing;
   - `atomic: true`, `advertisedCaps: ['report-status', 'delete-refs']` →
     `ATOMIC_PUSH_UNSUPPORTED`, tracking ref still missing;
   - both flags, neither advertised → `SIGNED_PUSH_UNSUPPORTED` (signed before atomic);
   - a sha256 memory context (`createMemoryContext({ algorithm: 'sha256' })`, seeded the same
     way) whose tip is advertised verbatim in the default (sha1, no `object-format`)
     advertisement → `PUSH_OBJECT_FORMAT_UNSUPPORTED { local: 'sha256', remote: 'sha1' }`. The
     existing 'push — object format' row (~709) already advertises a sha256 id in a sha1
     advertisement, so the parser accepts it.
   Fail: today every row returns `[]`.
7. RED (unit) 'Given push.default=matching and a peer advertising no ref, When push runs with a
   hook, Then the hook runs with an empty stdin and PUSH_NO_REFS_IN_COMMON is thrown' (data
   `{ code: 'PUSH_NO_REFS_IN_COMMON', url: 'https://example.com/r.git' }`); the same with
   `noVerify` → same code, no hook call; the same against a sha256 local context →
   `PUSH_NO_REFS_IN_COMMON`, not the object-format refusal (the gate order). Fail: today `[]`.
8. GREEN — `assertRefsInCommon`, `assertSendable`, `sendUpdates(…, intent)`,
   `settleBeforeSending` without its atomic line, the ternary dropped.
9. GUARD (unit) — 'Given push.default=matching and a peer holding only a tag, Then pushedRefs is
   empty and the hook ran with an empty stdin' (passes after Step 7: the tag is a ref);
   'Given push.default=matching, a peer holding only "other" and local only "main", Then
   pushedRefs is empty' (no common heads is not "no refs"). Existing rows that must stay green
   unchanged: 'Given local matches remote' (~651, no hooks in ctx → no hook call, one GET),
   the CONFIG_BAD_BOOLEAN_LITERAL no-op row (~3878), the atomic-with-hook row (~2001), the
   signed refusal row (~3606), the object-format row (~709), 'a failed send leaves tracking refs
   alone' (~927). Run the whole file.
10. GUARD (interop) — `noVerify` / `--no-verify` with a failing hook → no log in either clone,
    tsgit `[]`, git exit 0.
11. REFACTOR — `negotiateAndSend` under 20 lines (extract a `sendAndRefresh` helper if needed);
    `sendUpdates` parameter count: if it reads poorly at 8, group `adv` + `intent` into one
    value; no behaviour change.

### Gate

```
npx vitest run test/unit/application/commands/push.test.ts test/integration/push-pre-push-nothing-to-send-interop.test.ts test/integration/push-capabilities-interop.test.ts test/integration/push-tracking-refs-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/push.ts test/unit/application/commands/push.test.ts test/integration/push-pre-push-nothing-to-send-interop.test.ts && npm run check:spelling
```

### Commit

`fix(push)!: run pre-push and the send gates when nothing moves, and refuse a matching push to an empty peer, as git does`

## Part 4 — default pushes match their refspec as an explicit push does

### Context

Commit type `fix(push)!:` (a `current` / `simple` / `upstream` push that returned now throws
`PUSH_REFSPEC_UNMATCHED` when the peer holds both "refs/heads/main" and
"refs/heads/refs/heads/main"). The `fixed` plan carries the refspec string it parsed and goes
through Part 2's source pass and the destination matcher.

Files created / edited:
- `src/application/commands/internal/push-refspecs.ts` — `PushRefspecPlan`'s `fixed` variant
  gains `readonly written: ReadonlyArray<string>` (JSDoc: the refspec git builds for the
  default push, matched as written). Add a module-private `fixedPlan(spec: string): PushRefspecPlan`
  returning `{ kind: 'fixed', refspecs: [parseRefspec(spec)], written: [spec] }` and use it in
  `planCurrent` (~94), `planUpstream` (~151) and both `planSimple` returns (~173, ~179), so the
  string is built once. Update the module JSDoc of `finalizePushRefspecs` only if it mentions
  `fixed`'s shape.
- `test/unit/application/commands/internal/push-refspecs.test.ts` — the five
  `toEqual({ kind: 'fixed', … })` assertions (~32, ~405, ~432, ~487, ~502) gain the `written`
  array; the triangular simple row expects `${branch}:${branch}`.
- `src/application/commands/push.ts` — `writtenRefspecs(plan)` (Part 2) becomes
  `plan.kind === 'matching' ? [] : plan.written`. Nothing else should need to change: the
  source pass and `matchExplicitTargets` already handle any written list. Update any JSDoc
  left from Part 2 that still says a push.default plan has no written refspec.
- `test/unit/application/commands/push.test.ts` — rows in a new
  `describe('push — default push destinations')` after Part 2's source-matching describe.
  Config for `simple`: `writeOriginConfig` (branch main tracks origin main). For `current`:
  a `[push]\n  default = current\n` config. Logger as in Part 2.
- `test/integration/push-ambiguous-source-interop.test.ts` — one more row (Part 2's file): both
  peers get "refs/heads/refs/heads/main" (`git -C <peer> update-ref refs/heads/refs/heads/main <oid>`),
  both clones `push.default current`, tsgit `push(ctx, { remote: 'origin' })`, git
  `push origin` → tsgit `PUSH_REFSPEC_UNMATCHED`, git exit 1, error lines equal
  (`dst refspec refs/heads/main matches more than one` + the failed-to-push line), peers
  unchanged.
- `docs/known-divergences.md` — delete the 32.16 row "the default `current`/`simple` push does
  not refuse an ambiguous destination" (~line 215) and the blank line after it. Leave the
  `:.have` 32.16 row (~217) untouched.

Read-only: docs/adr/1312-a-default-push-destination-goes-through-the-explicit-matcher.md; design matrix C.

### TDD steps

1. RED (push-refspecs.test.ts) the five `fixed` expectations with `written` — fail: the plan has
   no `written` key (`toEqual` reports the missing property).
2. GREEN — `written` on the variant, `fixedPlan`, the four call sites. `check:types` flags
   push.ts's `writtenRefspecs` only if its narrowing breaks; leave it for Step 4.
3. RED (push.test.ts) 'Given push.default=current and a peer advertising "refs/heads/main" and
   "refs/heads/refs/heads/main", When push runs, Then PUSH_REFSPEC_UNMATCHED names
   "refs/heads/main" as ambiguous and nothing is sent' — data
   `{ code: 'PUSH_REFSPEC_UNMATCHED', url: 'https://example.com/r.git', unmatched: [{ dst: 'refs/heads/main', reason: 'ambiguous' }] }`,
   `errors` = `['dst refspec refs/heads/main matches more than one']`, no POST; the same for
   `simple` with the upstream set — fail: today both push. Also RED (interop) the default-push
   row from the Context — fails: tsgit pushes.
4. GREEN — `writtenRefspecs` returns `plan.written` for `fixed`.
5. GUARD (push.test.ts) — every existing default-push row (no `refspecs`, `simple` default via
   `writeOriginConfig`) stays green: the source pass matches "refs/heads/main" exactly, and the
   full destination keeps its spelling. Run the whole push.test.ts and push-refspecs.test.ts.
6. REFACTOR — none expected.

### Gate

```
npx vitest run test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/push.test.ts test/integration/push-ambiguous-source-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/push-refspecs.ts src/application/commands/push.ts test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/push.test.ts test/integration/push-ambiguous-source-interop.test.ts && npm run check:spelling && npm run check:doc-links
```

### Commit

`fix(push)!: refuse an ambiguous default-push destination through the explicit matcher, as git does`

## Part 5 — document the source refusal, the no-op pre-push and the empty-peer refusal

### Context

Docs-only part (no src delta). Commit type `docs(push):`.

Files edited:
- `docs/use/errors.md` — two rows after the `PUSH_REFSPEC_UNMATCHED` row (~229), same column
  shape (`code | data keys | text`): `PUSH_SRC_REFSPEC_UNMATCHED` (`url, unmatched`): a push
  source that matches more than one local ref (`'ambiguous'`, git's
  `src refspec <src> matches more than one`) or none (`'no-match'`,
  `src refspec <src> does not match any`); every source is checked before connecting, each is
  logged through `ctx.logger.error`, nothing is sent and no hook runs; a ref one level below
  refs/ (refs/stash) is no candidate. `PUSH_NO_REFS_IN_COMMON` (`url`): a matching push
  (`push.default=matching`) to a peer that advertises no ref, thrown after the `pre-push` hook
  (git's `No refs in common and none specified; doing nothing.`). Extend the
  `PUSH_REFSPEC_UNMATCHED` row: it now also covers the destination of a default
  (`current`/`simple`/`upstream`) push.
- `docs/use/commands/push.md`:
  - Hooks bullet (~76): `pre-push` runs on every push that gets past ref matching, with an empty
    stdin when nothing moves; it does not run when a source or destination refspec is refused.
  - Throws list (~100–125): add both codes (place near `PUSH_REFSPEC_UNMATCHED`); `HOOK_FAILED`
    also when nothing would be sent; `ATOMIC_PUSH_UNSUPPORTED` and `SIGNED_PUSH_UNSUPPORTED`:
    "after the `pre-push` hook, even when every ref is up to date"; `PUSH_REFSPEC_UNMATCHED`:
    explicit and default-push destinations too, and source errors take precedence (only the
    source refusal is thrown when both fail).
  - ADR list in See also: append 1308–1312 with relative links, in the list's format.

Read-only: reports/api.json — run `npm run docs:json` and confirm `git status --short reports/api.json`
is clean (Part 1 regenerated it; a diff here means a public type moved and it is committed with
this part).

### TDD steps

1. GUARD — no code; `npm run check:doc-links` and `npx cspell --no-progress docs/use/errors.md docs/use/commands/push.md`
   pass after the edits (add words to the file's `cspell:ignore` only if a git term is flagged).
2. GUARD — `npm run docs:json` leaves reports/api.json unchanged.

### Gate

```
npx cspell --no-progress docs/use/errors.md docs/use/commands/push.md && npm run check:doc-links && npm run check:spelling
```

### Commit

`docs(push): document the source refusal, the pre-push run when nothing moves and the empty-peer refusal`

## Part 6 — raise the bundle size caps

### Context

Chore part (no src delta). The source pass and the gate move grow
dist/esm/commands/push.js (cap `6 kB`, ~line 255 of the caps file) and the browser bundle
(`380.3 kB`, ~59) by tens of bytes; any other failing row is raised the same way. The user
always raises caps after a clean rebuild; never ask.

Files edited:
- `.size-limit.json` — each failing row's `limit` set to the new measurement rounded up to the
  next 0.1 kB.

Read-only: package.json `check:size` (wireit, depends on `build`).

### TDD steps

1. RED — `rm -rf dist .wireit && npm run check:size > <scratch>/size.txt 2>&1`; read every
   failing row (not only the first) — fails: the measured size exceeds the cap.
2. GREEN — raise each failing row's `limit`.
3. GUARD — `npm run check:size` passes; `npm run check:tarball` passes (raise its cap the same
   way if it fails, in this commit).

### Gate

```
rm -rf dist .wireit && npm run check:size && npm run check:tarball
```

### Commit

`chore(size): raise the push and browser bundle caps for the push source pass and gate order`
