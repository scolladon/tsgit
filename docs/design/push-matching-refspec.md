<!-- cspell:ignore refname -->
# Design — push-matching-refspec

> Brief: backlog 32.103. `push` refuses the matching refspec `:` (and `+:`), which git accepts
> and documents as "push matching branches". `parseRefspec` throws `REFSPEC_INVALID`
> "destination must not be empty" before any plan is built. `push-refspecs.ts` already plans and
> expands a `matching` plan for `push.default=matching`, but explicit `opts.refspecs` never reach
> it. This doc re-pins the brief's three rows and the cases around them against git 2.56.1 and
> tsgit main 92a8f74d. It then designs how `:` and `+:` enter the existing matching path,
> alone or beside explicit refspecs.
>
> Status: draft → self-reviewed ×3 → decision candidates open.

## Context

### Pinning setup

Every row was pinned against git 2.56.1 (macOS APFS, arm64). Each scenario ran in its own
`mktemp -d` throwaway with `env -i PATH HOME=<tmp>/home GIT_CONFIG_NOSYSTEM=1
GIT_CONFIG_GLOBAL=<tmp>/gitconfig`, where the config holds only `[user]`. Every git call also
had `-c commit.gpgsign=false -c tag.gpgsign=false -c gc.auto=0`, and author and committer dates
were pinned to `1700000000 +0000`. The base repository has `main` at two commits
(`c1` = `28ca71a`, `c2` = `c781c82`) and `other` at `c1`. A diverged `c3` = `78e1718` (parent
`c1`) is built with `commit-tree` + `update-ref` where a row needs a non-fast-forward. Each
scenario has two bare peers, seeded alike from the base: `peer.git`, served to tsgit by
`git http-backend` (`test/integration/http-backend-transport.ts`, `origin` =
`https://example.com/peer.git`), and `twin.git`, reached by git over a local path. Each tool
pushes from its own clone of the base. Both clones have a recorder `pre-push` hook that appends
`ARGS $1 $2` and then its stdin to `<clone>.hook.log`.

tsgit ran from this worktree through the transpile hook:
`<node-bin> --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs <probe>.ts`.
The probe calls `push(ctx, { remote: 'origin', ...opts })` with a `ctx.logger` that records
`error`/`warn`. Each row snapshots, for both clones: `for-each-ref` (heads, tags,
`refs/remotes/origin/*`), every `refs/remotes/origin/*` reflog entry (old → new | message), and
the hook log. It also snapshots both peers' `for-each-ref`. Lesson 073 asks for exactly this
set, because a push writes the peer, the tracking refs and their reflogs, and fires the hook.

The brief's three rows (M1, M2, M3) were each run twice, and git gave the same output both times.

### Lesson 033 re-pin

The loci the brief names are still there on main 92a8f74d:

- `parseRefspec` (`src/application/commands/internal/refspec.ts`) throws
  `refspecInvalid(raw, 'destination must not be empty')` for `:` and `+:`.
- `planPushRefspecs` (`src/application/commands/internal/push-refspecs.ts`) maps every
  `opts.refspecs` entry through `parseRefspec` into `{ kind: 'explicit' }`, so `:` never reaches
  `{ kind: 'matching' }`.
- `finalizePushRefspecs` expands `matching` to `<b>:<b>` for each local `refs/heads/<b>` that
  the peer advertises under `refs/heads/`. It always uses `force: 'normal'`, because it calls
  `parseRefspec(`${branch}:${branch}`)`.
- `assertRefsInCommon` (`src/application/commands/push.ts`) already refuses
  `PUSH_NO_REFS_IN_COMMON { url }`. It does so after `runPrePushHook` and before
  `assertSendable`, for `plan.kind === 'matching'` only (ADR-1311).

The brief's account of git holds. One part of it is already shipped: `push.default=matching`
against an empty peer (M3b) matches git on main.

### Pinned matrix M — `:` / `+:` alone

`H(… | ∅)` means the hook ran with `origin <url>` and empty stdin. `H(… | L)` means it ran with
stdin line(s) `L`, written as `<local-ref> <local-oid> <remote-ref> <remote-oid>` with short
oids. "tracking" is the clone's `refs/remotes/origin/<b>` and its reflog.

