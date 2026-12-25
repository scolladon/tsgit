# Design decisions

A curated index of the [rulings register](../RULINGS.md). Each entry is a one-line decision summary; the register line says what was settled and what was refused.

Rulings are ordered by id in the register. This page groups them by subsystem so a reader asking "what was chosen for X?" can find the answer fast.

## Foundations

- [R-001 — Hexagonal architecture](../RULINGS.md) — ports & adapters, dependency rule, layer split
- [R-002 — Rollup for the build](../RULINGS.md) — dual ESM/CJS, tree-shakeable
- [R-003 — Error extension strategy](../RULINGS.md) — `TsgitError` discriminated union
- [R-004 — Adapter errors in the domain](../RULINGS.md) — `FILE_NOT_FOUND` lives in the domain so commands can switch on it without knowing the adapter

## Clone, fetch, push (network)

- [R-005 — Smart-HTTP v1 only for clone](../RULINGS.md) — smart-HTTP v2 deferred
- [R-006 — Clone pack storage layout](../RULINGS.md)
- [R-007 — Clone resume semantics](../RULINGS.md) — in-memory pack buffer, streaming deferred
- [R-008 — Defer shallow clone to Phase 12.2](../RULINGS.md)
- [R-009 — Where shallow lives in fetch](../RULINGS.md)
- [R-010 — Fetch `have` strategy](../RULINGS.md)
- [R-011 — Fetch ref-update transaction](../RULINGS.md)
- [R-012 — Fetch prune semantics](../RULINGS.md)
- [R-013 — Push pack encoding](../RULINGS.md)
- [R-014 — Push refspec scope](../RULINGS.md)
- [R-015 — Push force-with-lease](../RULINGS.md) — `'auto'` lease vs explicit oid
- [R-016 — Push atomic transaction](../RULINGS.md)

## Working-tree fidelity (checkout / reset / merge)

- [R-018 — Checkout atomicity model](../RULINGS.md) — per-file atomic, matches canonical git
- [R-019 — Checkout dirty-tree guard](../RULINGS.md)
- [R-020 — Checkout `{ paths }` API shape](../RULINGS.md)
- [R-021 — `reset --mixed` stat-cache donor strategy](../RULINGS.md)
- [R-022 — `reset --mixed` pathspec scope (deferred)](../RULINGS.md)
- [R-023 — `reset --hard` index stat source](../RULINGS.md)
- [R-024 — Where the bounded-read cap fires](../RULINGS.md)
- [R-025 — Parallel blob reads for merge](../RULINGS.md)
- [R-026 — Merge conflicts return, do not throw](../RULINGS.md)
- [R-027 — Merge conflict write order](../RULINGS.md)
- [R-028 — Merge message content](../RULINGS.md)

## Pathspec, ignore, Windows

