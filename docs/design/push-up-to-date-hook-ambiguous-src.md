<!-- cspell:ignore refname dwim nowhere -->
# Design — push-up-to-date-hook-ambiguous-src

> Brief: backlog 32.16. Two old gaps in `push`. (a) When every ref is already up to date,
> `pre-push` never runs. git 2.56.1 runs it with empty stdin and then prints
> `Everything up-to-date`. (b) A source that names both a branch and a tag `dup` is pushed as
> `refs/heads/dup`. git refuses with `src refspec dup matches more than one`. This doc pins both
> rows and the cases around them against git 2.56.1, and folds the gaps found while pinning.
>
> Status: draft → self-reviewed ×3 → decision candidates open.

## Context

### Pinning setup

Every row was pinned against git 2.56.1 (macOS APFS, arm64). Each probe ran in a `mktemp -d`
throwaway with `GIT_*` scrubbed, an isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`,
`commit.gpgsign=false` and `tag.gpgsign=false`. The git side pushed to a bare peer over a local
path (`origin` = `../r.git`). The `pre-push` hook printed its arguments and stdin to stderr and
exited with the chosen status. tsgit rows ran on main d3c68760 (this branch has no code change yet)
through the transpile hook,
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs`,
pushing to a peer served by `git http-backend` (`test/integration/http-backend-transport.ts`,
remote `origin` = `https://example.com/peer.git`). Each tsgit fixture was seeded with the same
git commands as the git side.

### Lesson 033 re-pin

The loci the brief names hold on main:

- `negotiateAndSend` (`src/application/commands/push.ts`) computes
  `movers = resolved.filter((r) => !isUpToDate(r))`. When there are no movers it returns `[]`
  without calling `pushMovers`, and `pushMovers` is the only caller of `runPrePushHook`.
- For (b), the brief points at "planPushRefspecs / finalizePushRefspecs / locateRefspec". The
  real cause is in **`matchExplicitPush`** (`src/application/commands/internal/push-explicit-match.ts`).
  `uniqueMatch(written.src, local.names)` returns `undefined` for two matches, and `src` then
  falls back to `parsed.src`. For `dup`, `parseRefspec` has already expanded that to
  `refs/heads/dup`, so an ambiguous source is pushed as the branch without any check.
  `planPushRefspecs` and `finalizePushRefspecs` play no part.

### Pinned matrix A — `pre-push` with nothing to send

`H(args | stdin)` means the hook ran with those arguments and that stdin. `∅` means empty stdin.
Every git row prints the hook's output **before** `Everything up-to-date` or the error.

| # | Setup / command | git 2.56.1 | tsgit main |
|---|---|---|---|
| A1 | `main` up to date, `push origin main` | `H(origin ../r.git \| ∅)`, `Everything up-to-date`, exit 0 | hook never runs, `[]` |
| A2 | A1, hook exits 1 | `H(…)`, `error: failed to push some refs to '../r.git'`, exit 1 | hook never runs, `[]` |
| A3 | A2 with `refs/remotes/origin/main` deleted first | as A2; tracking ref **not** recreated | `[]`; tracking ref recreated |
| A3b | A3 with a passing hook | `Everything up-to-date`; tracking ref recreated | `[]`; recreated |
| A4 | A2 with `--no-verify` | no hook, `Everything up-to-date`, exit 0 | `[]` |
| A5 | A2 with `--atomic` (peer advertises `atomic`) | `H(…)`, failed to push, exit 1 | `[]` |
| A6 / A6f | up to date, `--signed=yes`, peer has no `push-cert`; tracking ref deleted first | `H(… \| ∅)`, then `fatal: the receiving end does not support --signed push`, exit 128; tracking ref not recreated | `[]` (no refusal) |
| A6b | A6, hook exits 1 | `H(…)`, failed to push, exit 1 (the hook wins) | `[]` |
| A6c / A6d | **a mover**, `--signed=yes`, no `push-cert`; hook fails / passes | fails → failed to push, exit 1; passes → `--signed` fatal, exit 128 (hook first) | same order already (`pushMovers`) |
| A7 | `push origin :`; peer holds only `other`, local holds only `main` (no common heads) | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `:` is `REFSPEC_INVALID` (out of scope); with `push.default=matching`: hook never runs, `[]` |
| A7c | matching push, every common head up to date | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | (as A1) |
| A8 / A8d | the only mover is non-fast-forward (alone, or beside an up-to-date ref) | `H(… \| ∅)`, `! [rejected] main -> main (non-fast-forward)`, exit 1 | already matches (hook runs, stdin empty, `rejected`) |
| A8e | A8d, hook exits 1 | `H(…)`, failed to push, exit 1 | already matches (`HOOK_FAILED`) |
| A9 / A9c | `push origin :nope` (short delete, no such remote ref), alone or beside up-to-date `main` | `error: unable to delete 'nope': remote ref does not exist`, exit 1, **no hook** | already matches (`PUSH_REFSPEC_UNMATCHED`, no hook) |
| A9b | `push origin :refs/heads/nope` | `H(… \| (delete) 0… refs/heads/nope 0…)`, `- [deleted]`, exit 0 | already matches |
| A11 / A11c | up to date, `--atomic`, peer `receive.advertiseAtomic=false`; tracking ref deleted first | `H(… \| ∅)`, then `fatal: the receiving end does not support --atomic push`, exit 128; tracking ref not recreated | `[]` (no refusal) |
| A11b | A11, hook exits 1 | `H(…)`, failed to push, exit 1 | `[]` |
| A11d | up to date, `--atomic --signed=yes`, neither advertised | `H(…)`, then the **`--signed`** fatal | `[]` |
| A12 / A12b | up to date, `--signed=yes` with `push-cert` advertised; `push.gpgSign=if-asked` without | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `[]` (hook missing) |
| A13c | matching push, sha1 local, sha256 peer holding one ref, nothing in common | `H(… \| ∅)`, `fatal: the receiving end does not support this repository's hash algorithm`, exit 128 | not run (the peer cannot be served in one hash). This row pins the gate's place, after the hook |
| A15 / A15b | matching push (`:` or `push.default=matching`) to a peer with **no refs at all** | `H(… \| ∅)`, `No refs in common and none specified; doing nothing.` / `Perhaps you should specify a branch.`, `error: failed to push some refs to '../e.git'`, exit 1 | `[]`, exit 0 |
| A15c | A15, hook exits 1 | `H(…)`, failed to push, exit 1 | `[]` |
| A13 / A13b | A15 against an empty **sha256** peer, with and without `--no-verify` | hook (unless `--no-verify`), then the A15 lines, exit 1. **No hash-algorithm error**: the "no refs in common" refusal comes before the send gates | — |
| A16 | matching push, peer holds only a tag | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `[]` (hook missing) |
| A17b | explicit `push origin main` after creating it on an empty peer | `H(… \| ∅)`, `Everything up-to-date` | (as A1) |

