# Plan — push-matching-refspec

> Source: design doc docs/design/push-matching-refspec.md · Rulings: ADR-1332 (DC-1 A: `:` / `+:`
> are recognised in `planPushRefspecs` on the exact written strings; `parseRefspec` is
> unchanged), ADR-1333 (DC-2 A: the `matching` plan variant carries `force` plus the explicit
> `refspecs` / `written` beside it; `push.default=matching` is that variant with empty lists).
> ADR-1311 already places `assertRefsInCommon` after the hook and before the send gates; only its
> condition changes. Out of scope, no part touches them: `remoteAdd({ fetch: ':' })`,
> `fetch({ refspecs: [':'] })`, configured `remote.<name>.push` refspecs, `--force-with-lease`
> beside `:`.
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
2-level `describe('Given …, When …')` shortcut when one expectation lives under the When);
check:test-pyramid requires exactly that nesting. `// Arrange` / `// Act` / `// Assert`. The
system under test is the FUNCTION, bound to `sut` (`const sut = push;` then `await sut(…)`);
never bind `sut` to a result (the test-pyramid check `sutBindsResult` fails). A free pure
function (`planPushRefspecs`, `finalizePushRefspecs`) may be called directly with its output in
`result`, as the existing push-refspecs.test.ts rows do. A `describe.each` / `it.each` table is a
named `const` declared above the call (`const ROWS: ReadonlyArray<Row> = [...]`); an inline
`describe.each<{…}>([…])` is flagged. Error data is asserted on `.data` with `toEqual` on the
whole object (code AND data) via `.catch((err: unknown) => err)`, never `toThrow(Class)` alone.
No call-count spies (lesson 011): assert on `hooks.calls` contents, `requests`, `pushedRefs`,
peer refs and tracking refs. No ADR / backlog / design-row ids (M3, G-b, DC-2, 32.103 …) in
source or test text — describe the situation in words. No suppression comments of any kind
(`@ts-ignore`, `biome-ignore`, `v8 ignore`, new `Stryker disable`). Two `Stryker disable`
comments already exist on the touched code (push-refspecs.ts `finalizePushRefspecs`
`advertisedHeads` line; push.ts `matchingLocalHeads`): keep each line verbatim with the
statement it annotates — their equivalence arguments still hold (membership is queried only for
`localHeads`; `finalizePushRefspecs` still ignores `localHeads` unless the plan is `matching`).
Paths in unit tests that touch the real filesystem are built with `node:path`; the memory-context
`trackingRef` from `seedNothingToSend` is reused as is. 100% coverage; every conjunct of a new
guard gets its own row. Functions under 20 lines, early returns, no boolean parameters, named
constants for literals (`':'`, `'+:'`, git's message stems).

TDD discipline. Write each RED, run it, see it fail for the stated reason, then write the code.
A test that already passes at its step is a GUARD (say why), never RED. An interop row is seen
red before the code that turns it green.

Tooling. Implementer agents have no MCP tools: read with `sed -n` line ranges, edit with Edit.
The rtk hook rewrites `grep` / `cat` / `npx vitest --version`; use `rtk proxy grep …` for raw
grep and keep the gate commands as written. A command whose output may pass ~100 lines writes
to a scratch file; read back only the lines that matter. Line numbers below are approximate
(verified on 46f5cb3c); re-locate by symbol name.

Probe protocol (any extra git or tsgit probe). Run in a `mktemp -d` throwaway, never the
worktree: `GIT_*` scrubbed, `HOME` = a fresh temp dir, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C`,
`commit.gpgsign=false`, `tag.gpgsign=false`. tsgit probe: a `run.mjs` importing
`<worktree>/src/index.node.ts`, run as
`node --no-experimental-strip-types --import <worktree>/tooling/register-typescript-hooks.mjs run.mjs`
(the transpile hook; never the Node type stripper). macOS has no `timeout`.

### Code map today

| File | Symbol | Today |
|---|---|---|
| src/application/commands/internal/push-refspecs.ts | `PushRefspecPlan` (~28) | `explicit { refspecs, written }` \| `fixed { refspecs, written }` \| `{ kind: 'matching' }` (no payload) |
| same | `planPushRefspecs(config, opts, head)` (~71) | first branch: `opts.refspecs` non-empty → `{ kind: 'explicit', refspecs: opts.refspecs.map(parseRefspec), written: opts.refspecs }` (`:` throws `REFSPEC_INVALID { raw: ':', reason: 'destination must not be empty' }` here); `push.default=matching` → `{ kind: 'matching' }` (~88) |
| same | `finalizePushRefspecs(plan, adv, localHeads)` (~200) | non-matching → `plan.refspecs`; matching → `localHeads ∩ advertised refs/heads/*`, each `parseRefspec(`${b}:${b}`)` (always `force: 'normal'`) |
| src/application/commands/internal/refspec.ts | `parseRefspec`, `ParsedRefspec { force, src, dst, isDelete }`, `type Force = 'force' \| 'normal'` | read-only; short names expand to `refs/heads/<n>`; a delete keeps its `dst` as written |
| src/application/commands/internal/push-sources.ts | `matchPushSources(ctx, plan, url)` (~68) | `plan.kind === 'matching'` → `{ plan, local: NO_LOCAL_REFS, sources: [] }`; else source pass over `plan.written` (`sources` index-aligned with `plan.refspecs`, `undefined` for a delete) |
| src/application/commands/push.ts | `negotiateAndSend` (~285) | `discoverReceivePackRefs` → `targetRefspecs` → `resolveAllRefspecs` → movers → `runPrePushHook` → `assertRefsInCommon(checked.plan, adv, url)` → `assertSendable` → send → refresh |
| same | `assertRefsInCommon(plan, adv, url)` (~313) | `if (plan.kind !== 'matching') return;` then refuses `pushNoRefsInCommon(anonymizeRemoteUrl(url))` when no advertised name other than `.have` / `capabilities^{}` |
| same | `targetRefspecs(ctx, checked, adv, url)` (~338) | `matchingLocalHeads` → `finalizePushRefspecs(checked.plan, adv, localHeads)` → `matchExplicitTargets(ctx, refspecs, checked, adv, url)` |
| same | `matchingLocalHeads(ctx, plan)` (~350) | unchanged by this plan |
| same | `matchExplicitTargets(ctx, refspecs, checked, adv, url)` (~407) | a delete → `deleteOutcome` (resolves a short `dst` to the advertised full name); an entry with `checked.sources[at]` → `explicitOutcome` (resolves src/dst, may refuse `PUSH_REFSPEC_UNMATCHED`); no source → passed through |
| same | `isForced(parsed, opts)` (~652), `inRemoteOrder` (~534), `updateUpToDateTracking` | unchanged; `isForced` reads `parsed.force` or `opts.force` |
| src/domain/commands/error.ts, src/domain/protocol/error.ts (`refspecInvalid(raw, reason)` → `REFSPEC_INVALID { raw, reason }`) | `pushNoRefsInCommon`, `PUSH_NO_REFS_IN_COMMON { url }`, `PUSH_REFSPEC_UNMATCHED { url, unmatched: [{ dst, reason }] }`, `PUSH_SRC_REFSPEC_UNMATCHED { url, unmatched: [{ src, reason }] }` | read-only, reused |

Unit helpers in test/unit/application/commands/push.test.ts (read-only references): `fakeServer`
(~118; `advertisedRefs`, `advertisedCaps` default `['report-status','ofs-delta','atomic','delete-refs']`,
`reportStatus`), `writeOriginConfig` (~150), `seedCommit` (~170), `seedNothingToSend(spec)`
(~4754; `{ advertised?: string[] | 'empty', advertisedCaps?, matching?: true, extraConfig? }`;
local `main` at one commit, advertised refs at the same id, `reportStatus.refs: []`, returns
`{ ctx, transport, trackingRef }`), `declining()` (~4784), `hookRequests(hooks)` (~4789),
`PRE_PUSH_WITHOUT_REFS` (~4792), the 'push — nothing to send' block (~4796–5117), the
'push — force / non-fast-forward' block (~1044, disjoint-commit non-ff seeding). seedRepo from
test/unit/application/commands/fixtures.ts takes `{ refs, head }` (a `head` oid detaches).

Interop references (read-only): test/integration/push-pre-push-nothing-to-send-interop.test.ts
(`setUp`, `installHook` writing `$1`, `$2` then stdin to `<clone>.hook.log`, `readHookLog` with
the URL line replaced, `peerRefs`, `describe.skipIf(!GIT_AVAILABLE || !POSIX)`), and
test/integration/http-backend-transport.ts (`backendTransport(peerRoot)` serves
`https://example.com/peer.git` from `<peerRoot>/peer.git`), test/integration/interop-helpers.ts
(`GIT_AVAILABLE`, `git(dir, …args)`, `runGit(args)`, `tryRunGitWithExit(args)` →
`{ stdout, stderr, exitCode }`), test/integration/fetch-head-interop.test.ts `remoteHeadLog`
(reflog line → `line.slice(0, 81)` + tab subject).

### Public surface (decided here)

Every new symbol is **INTERNAL**: the module constants `MATCHING_REFSPEC` / `FORCED_MATCHING_REFSPEC`,
`isMatchingRefspec`, `planExplicit`, the matching default-plan constant, the new `force` /
`refspecs` / `written` fields of the `matching` plan variant, and the new `explicit` parameter of
`finalizePushRefspecs`. `PushRefspecPlan` and `finalizePushRefspecs` live under
`internal/` and are not re-exported by any barrel: no facade, no doc-coverage page, no
exhaustiveness switch, no error code (`PUSH_NO_REFS_IN_COMMON`, `PUSH_REFSPEC_UNMATCHED`,
`PUSH_SRC_REFSPEC_UNMATCHED` are reused). Do NOT add or change a TSDoc comment on the public
`PushOptions.refspecs` field (it has none today): that keeps `reports/api.json` byte-stable,
so no `npm run docs:json` regen is owed. `push` accepting `:` where it threw `REFSPEC_INVALID`
is not a breaking change (D-6) → `fix(push):` without `!`.

### Requirement map

R1 → Part 1 (`:` / `+:` alone, incl. `push.default=nothing` and detached HEAD) and Part 2 (`:`
beside explicit entries) · R2 → Part 1 · R3 → Part 2 · R4 → Part 1 (unit, `finalizePushRefspecs`
exclusion + heads-only) and Part 2 (end-to-end) · R5 → Part 1 (lone `:` reaches the unchanged
gate) and Part 2 (condition change) · R6 → Parts 1 and 2 (GUARD rows: refspec.test.ts, every
`push.default=matching` row, the U-matrix already in push-delete-interop / nothing-to-send).

Gap pins against real git (interop): G-a → Part 1 rows (lone `:`), G-b → Part 1 forced rows,
G-c → Part 2 explicit-beside-`:` empty-peer rows, G-d → Part 2 claimed-destination rows.

Part order and why it stays green: Part 1 accepts only a refspec list made entirely of `:` / `+:`
(a mix still throws `REFSPEC_INVALID { raw: ':' }` from `parseRefspec`, exactly today's
behaviour), so the source pass and the no-refs gate keep their `kind === 'matching'` meaning,
which is correct while a matching plan never carries explicit entries. Part 1 also lands the
final `finalizePushRefspecs(plan, explicit, adv, localHeads)` shape (explicit first, claimed
destinations excluded, plan force on every expansion) and the reordered `targetRefspecs`, both
behaviour-preserving for existing plans. Part 2 splits mixed lists and switches the two
consumers (`matchPushSources`, `assertRefsInCommon`) from "is matching" to "has written / explicit
entries". Part 3 raises bundle caps if the two parts grew them. Parts 1 and 2 both edit
push-refspecs.ts, push.ts, push.test.ts and the new interop file (plan-lint overlap warnings are
expected).

Phase-boundary reminders (not parts): docs/use/commands/push.md does NOT describe `:` as refused,
but the documentation phase owes four edits there — the summary line (~3, add "matching (`:` /
`+:`)"), the `refspecs` option row (~52), the `push.default` `matching` bullet (~68: "or `:` /
`+:` in `refspecs`"), and the `PUSH_NO_REFS_IN_COMMON` entry (~122: "a matching push —
`push.default=matching`, or `:` / `+:` with no other refspec — and the peer advertises no ref").
The backlog tick for 32.103 is also the documentation phase's.

### Property-test lens

`parseRefspec` (the grammar) is unchanged, so lenses 1, 3 and 4 do not apply. Lens 2 does fit
`finalizePushRefspecs`: it reduces (local heads, advertised refs, claimed destinations, plan
force) to a set of expansions, and its invariants are stated without re-implementing the loop
(subset of local ∩ advertised heads minus claims; every expansion carries the plan force; adding
a claim never adds an expansion; the result starts with `explicit` unchanged). The design's test
strategy commits to that sibling; it lands in Part 1 (see DC-P2 for the alternative).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | Intermediate planner state between Parts 1 and 2 | A: Part 1 recognises `:` / `+:` only when EVERY written entry is one (`all.every(isMatchingRefspec)`); a mix still throws `REFSPEC_INVALID { raw: ':' }` until Part 2 · B: Part 1 lands the design's full split (`filter`) at once | A | With B, between parts a mixed list would skip the source pass (`kind === 'matching'` early return) and hit the no-refs gate with explicit entries — a wrong, unpinned behaviour on a committed tree. A keeps every intermediate commit faithful-or-refusing-as-today |
| DC-P2 | Property sibling for `finalizePushRefspecs` | A: ship `push-refspecs.properties.test.ts` (lens 2, `numRuns` 100), as the design's test strategy says · B: no sibling; the example rows plus Stryker cover it (the input space is small) | A | Lens 2 fits (an aggregator over three inputs), the invariants are oracle-free, the design committed to it, and the claimed-exclusion filter is exactly the kind of set logic a property shrinks well. Cost: one file, generators local to it (precedent: push-explicit-match.properties.test.ts) |
| DC-P3 | Where the claimed-destination exclusion lands | A: Part 1, with the `finalizePushRefspecs` signature change (unit- and property-tested there; reachable end-to-end once Part 2 lets explicit entries sit beside `:`) · B: Part 2, beside the mixed planner | A | B puts 7 declared files in Part 2 (over the sizing cap) and splits one pure function's rewrite over two parts; A keeps each part at 6 files and lands `finalizePushRefspecs` in its final shape once |

## Part 1 — accept a lone matching refspec and force its expansion under a plus

### Context

Behaviour delivered: `opts.refspecs` made only of `:` / `+:` (any count, any order) selects the
matching plan, regardless of `push.default` (even `nothing`) and of a detached HEAD; `+:` (any
one of them) forces every expanded ref; `opts.force` keeps forcing; the empty-peer refusal
(`PUSH_NO_REFS_IN_COMMON { url }`) fires for `:` exactly as for `push.default=matching` (hook
first, also under `noVerify`, before the `atomic` gate). `finalizePushRefspecs` gets its final
shape now.

Files edited / created:

- `src/application/commands/internal/push-refspecs.ts`
  - `PushRefspecPlan`: the `matching` member becomes
    `{ readonly kind: 'matching'; readonly force: Force; readonly refspecs: ReadonlyArray<ParsedRefspec>; readonly written: ReadonlyArray<string> }`
    with doc comments (`force`: "`'force'` when any written matching entry is `+:`";
    `refspecs` and `written`: "the explicit refspecs written beside `:`, in written order; empty for
    `push.default=matching`"). Import `type Force` from the sibling refspec.js.
  - module constants `MATCHING_REFSPEC = ':'`, `FORCED_MATCHING_REFSPEC = '+:'`;
    `isMatchingRefspec(written: string): boolean`; a `forceOf(written: ReadonlyArray<string>): Force`
    helper (`includes(FORCED_MATCHING_REFSPEC) ? 'force' : 'normal'`); a named constant for the
    `push.default=matching` plan `{ kind: 'matching', force: 'normal', refspecs: [], written: [] }`.
  - `planExplicit(all: ReadonlyArray<string>): PushRefspecPlan` (Part 1 form, DC-P1 A):
    every entry matching → `{ kind: 'matching', force: forceOf(all), refspecs: [], written: [] }`;
    otherwise today's explicit plan `{ kind: 'explicit', refspecs: all.map(parseRefspec), written: all }`.
  - `planPushRefspecs`: its first branch returns `planExplicit(opts.refspecs)`; the
    `push.default=matching` branch returns the named constant. Update its doc comment: written
    `:` / `+:` select the matching plan; any other explicit refspec list wins over `push.default`.
  - `finalizePushRefspecs(plan, explicit, adv, localHeads)`: new 2nd parameter
    `explicit: ReadonlyArray<ParsedRefspec>` (the plan's refspecs once `matchExplicitTargets`
    resolved them). Non-matching → `explicit`. Matching → `claimed = new Set(explicit.map((p) => p.dst))`;
    keep the `isHeadRef` / `advertisedHeads` lines and the `Stryker disable` comment verbatim;
    expansions `localHeads.filter((b) => advertisedHeads.has(b) && !claimed.has(b))` mapped to
    `{ force: plan.force, src: b, dst: b, isDelete: false }` (no more `parseRefspec`);
    return `[...explicit, ...matched]`. Update the doc comment (explicit entries first; an
    explicitly claimed destination is not expanded; the plan's force carries over). Keep < 20
    lines (extract `expandMatching(plan, claimed, adv, localHeads)` if needed).
- `src/application/commands/push.ts`
  - `targetRefspecs` (~338) becomes: `const explicit = matchExplicitTargets(ctx, checked.plan.refspecs, checked, adv, url);`
    then `const localHeads = await matchingLocalHeads(ctx, checked.plan);` then
    `return finalizePushRefspecs(checked.plan, explicit, adv, localHeads);`. `matchExplicitTargets`'
    signature is unchanged; it now sees only the plan's own refspecs, so `checked.sources[at]`
    stays aligned. `assertRefsInCommon` is NOT touched in this part.
- `test/unit/application/commands/internal/push-refspecs.test.ts` — planner rows, updated
  matching-shape rows (~221–256), adapted finalize blocks (~501–587).
- `test/unit/application/commands/internal/push-refspecs.properties.test.ts` — NEW (lens 2).
- `test/unit/application/commands/push.test.ts` — NEW top-level block
  `describe('push — the matching refspec', …)` placed right after 'push — nothing to send'
  (~5117), reusing the helpers listed in Shared facts.
- `test/integration/push-matching-refspec-interop.test.ts` — NEW suite (scaffold below).

Read-only: src/application/commands/internal/push-sources.ts (untouched here: the
`kind === 'matching'` early return is still right, a matching plan has no written entry yet),
src/application/commands/internal/refspec.ts and test/unit/application/commands/internal/refspec.test.ts
(its `:` → `REFSPEC_INVALID` row must stay green).

Interop scaffold (the new interop file), modelled on
push-pre-push-nothing-to-send-interop.test.ts. Header doc + `@proves` block (`surface: push`,
`bucket: cross-tool-interop`, `unique: push accepts the matching refspec alone or beside explicit
refspecs and leaves the refs, tracking reflogs, peers and pre-push log git leaves`).
`describe.skipIf(!GIT_AVAILABLE || !POSIX)`; root via `realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-push-matching-')))`.

- `setUp(slug, row)`: base repo `init -q -b main`; commits `c1`, `c2` on `main`
  (`commit -q --allow-empty -m`); `branch other main~1`; `checkout -q -b diverged main~1`,
  commit `c3`, `checkout -q main`. Two bare peers under `<slug>-peer/` (`peer.git`, `twin.git`,
  `init -q --bare -b main`), each seeded with `git -C base push -q <peer> …row.peerPushes`
  when non-empty (refspecs such as `main`, `main~1:refs/heads/main`, `other`,
  `main~1:refs/tags/v1`); `peer.git` gets `http.receivepack true`. Two clones (`ours`, `theirs`)
  of base; in each: `config push.default simple`, then `row.cloneSeeds` (git args run with
  `-C <clone>`, e.g. `['branch', 'other', 'origin/other']`, `['update-ref', 'refs/heads/main', 'origin/diverged']`,
  `['checkout', '-q', '--detach']`, `['config', 'push.default', 'nothing']`,
  `['tag', 'v1', 'main']`, `['update-ref', '-d', 'refs/remotes/origin/main']`), then the hook
  (`installHook(clone, row.hookExit ?? PASSING)`). `ours` → `remote set-url origin https://example.com/peer.git`;
  `theirs` → `remote set-url origin <peerRoot>/twin.git`. Both clones come from one base, so oids
  and clone reflog lines agree byte-for-byte.
- `Row { label; peerPushes: GitArgs; cloneSeeds?: ReadonlyArray<GitArgs>; refspecs: ReadonlyArray<string>; force?: true; noVerify?: true; hookExit?: number; tsgitCode?: string }`
  (`tsgitCode` pins the row's intent; `undefined` = tsgit resolves).
- Snapshot (lesson 073 — every file a push writes): `snapshot(clone)` =
  `{ refs: git(clone, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/remotes/origin'), reflogs, hook }`
  where `reflogs` maps each tracking ref name under refs/remotes/origin/ (from for-each-ref) to its
  `.git/logs/<ref>` lines (built with `path.join(clone, '.git', 'logs', ...ref.split('/'))`,
  `existsSync` guard → `[]`) as `` `${line.slice(0, 81)} ${line.split('\t')[1]}` `` (old new
  subject, no ident/timestamp), and `hook` is the hook log with line 1 replaced by `<url>`,
  `undefined` when the log file does not exist (use `existsSync`, not a swallowing try/catch).
- Act/Assert per row: tsgit `push(ctx, { remote: 'origin', refspecs, force, noVerify })` with
  `ctx = { ...createNodeContext({ workDir: ours }), transport: backendTransport(peerRoot) }`,
  `.catch((err: unknown) => err)`; git `tryRunGitWithExit(['-C', theirs, 'push', ...flags, 'origin', ...refspecs])`
  (`--force`, `--no-verify` from the row). Assert: tsgit code `=== row.tsgitCode`;
  `snapshot(ours)` `toEqual` `snapshot(theirs)`; `peerRefs(peerRoot, 'peer.git')` `toBe`
  `peerRefs(peerRoot, 'twin.git')`; git's exit is `0` iff tsgit resolved with no `'rejected'`
  ref, else `1`. ADR-249: git's display is rebuilt from tsgit's data and checked with
  `toContain` on git's stderr — `PUSH_NO_REFS_IN_COMMON` → `No refs in common and none specified; doing nothing.`;
  `PUSH_REFSPEC_UNMATCHED` → `` `dst refspec ${dst} matches more than one` `` per unmatched
  entry; per `PushedRef`: `` `-> ${shortName}` `` plus `(${rejection})` when rejected,
  `(forced update)` when `forcedUpdate`, `[new branch]` when `oldId` is all zeros, `[deleted]`
  when `newId` is all zeros (a small `gitMarkers(ref)` helper). `HOOK_FAILED` → git's stderr
  does NOT contain the no-refs line.

Part 1 rows (git 2.56.1 outcome in brackets — pinned in the design):

| Label (situation in words) | peerPushes | cloneSeeds | refspecs / flags | tsgitCode |
|---|---|---|---|---|
| main up to date | `main` | — | `:` | — [hook, empty stdin, exit 0] |
| main up to date, its tracking ref deleted | `main` | `update-ref -d refs/remotes/origin/main` | `:` | — [tracking recreated, reflog `0… c2 update by push`] |
| peers hold only other, local only main | `other` | — | `:` | — [hook ∅, exit 0] |
| empty peers | — | — | `:` | `PUSH_NO_REFS_IN_COMMON` [hook ∅, exit 1] |
| empty peers, no-verify | — | — | `:` + noVerify | `PUSH_NO_REFS_IN_COMMON` [no hook] |
| empty peers, forced matching | — | — | `+:` | `PUSH_NO_REFS_IN_COMMON` |
| empty peers, failing hook | — | — | `:`, hookExit 1 | `HOOK_FAILED` [no "No refs" line] |
| main behind, other equal, solo local only | `main~1:refs/heads/main`, `other` | `branch other origin/other`, `branch solo origin/other` | `:` | — [main fast-forwarded, solo not pushed] |
| main diverged | `main` | `update-ref refs/heads/main origin/diverged` | `:` | — [main rejected non-fast-forward, exit 1] |
| main diverged, forced matching | `main` | same | `+:` | — [forced update, tracking `c2 → c3`] |
| main diverged, force option | `main` | same | `:` + force | — [as forced] |
| main diverged, other ahead | `main`, `other` | `branch other main`, then `update-ref refs/heads/main origin/diverged` (seeds run in order) | `:` | — [other pushed, main rejected] |
| main diverged, plain then forced matching | `main` | `update-ref refs/heads/main origin/diverged` | `:`, `+:` | — [forced] |
| peers' tag behind local tag | `main`, `main~1:refs/tags/v1` | `tag v1 main` | `:` | — [tag untouched, everything up to date] |
| detached HEAD, main ahead | `main~1:refs/heads/main` | `checkout -q --detach` | `:` | — [main pushed] |
| push.default nothing | `main~1:refs/heads/main` | `config push.default nothing` | `:` | — [main pushed] |

### TDD steps

1. RED (unit, push.test.ts, new block 'push — the matching refspec') — each fails with
   `REFSPEC_INVALID { raw: ':' | '+:', reason: 'destination must not be empty' }` thrown by the
   planner:
   - `[':']`, `seedNothingToSend({ advertised: 'empty' })`, `new MemoryHookRunner()` →
     `.data` `toEqual({ code: 'PUSH_NO_REFS_IN_COMMON', url: 'https://example.com/r.git' })` and
     `hookRequests(hooks)` `toEqual(PRE_PUSH_WITHOUT_REFS)`;
   - same with `noVerify: true` → same data, `hooks.calls` `toEqual([])`;
   - a named table (`LONE_MATCHING_ROWS`) over `['+:']` and `[':', ':']` → same data;
   - `[':']`, `advertised: 'empty'`, `advertisedCaps: ['report-status', 'delete-refs']`,
     `atomic: true` → `PUSH_NO_REFS_IN_COMMON` (refused before the atomic gate);
   - `[':']`, `hooks: declining()`, `advertised: 'empty'` → `.data` `toEqual({ code: 'HOOK_FAILED', hook: 'pre-push', exitCode: 1, stderr: 'declined' })`;
   - `[':']`, default `seedNothingToSend()` (main up to date, tracking missing) →
     `pushedRefs` `[]`, `hookRequests` `PRE_PUSH_WITHOUT_REFS`, `ctx.fs.exists(trackingRef)` `true`;
   - `[':']`, `seedNothingToSend({ extraConfig: '[push]\n  default = nothing\n' })` →
     `pushedRefs` `[]` (no `PUSH_DEFAULT_NOTHING`);
   - `[':']`, disjoint non-ff seed (as the force block ~1044: advertised `main`=A, local
     `main`=B) → `pushedRefs` `toEqual([{ name: 'refs/heads/main', oldId: A, newId: B, status: 'rejected', rejection: 'non-fast-forward' }])`;
   - same seed, `[':']` + `force: true` → `pushedRefs[0]` has `status: 'ok'`, `forcedUpdate: true`;
   - three local heads (`main` at tip, `other` at parent, `solo` at parent), advertised
     `main`=parent and `other`=parent, report-status ok for `refs/heads/main` → `pushedRefs`
     names `['refs/heads/main']` and the hook stdin is the single `refs/heads/main <tip> refs/heads/main <parent>` line.
2. RED (interop) — write the scaffold and the 16 Part 1 rows above; every row fails on tsgit
   with `REFSPEC_INVALID` (its `tsgitCode` / snapshot assertions differ from git's).
3. RED (unit, push-refspecs.test.ts) — fail with `REFSPEC_INVALID` (or, for the two updated
   rows, because the plan today is the payload-less `{ kind: 'matching' }`):
   - update the two `push.default=matching` rows (~221–256) to expect
     `{ kind: 'matching', force: 'normal', refspecs: [], written: [] }`;
   - a named table over `[':']` → `force: 'normal'`; `['+:']`, `[':', '+:']`, `['+:', ':']` →
     `force: 'force'`; `[':', ':']` → `'normal'`; each `toEqual({ kind: 'matching', force, refspecs: [], written: [] })`;
   - `push.default=nothing` config + `[':']` → matching plan (no throw);
   - detached HEAD (`seedRepo(ctx, { head: '3333…' })`) + `[':']` → matching plan.
4. GREEN — `PushRefspecPlan` matching shape, the constants, `isMatchingRefspec`, `forceOf`,
   `planExplicit` (every-entry form), the default-plan constant. Every step-1 and step-3 row
   goes green (the `force: true` row through `opts.force`); GUARD: refspec.test.ts unchanged.
   Still red: the two interop rows that force through `+:` against a diverged `main`
   ("main diverged, forced matching", "main diverged, plain then forced matching").
5. RED (unit, push.test.ts) — `['+:']` and a named table over `[':', '+:']` / `['+:', ':']`
   with the non-ff seed → `pushedRefs[0]` `{ status: 'ok', forcedUpdate: true }`; fails: the
   expansion is built by `parseRefspec('<b>:<b>')`, always `force: 'normal'`, so `main` comes
   back `rejection: 'non-fast-forward'`.
   RED (unit, push-refspecs.test.ts, 'Given a matching refspec plan' block) — a plan with
   `force: 'force'` expands every branch with `force: 'force'`; fails for the same reason.
6. GREEN — build expansions as `{ force: plan.force, src: b, dst: b, isDelete: false }`. The
   two `+:` interop rows go green.
7. REFACTOR — add the `explicit` parameter to `finalizePushRefspecs` and reorder
   `targetRefspecs` (explicit matched first, then expansion); non-matching returns `explicit`,
   matching returns `[...explicit, ...matched]`. Adapt the existing finalize rows: the
   explicit/fixed row passes a distinct resolved `explicit` array and asserts `toBe(explicit)`;
   the matching rows pass `[]`. GUARD: whole push.test.ts, push-refspecs.test.ts and the interop
   file stay green (behaviour-preserving: for explicit/fixed plans the matcher ran on the same
   list; for a matching plan the matcher passed expansions through untouched).
8. RED (unit, push-refspecs.test.ts, matching block) — fail because nothing excludes claimed
   destinations (the expansion repeats the explicit entry's branch):
   - explicit `[{ force: 'normal', src: 'refs/heads/other', dst: 'refs/heads/main', isDelete: false }]`,
     local `[main, feature]`, both advertised → result `[explicitEntry, featureExpansion]` only;
   - an explicit delete `{ force: 'normal', src: '', dst: 'refs/heads/main', isDelete: true }` →
     `main` not expanded, the delete first;
9. GREEN — the `claimed` set filter. GUARD (same block): an advertised `refs/tags/main` with no
   `refs/heads/main` never expands `main` (the `HEADS_PREFIX` filter already holds).
10. GUARD (property, NEW push-refspecs.properties.test.ts, `NUM_RUNS = 100`, generators local:
    branch names `fc.stringMatching(/^[a-c]{1,2}$/)` under `refs/heads/` to force collisions,
    advertised refs mixing `refs/heads/` and `refs/tags/`, claims as explicit entries over the
    same names, `fc.constantFrom('force', 'normal')`) — passes because steps 6/9 landed:
    `Given an arbitrary matching plan, local heads, advertisement and claims` >
    `When finalizePushRefspecs expands it` > `Then every expansion is a local head the peer
    advertises under refs/heads/ and no claim names it` / `Then every expansion carries the
    plan force` / `Then the result starts with the explicit entries, in order`;
    `When one more claim is added` > `Then no expansion appears that was not there before`.
    Assert with `fc.assert(fc.property(…))`; no oracle copy of the loop.
11. REFACTOR — functions < 20 lines, doc comments current, no dead `parseRefspec` import (it
    is still used by `fixedPlan` / `planExplicit`).

### Gate

```
npx vitest run test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/internal/push-refspecs.properties.test.ts test/unit/application/commands/internal/refspec.test.ts test/unit/application/commands/push.test.ts test/integration/push-matching-refspec-interop.test.ts test/integration/push-pre-push-nothing-to-send-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/push-refspecs.ts src/application/commands/push.ts test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/internal/push-refspecs.properties.test.ts test/unit/application/commands/push.test.ts test/integration/push-matching-refspec-interop.test.ts && npm run check:spelling
```

### Commit

`fix(push): accept the matching refspec and force its expansion under a plus, as git does`

## Part 2 — let the matching refspec sit beside explicit refspecs

### Context

Behaviour delivered: `:` / `+:` written beside other refspecs (any order) yields the matching
plan carrying those explicit entries; the explicit entries go through the source pass before
connecting and the destination matcher after discovery exactly as without `:` (including the
ambiguous-destination refusal before the hook); every destination an explicit entry resolves to
(update, create or delete, short delete names included) is excluded from the expansion (the
filter landed in Part 1); `PUSH_NO_REFS_IN_COMMON` fires only for a matching plan with no
explicit entry; a malformed sibling still throws `REFSPEC_INVALID` with its own raw text.

Files edited:

- `src/application/commands/internal/push-refspecs.ts` — `planExplicit` becomes the design's
  split form: `written = all.filter((s) => !isMatchingRefspec(s))`,
  `refspecs = written.map(parseRefspec)`, `matching = all.filter(isMatchingRefspec)`;
  `matching.length === 0` → `{ kind: 'explicit', refspecs, written }`; else
  `{ kind: 'matching', force: forceOf(matching), refspecs, written }`.
- `src/application/commands/internal/push-sources.ts` — `matchPushSources` (~73): the early
  return keys on `plan.written.length === 0` (bare `:`, `: :`, `push.default=matching`)
  instead of `plan.kind === 'matching'`; the pass runs over `plan.written` for every kind.
  Update its doc comment.
- `src/application/commands/push.ts` — `assertRefsInCommon` (~313) first line becomes
  `if (plan.kind !== 'matching' || plan.refspecs.length > 0) return;`; update its doc comment
  ("a matching push with no explicit refspec beside it"). Call site unchanged.
- `test/unit/application/commands/internal/push-refspecs.test.ts` — mixed planner rows.
- `test/unit/application/commands/push.test.ts` — rows appended to 'push — the matching
  refspec'.
- `test/integration/push-matching-refspec-interop.test.ts` — Part 2 rows appended to the same
  `ROWS` table.

Read-only: push.ts `matchExplicitTargets` / `deleteOutcome` / `explicitOutcome` (the resolved
`dst` they return is what `finalizePushRefspecs` claims), push-sources.ts `collectSources`
(`sources` aligned with `plan.written`, which now excludes `:` / `+:`, so it stays aligned with
`plan.refspecs`).

Part 2 interop rows:

| Label | peerPushes | cloneSeeds | refspecs | tsgitCode |
|---|---|---|---|---|
| empty peers, matching beside a new branch | — | — | `:`, `main:refs/heads/y` | — [y created, tracking y created, no refusal] |
| main behind, matching beside a new branch | `main~1:refs/heads/main` | — | `:`, `main:refs/heads/y` | — [main and y pushed, hook lists main then y] |
| empty peers, matching beside a delete of a missing ref | — | — | `:`, `:refs/heads/nope` | — [`[deleted] nope`, exit 0] |
| other pushed onto main beside matching | `main`, `other` | `branch other origin/other` | `:`, `other:refs/heads/main` | — [only other→main judged, rejected non-ff, hook ∅] |
| matching beside a delete of other, main tracking deleted | `main`, `other` | `branch other main`, `update-ref -d refs/remotes/origin/main` | `:`, `:refs/heads/other` | — [other deleted, tracking other deleted, tracking main recreated] |
| matching beside a destination the peers hold as branch and tag | `main`, `main:refs/tags/main` | — | `:`, `main:main` | `PUSH_REFSPEC_UNMATCHED` [no hook, exit 1] |

### TDD steps

1. RED (interop) — append the six rows; each fails on tsgit with `REFSPEC_INVALID { raw: ':' }`
   (Part 1 refuses a mixed list).
2. RED (unit, push-refspecs.test.ts, named table) — fail with `REFSPEC_INVALID { raw: ':' }`:
   - `[':', 'main:refs/heads/y']` → `{ kind: 'matching', force: 'normal', refspecs: [{ force: 'normal', src: 'refs/heads/main', dst: 'refs/heads/y', isDelete: false }], written: ['main:refs/heads/y'] }`;
   - `['main:refs/heads/y', '+:']` → same entries, `force: 'force'`;
   - `[':', ':refs/heads/x']` → the delete kept, `written: [':refs/heads/x']`;
   - `[':', 'a:b:c']` → `.data` `toEqual({ code: 'REFSPEC_INVALID', raw: 'a:b:c', reason: 'refspec must contain at most one colon' })`
     (today the raw is `':'`; the factory is `refspecInvalid(raw, reason)` in
     src/domain/protocol/error.ts).
3. GREEN — `planExplicit` split form. Interop rows still red where the source pass or the
   no-refs gate matter.
4. RED (unit, push.test.ts):
   - advertised `refs/heads/main` and `refs/tags/main` (fakeServer, same id), local `main`,
     `[':', 'main:main']`, hook runner → `.data` `toEqual({ code: 'PUSH_REFSPEC_UNMATCHED', url: 'https://example.com/r.git', unmatched: [{ dst: 'main', reason: 'ambiguous' }] })`
     and `hooks.calls` `[]`; fails: the matching plan skips the source pass, so
     `matchExplicitTargets` finds no checked source and passes `main:main` through unresolved —
     the push proceeds (hook runs, no refusal);
   - `seedNothingToSend()` (advertised `main`), `[':', 'nope:refs/heads/y']` → `.data` `toEqual({ code: 'PUSH_SRC_REFSPEC_UNMATCHED', url: …, unmatched: [{ src: 'nope', reason: 'no-match' }] })`
     and `requests` `toEqual([])` (refused before connecting); fails: without the source pass
     the missing source surfaces only after discovery, with another code.
5. GREEN — `matchPushSources` early return on `plan.written.length === 0`. GUARD: every
   `push.default=matching` row and the lone-`:` rows (no written entry → no pass, as before).
6. RED (unit, push.test.ts) — fail with `PUSH_NO_REFS_IN_COMMON` (the gate keys on the kind):
   - local `main` at `tip` (seedCommit + seedRepo + writeOriginConfig), empty advertisement
     (fakeServer, `reportStatus.refs: [{ name: 'refs/heads/y', status: 'ok' }]`), zero oid
     `ObjectId.from('0'.repeat(40))`,
     `[':', 'main:refs/heads/y']`, hook runner → `pushedRefs` `[{ name: 'refs/heads/y', status: 'ok', oldId: <zero>, newId: <tip> }]`
     (assert the whole entry) and hook stdin `refs/heads/main <tip> refs/heads/y <zero>\n`;
   - empty advertisement, report ok for `refs/heads/nope`, `[':', ':refs/heads/nope']` → the
     delete is in `pushedRefs` with `status: 'ok'`.
7. GREEN — `assertRefsInCommon` condition. All Part 2 interop rows go green.
8. GUARD (unit, push.test.ts) — pass because Part 1's claimed-destination filter now receives
   resolved explicit entries:
   - advertised `main`=parent, local `main`=tip, `[':', 'main']` → exactly one `pushedRefs`
     entry `refs/heads/main` and one hook stdin line;
   - advertised `main`=tip, `other`=parent, local same, `[':', 'other:refs/heads/main']` →
     `pushedRefs` `[{ name: 'refs/heads/main', oldId: tip, newId: parent, status: 'rejected', rejection: 'non-fast-forward' }]`
     and hook stdin `''`;
   - advertised `main`, `other`; local `other` ahead, `[':', ':other']` (short delete) → the
     delete of `refs/heads/other` is sent and no `other` update is (the exclusion runs on the
     destination `deleteOutcome` resolved);
   - `['main:refs/heads/y', ':']` vs `[':', 'main:refs/heads/y']` with advertised `main`=parent
     → identical hook stdin, `main` line before `y` (remote-ref order, not refspec order);
   - non-ff seed, `[':', '+main']` → `main` forced (`forcedUpdate: true`).
9. REFACTOR — `planExplicit` under 20 lines; doc comments on `planPushRefspecs`,
   `matchPushSources`, `assertRefsInCommon` current; no dead code.

### Gate

```
npx vitest run test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/internal/push-refspecs.properties.test.ts test/unit/application/commands/push.test.ts test/integration/push-matching-refspec-interop.test.ts test/integration/push-ambiguous-source-interop.test.ts test/integration/push-pre-push-nothing-to-send-interop.test.ts test/integration/push-delete-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/push-refspecs.ts src/application/commands/internal/push-sources.ts src/application/commands/push.ts test/unit/application/commands/internal/push-refspecs.test.ts test/unit/application/commands/push.test.ts test/integration/push-matching-refspec-interop.test.ts && npm run check:spelling
```

### Commit

`fix(push): let the matching refspec sit beside explicit refspecs, as git does`

## Part 3 — raise the bundle caps the matching refspec grew

### Context

Chore part (no src delta). Parts 1–2 add a few dozen gzip bytes to dist/esm/commands/push.js
(the planner is bundled into the push chunk; cap `6 kB`, `.size-limit.json` ~255) and to the
browser bundle (`382.92 kB`, ~58), which have run with <100 B headroom. The user always raises
caps after a clean rebuild; never ask. If the clean `check:size` and `check:tarball` both pass,
this part is a no-op: commit nothing and say so in the hand-back report.

Files edited:
- `.size-limit.json` — each failing row's `limit` set to the new measurement rounded up to the
  next 0.01 kB (the browser row's precision) or 0.1 kB (the others).

Read-only: package.json `check:size` / `check:tarball` (wireit, depend on `build`).

### TDD steps

1. RED — `rm -rf dist .wireit && npm run check:size > <scratch>/size.txt 2>&1`; read EVERY
   failing row, not only the first — fails: a measured size exceeds its cap.
2. GREEN — raise each failing row's `limit`.
3. GUARD — `npm run check:size` passes; `npm run check:tarball` passes (raise its cap the same
   way, in this commit, if it fails).

### Gate

```
rm -rf dist .wireit && npm run check:size && npm run check:tarball && npm run check:spelling
```

### Commit

`chore(size): raise the push and browser bundle caps for the matching refspec`