| # | Setup (peer / local) | Command | git 2.56.1 | tsgit main |
|---|---|---|---|---|
| M1 | peer `main=c2` / `main=c2` | `push origin :` | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `REFSPEC_INVALID { raw: ':' }`, no hook |
| M1t | M1, local `refs/remotes/origin/main` deleted first | `push origin :` | as M1; tracking `main` **recreated**, reflog `0000000 → c781c82 \| update by push` | `REFSPEC_INVALID`, tracking stays absent |
| M2 | peer `other=c1` only / `main=c2` only (no common head) | `push origin :` | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `REFSPEC_INVALID` |
| M3 | peer empty | `push origin :` | `H(… \| ∅)`, `No refs in common and none specified; doing nothing.` / `Perhaps you should specify a branch.` / `fatal: the remote end hung up unexpectedly` / `error: failed to push some refs to '<url>'`, exit 1; tracking and peers untouched | `REFSPEC_INVALID` |
| M3b | peer empty, `push.default=matching` | `push origin` | as M3 | **already matches**: hook, then `PUSH_NO_REFS_IN_COMMON { url }` |
| M3c | peer empty | `push --no-verify origin :` | no hook; M3's lines, exit 1 | `REFSPEC_INVALID` |
| M3d | peer empty | `push origin +:` | as M3 | `REFSPEC_INVALID { raw: '+:' }` |
| M3e | peer empty, hook exits 1 | `push origin :` | `H(…)`, only `error: failed to push some refs`, exit 1 (the hook fails before the refusal; no "No refs" line) | `REFSPEC_INVALID` |
| N2 | peer empty | `push --atomic origin :` | `H(… \| ∅)`, M3's lines, exit 1 | `REFSPEC_INVALID` |
| M4 | peer `main=c1, other=c1` / `main=c2, other=c1, solo=c1` | `push origin :` | `H(… \| main c2 main c1)`, `main -> main` fast-forward, exit 0; `other` up to date, `solo` not pushed | `REFSPEC_INVALID` |
| M5a | peer `main=c2` / `main=c3` (diverged) | `push origin :` | `H(… \| ∅)`, `! [rejected] main -> main (non-fast-forward)`, exit 1 | `REFSPEC_INVALID` |
| M5b | as M5a | `push origin +:` | `H(… \| main c3 main c2)`, `+ c781c82...78e1718 main -> main (forced update)`, exit 0; tracking `c781c82 → 78e1718 \| update by push` | `REFSPEC_INVALID` |
| M5c | as M5a | `push --force origin :` | as M5b | `REFSPEC_INVALID` |
| M5d | peer `main=c2, other=c1` / `main=c3, other=c2` | `push origin :` | `H(… \| other c2 other c1)`, `other` pushed, `main` rejected non-fast-forward, exit 1; tracking `other 28ca71a → c781c82` | `REFSPEC_INVALID` |
| Q1 / Q2 | as M5a | `push origin : +:` / `+: :` | as M5b (forced) in both orders | `REFSPEC_INVALID` |
| M6e | peer empty | `push origin : :` | as M3 | `REFSPEC_INVALID` |
| M7 | peer `main=c2, tag v1=c1` / `main=c2, tag v1=c2` | `push origin :` | `H(… \| ∅)`, `Everything up-to-date`; peer tag unchanged | `REFSPEC_INVALID` |
| M7b | peer `tag v1=c1` only / tag `v1=c2` | `push origin :` | `H(… \| ∅)`, `Everything up-to-date`, exit 0 | `REFSPEC_INVALID` |
| M9 | peer `main=c1` / detached `HEAD=c2`, `main=c2` | `push origin :` | `H(… \| main c2 main c1)`, `main` pushed, exit 0 | `REFSPEC_INVALID` |
| N1 | M9's peer, `push.default=nothing` | `push origin :` | `main` pushed, exit 0 | `REFSPEC_INVALID` |
| O4 | peer `a=c1, main=c1` / `a=c2, main=c2` | `push origin :` | `H(… \| a …, main …)`, both pushed in advertisement order | `REFSPEC_INVALID` |

### Pinned matrix X — `:` beside explicit refspecs