Order git follows on every push that gets past ref matching (A6, A6c, A11d, A13, A13c, A15):

```
match refs ─▶ pre-push (unless --no-verify) ─▶ "no refs in common" refusal ─▶ hash-algorithm gate
          ─▶ --signed gate ─▶ --atomic gate ─▶ [send if anything moves] ─▶ refresh tracking refs
```

A refusal at any step leaves the tracking refs alone (A3, A6f, A11c).

### Pinned matrix B — source DWIM (`count_refspec_match` on the local side)

Short forms used below: `B` = a branch, `T` = a tag, `RR` = `refs/remotes/<n>`, `R1` = a one-level
`refs/<n>`. Unless a row says otherwise, `--no-verify` was used. "refused" means
`error: src refspec <src> matches more than one` + `error: failed to push some refs to '<url>'`,
exit 1, peer unchanged.

| # | Local refs | Refspecs | git 2.56.1 | tsgit main |
|---|---|---|---|---|
| B1 | `B dup`, `T dup` | `dup:x` | refused | pushes `refs/heads/x` from the branch |
| B2 | same | `dup` | refused | pushes `refs/heads/dup` |
| B3 | same | `refs/heads/dup:x` | `* [new branch] dup -> x` | matches |
| B3b | same | `heads/dup:y` | pushes the branch to `y` | matches |
| B3c | same | `tags/dup:refs/tags/z` | `* [new tag] dup -> z` | matches |
| B3d | same | `+dup:x` | refused | pushes |
| B3e | same, hook installed | `dup:x` | refused, **hook does not run** | hook runs, pushes |
| B4 | `B dup`, `RR dup` | `dup:x` | branch → `refs/heads/x` (strong beats weak) | matches |
| B5 | `T dup`, `RR dup` | `dup:x` | tag → `refs/tags/x` | matches |
| B6b / B6c | `B dup`, `R1 refs/dup` (loose / packed) | `dup:refs/heads/y` | **the branch**, not ambiguous | matches by accident (both strong → falls back to `refs/heads/dup`) |
| B6d | `B dup`, `T dup`, `R1 refs/dup` | `dup:refs/heads/w` | refused | pushes |
| B6g | `R1 refs/dup2` (HEAD), `T dup2` (HEAD~1) | `dup2:refs/heads/q` | **the tag** (`q` = HEAD~1) | `REF_NOT_FOUND refs/heads/dup2` |
| B6a | `R1 refs/dup` only | `dup:refs/heads/x` | pushes `refs/dup` | matches |
| B20 | `refs/stash`, `B stash` (HEAD~1) | `stash:refs/heads/s` | the branch | matches |
| B20b | `refs/stash` only | `stash:refs/heads/t` | pushes the stash commit | matches |
| B7 | `B dup`, `refs/remotes/dup/HEAD` | `dup:x` | the branch | matches |
| B8b | `R1 refs/dup` (HEAD), `RR dup` (HEAD~1) | `dup:refs/heads/x` | pushes **`refs/remotes/dup`** (`x` = HEAD~1): the one-level ref is no candidate, so the single weak match wins | pushes `refs/dup` (`x` = HEAD; strong beats weak) |
| B8c / B18 | `RR dup` only (weak, single) | `dup:refs/heads/x` | pushes it | matches |
| B10 / B10b | HEAD on `B dup`, `T dup` | `HEAD:x` / `HEAD` | pushes the branch (`HEAD -> x`, `HEAD -> dup`) | matches |
| B10c / B10d | `refs/heads/HEAD` (HEAD~1), HEAD on `main` | `HEAD:refs/heads/y` / `HEAD` | pushes **`refs/heads/HEAD`** (`y` = HEAD~1) | matches |
| B10e | B10c plus `refs/tags/HEAD` | `HEAD:refs/heads/v` | `src refspec HEAD matches more than one` | pushes |
| B12 | `B dup`, `T dup`, hook installed | `dup:x main:y` | refused, **nothing sent** (`main:y` included), no hook | pushes both |
| B12b | same | `--atomic dup:x main:y` | refused, as B12 | pushes both |
| B12c | same | `nope:x dup:y` | `error: src refspec nope does not match any`, `error: src refspec dup matches more than one`, failed to push, exit 1 | `REF_NOT_FOUND refs/heads/nope` |
| B12d | same | `dup:y nope:x` | the same two lines in **refspec order** (dup, then nope) | — |
| B13 | same | `nope:x` | `src refspec nope does not match any`, exit 1 | `REF_NOT_FOUND`, after connecting |
| B14 / B14b / B14c | `B d2`, `T d2`; peer has `refs/heads/dup` + `refs/tags/dup` | `d2:x main:dup`, `main:dup d2:x`, `d2:dup` | **only** `src refspec d2 matches more than one`; the dst error is never printed, in either order | `PUSH_REFSPEC_UNMATCHED dst dup` |
| B15 / B16 / B16b | `B d2`, `T d2` | `:dup d2:x`, `:nope d2:x`, `d2:x :nope` | only the src error; the delete-side errors are suppressed | the dst error |
| B17 / B17b / B17d | B1's refs; the remote is an unreachable path or `https://127.0.0.1:1/x.git` | `dup:x` / `nope:x` | the src error, exit 1, **without connecting** | — |
| B17c | same | `main:x` | `fatal: '../nowhere.git' does not appear to be a git repository`, exit 128 | — |
| B9 / B9b | `B dup` (HEAD), `T dup` (HEAD~1) | `dup~0:refs/heads/x`, `dup^{commit}:refs/heads/x2` | `warning: refname 'dup' is ambiguous.` ×2, pushes the **tag's** commit | `INVALID_REF` (expression sources unsupported; out of scope) |
| B9d / B9e | same | `main~0:short`, `dup~0:short` | `The destination you provided is not a full refname …`, exit 1 | — (out of scope) |
| B6e / B6f | `R1 refs/dup` only | `dup` / `dup:x` | `fatal: dup cannot be resolved to branch` (128) / "not a full refname" (1) | pushes `refs/dup`, rejected by the remote / pushes `refs/heads/x` (out of scope, see IMPACT) |