- [R-029 — `add --all` ignore stub](../RULINGS.md)
- [R-030 — `add --all` walk strategy](../RULINGS.md)
- [R-1054 — `add` stages an embedded repository as a gitlink, as git does](../RULINGS.md)
- [R-032 — `add --all` large-file guard](../RULINGS.md)
- [R-033 — `.gitignore` sources & ordering](../RULINGS.md)
- [R-034 — `homeDir` injection for ignore evaluation](../RULINGS.md)
- [R-035 — Walk-time ignore pruning](../RULINGS.md)
- [R-036 — `.gitignore` bounded read](../RULINGS.md)
- [R-1034 — A pathspec is a wildcard when it holds `*`, `?`, `[` or `\` (R-1034)](../RULINGS.md)
- [R-038 — Pathspec `!` exclusion](../RULINGS.md)
- [R-039 — Status pathspec deferred](../RULINGS.md)
- [R-1033 — Pathspecs match with git's default wildmatch over the escape view's bytes](../RULINGS.md)
- [R-1041 — `compileGlob` keeps only the gitignore dialect](../RULINGS.md)
- [R-041 — Windows testing strategy](../RULINGS.md)
- [R-042 — Canonical root lazy realpath](../RULINGS.md)
- [R-043 — Errno mapping placement](../RULINGS.md)
- [R-044 — CI matrix inclusion of `windows-latest`](../RULINGS.md)
- [R-045 — Separator normalisation policy](../RULINGS.md)
- [R-046 — `PathPolicy` abstraction](../RULINGS.md)
- [R-883 — Node file system takes its injectable operations in one options object](../RULINGS.md)
- [R-048 — Platform-segregated test folders](../RULINGS.md)
- [R-077 — Linear (non-backtracking) glob matcher](../RULINGS.md)

## Bench & observability

- [R-017 — Bench CGI server lifecycle](../RULINGS.md)
- [R-054 — Bench fixture generation caching](../RULINGS.md)
- [R-055 — Per-OS mutation nightly](../RULINGS.md)
- [R-056 — Benchmark snapshot converter schema](../RULINGS.md)

## Supply chain

- [R-057 — SHA-pinning GitHub Actions abandoned](../RULINGS.md)

## Reflog (Phase 17.1)

- [R-058 — Reflog integration point (auto-logging via `recordRefUpdate`)](../RULINGS.md)
- [R-059 — HEAD dual logging](../RULINGS.md)
- [R-060 — `appendUtf8` port method](../RULINGS.md)
- [R-1513 — `append(path, bytes)` replaces `appendUtf8`](../RULINGS.md)
- [R-061 — Reflog identity resolution](../RULINGS.md)
- [R-062 — Approxidate parser subset](../RULINGS.md)
- [R-063 — `core.logAllRefUpdates` gate logic](../RULINGS.md)
- [R-865 — Reflog expire defaults follow git's binary, not its documentation](../RULINGS.md) (carries forward the reachability rule and the command shape)

## Hooks (Phase 17.2)

- [R-065 — `HookRunner` port](../RULINGS.md)
- [R-066 — Hooks default-on (Node)](../RULINGS.md)
- [R-067 — `COMMIT_EDITMSG` round-trip for `commit-msg`](../RULINGS.md)
- [R-068 — Windows hook execution](../RULINGS.md)

## Sparse checkout (Phase 17.3)

- [R-069 — Skip-worktree index v3](../RULINGS.md)
- [R-070 — Cone + non-cone modes](../RULINGS.md)
- [R-071 — Sparse command shape](../RULINGS.md)
- [R-072 — Sparse dirty-file policy](../RULINGS.md)
- [R-073 — Sparse integration scope](../RULINGS.md)
- [R-1188 — Sparse checkout writes its keys to the worktree config](../RULINGS.md) — supersedes the minimal `[core]` config writer's target file for the sparse keys
- [R-075 — Reset sparse integration](../RULINGS.md)
- [R-1211 — An excluded line-merged path is staged skip-worktree, not written](../RULINGS.md) — the sparse rule for both conflict paths: a clean outcome is written only inside the patterns; a conflict is written outside them too, unless the patterns newly hide it or its result is our own entry (R-1360, R-1362)
- [R-1236 — The skip-worktree bit of a present file is cleared at every index read](../RULINGS.md)
- [R-1237 — Add decides "outside the sparse definition" with git's predicates per route](../RULINGS.md)
- [R-1238 — The eager gate refuses a bad sparse.expectFilesOutsideOfPatterns](../RULINGS.md)
- [R-1239 — Checkout -b on the current commit writes no index](../RULINGS.md)
- [R-1240 — Stash retires a clean out-of-pattern file as git does](../RULINGS.md)
- [R-1241 — Reset --mixed keeps the read bit of an unchanged entry](../RULINGS.md)
- [R-1242 — Any lstat failure reads absent when clearing the bit](../RULINGS.md)
- [R-1243 — The bit clear walks paths sequentially under a bench gate](../RULINGS.md) — superseded by R-1247
- [R-1244 — Public readIndex and snapshot rows carry the cleared bit](../RULINGS.md)
- [R-1245 — Reset --mixed carries the read bit of every rebuilt stage-0 entry](../RULINGS.md)
- [R-1246 — Checkout -b on the current commit passes an unmerged index](../RULINGS.md)
- [R-1247 — The bit clear probes presence synchronously under a floor-relative gate](../RULINGS.md)

## Partial clone (Phase 17.4)

- [R-078 — Partial-clone filter scope](../RULINGS.md)
- [R-079 — Automatic + batch lazy-fetch](../RULINGS.md)
- [R-080 — Lazy-fetch sends no filter](../RULINGS.md)
- [R-081 — `PromisorRemote` port](../RULINGS.md)
- [R-082 — Generalised `[section]` config writer](../RULINGS.md)

## Submodules (Phase 17.5)

- [R-083 — Submodule API surface (command + primitive pair)](../RULINGS.md)
- [R-084 — Tree-ish as the submodule data source](../RULINGS.md)
- [R-085 — Nested submodule recursion via child Context](../RULINGS.md)
- [R-086 — INI tokenizer reuse for `.gitmodules`](../RULINGS.md)

## `cat-file --batch` (Phase 17.6)

- [R-087 — Cat-file API shape (dual primitive + command)](../RULINGS.md)
- [R-088 — Per-entry missing sentinel](../RULINGS.md)
- [R-089 — Contents-only mode](../RULINGS.md)
- [R-090 — Strict order, sequential reads](../RULINGS.md)

## Documentation structure (Phase 18.2)

- [R-091 — Abandon isomorphic-git compatibility shim](../RULINGS.md)
- [R-092 — Audience-first documentation structure](../RULINGS.md)
- [R-093 — Drop `DESIGN.md` and `MIGRATION.md` without redirect stubs](../RULINGS.md)
- [R-094 — README honesty boundaries](../RULINGS.md)

## Doc-maintenance harness (Phase 18.3)

- [R-095–R-099 — Link checker, API coverage source of truth, regex parser, TypeDoc drift, docs PR gate](../RULINGS.md)

## Mutation pyramid (Phase 19.1)

- [R-100 — Bucket partition: domain / application / adapters / infra](../RULINGS.md)
- [R-101 — Per-bucket mutation thresholds (high / low / break)](../RULINGS.md)
- [R-102 — Remove the per-OS nightly mutation job (supersedes R-055)](../RULINGS.md)
- [R-103 — Skip code-dependent CI jobs when the diff has no code changes](../RULINGS.md)
- Design: [`docs/design/phase-19-1-mutation-pyramid.md`](../design/phase-19-1-mutation-pyramid.md)

## Testing-pyramid audit + expressiveness lint (Phases 19.2 / 19.3 / 19.3a / 19.3c)

- [R-104–R-108 — Directory-based classification, ratio targets, heuristics, tooling/mutation policy](../RULINGS.md)
- [R-109–R-113 — Gating posture, sut-naming denylist, bare-class toThrow ban, AAA marker grammar, GWT title regex](../RULINGS.md)
- [R-114–R-116 — AAA semantic audit hybrid posture, empty AAA section grammar, sweep policy](../RULINGS.md)
- [R-117 — GWT clause partitioning between `describe` and `it`](../RULINGS.md)
- [R-118 — Two-pass scanner with offset-containment join](../RULINGS.md)
- Design: [`docs/design/phase-19-3c-gwt-describe-it-split.md`](../design/phase-19-3c-gwt-describe-it-split.md)

## CI hygiene

- [R-119 — Cancel-on-merge workflow scope](../RULINGS.md)

## Integration-test usefulness audit + E2E parity harness (Phases 19.4 / 19.5)

- [R-120 — Two-stage `it.skipIf` / `it.runIf` scanner support](../RULINGS.md)
- [R-121–R-126 — `@proves` grammar, integration bucket taxonomy, duplicate detection, usefulness heuristic, gating posture, sweep policy](../RULINGS.md)
- [R-127 — Browser parity scenarios are bundled, not function-source-serialized](../RULINGS.md)
- [R-128 — Golden `commit.id` per scenario as the load-bearing determinism signal](../RULINGS.md)
- [R-129 — Parity scenarios are additive in 19.5; duplicate browser specs retired in 19.5a](../RULINGS.md)
- Design: [`docs/design/phase-19-5-e2e-harness-upgrade.md`](../design/phase-19-5-e2e-harness-upgrade.md)

## Playwright surface coverage audit (Phase 19.5a)

- [R-130 — Browser coverage is the union of dedicated specs and parity scenarios](../RULINGS.md)
- [R-131 — Browser-surface allowlist format](../RULINGS.md)
- [R-132 — Browser-surface audit is a blocking gate, not warn-only](../RULINGS.md)
- [R-133 — Transport commands and `runHook` are the opening allowlist entries](../RULINGS.md)
- Design: [`docs/design/phase-19-5a-playwright-surface-coverage-audit.md`](../design/phase-19-5a-playwright-surface-coverage-audit.md)

## Write-surface interop audit (Phase 19.7)

- [R-137 — Interop suite uses canonical `git`, not snapshots](../RULINGS.md)
- [R-138 — Interop comparison has three kinds](../RULINGS.md)
- [R-139 — Write-surface audit ships warn-only, promotes after one cycle](../RULINGS.md)
- [R-140 — `@writes` JSDoc tag grammar](../RULINGS.md)
- Design: [`docs/design/phase-19-7-interop-suite.md`](../design/phase-19-7-interop-suite.md)

## Porcelain interop harness

- [R-204 — Model write porcelain as `@writes` surfaces](../RULINGS.md)
- [R-205 — Porcelain interop scope: `mv`, `add`, `rm`, `reset`](../RULINGS.md)
- Design: [`docs/design/porcelain-interop-harness.md`](../design/porcelain-interop-harness.md)
- Composite commands (`mv`/`add`/`rm`/`reset`) are now pinned to canonical `git`
  via the index/tree/HEAD readback, closing the gap where a porcelain divergence
  could pass cross-adapter parity yet differ from real git. The harness caught a
  shipped `repo.mv` directory-rename `EISDIR` bug on the Node adapter.

## Structured output, not cosmetics (inspection commands)

- [R-249 — `describe` returns structured data only](../RULINGS.md) — establishes the library-wide rule: ship the data, let the caller render
- [R-250 — Cosmetic-output sweep: `show` becomes structured-only](../RULINGS.md) — drops `bytes`/`text` + the `--pretty`/`--date`/`--stat`/`-c`/`--cc` surface; rendering reconstructed in the interop test
- [R-251 — `diff` returns `TreeDiff` only](../RULINGS.md) — no patch text on the surface; `renderPatch` stays internal for rebase/patch-id
- [R-252 — `withStat` opt-in line counts on each `DiffChange`](../RULINGS.md) — the `--numstat` data, symmetric across `diff`/`show`, blob-free by default
- [R-253 — `show` on a merge carries `perParent` diffs](../RULINGS.md) — one `TreeDiff` per parent; combined diff is test-only reconstruction
- Design: [`docs/design/cosmetic-output-sweep.md`](../design/cosmetic-output-sweep.md)

## SSH transport (Phase 25.1)

- [R-434 — `GitServiceSession` seam unifies HTTP and SSH dispatch](../RULINGS.md) — one interface both transports implement; commands pick by parsed remote kind
- [R-435 — SSH port is a thin duplex command spawner](../RULINGS.md) — argv building, quoting, and command resolution stay pure application code; the adapter only spawns
- [R-436 — SSH channel uses web streams](../RULINGS.md) — `WritableStream<Uint8Array>` / `ReadableStream<Uint8Array>`, matching `HttpTransport`'s shape
- [R-437 — Browser inertness via absent `ctx.ssh` capability](../RULINGS.md) — mirrors the existing `CommandRunner`/`HookRunner` idiom
- [R-438 — SSH refusals reuse the existing error taxonomy](../RULINGS.md) — `ADAPTER_UNAVAILABLE` for inert runtimes, `INVALID_URL` for the dash-guard and malformed remotes; no new error codes
- [R-439 — Protocol v0/v1 over SSH only](../RULINGS.md) — `GIT_PROTOCOL` is never set; v2 stays out of scope for both transports
- [R-440 — `parseRemoteUrl` owns ssh/scp parsing; SSRF validation stays HTTP-only](../RULINGS.md) — the dash-guard is the SSH analog of the HTTP SSRF guard; DNS validation doesn't apply since `ssh` resolves its own destination
- [R-441 — OpenSSH-only argv, variant detection deferred](../RULINGS.md) — a documented faithfulness deferral (R-226): PuTTY/plink/tortoiseplink get OpenSSH-shaped flags for now
- Design: [`docs/design/ssh-transport.md`](../design/ssh-transport.md)

## Shallow-boundary commit walk (grafted parents)

- [R-542 — Shallow masking is a grafted commit-read tier](../RULINGS.md) — masking applies at the commit-read tier (`readCommit`/`readCommitData`), not as a walk-time filter; `cat-file` stays raw
- [R-543 — Walk `shallow` option: auto-load with caller-override semantics](../RULINGS.md) — omitted ⇒ loads `.git/shallow`; explicit (including `new Set()`) ⇒ the caller's set wins
- [R-544 — Commit-graph reader disabled by shallow-file presence](../RULINGS.md) — matches git's `commit_graph_compatible` gate; file presence, not set non-emptiness, disables the graph
- [R-545 — `.git/shallow` parser: strict grammar plus entry cap](../RULINGS.md) — git-faithful strictness (`SHALLOW_FILE_MALFORMED`) plus a `MAX_SHALLOW_ENTRIES` DoS cap
- [R-546 — Per-Context shallow-set memo](../RULINGS.md) — `WeakMap` memo with `invalidateShallowSet`, mirroring the loose-object fanout cache
- [R-547 — Masked commits keep their oid](../RULINGS.md) — graft in place; the `id ≡ hash(data)` desync is confined to masked commits and documented
- Design: [`docs/design/shallow-boundary-commit-walk.md`](../design/shallow-boundary-commit-walk.md)

## Reading order tips

- **Onboarding to the codebase?** Read R-001, R-004, R-091 in order. They set the architectural ground rules.
- **Touching the working-tree path?** Read R-018 through R-028 — the merge / checkout / reset family is the most subtle subsystem.
- **Touching pathspec / ignore?** Read R-1033, R-1034, R-038, R-039, R-077 first.
- **Writing tests?** Read R-041, R-883 (the `FsOperations` injection), R-048 — the testing-strategy choices that the rest of the suite follows.