| # | Setup (peer / local) | Command | git 2.56.1 | tsgit main |
|---|---|---|---|---|
| M6 | peer empty / `main=c2` | `push origin : main:refs/heads/y` | `H(… \| main c2 y 0…)`, `* [new branch] main -> y`, exit 0; tracking `y` created. **No "No refs" refusal** | `REFSPEC_INVALID` |
| M6b | peer `main=c1` | `push origin : main:refs/heads/y` | `H(… \| main→main, main→y)` in that order; both pushed, exit 0 | `REFSPEC_INVALID` |
| O2 | as M6b | `push origin main:refs/heads/y :` | as M6b, same hook order (remote-ref order, not refspec order) | `REFSPEC_INVALID` |
| M6c | peer empty | `push origin : :refs/heads/nope` | `H(… \| (delete) 0… nope 0…)`, `- [deleted] nope`, exit 0 (no refusal) | `REFSPEC_INVALID` |
| M6d | peer `main=c1` | `push origin : main` | one update `main -> main`, exit 0 | `REFSPEC_INVALID` |
| M6h / O1 | peer `main=c2, other=c1` / `main=c2, other=c1` | `push origin : other:refs/heads/main` (and the reverse order) | `H(… \| ∅)`, `! [rejected] other -> main (non-fast-forward)`, exit 1. The matching `main -> main` (up to date) is **not** attempted: the explicit entry owns `refs/heads/main` | `REFSPEC_INVALID` |
| M6i | peer `main=c2` / `main=c3` | `push origin : +main` | forced, as M5b | `REFSPEC_INVALID` |
| S1 | peer `main=c2, other=c1` / `main=c2, other=c2`, tracking `main` deleted first | `push origin : :refs/heads/other` | `H(… \| (delete) 0… other c1)`, `- [deleted] other`, exit 0. The matching `other` update is **not** sent: the explicit delete owns it. Tracking `other` deleted; tracking `main` recreated (`update by push`) | `REFSPEC_INVALID` |
| R1 / R2 / R3 | peer `main` (its `HEAD`) | `push origin : :refs/heads/main` (either order; R3 with `main` up to date) | hook stdin holds only the delete line; `! [remote rejected] main (deletion of the current branch prohibited)`, exit 1 | `REFSPEC_INVALID` |
| R4 | peer `refs/heads/main` + `refs/tags/main` | `push origin : main:main` | `error: dst refspec main matches more than one`, exit 1, **no hook** | `REFSPEC_INVALID` |

### Pinned matrix U — unchanged neighbours (regression rows)

| # | Command | git 2.56.1 | tsgit main |
|---|---|---|---|
| M8 | `push origin :refs/heads/other` (peer `main, other`) | `H(… \| (delete) …)`, `- [deleted] other` | matches |
| P1 | `push origin :refs/heads/nope` to an empty peer | `H(… \| (delete) 0… nope 0…)`, exit 0 | matches |
| P3 | `push origin main` to an empty peer | `* [new branch]`, exit 0 | matches |
| O3 | `push origin main:refs/heads/y z` (peer `main, z`) | hook stdin `z` then `y` (remote-ref order) | matches |
| M10 / M10b / P2 | `push origin ::` / `+` / `main:` | `fatal: invalid refspec '<raw>'`, exit 128, no hook | `REFSPEC_INVALID` with the raw spec: matches (code ↔ exit 128) |
| F1 / F2 | `git fetch origin :`, and `remote.<n>.fetch = :` + `git fetch` | `* branch HEAD -> FETCH_HEAD`, exit 0 | not a push path, see Q5 |

### Answers to the brief's questions

1. **`+:` forces every matched ref** (M5b). `--force :` does the same (M5c). When `:` and `+:`
   are both written, the force wins in either order (Q1, Q2). An explicit `+main` beside `:`
   forces `main` (M6i).
2. **pre-push fires** on every row that gets past ref matching, with empty stdin when nothing
   moves: M1, M2, M7b, and the no-refs rows M3, M3d, M6e and N2. A failing hook wins over the
   no-refs refusal (M3e). `--no-verify` skips the hook and still refuses (M3c). A refused
   explicit destination stops the push before the hook (R4).
3. **`push.default=matching` against an empty peer** exits 1 with the same lines (M3b), and tsgit
   main already matches it (hook, then `PUSH_NO_REFS_IN_COMMON`). The existing gate is the
   one `:` must reach.