What the matrix shows about git's source matching:

1. git counts candidates only among the local refs that have **at least two components below
   `refs/`**. Its `one_local_ref` filter (`check_refname_format(refname + 5, 0)`) drops a
   one-level `refs/<n>` such as `refs/dup` or `refs/stash` (B6b, B6g, B8b, B20). `HEAD` is not
   in the list either (B10c).
2. Among those refs, the strong/weak rule of `refspecMatches` holds (B4, B5, B7, B18). Two
   strong matches, or two weak and no strong, are ambiguous.
3. With zero matches, git falls back to an object name. That is how a one-level ref (B6a,
   B20b), `HEAD` (B10) and expressions (B9) resolve. If that fails too, the source is
   `does not match any`.
4. Every source is checked **before connecting** (B17). The errors are reported in refspec
   order (B12c, B12d), and any source error stops the push before a single destination is
   matched (B14–B16). `--atomic` makes no difference (B12b). No hook runs (B3e, B12).

The **destination** side keeps one-level refs. Peer `refs/dup` plus `refs/heads/dup` with
`main:dup` gives `dst refspec dup matches more than one` (B19), and tsgit already refuses that
(`PUSH_REFSPEC_UNMATCHED`). So the one-level filter applies to the local side only.

### Pinned matrix C — the ledger's default-push destination row (32.16, `known-divergences.md`)

| # | Setup | Command | git 2.56.1 | tsgit main |
|---|---|---|---|---|
| C1 | peer has `refs/heads/main` + `refs/heads/refs/heads/main` | `push.default=current`, `push origin` | `error: dst refspec refs/heads/main matches more than one`, exit 1 | pushes `refs/heads/main` |
| C2 | same, upstream set | `push.default=simple` | same refusal | pushes |
| C3 | same | `push origin refs/heads/main` | same refusal | already refuses (explicit path) |

Cause: a `fixed` plan (`planCurrent` / `planSimple` / `planUpstream`) reaches
`matchExplicitTargets` with `written = []`, so `explicitOutcome` never runs. git builds the same
`<b>:<b>` refspec and sends it through `match_explicit_refs`.

