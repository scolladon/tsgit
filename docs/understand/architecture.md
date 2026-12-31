# Architecture

This document explains what tsgit is built out of and why the layers look the way they do. The bottom line first: tsgit uses **hexagonal architecture** (ports & adapters) with a **tiered application layer**, immutable data, and pure-function composition.

## Dependency rule

```
repository → application/commands → application/primitives → domain
                                  ↘                        ↗
                                    ports ← adapters
```

Dependencies flow one way, inward. The domain core has zero `import` statements pointing outward. Adapters live at the periphery — they depend on ports, never the other way around.

## Layers

| Layer | Location | Responsibility |
|---|---|---|
| **Domain** | `src/domain/` | Git objects (blob / tree / commit / tag), refs, git-index v2/v3, packfile storage, delta resolution. Pure, zero outward deps. Branded types (`ObjectId`, `RefName`, `FilePath`, `FileMode`) enforce domain invariants. |
| **Application** | `src/application/` | Use cases. Commands (Tier 1) orchestrate primitives (Tier 2). |
| **Ports** | `src/ports/` | Interfaces only: `FileSystem`, `HashService`, `Compressor`, `HttpTransport`, `SshTransport`, `ProgressReporter`, `HookRunner`, `PromisorRemote`, plus a `Context` record aggregating them all. |
| **Adapters** | `src/adapters/` | Platform implementations: `Node.js` (real filesystem with realpath-based path containment), `Browser` (OPFS + SubtleCrypto + fetch), `Memory` (first-class test fixture with defensive copying). |

### `FileSystem` write contract (adapter authors)

`write(path, data, options?)` and `writeStream(path, source, options?)` take `WriteOptions { mode?: number }` and **resolve the written file's `FileStat`**. This is a breaking change for third-party `FileSystem` adapters: a write that resolves `void` no longer satisfies the port, and the stat must describe the file as written, since index entries are built from it.

### `FileSystem` optional probes

Beyond the required members, the port offers optional probes that let a caller skip work an adapter can answer more cheaply. A caller always has a fallback that answers identically, so an adapter that omits one stays correct:

- `tryLstat`, `tryReadUtf8`: non-throwing twins of `lstat` and `readUtf8`.
- `lstatIfReachable(path)`: `lstat` that resolves `undefined` for any miss, `ENOENT` and `ENOTDIR` alike.
- `lstatReachableSync(path)`: whether an entry is reachable at `path`, answered synchronously. `true` where `lstat` succeeds, `false` wherever it refuses for any reason, `undefined` when this call cannot be answered synchronously (the Node adapter before its root set is resolved, or once the turn's 1 ms sync budget is spent). It builds no refusal for a miss, so a walk over many mostly-absent paths pays the syscall alone. The Node adapter offers it only with a sync-I/O policy: under `io: 'threadpool'` it is absent, so a caller can tell an adapter that never answers from one whose turn is spent. The memory adapter offers it; the browser adapters omit it. The present-file clear behind [`readIndex`](../use/primitives/read-index.md) is its caller and falls back to `lstatIfReachable`, then `lstat`.

### `FileSystem` optional capability

`holdsRawBytes` is optional too, but it is no probe: leaving it out changes answers. Set it to `true` only when every member takes a path in which a raw byte escape stands for its byte, and `readdir` returns such a name with its escape. Without it, tsgit gives the adapter no ref path built from such a name, and refuses to write one. See [names that are not UTF-8](../use/primitives/resolve-ref.md#names-that-are-not-utf-8).

## Tiered API

| Tier | Purpose | Entry point |
|---|---|---|
| **Tier 1 — Repository** | Ergonomic, discoverable, IDE-friendly | `import { openRepository } from '@scolladon/tsgit'` |
| **Tier 2 — Primitives** | Composable, lazy, tree-shakeable building blocks | `import { walkCommits } from '@scolladon/tsgit/primitives'` |

Commands are built from primitives. Users compose the same primitives into custom workflows.

See [`../use/commands/`](../use/commands/) and [`../use/primitives/`](../use/primitives/) for the surface.

## Design principles

| Principle | Application |
|---|---|
| **Git-faithfulness (prime directive)** | Replicate canonical git's observable behaviour byte-for-byte — object SHAs, ref & reflog contents, on-disk state files, refusal conditions, message formats — unless a ruling explicitly diverges. See [Git-faithfulness](#git-faithfulness) below and [R-226](../RULINGS.md). |
| **FP-first** | Pure functions, immutable data, function composition. |
| **Hexagonal** | Domain isolated from infrastructure via ports. |
| **Object Calisthenics for the domain** | Branded types for domain concepts; no primitives crossing boundaries. |
| **KISS** | Simple over clever. Profile first, optimise second. |
| **YAGNI** | Smallest useful API. No speculative features. |
| **Composition over reimplementation** | New commands MUST build on existing primitives. |

## Git-faithfulness

The prime directive ([R-226](../RULINGS.md)):
tsgit replicates canonical git's **observable behaviour byte-for-byte** — object
SHAs, ref & reflog contents, on-disk state files (`sequencer/`, `MERGE_HEAD`,
`CHERRY_PICK_HEAD`, …), refusal conditions, and message formats — **unless a ruling
explicitly diverges.**

It is enforced mechanically, not by review opinion — a divergence fails the build:

- **Cross-tool interop** (`test/integration/*-interop.test.ts`) invokes real `git`
  and asserts byte-parity ([R-137](../RULINGS.md)).
- **Cross-adapter parity goldens** use the 40-hex commit id as the load-bearing
  signal ([R-128](../RULINGS.md)).
- **The write-surface audit** forces every write surface to ship interop coverage
  ([R-204](../RULINGS.md)).

When in doubt, verify against real `git` (scrubbed `GIT_*`, isolated `HOME`,
`GIT_CONFIG_NOSYSTEM`, signing off) rather than guessing its behaviour. A deliberate divergence is permitted only when it
carries its own ruling recording what diverges
([R-206](../RULINGS.md) is the
template: a conscious, documented, interop-pinned divergence).

## Context

Every command and primitive takes a `Context` — a frozen record that carries:

- The adapter set (`fs`, `hash`, `compressor`, `transport`)
- The repository layout (`workDir`, `gitDir`, `commonDir`, `bare`, `homeDir`) —
  `commonDir` is derived by resolving `.git` gitfile pointers (linked
  worktrees, submodule working directories, `--separate-git-dir`) and differs
  from `gitDir` only in those layouts; see [`worktree`](../use/commands/worktree.md)
- The progress reporter and `AbortSignal`
- The hash configuration (SHA-1 or SHA-256 — detected from the repository's
  own `extensions.objectFormat` when one is declared, else the caller's
  `algorithm` option, else SHA-1; a genuine disagreement between the two
  channels, or with a caller-supplied `hash` adapter's own algorithm, throws
  `OBJECT_FORMAT_CONFLICT`)
- The delta cache (LRU, configurable), plus the cache budgets — explicit
  per-family overrides for the parsed-object memo, the FlatTree cache and the
  delta-base cache, each sized independently rather than as a share of the
  delta cache; see [`performance.md`](performance.md)
- The session handle every session-keyed cache is keyed on, so a derived
  `Context` either shares those caches or starts them cold
- The promisor remote (partial-clone lazy-fetch)
- Optionally the hook runner, config logger, and (Node only) an SSH transport

`openRepository` constructs one `Context`, validates every option once, and binds every command to it. Subsequent calls inherit the configured state — no per-call `{ fs, dir }` re-derivation.

## Subsystems

| Subsystem | Location | What lives here |
|---|---|---|
| **Domain: objects** | `src/domain/objects/` | Blob, tree, commit, tag parsers + serializers; branded value objects. |
| **Domain: storage** | `src/domain/objects-storage/` | Loose objects, packfiles (v2), delta resolution (`OBJ_REF_DELTA` / `OBJ_OFS_DELTA`). |
| **Domain: refs** | `src/domain/refs/` | Loose refs, packed-refs, symbolic refs, peeling. |
| **Domain: index** | `src/domain/git-index/` | Git index v2/v3 parser (v3 carries skip-worktree / intent-to-add). |
| **Domain: diff & merge** | `src/domain/diff-and-merge/` | Tree comparison, three-way merge, conflict representation. |
| **Domain: reflog** | `src/domain/reflog/` | Append-only per-ref logs; `@{N}` / `@{date}` resolution (approxidate subset). |
| **Domain: sparse** | `src/domain/sparse/` | Cone / non-cone pattern parsing, matching, serialization. |
| **Hooks** | `src/ports/hook-runner.ts`, `src/adapters/node/node-hook-runner.ts` | `pre-commit` / `commit-msg` / `pre-push` script execution. |
| **Partial clone** | `src/domain/protocol/object-filter.ts`, `src/application/commands/fetch-missing.ts` | `--filter` parsing, promisor remote port, lazy-fetch on read. |
| **Submodules** | `src/application/primitives/walk-submodules.ts`, `src/application/commands/submodule.ts`, `src/application/commands/internal/submodule-*.ts` | Tree-ish gitlink walk + `.gitmodules` join, recursive into absorbed nested gitdirs. |
| **Cat-file batch** | `src/application/primitives/cat-file-batch.ts`, `src/application/commands/cat-file.ts` | Streaming `git cat-file --batch` equivalent. |
| **Pack auxiliary artefacts** | `src/domain/storage/{rev-index,bitmap,ewah}.ts`, `src/application/primitives/internal/closure-engine.ts` | `.rev` (pack offset acceleration) and pack/midx `.bitmap` (EWAH-compressed reachability) parsers — `rev-index.ts` also holds the `.rev` serializer, written beside every `.idx` tsgit writes; the shared walk-or-bitmap closure engine behind [`revList`](../use/commands/rev-list.md) / [`packObjects`](../use/commands/pack-objects.md). |
| **Ports** | `src/ports/` | Interfaces for I/O and platform abstraction. |
| **Adapters** | `src/adapters/{node,browser,memory}/` | Platform implementations. |
| **Primitives** | `src/application/primitives/` | Tier-2 composable low-level operations. |
| **Commands** | `src/application/commands/` | Tier-1 high-level use cases. |

## Performance strategy

See [`performance.md`](performance.md) for measured numbers. The strategy:

1. Fanout binary search for pack index lookups.
2. LRU delta base cache (16 MiB default).
3. Zero-copy parsing via `DataView`.
4. Streaming inflate (native `DecompressionStream` / `node:zlib`).
5. Stat-cache for working tree (skip re-hashing unmodified files).
6. Platform-optimised hashing (`SubtleCrypto` / `node:crypto`).
7. Parallel I/O with bounded concurrency.
8. `.rev` reverse-index acceleration for the pack offset table — O(n) gather instead of an O(n log n) sort, when a pack's `.rev` is present and usable.

## Security properties

See [`security.md`](security.md) for the full table. Highlights:

- **Path containment** — every path resolves to a location inside one of the adapter's containment roots: `[workDir]` for a normal repo, widened (and minimised) to `{ workDir, gitDir, commonDir }` for a linked worktree or similar layout. Escapes via `..`, sibling-directory string tricks, or symlinks pointing outside every root all throw `PERMISSION_DENIED`.
- **Lock files** — `writeExclusive` (`{ flag: 'wx' }`) provides atomic create-or-fail. Used by ref / index / config update primitives.
- **TLS enforcement** — `http://` rejected by default; opt-in via `allowInsecureHttp`. Certificate validation never disabled.
- **Defensive copying** in the Memory adapter — every read / write clones the `Uint8Array`.
- **Symlink loop protection** — Memory adapter caps at 40 hops (POSIX `SYMLOOP_MAX`).
- **Uniform occupied-name refusals** — the node, memory and browser adapters agree on every write surface: an exclusive create (`writeExclusive`) refuses a file, directory or symlink occupant with `FILE_EXISTS`; a plain write refuses a directory or symlink leaf with `PERMISSION_DENIED`; `rename` refuses what POSIX `rename(2)` refuses. The memory adapter cannot be tricked into a state the node adapter would have refused. The agreement now reaches Windows too: the node adapter enforces the POSIX `rename(2)` kind rules and the exclusive-create symlink verdict itself there, since Windows' own filesystem calls do not.

## Cross-adapter parity (test layer)

Every adapter implements the same `Repository` facade, but only end-to-end
byte-identical equality across them proves they truly agree. Phase 19.5
adds a cross-adapter parity test layer: each `test/parity/scenarios/*.scenario.ts`
declares one `Scenario<TResult>` (inputs + golden `expected` + a `run(repo,
inputs)` body), and three drivers — Node (`test/parity/node.test.ts`),
Memory (`test/parity/memory.test.ts`), and Browser/OPFS (`test/browser/parity.spec.ts`)
— run the scenario against their adapter and assert against the same
`expected`. The golden's 40-hex `commit.id` is the load-bearing signal
([R-128](../RULINGS.md)): a single
non-deterministic byte anywhere in object serialization, hash framing, or
author-identity encoding mutates the SHA-1 and the assertion fails.

A determinism lint (`npm run check:parity-fixtures`) bans `Date.now()` /
`Math.random` / unpinned `new Date(...)` inside scenario files so the
constants stay reproducible across runs and runners. The Browser driver
crosses the `page.evaluate` boundary by name lookup against
`window.__tsgitParity`, populated by a small bundled module
([R-127](../RULINGS.md)).

Phase 19.5a closes the loop with a **browser-surface coverage audit**
(`npm run check:browser-surface`): it parses `src/repository.ts` for
every bound command / primitive, scans `test/browser/*.spec.ts` and
`test/parity/scenarios/*.ts` for `repo.<name>(` and
`repo.primitives.<name>(` call sites, and exits non-zero if any name is
neither covered nor named in the
`tooling/audit-browser-surface.allowlist.json` exemption file. The gate
is blocking ([R-132](../RULINGS.md)):
binary signal, no warn-only grace period. The opening allowlist holds
the four transport commands (`clone` / `fetch` / `push` /
`fetchMissing` — exercised by the network integration suite, not the
browser parity surface) and `runHook` (structurally Node-only;
[R-133](../RULINGS.md)).

The audit is **namespace-aware**: nested-namespace commands bound as
`readonly X: commands.XNamespace` (`config`, `remote`, `branch`, `tag`,
`sparseCheckout`, `stash`) are parsed as tier-1 commands, and dotted
`repo.<namespace>.<verb>(` call sites count as coverage at namespace
granularity — one verb call covers the namespace, mirroring how the
doc-coverage audit maps one page per namespace. `config` carries a
dedicated parity scenario rather than an allowlist entry, because
local-scope config is fully browser-capable
([R-195](../RULINGS.md)).

Property-based tests sit alongside the example-based suite as
`*.properties.test.ts` siblings co-located with per-family
`arbitraries.ts` (added in Phase 19.6 across `header`, `file-mode`,
`index-parser`, `compile-pathspec`/`match-pathspec` and
`parse-gitignore`/`matcher-stack`). Properties are additive — they
never replace example tests ([R-136](../RULINGS.md)) —
and use a tiered `numRuns` budget (200/100/50, [R-135](../RULINGS.md)).

## Rulings

Every settled design choice is one line in the [rulings register](../RULINGS.md); [`design-decisions.md`](design-decisions.md) groups the major ones by subsystem.