4. **Mixed refspecs.** Any explicit entry, including a delete of a missing ref, prevents the
   no-refs refusal (M6, M6c). Explicit entries are matched first, and each one claims its
   resolved destination. The matching expansion then skips every local branch whose
   `refs/heads/<b>` an explicit entry claimed, whether that entry is an update, a delete or a
   forced update (M6d, M6h/O1, M6i, S1, R1–R3). Refspec order does not change the outcome
   (O1, O2). An explicit destination refusal fires before the hook, as without `:` (R4).
5. **Other `parseRefspec` callers.** The function from `refspec.ts` is also called by
   `remoteAdd` (`src/application/commands/remote.ts`, to validate `input.fetch`),
   `push-sources.ts` (`checkSource`) and `finalizePushRefspecs`. `fetch` and `branch` use a
   different parser, `internal/ref-spec.ts`. The design leaves `parseRefspec` unchanged
   (DC-1 A), so no fetch path is affected. git fetch with `:` was pinned only for the record
   (F1/F2).
6. **Tags and other non-heads are never matched** (M7, M7b). Only `refs/heads/` on both sides
   counts. `finalizePushRefspecs` already filters on `HEADS_PREFIX`.
7. **`:dst` deletes are unchanged** (M8, P1). `:` and `+:` are recognised only as the exact
   strings, before any delete parse.

### Where git dies on "No refs in common" (lesson 074)

The probes place it after the hook (M3, M3e) and before the send gates (N2 here; A13 in
`docs/design/push-up-to-date-hook-ambiguous-src.md`). It writes no state: the tracking refs,
their reflogs and both peers are byte-identical before and after (M3 snapshot). git then drops
the connection (`fatal: the remote end hung up unexpectedly`). The condition is that git's
remote-ref list is empty once the refs are matched. Each source that can add to that list was
probed:

| Writer into git's remote-ref list | Can it be empty-making? | Row |
|---|---|---|
| advertised refs | empty peer only | M3 |
| an explicit update/create | adds a ref | M6, P3 |
| an explicit delete, even of a missing ref | adds a ref | M6c, P1 |
| a matching entry | only claims already-advertised refs, never adds | M2, M6e |

This is lesson 072's list. The check git always runs can trip only when the plan has a matching
entry, no explicit entry, and no advertised ref. `explicit` and `fixed` plans always carry at
least one explicit entry and can never trip it, so gating on "matching plan without explicit
entries" is faithful. `ADR-1311` already places `assertRefsInCommon` at the die point. Only its
condition changes.

### Gaps (verdicts under doctrine)

| Id | Gap | Rows | Verdict |
|---|---|---|---|
| G-a | `:` / `+:` refused at parse | M1–M9, Q1/Q2, X-matrix | the brief |
| G-b | a matching expansion never carries the `+` force | M5b, Q1/Q2 | same seam (`finalizePushRefspecs`). Without it, `+:` would be accepted and still reject M5b; D-5 |
| G-c | the no-refs gate keys on `kind === 'matching'` and would refuse M6/M6c once `:` mixes with explicit entries | M6, M6c | same function the change edits; D-3/D-5 |
| G-d | an explicit destination does not exclude the matching expansion for that branch | M6d, M6h, S1, R1 | new behaviour the change introduces; designed in, not a gap on main |

No gap was found outside the perimeter that needs filing (see "Out-of-perimeter" below).

### Code map (names, not line numbers)

`src/application/commands/internal/push-refspecs.ts`:

- `PushRefspecPlan`: the internal union `explicit | fixed | matching`. The `matching` variant
  changes shape (DC-2).
- `planPushRefspecs(config, opts, head)`: the explicit branch splits out `:` / `+:` (DC-1).
- `finalizePushRefspecs(plan, adv, localHeads)`: gains the claimed destinations and the plan's
  force. Its signature changes (§2).
- `fixedPlan`, `planCurrent`, `planUpstream`, `planSimple`: no change.

`src/application/commands/internal/push-sources.ts`:

- `matchPushSources(ctx, plan, url)`: the `plan.kind === 'matching'` early return becomes "no
  written entry", so the explicit entries beside `:` get the source pass (B-matrix behaviour of
  ADR-1309).