### Gaps (verdicts under doctrine)

| Id | Gap | Rows | Verdict |
|---|---|---|---|
| G-a | no `pre-push` when nothing moves | A1–A3, A5, A7, A11b, A12, A16 | the brief (32.16) |
| G-b | an ambiguous source is not refused | B1, B2, B3d, B3e, B6d, B10e, B12, B12b | the brief |
| G-c | the send gates (hash, `--signed`, `--atomic`) are skipped when nothing moves | A6, A6f, A11, A11c, A11d | D-3: a refusal mismatch in `negotiateAndSend`, which the change edits; tsgit returns where git refuses |
| G-d | matching push to an empty peer is not refused | A15, A15b, A15c | D-3, same function; DC-4 picks the shape |
| G-e | a missing source is `REF_NOT_FOUND` after connecting, and only the first is reported | B12c, B12d, B13, B17b | D-2/D-5: same seam as G-b; B12c stays red without it (DC-2) |
| G-f | the one-level filter is missing, so a one-level ref beside a tag or a remote-tracking ref is misread | B6g, B8b | D-2: once G-b counts matches, B6b and B20 **regress** without the filter |
| G-g | a default push does not refuse an ambiguous destination | C1, C2 | the ledger's re-entry rule ("a change already touches its code") — DC-5 |

### Code map (names, not line numbers)

`src/application/commands/push.ts`:

- `pushViaSession(ctx, opts)`: plan → url → `openGitSession`. **The new source pass goes
  between `planPushRefspecs` and `openGitSession`.**
- `negotiateAndSend(ctx, opts, remote, url, plan, session)`: the movers filter and the `[]`
  short-circuit.
- `pushMovers(...)`: `runPrePushHook` then `sendUpdates`. Removed (inlined into
  `negotiateAndSend`).
- `runPrePushHook(ctx, noVerify, remoteName, url, movers)`: already builds an empty stdin for
  an empty list; no change.
- `sendUpdates(ctx, session, adv, movers, remote, opts, url)`: runs `assertPeerAlgorithm`, then
  `resolveSignedPushMode` + `parsePushCertNonce` + `resolveSigningIntent`, then
  `settleBeforeSending` (the atomic capability throw). The gates move out of here.
- `settleBeforeSending(ctx, adv, movers, opts, remoteName)`: loses its
  `atomicPushUnsupported` line.
- `targetRefspecs` / `matchExplicitTargets({ refspecs, written }, adv, url)` /
  `explicitOutcome` / `logUnmatched`: they take the source-pass result instead of reading
  local refs again.
- `refreshingOnUnpackFailure`, `updateUpToDateTracking`: no change.

`src/application/commands/internal/push-explicit-match.ts`:

- `matchExplicitPush(raw, parsed, local, remoteNames): ExplicitMatch`: the source half moves
  out to the new `matchPushSource`. The destination half (`defaultDestination`, `guessRef`,
  `refspecMatches` on `remoteNames`) stays.
- `uniqueMatch`, `writtenSides`: private helpers, reused.

Other files:

- `src/application/commands/internal/push-delete-target.ts`: `refspecMatches(pattern, names)`
  (git's `count_refspec_match`), reused unchanged on both sides.
- `src/application/commands/internal/local-push-refs.ts`: `readLocalPushRefs(ctx): LocalPushRefs`
  (`names` = every ref under `refs/`; `symrefs` includes `HEAD`). No change; the filter is
  applied by the caller.
- `src/application/commands/internal/push-refspecs.ts`: the `PushRefspecPlan` `fixed` variant
  gains `written` (DC-5). `planCurrent`, `planUpstream` and `planSimple` already build the
  `<src>:<dst>` string they parse.
- `src/application/primitives/resolve-ref.ts`: `resolveRefOrMissing(ctx, name)` decides
  `does not match any` for the fallback.
- `src/domain/commands/error.ts`: `PushUnmatchedRefspec`, `pushRefspecUnmatched` (the
  destination sibling). New factories go next to them. `hookFailed` (`HOOK_FAILED`) is reused
  unchanged.
- `test/unit/domain/exhaustiveness.ts`: the `switch` over every error code gets the new case(s).
- `reports/api.json`: regenerated.

### Constraining ADRs, doctrine, lessons

- ADR-226 (faithfulness), ADR-249 (structured output: refusals are codes plus data, and git's
  lines are rebuilt in the interop test; the `ctx.logger.error` lines follow the existing
  `logUnmatched` convention).
- ADR-1170 (filing bar, net-zero cap).
- D-2, D-3, D-5 (fold), D-6 (commit type).
- Lesson 033 (re-pin above), lesson 011 (no call-count spies: assert on the hook runner's
  recorded requests and on peer state, not on spy counts).

## Requirements

1. **R1 (G-a).** Unless `noVerify`, `push` runs `pre-push` once on every push that gets past
   ref matching, whether or not anything moves. Arguments are `[remote.name, url]`; stdin is
   the existing feed, which is empty when nothing moves (A1, A7, A16). A failing hook throws
   `HOOK_FAILED` and leaves the tracking refs untouched (A2, A3).
2. **R2 (G-c).** After the hook, a push with nothing to send still runs, in this order: the
   peer hash-algorithm gate, the `--signed` gate (`SIGNED_PUSH_UNSUPPORTED`), then the
   `--atomic` gate (`ATOMIC_PUSH_UNSUPPORTED`) (A6, A11, A11d). A refusal leaves the tracking
   refs untouched (A6f, A11c).
3. **R3 (G-d, per DC-4).** A matching push (`push.default=matching`) to a peer that
   advertises no ref refuses after the hook and before the gates, even with `noVerify`
   (A15, A13b).
4. **R4 (G-b, G-e, G-f).** Before any session opens, every non-delete refspec that was written
   (explicit, and fixed per DC-5) has its source checked:
   - candidates = `refspecMatches(src, names with ≥ 2 components below refs/)`;
   - more than one candidate → `ambiguous`;
   - exactly one → that ref;
   - none → today's fallback (`uniqueMatch` over every local name, else `parsed.src`), and
     `no-match` when that ref does not resolve.
   All entries are collected in refspec order. Each one logs git's line
   (`src refspec <src> matches more than one` / `src refspec <src> does not match any`). Then
   one refusal is thrown: no session, no hook, nothing sent (B12, B17). `<src>` is spelled as
   written, without `+` (B3d).
5. **R5.** The destination matching that runs after a clean source pass is unchanged (A9, B11,
   B19). Under DC-5 it also covers `fixed` plans (C1, C2).
6. **R6.** Unchanged rows stay green: B3–B7, B8c, B10–B10d, B20, B20b, A8, A9, A9b.
7. **R7.** No source pass for `matching` plans; their sources come from local branch names.

## Design

### 1. The source pass (G-b, G-e, G-f)

`push-explicit-match.ts` gains:

```ts
export type SourceMatch =
  | { readonly kind: 'matched'; readonly src: string; readonly ref: string | undefined }
  | { readonly kind: 'ambiguous'; readonly src: string }
  | { readonly kind: 'fallback'; readonly src: string; readonly candidate: string };

/** git's `one_local_ref`: a ref one level below `refs/` is not a push candidate. */
const isPushCandidate = (name: string): boolean => name.indexOf('/', REFS_PREFIX.length) !== -1;

export const matchPushSource = (raw: string, parsed: ParsedRefspec, local: LocalPushRefs): SourceMatch
```

`matched.ref` is the ref matched in the list. It is what `guessRef` and `defaultDestination`
use as the peer today; it is `undefined` only for the fallback. `fallback` hands
`uniqueMatch(written.src, local.names) ?? parsed.src` to the caller. The caller resolves it with
`resolveRefOrMissing`, because deciding `no-match` needs the ref store.

`matchExplicitPush` changes from
`(raw, parsed, local, remoteNames)` to `(raw, parsed, source: MatchedSource, local, remoteNames)`.
`MatchedSource` is `{ src, ref }`. Inside, `matched` becomes `source.ref` and `src` becomes
`source.src`. The rest of the function body stays as it is.

`push.ts` gains `matchPushSources(ctx, plan, url)`, called in `pushViaSession` after
`resolveRemoteUrl` and before `openGitSession`:

```
plan(explicit|fixed) ─▶ readLocalPushRefs ─▶ per written non-delete refspec: matchPushSource
   ─▶ fallback? resolveRefOrMissing(candidate) → undefined ⇒ no-match
   ─▶ any unmatched? log each (refspec order) ─▶ throw pushSourceUnmatched(anonymizeRemoteUrl(url), entries)
   ─▶ else PushSources { local, matched: ReadonlyArray<MatchedSource | undefined> }  (index-aligned; undefined for deletes)
```

`targetRefspecs` and `matchExplicitTargets` take `PushSources` in place of calling
`readLocalPushRefs`, so the local refs are read once. `NO_LOCAL_REFS` stays for the `matching`
plan.

A fallback candidate that is not a valid ref name (`dup~0`) makes `resolveRefOrMissing` throw
`INVALID_REF`, as `resolveRef` does today. The only change is that this now happens before
connecting. Expression sources stay out of scope.

Refusal shape (DC-1 A):

```ts
export interface PushUnmatchedSource {
  readonly src: string;
  readonly reason: 'ambiguous' | 'no-match';
}
// PUSH_SRC_REFSPEC_UNMATCHED { url, unmatched: ReadonlyArray<PushUnmatchedSource> }
export const pushSourceUnmatched = (url: string, unmatched: ReadonlyArray<PushUnmatchedSource>): TsgitError
```

`url` is anonymized, as in the destination sibling. git's closing
`failed to push some refs to '<url>'` line is rebuilt from it in the interop test.

### 2. The hook and the gates on every push (G-a, G-c, G-d)

```ts
const negotiateAndSend = async (ctx, opts, remote, url, plan, sources, session) => {
  const adv = await discoverReceivePackRefs(session);
  const refspecs = await targetRefspecs(ctx, plan, sources, adv, url);
  const resolved = await resolveAllRefspecs(ctx, refspecs, adv, remote, opts);
  const movers = resolved.filter((r) => !isUpToDate(r));
  await runPrePushHook(ctx, opts.noVerify ?? false, remote.name, url, movers);
  assertRefsInCommon(plan, adv, url);                         // DC-4
  const intent = await assertSendable(ctx, adv, opts, remote.name);
  const refresh = (): Promise<void> => updateUpToDateTracking(ctx, resolved, remote);
  const pushedRefs = movers.length === 0 ? [] : await refreshingOnUnpackFailure(
    () => sendUpdates(ctx, session, adv, movers, remote, opts, url, intent), refresh);
  await refresh();
  return { remote: remote.name, url, pushedRefs };
};

/** git's send_pack checks before any command, in its order (A11d: --signed before --atomic). */
const assertSendable = async (ctx, adv, opts, remoteName): Promise<SigningIntent> => {
  assertPeerAlgorithm(ctx.hashConfig.algorithm, readObjectFormat(adv.capabilities), 'push');
  const mode = await resolveSignedPushMode(ctx, opts);
  const intent = resolveSigningIntent(mode, parsePushCertNonce(adv.capabilities), remoteName);
  if (opts.atomic === true && !adv.capabilities.includes(ATOMIC)) throw atomicPushUnsupported(remoteName);
  return intent;
};
```

This draft passes 7 parameters to `negotiateAndSend`. If that is too many, the implementer
bundles `plan` and `sources` into one value. `pushMovers` disappears. `sendUpdates` takes
`intent` and drops its own gate lines. `settleBeforeSending` keeps the `delete-refs` judgement
and `failAtomicPush`. On the mover path the order does not change: the hook was already first,
then hash, signed, atomic (A6c).

`assertRefsInCommon` (DC-4 A): when `plan.kind === 'matching'` and `adv.refs` has no entry
other than `.have` lines, throw. The implementer confirms with a unit row that an empty
peer's advertisement (`capabilities^{}` only) gives an empty `adv.refs`; the A15 probe on main
returned `[]` without error, which suggests it does.

### 3. Fixed plans through the explicit matcher (G-g, DC-5 A)

`PushRefspecPlan`'s `fixed` variant gains `written: ReadonlyArray<string>`, filled with the
string each `plan*` function already passes to `parseRefspec`. `targetRefspecs` then uses
`plan.written` for `explicit` and `fixed` alike. The source pass sees full `refs/heads/<b>`
names, which match exactly (and a branch literally named `refs/heads/<b>` is counted as git
counts it). `matchExplicitPush` then refuses C1 and C2 through the existing
`PUSH_REFSPEC_UNMATCHED`. `PushRefspecPlan` is internal (`internal/`), so this is not a
public-type change.

### 4. Public API and commit type

| Change | Surface | Type (doctrine) |
|---|---|---|
| G-a hook on up-to-date pushes | a returning `push` now throws `HOOK_FAILED` for a failing hook | breaking (D-3) |
| G-c gates on zero movers | now throws `SIGNED_PUSH_UNSUPPORTED` / `ATOMIC_PUSH_UNSUPPORTED` / the hash refusal where it returned | breaking (D-3) |
| G-b/G-e/G-f source pass | **new code** `PUSH_SRC_REFSPEC_UNMATCHED` + exported `PushUnmatchedSource`; an ambiguous source that returned now throws; a missing source changes from `REF_NOT_FOUND` to the new code | breaking (D-3; a changed refusal code) |
| G-d no refs in common | new code under DC-4 A | breaking (D-3) |
| G-g fixed-plan destinations | existing `PUSH_REFSPEC_UNMATCHED`, now thrown where `push` returned | breaking (D-3) |

The feature commits are `fix(push)!:`. The PR title is `fix(push)!: …`.

Net new public surface: `PUSH_SRC_REFSPEC_UNMATCHED` (with its entry type) is what the fix
needs; `PUSH_NO_REFS_IN_COMMON` (DC-4 A) is the run's single extra item. That is within the cap.

### 5. Cost

Every push to a configured remote now spawns the hook lookup when nothing moves
(`invokeHook` runs `assertNoValuelessConfig` + `readConfig`). git does the same on every push.
For an explicit push, the source pass moves the `readLocalPushRefs` that `matchExplicitTargets`
already did. A default push (`current`/`simple`/`upstream`) did not read the local refs before,
and now reads them once, as git's `get_local_heads` does on every push. The pass adds one
`resolveRefOrMissing` per fallback source only. There is no hot-path loop, so no bench row:
D-7 is not triggered, because nothing is added per object or per ref beyond what git itself does.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Refusal shape for source errors | A: new `PUSH_SRC_REFSPEC_UNMATCHED { url, unmatched: [{ src, reason: 'ambiguous' \| 'no-match' }] }` · B: widen `PUSH_REFSPEC_UNMATCHED` entries into a `{ side: 'src' \| 'dst' }` union · C: reuse `PUSH_REFSPEC_UNMATCHED` with a new `reason: 'src-ambiguous'`, the source carried in `dst` | A | A mirrors the destination sibling field for field, and git's two lines rebuild from it. B narrows the existing `PushUnmatchedRefspec` (callers reading `.dst` break at compile time). C puts a source in a field named `dst` |
| DC-2 | Scope of `does not match any` | A: fold — collect `no-match` with `ambiguous` before connecting; a missing source moves from `REF_NOT_FOUND` to the new code · B: ambiguous only; a missing source keeps `REF_NOT_FOUND` after connecting · C: B plus a ledger row for B12c/B13/B17b | A | D-2/D-5: same seam and same git check (`check_push_refs`). Under B, row B12c still diverges (tsgit would report `dup` alone; git reports `nope`, then `dup`) and B17b keeps connecting first |
| DC-3 | Zero-candidate fallback for one-level refs | A: count among the filtered names; with zero, fall back to `uniqueMatch` over every name, then `parsed.src` · B: filtered names only, then `parsed.src` · C: no filter (today's list) | A | A keeps B6a and B20b green and fixes B6g and B8b. B makes `push origin stash:refs/heads/t` (B20b) refuse `no-match` where git pushes. C makes B6b and B20 refuse `ambiguous` where git pushes the branch |
| DC-4 | `No refs in common` (A15) | A: fold with a new `PUSH_NO_REFS_IN_COMMON { url }`, thrown after the hook and before the gates · B: ledger row (rare: `push.default=matching` to an empty peer), no new code · C: fold using `PUSH_DEFAULT_NOTHING` | A | D-3 binds a pinned refusal mismatch in `negotiateAndSend`, which the change edits. A is the cap's one extra item. C misnames the condition: git refuses here for a different reason than `push.default=nothing` |
| DC-5 | Ledger row 32.16 (C1, C2: ambiguous destination on a default push) | A: fold — `fixed` plans carry `written` and go through the same matcher · B: leave it in the ledger | A | The ledger's own re-entry rule ("a change already touches its code; it is then folded") applies: this change edits `matchExplicitTargets` and `matchExplicitPush`. The fix is one field on an internal plan variant plus two interop rows. Remove the ledger row in the same change |

### Settled by doctrine or pins, not candidates

| Point | Settled by |
|---|---|
| Hook before every send gate, and stdin empty when nothing moves | A1, A6, A6c, A11d |
| Gates on zero movers (G-c) folded | D-3 (refusal mismatch in an edited function) |
| Source pass before connecting; source errors suppress every destination error | B14–B17 |
| One-level refs excluded on the local side only | B6b, B6g, B20 vs B19 |
| `HOOK_FAILED` reused unchanged for the up-to-date hook | existing `hookFailed` |
| `fix(push)!:` | D-3; ADR-1190 precedent (a call that returned for an input now refuses it) |
| No bench row | §5; D-7 not triggered |
| `:` matching refspec, expression sources, "not a full refname" destination | out of scope (below) |

## Test strategy

Each part in order: write the red test first, then the fix.

### Unit

- `test/unit/application/commands/internal/push-explicit-match.test.ts`, `matchPushSource`:
  - B1/B2 (`refs/heads/dup` + `refs/tags/dup` → `ambiguous`);
  - B4 / B5 (a strong match beats a weak one);
  - B6b and B20 (a one-level `refs/dup` / `refs/stash` beside the branch → `matched` the branch);
  - B6g (one-level + tag → the tag) and B8b (one-level + `refs/remotes/dup` → the remote-tracking ref);
  - B6a / B20b (one-level only → `fallback` to it);
  - B10c / B10e (`HEAD` with `refs/heads/HEAD` → matched; plus `refs/tags/HEAD` → `ambiguous`);
  - B13 (nothing → `fallback` to `refs/heads/nope`);
  - `+dup:x` reports `src` = `dup`.

  `matchExplicitPush` existing rows are adapted to the new `source` parameter, with
  `guessRef`/`defaultDestination` rows kept on `ref`.
- `push-explicit-match.properties.test.ts` (new sibling; lens 2, compositional matcher):
  - adding a one-level `refs/<n>` never changes a verdict that had at least one candidate;
  - adding a second `refs/heads/<n>`- or `refs/tags/<n>`-style strong candidate always gives
    `ambiguous`;
  - the verdict does not depend on the order of `names`.

  `numRuns` 100.
- `test/unit/application/commands/internal/push-refspecs.test.ts`: the `fixed` plans carry
  `written` equal to the string they parsed (current, upstream, simple, triangular simple).
- `test/unit/application/commands/push.test.ts` (memory context, `fakeServer`,
  `MemoryHookRunner`; assert on `hooks.calls` contents and `requests`, never on spy counts):
  - up-to-date + hook installed → one `pre-push` call with args `['origin', url]` and stdin `''`,
    result `[]`;
  - up-to-date + failing hook → `HOOK_FAILED` data, a missing tracking ref stays missing;
  - `noVerify` → no call;
  - up-to-date + `signed: 'yes'` without `push-cert` → `SIGNED_PUSH_UNSUPPORTED` after the hook
    call;
  - up-to-date + `atomic` without `atomic` → `ATOMIC_PUSH_UNSUPPORTED`; both flags →
    `SIGNED_PUSH_UNSUPPORTED`;
  - matching plan + empty advertisement → `PUSH_NO_REFS_IN_COMMON` after the hook, also with
    `noVerify`; matching + a peer holding only a tag → `[]`;
  - `dup:x` with branch+tag → `PUSH_SRC_REFSPEC_UNMATCHED { unmatched: [{ src: 'dup', reason: 'ambiguous' }] }`,
    `requests` empty (no discovery GET), no hook call, logger line;
  - `nope:x dup:y` and `dup:y nope:x` → both entries in refspec order;
  - `main:dup` (peer dst ambiguous) + `d2:x` (src ambiguous) → only the source entry;
  - `push.default=current` against a peer advertising `refs/heads/refs/heads/main` →
    `PUSH_REFSPEC_UNMATCHED`.

  The existing rows "up-to-date … no POST", "declines the other branch" and `CONFIG_BAD_BOOLEAN_LITERAL`
  on a no-op push stay as they are.
- `test/unit/domain/commands/error.test.ts`: the new factories' data, including URL
  anonymizing by the caller. `test/unit/domain/exhaustiveness.ts`: the new cases.

### Interop

The `push-delete-interop.test.ts` pattern applies: tsgit pushes to `peer.git` through
`backendTransport`, git pushes to `twin.git` over a path, both seeded alike. git's `error:`
lines are compared with the `ctx.logger.error` lines plus `failed to push some refs to '<twin>'`,
and the peers are compared afterwards with `for-each-ref`.

- `test/integration/push-pre-push-nothing-to-send-interop.test.ts`. Each tool gets its own hook
  file, which writes its args and stdin to a log; the logs are compared with the URL argument
  replaced by a placeholder.
  - A1 (passing hook: both logs show remote name + empty stdin; result `[]` / `Everything up-to-date`);
  - A2/A3 (failing hook: tsgit `HOOK_FAILED`, git exit 1; the deleted tracking ref stays
    absent in both clones);
  - A4 (`noVerify`: no log line);
  - A7 via `push.default=matching` (no common heads);
  - A11 (`--atomic` against `receive.advertiseAtomic=false`: hook logged, then
    `ATOMIC_PUSH_UNSUPPORTED` / git exit 128);
  - A15 (empty peer: hook logged, then `PUSH_NO_REFS_IN_COMMON` / git exit 1, both peers still
    empty).
- `test/integration/push-ambiguous-source-interop.test.ts`:
  - B1 and B2 (refused, peers unchanged);
  - B3 (full name pushes, peers equal);
  - B12 (`dup:x main:y`: nothing sent, the hook log empty in both);
  - B12c (both lines, in order);
  - B14b (only the source line);
  - B6b and B20 (one-level ref beside a branch: the branch is pushed, peers equal);
  - B6g (one-level + tag: the tag's commit) and B8b (one-level + `refs/remotes/dup`: its commit);
  - B10e (`HEAD` ambiguous);
  - C1 (`push.default=current`, `dst refspec refs/heads/main matches more than one`).

### Mutation

Narrowed Stryker buckets on `push-explicit-match.ts` (its own suite plus the property sibling)
and `push.ts` (`push.test.ts`). Survivors to look for first:

- the `isPushCandidate` offset (`REFS_PREFIX.length`): a test with `refs/a` vs `refs/a/b`
  kills it;
- the `kind` checks in the collector;
- the order of `assertRefsInCommon` against `assertSendable`: the A13 row is reproduced in a
  unit test with a sha256-advertising empty peer.

## Out of scope

- The `:` matching refspec in `opts.refspecs`: tsgit refuses it as `REFSPEC_INVALID` while git
  accepts it (A7). Refspec grammar, not this seam.
- Expression sources (`dup~0`, `dup^{commit}`, `main~0`, B9–B9e) and the "destination is not
  a full refname" refusal. tsgit has no object-name sources for push. The only change here is
  that their `INVALID_REF` now comes before connecting.
- B6e/B6f: a one-level source with a short or missing destination. git refuses
  (`cannot be resolved to branch` / not a full refname); tsgit pushes. This belongs to the
  object-name-source family above.
- `:.have` / `main:.have` (the other 32.16 ledger row): refspec grammar, not touched here.
- Two weak local matches (`refs/remotes/dup` + `refs/remotes/dup/HEAD`). The files backend
  cannot hold both (D/F conflict), so it was not pinned. `refspecMatches` already treats them
  as ambiguous.
- An advertisement made only of `.have` lines (alternates) under a matching push: not probed.
  To prove it, use a peer whose `objects/info/alternates` points at a repository with refs and
  that has no refs of its own, then compare `push.default=matching` on both tools.