- `CheckedPlan { plan, local, sources }`: `sources` is index-aligned with `plan.written` /
  `plan.refspecs`. No change.
- `NO_LOCAL_REFS`: kept for the no-written case.

`src/application/commands/push.ts`:

- `targetRefspecs(ctx, checked, adv, url)`: explicit targets first, expansion second (§2).
- `matchExplicitTargets(ctx, refspecs, checked, adv, url)`: now receives
  `checked.plan.refspecs` only. Today it receives the finalised list and passes matching
  entries through, because `checked.sources[at]` is `undefined` for them.
- `matchingLocalHeads(ctx, plan)`: no change.
- `assertRefsInCommon(plan, adv, url)`: the condition changes (§3).
- `negotiateAndSend`, `runPrePushHook`, `resolveAllRefspecs`, `inRemoteOrder`, `isForced`,
  `updateUpToDateTracking`: no change. Matched entries carry `force`, `isForced` reads
  `parsed.force`, and remote-ref order is already git's (O3, O4).

Unchanged on purpose: `src/application/commands/internal/refspec.ts` (`parseRefspec`, and
its unit row asserting `:` → `REFSPEC_INVALID`), `src/application/commands/remote.ts`
(`remoteAdd`), `src/application/commands/internal/ref-spec.ts`.

Docs: `docs/use/commands/push.md`. Update the summary line, the `refspecs` option row, the
`push.default` `matching` bullet ("or `:` / `+:` in `refspecs`") and the
`PUSH_NO_REFS_IN_COMMON` entry ("a matching push, `push.default=matching` or `:`/`+:` with no
other refspec, and the peer advertises no ref").

### Constraining ADRs, doctrine, lessons

- ADR-226 (faithfulness). ADR-249: no new display output; git's lines are rebuilt in the interop
  test from `PUSH_NO_REFS_IN_COMMON { url }`, `pushedRefs` and the logger.
- ADR-1309 (source pass before connecting), ADR-1311 (no-refs refusal after the hook, before the
  gates; its context already names `:`), ADR-1312 (default destinations through the explicit
  matcher).
- ADR-1170 (filing bar, net-zero cap). D-3, D-5 (fold G-b, G-c), D-6 (commit type).
- Lessons 033 (re-pin above), 072 (writer list above), 073 (snapshot set), 074 (die point
  above), 011 (no call-count spies).

## Requirements

1. **R1 (G-a).** `opts.refspecs` entries equal to `:` or `+:` select the matching plan. Any
   other entry parses as today. `push.default` does not steer the plan, even when it is `nothing` (N1); its value is still
   validated eagerly, as today.
   A detached HEAD is accepted (M9).
2. **R2 (G-b).** Each matched entry is `{ src: refs/heads/<b>, dst: refs/heads/<b>, force,
   isDelete: false }`. `force` is `'force'` iff at least one written matching entry is `+:`
   (M5b, Q1, Q2). `opts.force` keeps forcing every entry (M5c).
3. **R3.** Explicit entries written beside `:` go through the source pass before connecting and
   the destination matcher after discovery, exactly as without `:`, including the R4 refusal
   before the hook.
4. **R4 (G-d).** The matching expansion is local `refs/heads/*` ∩ advertised `refs/heads/*`
   minus every destination an explicit entry resolved to (update, create or delete). Only
   heads are matched (M7, M7b).
5. **R5 (G-c).** `PUSH_NO_REFS_IN_COMMON` fires iff the plan is matching, carries no explicit
   entry, and the advertisement holds no ref. Its place is unchanged: after the hook (M3, M3e),
   also under `noVerify` (M3c), and before the hash/`signed`/`atomic` gates (N2). No state is
   written.
6. **R6.** Unchanged rows stay green: the U-matrix, every `push.default=matching` row, and
   `parseRefspec`'s own unit contract.

## Design

### 1. Planning (DC-1 A, DC-2 A)

```ts
// push-refspecs.ts
const MATCHING_REFSPEC = ':';
const FORCED_MATCHING_REFSPEC = '+:';

const isMatchingRefspec = (written: string): boolean =>
  written === MATCHING_REFSPEC || written === FORCED_MATCHING_REFSPEC;

export type PushRefspecPlan =
  | { readonly kind: 'explicit'; readonly refspecs: ReadonlyArray<ParsedRefspec>; readonly written: ReadonlyArray<string> }
  | { readonly kind: 'fixed'; readonly refspecs: ReadonlyArray<ParsedRefspec>; readonly written: ReadonlyArray<string> }
  | {
      readonly kind: 'matching';
      /** `'force'` when any written matching entry is `+:`. */
      readonly force: Force;
      /** The explicit entries written beside `:`, in written order; empty for `push.default=matching`. */
      readonly refspecs: ReadonlyArray<ParsedRefspec>;
      readonly written: ReadonlyArray<string>;
    };

const planExplicit = (all: ReadonlyArray<string>): PushRefspecPlan => {
  const written = all.filter((spec) => !isMatchingRefspec(spec));
  const refspecs = written.map(parseRefspec);
  const matching = all.filter(isMatchingRefspec);
  if (matching.length === 0) return { kind: 'explicit', refspecs, written };
  const force: Force = matching.includes(FORCED_MATCHING_REFSPEC) ? 'force' : 'normal';
  return { kind: 'matching', force, refspecs, written };
};
```

`planPushRefspecs` calls `planExplicit(opts.refspecs)` where it builds the explicit plan today.
`push.default=matching` returns
`{ kind: 'matching', force: 'normal', refspecs: [], written: [] }`. A malformed sibling
(`: a:b:c`) still throws `REFSPEC_INVALID` from `parseRefspec` while planning, before any
connection. This matches git's exit 128 (M10).

### 2. Expansion after the explicit matcher (R3, R4)

```ts
// push-refspecs.ts
export const finalizePushRefspecs = (
  plan: PushRefspecPlan,
  explicit: ReadonlyArray<ParsedRefspec>,   // plan.refspecs once matchExplicitTargets resolved them
  adv: Advertisement,
  localHeads: ReadonlyArray<RefName>,
): ReadonlyArray<ParsedRefspec> => {
  if (plan.kind !== 'matching') return explicit;
  const claimed = new Set(explicit.map((parsed) => parsed.dst));
  const advertisedHeads = /* as today */;
  const matched = localHeads
    .filter((branch) => advertisedHeads.has(branch) && !claimed.has(branch))
    .map((branch) => ({ force: plan.force, src: branch, dst: branch, isDelete: false }));
  return [...explicit, ...matched];
};

// push.ts
const targetRefspecs = async (ctx, checked, adv, url) => {
  const explicit = matchExplicitTargets(ctx, checked.plan.refspecs, checked, adv, url);
  const localHeads = await matchingLocalHeads(ctx, checked.plan);
  return finalizePushRefspecs(checked.plan, explicit, adv, localHeads);
};
```

The exclusion runs on resolved destinations, not on what was written. A short delete
(`:other`) keeps its as-written `dst` until `deleteOutcome` resolves it to `refs/heads/other`.
Only the resolved name can be compared with a `refs/heads/<b>` expansion. Explicit entries come
first, so `checked.sources[at]` stays aligned. `resolveAllRefspecs` → `inRemoteOrder` then puts
everything into git's remote-ref order (O2, O4). Matched entries are always advertised, so
their rank is finite and they never fall among the created refs.

### 3. The no-refs gate (R5)

```ts
const assertRefsInCommon = (plan: PushRefspecPlan, adv: Advertisement, url: string): void => {
  if (plan.kind !== 'matching' || plan.refspecs.length > 0) return;
  // … unchanged: HAVE_LINE and capabilities^{} are not refs
};
```

It is called at the same place (`negotiateAndSend`, after `runPrePushHook`, before
`assertSendable`).

### 4. Source pass

`matchPushSources` returns `{ plan, local: NO_LOCAL_REFS, sources: [] }` when
`plan.written.length === 0` (`push.default=matching`, a bare `:`, `: :`). Otherwise it runs
the existing pass over `plan.written`, whatever the kind.

### 5. Public API and commit type

| Change | Surface | Type |
|---|---|---|
| `:` / `+:` accepted | `push` returns or throws a git-faithful code where it threw `REFSPEC_INVALID` | not D-3's case (no returning call starts throwing); D-6 → `fix(push):` |
| `PushRefspecPlan`, `finalizePushRefspecs` | `internal/`, not exported from the package | none |
| Error codes | none added; `PUSH_NO_REFS_IN_COMMON` reused | none |

`reports/api.json` changes only if a doc comment on an exported symbol changes (`PushOptions`
`refspecs`). Regenerate it if it does. The net-zero cap is untouched: the change adds no public
item and files no backlog entry.

### 6. Cost

A plan with written entries reads the local refs once more in the source pass. git does the
same (`get_local_heads`). A bare `:` adds `matchingLocalHeads`' `enumerateRefs`, which
`push.default=matching` already pays. Building `claimed` is O(explicit). Nothing is added per
object, so no bench row (D-7 not triggered).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-1 | Where `:` / `+:` is recognised | A: in `planPushRefspecs`, on the exact written strings, before `parseRefspec`; `parseRefspec` unchanged · B: `parseRefspec` returns a new `isMatching` shape · C: a new `parsePushRefspec` returning `{ kind: 'refspec', parsed } \| { kind: 'matching', force }`, used by the planner only | A | `:` is push-only grammar (git's `matching` flag lives on the push refspec item). B leaks it into every `ParsedRefspec` consumer: `remoteAdd` would accept `fetch: ':'`, and `checkSource`, `finalizePushRefspecs` and `locateRefspec` would each need a branch for a refspec with no src and no dst. C is A with a wrapper type that has one caller |
| DC-2 | Plan shape for mixed refspecs | A: the `matching` variant carries `force` plus the explicit `refspecs`/`written` written beside it · B: `explicit` gains an optional `matching?: Force`, and `push.default=matching` keeps `{ kind: 'matching' }` · C: collapse the union into one record `{ refspecs, written, matching: Force \| undefined }`; no consumer tells `explicit` from `fixed` (grep: only `kind === 'matching'` is tested) | A | A keeps one matching path for both entry points (`push.default=matching` = A with empty lists), and the three `kind` checks keep their meaning. B makes two matching paths that `finalize`, `assertRefsInCommon` and `matchingLocalHeads` must each handle. C is the cleanest type, but it rewrites every planner and test row for no behaviour |

### Settled by doctrine or pins, not candidates

The brief named four candidates. Two are settled by pins and one by an existing ADR:

| Point | Settled by |
|---|---|
| Refusal code and data for the no-refs row: reuse `PUSH_NO_REFS_IN_COMMON { url }` | ADR-1311, whose context names `:` explicitly; M3, M3d, M6e |
| `+:` forces every matched ref; force wins across several matching entries | M5b, M5c, Q1, Q2 |
| pre-push on the no-refs row: runs (unless `noVerify`), a failing hook wins, refusal also under `noVerify` | M3, M3c, M3e; ADR-1311 placement |
| The no-refs refusal does not fire when any explicit entry is written | M6, M6c; writer list above (lesson 072) |
| An explicit entry's resolved destination excludes that branch from the expansion | M6d, M6h, O1, S1, R1–R3 |
| Only `refs/heads/` is matched | M7, M7b |
| `fix(push):` without `!` | D-6 |
| No bench row | §6, D-7 not triggered |

## Test strategy

Red first for each part, then the fix.

### Unit

- `test/unit/application/commands/internal/push-refspecs.test.ts`:
  - `planPushRefspecs`:
    - `[':']` → `{ kind: 'matching', force: 'normal', refspecs: [], written: [] }`;
    - `['+:']` → `force: 'force'`;
    - `[':', '+:']` and `['+:', ':']` → `'force'`;
    - `[':', 'main:refs/heads/y']` → matching with one explicit entry and `written` without `:`;
    - `[':', ':refs/heads/x']` keeps the delete;
    - `[':', 'a:b:c']` → `REFSPEC_INVALID { raw: 'a:b:c' }`;
    - `push.default=nothing` + `[':']` → matching (no `PUSH_DEFAULT_NOTHING`);
    - detached HEAD + `[':']` → matching;
    - `push.default=matching` rows updated to the new shape.
  - `finalizePushRefspecs` (existing "Given a matching refspec plan" block, rows adapted to the
    new `explicit` parameter):
    - `force: 'force'` propagates to every expansion;
    - a claimed `refs/heads/main` (update, and delete) is skipped;
    - explicit entries come first and are returned unchanged;
    - non-matching plans return `explicit` unchanged;
    - tags are never expanded.
- `push-refspecs.properties.test.ts` (new sibling; lens 2, an aggregator over local heads,
  advertisement and claims), `numRuns` 100:
  - every expansion is in `localHeads ∩ advertisedHeads \ claimed`;
  - every expansion carries `plan.force`;
  - adding a claim never adds an expansion;
  - the result always starts with `explicit`, in order.
- `test/unit/application/commands/push.test.ts` (memory context, `fakeServer`,
  `MemoryHookRunner`; assertions on `hooks.calls` contents and `requests`, never on spy counts):
  - `refspecs: [':']` with `seedNothingToSend({ advertised: 'empty' })` →
    `PUSH_NO_REFS_IN_COMMON` after one hook call. The same with `noVerify` gives no call. The
    same with `atomic` without the capability still gives `PUSH_NO_REFS_IN_COMMON`;
  - `[':', 'main:refs/heads/y']` against an empty advertisement → `y` created, no refusal;
  - `[':', ':refs/heads/nope']` against an empty advertisement → the delete is sent;
  - `['+:']` with a non-fast-forward advertised `main` → `forced`, no rejection; `[':']` →
    `non-fast-forward`;
  - `[':', 'other:refs/heads/main']` → only the `other → main` entry is judged;
  - `[':', 'main:main']` with `refs/heads/main` + `refs/tags/main` advertised →
    `PUSH_REFSPEC_UNMATCHED`, no hook call;
  - existing "push — matching mode" rows unchanged.

### Interop

New `test/integration/push-matching-refspec-interop.test.ts`. It mirrors
`push-pre-push-nothing-to-send-interop.test.ts` (http-backend `peer.git` for tsgit, `twin.git`
over a path for git, seeded alike). Each row carries `tsgitOpts` and `gitArgs`. The snapshot
helper (lesson 073) reads, for both clones: `for-each-ref` over `refs/heads`, `refs/tags`,
`refs/remotes/origin`; each `refs/remotes/origin/*` reflog as `(old, new, subject)`, compared
across tools without ident and timestamp; and the hook log with the URL argument replaced. It
also reads both peers' `for-each-ref`. git's stderr lines are checked with `toContain` against
the line rebuilt from tsgit's code/data. Rows: M1, M1t, M2, M3, M3c, M3d, M3e, M4, M5a, M5b, M5d,
M5c, Q1, M6, M6b, M6c, M6h, S1, M7, M9, R4, N1. M8/P1 are already covered by
`push-delete-interop.test.ts`. M3b stays in the nothing-to-send suite.

### Mutation

Narrowed Stryker buckets: `push-refspecs.ts` (its own suite plus the property sibling) and
`push.ts` (`push.test.ts`). Survivors to look for first:

- `isMatchingRefspec`'s two literals: the `[':']` and `['+:']` planner rows kill them;
- `includes(FORCED_MATCHING_REFSPEC)` → `true`/`false`: Q1 and M5a;
- `!claimed.has(branch)`: M6h;
- `plan.refspecs.length > 0` → `>= 0`/`true`: M3 vs M6;
- the existing `MethodExpression` equivalence comment on `advertisedHeads` must be re-checked,
  because `claimed` changes what is queried.

## Out of scope

- `parseRefspec`'s `:` refusal for `remoteAdd({ fetch: ':' })`. git takes `remote.<n>.fetch = :`
  (F2), but `remote add` has no raw fetch-spec option. Below the filing bar (rare
  configuration), recorded as an out-of-scope impact of this run.
- `fetch({ refspecs: [':'] })` returns `updatedRefs: []`, where git writes `HEAD` to
  `FETCH_HEAD` (F1). Not probed byte-for-byte. To prove it, compare `.git/FETCH_HEAD` after both
  tools fetch `:` from the same peer.
- Configured `remote.<name>.push` refspecs (`push = :`): tsgit's planner does not read them.
  This is a feature gap, not touched here.
- `--force-with-lease` combined with `:`: not probed. The lease applies per resolved entry
  through the unchanged `judgeUpdate`.
