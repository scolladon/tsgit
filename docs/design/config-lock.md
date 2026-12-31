# Design — config writes take the lock

> Brief: every config writer reads the file, edits the text and writes it back with no `config.lock`, so writes made at the same time overwrite one another, and a write goes through while another process holds the lock (backlog 32.128).
> Status: self-reviewed ×2

## Context

```
40 config.set at once on one repository object      today: 40 reported, 1 to 8 kept      after: 40 reported, 40 kept
.git/config.lock held by another process            git: refuses, nothing changed        today: tsgit writes
```

```
today   read config ──────────────> edit ──> write config in place
after   lock config.lock ──> read ──> edit ──> write config.lock ──> rename over config
```

| Piece | Today |
|---|---|
| `src/application/primitives/update-config.ts` | five read-edit-write sites: `updateConfigFileEntries`, `updateConfigOperations`, `readModifyWriteScopedConfig` (behind `setConfigEntry`), `unsetConfigEntry`, `unsetAllConfigEntries` |
| `src/application/primitives/update-config-sections.ts` | two more: `renameConfigSection`, `removeConfigSection` |
| `writeGitmodulesEntry` (`src/application/commands/internal/submodule-add.ts:198`), `dropGitmodulesSections` (`src/application/commands/rm.ts:319`) | write `.gitmodules` past those helpers; `rm` edits text it read before it removed the directories |
| `withLockFile` (`src/application/primitives/atomic-write.ts`) | exclusive create of `<path>.lock`, `commit(content)`, lock removed in `finally`; one attempt, no wait. Used by the sparse patterns, `packed-refs` and the commit-graph |
| `acquireStackLock` (`src/application/primitives/reftable-transaction.ts:231`) | the wait loop to follow |

Rulings that bind: R-226, R-249, R-1187 (key casing kept), R-1188 (sparse keys in the worktree file), R-1529 (raw bytes kept). R-074, which once accepted the missing lock, is superseded. Doctrine: D-2, D-3, D-5, D-8, D-10, D-11, D-13, D-14.

**Pins.** git 2.56.1, macOS arm64, `GIT_*` scrubbed, isolated `HOME`, `GIT_CONFIG_NOSYSTEM=1`, signing off, throwaways only. **today** is a4d47131. **proto** is a scratch copy of `src` in which the seven sites and `writeGitmodulesEntry` go through the helper below; the per-command changes are not in it. An "after" marked † was seen in proto; the others are the target, and the interop rows prove them.

## Requirements

1. No config write that reports success is lost to another tsgit call or to a git process, on an adapter whose exclusive create is exclusive.
2. A held lock is waited for as long as git waits, then refused. The refusal leaves the config as it was and the lock where it stands.
3. Each command, when refused, leaves what git leaves, and goes on where git goes on.
4. No lock of ours outlives a call, refused or not, short of a killed process.
5. `Promise.all` of config calls on one repository object keeps working.
6. `.gitmodules` follows the same rules through `.gitmodules.lock`.

## Design

### How long git waits

| Row | git |
|---|---|
| held, no key set | refuses after 1.05 s, exit 255 |
| `core.configLockTimeout` 0 / 300 / 2500 / `1k` | refuses after 19 / 422 / 2714 / 1244 ms |
| the same, negative | waits without limit |
| lock released after 300 ms | succeeds at 440 ms |
| value `abc`, empty or valueless | exit 128 `bad numeric config value`, **also when no lock is held**; reads are not affected |
| the key held twice | the last one counts |
| the key in `config.worktree`; in a submodule's own config while the superproject syncs, deinits or updates it | used; ignored, the superproject's counts |
| no `HOME`: a write; a write or a read of the global file | written, the global file is skipped; exit 128 `$HOME not set` |
| no `HOME`, `XDG_CONFIG_HOME` names a file that holds `abc` | exit 128 `bad numeric config value` |
| lock 25 years old, a directory, or a dangling link | held like any other; never broken |

git retries only when the lock exists; any other fault fails at once. Attempt *n* is followed by a wait of n² ms, 1000 ms at most, times 0.75 to 1.25.

### Order of the checks

| Second fault, lock held | git | today | After |
|---|---|---|---|
| invalid key; invalid new section name | that fault | that fault | same |
| malformed local config | that fault (exit 128) | `CONFIG_PARSE_ERROR` | same |
| bad `core.configLockTimeout` | the key's fault, after the two rows above | writes | `CONFIG_BAD_NUMERIC_VALUE` |
| `set` or `unset` of a key held twice | lock | `CONFIG_MULTIPLE_VALUES` | lock |
| `unset`, `unsetAll` of an absent key | lock | **returns** | lock |
| rename or remove of an absent section | lock | `CONFIG_SECTION_NOT_FOUND` | lock † |

So `configSet`, `configUnset` and `configUnsetAll` (`src/application/commands/config.ts`) stop reading before the lock: the count, the previous value and the number removed come out of the edit itself.

### The file

| Row | git | today | After |
|---|---|---|---|
| lock path | `<file>.lock` next to the file written: `config`, `config.worktree`, `~/.gitconfig`, the XDG file, `.gitmodules` | none | same |
| config is a link: relative, chained, or through `l/../x` | target rewritten, link kept; the lock stands next to the **target**, resolved as the kernel does | `PERMISSION_DENIED` | as git † |
| link to a target outside the repository roots | followed | `PERMISSION_DENIED` | `PERMISSION_DENIED`, as every write past the roots †; a file system that reaches past them: `PATHSPEC_OUTSIDE_REPO`, the global and system files included, unless the write named one of them |
| dangling link | target created; exit 255 when its directory is missing | `PERMISSION_DENIED` | as git |
| more than 5 links | the 6th link is replaced by a file | `PERMISSION_DENIED` | as git |
| loop | refused, nothing changed | `PERMISSION_DENIED` | refused |
| mode 600, 664, 640, 755 | kept, new inode | kept, same inode | kept † |
| mode 444 | rewritten, 444 kept | `PERMISSION_DENIED` | as git † |
| read-only directory | refused | **writes** | `PERMISSION_DENIED` † |
| missing directory | refused, nothing created | creates it | `FILE_NOT_FOUND`, nothing created † |
| `set` of the same value | file rewritten | rewritten | rewritten |
| `unset` of an absent key | untouched | untouched | untouched † |
| rename or remove of an absent section | rewritten, or created empty when missing, then the refusal | untouched, the refusal | as git † |
| write killed midway | `config.lock` stays, config whole | written in place, nothing guards it | as git |

### The helper

New file `src/application/primitives/internal/config-lock.ts`:

```ts
export interface ConfigEdit {
  readonly before: string;
  /** `undefined`: the edit had nothing to write, and the file was left alone. */
  readonly after: string | undefined;
}

/**
 * Edits one config file under its lock. `edit` gets the text read under the lock and throws to refuse.
 * `settings` is the repository whose `core.configLockTimeout` counts: the superproject when a command
 * writes into a submodule.
 */
export const editConfigFile = (
  ctx: Context,
  path: string,
  edit: (text: string) => string | undefined,
  settings: Context = ctx,
): Promise<ConfigEdit>;
```

Call order:

```
caller: key and value checks
  1  take a turn: calls of one session on one path run in call order
  2  timeout: last core.configLockTimeout over the merged scopes; absent -> 1000; bad -> CONFIG_BAD_NUMERIC_VALUE
  3  file: follow at most 5 links, each directory through realPathOf; missing directory -> FILE_NOT_FOUND;
     a repository's link to a global or system file outside its roots -> PATHSPEC_OUTSIDE_REPO
  4  writeExclusive(<file>.lock); on FILE_EXISTS wait and retry, then RESOURCE_LOCKED
  5  read -> edit (parse, count, change)
  6  chmod the empty lock to the old mode -> write it -> rename over the file;
     an old mode without owner write is set with it first, and exactly after the write
  7  invalidate both config caches
  8  finally: remove a lock that was not renamed
```

- **Nesting cannot deadlock.** `edit` is synchronous and gets text, not a context, so no writer can run inside another. Commands that write several times take the lock several times, as git does.
- **The turn queue** is a `WeakMap<Session, Map<path, Promise>>`; an entry is dropped when its last call ends, and a refused call does not stop the next.
- **The wait counts from the call**, not from the turn, and each call tries at least once. Under a lock that never goes, 40 calls are all refused after 1.25 s, not one second after another.
- **Abort.** The wait listens to `ctx.signal` and ends with `OPERATION_ABORTED`.
- **Step 2 when the scope is not available.** `init` writes over a config the gate has not accepted. The key is then read from the file being written: git refuses `init` over a config that holds `abc`.
- **Step 3 uses `lstat` on the directory**: `exists` on OPFS answers for files only.
- **Readers** see the old file or the new one, never a part. Caches drop after the rename, inside the turn.

`withLockFile` changes in two ways: `commit` takes an optional mode, and the acquire becomes a parameter, so that only the config waits. The other locks keep their single attempt.

`computeConfigScopePaths` (`src/repository.ts:66`) also admits `<path>.lock` for each scope path: the list matches exact paths, so an adapter that can reach the global file would be refused its lock.

### One object, many calls

Measured in proto on APFS, `config.set` with distinct keys, kept / asked:

| Case | today | lock only | lock and queue |
|---|---|---|---|
| 40 | 1 / 40, 7 ms | 40 / 40, 193 ms | 40 / 40, 30 ms |
| 200 | 1 / 200, 17 ms | 200 / 200, 779 ms | 200 / 200, 122 ms |
| 1000 | 20 / 1000, 79 ms | **607 / 1000**, the rest refused, 1349 ms | 1000 / 1000, 706 ms |
| 40, timeout 0 | 1 / 40 | **1 / 40**, the rest refused | 40 / 40, 19 ms |
| 200 over two objects | 9 / 200 | 200 / 200, 893 ms | 200 / 200, 105 ms |
| git in a row beside tsgit in a row: git's keys kept / reported | 25 / 48 | 59 / 59 | 59 / 59 |

In the race git lost its one-second wait once in 60 and said so. One `set` goes from 0.17 ms to 0.44 ms: the price of the lock, the mode and the rename. No config write is on a hot path.

A batch is folded under the lock, one scan of the text per operation. `remote.rename` over 1000 branches of one remote therefore holds the lock for about 1 s, the default wait, so another writer can be refused at that size. At 500 branches it is about 0.6 s. The whole call takes as long as before the lock.

### Each command under a held lock

"config" is `.git/config.lock`, "module" is `.git/modules/<name>/config.lock`. Today every row returns and writes. "Refused" is `RESOURCE_LOCKED`.

| Command | git leaves | After |
|---|---|---|
| `remote.add`, `rename`, `setUrl` | nothing changed | refused, nothing changed † |
| `remote.remove`, a branch tracks it | nothing changed | refused, nothing changed |
| `remote.remove`, no branch tracks it | tracking refs gone, section kept | refused, the same † |
| `branch.create` with tracking; `worktree.add` with a new tracking branch | branch created, no tracking | refused, the same † |
| `checkout` with `createBranch`, or by guess | branch created, index and work tree switched, `HEAD` not moved | refused, the same † |
| `branch.rename` | branch renamed, section kept | refused, the same |
| `branch.delete` | exit 0, a warning; branch gone, section kept | returns, a warning |
| `sparseCheckout.set`, first time | config: nothing; `config.worktree`: only `extensions.worktreeConfig` written | refused, the same † |
| `sparseCheckout.set` that names no mode, `add`, `reapply` | no config write | returns † |
| `sparseCheckout.set` that names its mode, the same one | exit 1, patterns kept | refused, the same † |
| `sparseCheckout.set` in the other mode, `disable` | patterns and mode kept | refused, the same † |
| `submodule.init`, url to write | nothing registered | refused, the same † |
| `submodule.init`, only `active` to write | exit 0, `active` not written | returns, a warning |
| `submodule.sync`, config | no url written, in no module | refused, the same |
| `submodule.sync`, module | the superproject's url is written, the module's is not | refused, the same |
| `submodule.update`, module, `core.worktree` recorded wrong | refused | refused |
| `submodule.update`, module, reconnecting an emptied path | exit 0: checked out, `core.worktree` not written | returns, a warning |
| `submodule.deinit`, config | exit 0: cleared, `core.worktree` unset, section kept | returns, a warning |
| `submodule.deinit`, module | exit 0, a warning: section gone, `core.worktree` kept | returns, a warning |
| `submodule.add`, config | exit 0: gitlink and `.gitmodules` staged, url and `active` not written | returns, a warning |
| `submodule.add`, `.gitmodules.lock` | module cloned, url registered, gitlink staged, `.gitmodules` as it was | refused, the same |
| `rm` of a submodule, `.gitmodules.lock` | exit 0, a warning: submodule removed, `.gitmodules` neither edited nor staged | returns, a warning |
| `fetchMissing` that has a filter to record | nothing fetched | refused † |
| `init` over a held lock | config unchanged | refused, config unchanged † |

"A warning" goes to `ctx.logger?.warn` with the error.

What this takes, beyond the helper:

- **`remoteRemove`** (`src/application/commands/remote.ts:213`) writes in git's order: the branch keys, when there are any; then the tracking refs; then the section.
- **`syncSubmoduleRemote`** (`src/application/commands/internal/submodule-sync.ts`) flushes the batch before the **first** module write, not only when a module shares the config. That is two writes of the superproject's config for a run instead of one, against one per submodule in git. Without it, a held lock is met after the modules changed.
- **`submodule-init`** queues `active` apart from the url, and logs a failed write when only `active` was queued.
- **`registerUrl`, `registerActive`, `unregister`, the reconnect at `src/application/commands/internal/submodule-update.ts:148`** go on past a config fault with a warning. `forgetWorkTree` already goes on in silence: it now warns.
- **`dropGitmodulesSections`** edits the text it reads under the lock, and answers `undefined` when the lock was refused, so nothing is staged.
- Writes into a submodule pass the superproject as `settings`.

### Keys that hold several values

The ledger row "config writes over several values" sits in functions this change edits, and it drops a value where git refuses. `updateConfigOperations` and `updateConfigFileEntries` count a `set` key under the lock and refuse with `CONFIG_MULTIPLE_VALUES`, `requested: 'overwrite'`. The operations before it in the same call are written, as git writes one by one. The public text functions `setConfigEntryInText` and `applyConfigOpInText` keep their behaviour.

| Key held twice | git | today | After |
|---|---|---|---|
| `remote.setUrl` | exit 128, unchanged | first value replaced | refused |
| `remote.rename`, `branch.main.remote` | exit 128, section renamed, both values kept | first replaced | refused, the same |
| `submodule.sync`, either url | exit 128, that key unchanged | first replaced | refused |
| `submodule.update`, `core.worktree` | exit 128 | first replaced | refused |
| `sparseCheckout.set` in the other mode, `core.sparseCheckout` | exit 1, unchanged | first replaced | refused |
| `extensions.worktreeConfig`, twice `false` | exit 1, unchanged | first replaced | refused |
| `init` over `core.bare` twice | exit 128, config unchanged | first replaced | refused |
| `submodule.init`, `active`; `submodule.add`, url | exit 0, a warning, both kept | first replaced | returns, a warning |
| `submodule.add`, `path`, `url` or `branch` of the row in `.gitmodules` | exit 128: both values kept, the keys before it written, gitlink staged, `.gitmodules` not staged | first replaced, staged | refused, the same |
| `branch.create`, `branch.n.remote` | exit 0, a warning; both kept, `merge` written | first replaced | returns, a warning |
| `branch.create`, `branch.n.merge` | exit 0, a warning; both kept, the new one **added** | both dropped | returns, a warning |

`branch.create` counts and decides inside one `editConfigFile` call.

### Branch sections

The rows under a held lock show that `branch.delete` and `branch.rename` never touch the config, lock or no lock:

```
branch.tr.remote = o, branch.tr.merge = refs/heads/x
git branch -m tr n     [branch "n"] remote = o ...      tsgit branch.rename    [branch "tr"] stays: n has no upstream
git branch -d tr       section gone                     tsgit branch.delete    [branch "tr"] stays: the next tr inherits it
```

| Row | git | After |
|---|---|---|
| `delete` | every `[branch "tr"]` block goes, `[branch "tr.y"]` stays | same |
| `rename` | every block is renamed; a branch without one is no fault | same |
| `rename` with `force` over a branch that has a section | both blocks stand under the new name | same |
| `rename` of a branch onto itself | file rewritten, same text; refused under a held lock | same |

Both write after the ref moved (`branchDelete`, `branchRename` in `src/application/commands/branch.ts`), through `removeSection` and `renameSection` operations.

### Push keys of a remote

`remote.remove` and `remote.rename` never touch `branch.<name>.pushRemote` nor `remote.pushDefault`, so a later `push` names a remote that is gone. Both functions are edited here, so both keys follow the remote as in git. git also writes the values of a rename after it has prepared the ref moves and before it commits them; tsgit moves the refs first. The preparation and the move split, with the write between them.

Three points git 2.56.1 settled while this was built:

- `remote.pushDefault` counts when a value in `.git/config` or in `config.worktree` names the remote, and the write goes to `.git/config`. A value from the global or system file alone is left.
- A rename moves `remote.pushDefault` only when the fetch refspec maps into `refs/remotes/<old>/`. The branch keys move in every case.
- The branch keys are written in the byte order of the branch names, which decides what a refused one leaves.

### Rows found while planning

Pinned on git 2.56.1; where a table above says less, these rows stand.

| Row | git |
|---|---|
| bad `core.configLockTimeout` in a command that goes on past a held lock | exit 128 all the same |
| `submodule.update`, `core.worktree` recorded and right | rewritten, so refused under a held lock or over a doubled key |
| `rm` of a submodule, `.gitmodules` an untracked link | exit 128, index untouched |
| `submodule.sync`, superproject's url doubled | stops there; no later module is touched |
| `branch.create`, `branch.n.rebase` doubled | exit 0, a warning, both kept |
| `remote.remove`, `branch.main.remote` or `.merge` doubled | exit 0, a warning, both kept |
| `remote.rename`, `branch.main.remote` or `.pushRemote` doubled | exit 128; section renamed, fetch rewritten, refs not moved |
| `init` over `core.bare` twice | the keys before it are written, then exit 128 |

The mode of the new file comes from the path given, through its links, not from the file resolved.

### Error

```ts
{ code: 'RESOURCE_LOCKED'; resource: 'index' | 'ref' | 'commit-graph' | 'sparse-checkout' | 'config'; path: string; mtimeMs?: number }
```

`path` is the lock file. `.gitmodules.lock` is `'config'` too: git takes it through the same code, and `path` tells them apart. `breakStaleLockMs` stays about the index.

### Adapters

| | `writeExclusive` | `rename` | Result |
|---|---|---|---|
| node | `O_EXCL` | atomic, replaces the entry | holds |
| memory | synchronous | synchronous | holds: 40 / 40 |
| browser (OPFS) | looks, then creates: **two calls at once both succeed** (seen on the mock, then on Chromium) | copy, then remove | one repository object holds, through the queue. Two objects or two tabs can still lose a write. The other locks there have no queue, so two calls of one object are enough |

On OPFS a crash between the copy and the removal leaves the new config and a stale lock: refused until it is removed, nothing lost.

### Docs, size

`docs/use/errors.md` (`RESOURCE_LOCKED`, `CONFIG_MULTIPLE_VALUES`), `docs/use/commands/{config,remote,branch,checkout,worktree,sparse-checkout,submodule,rm,init,fetch-missing}.md`, `docs/understand/security.md` ("Lock files": config, `core.configLockTimeout`, `breakStaleLockMs` is index only, the browser limit), `docs/design/phase-20-6-config-porcelain.md:132`, `docs/known-divergences.md` (one row removed, the `init` row shortened, two rows added: see Out of scope), `reports/api.json`. The proto bundle grows by 62 bytes gzipped before the per-command changes. The commit is breaking (`!`).

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | A held lock | (a) wait up to `core.configLockTimeout`, 1000 ms by default · (b) refuse at once · (c) fixed wait, no key | (a) | git waits and reads the key. Level: story. Trade-off: held-config-lock -> wait-as-git. Basis: REFERENCE(How long git waits). |
| 2 | Calls of one repository object | (a) queue in front of the lock · (b) the lock and its wait only | (a) | (b) refuses 393 of 1000 calls, and 39 of 40 under a timeout of 0; calls that work today would throw. (a) is also six times faster. git has no such case, and the file ends as if the calls came in turn. Level: story. Trade-off: same-object-config-calls -> queue. Basis: owner principle, data loss first; memory, performance above simplicity; the table "One object, many calls". |
| 3 | Error of the refusal | (a) `RESOURCE_LOCKED`, `resource: 'config'` · (b) the same plus `'gitmodules'` · (c) a new code | (a) | One code already covers the other locks, and `path` names the file. Level: contract. Trade-off: config-lock-error -> extend-resource-locked. Basis: code pattern, `'sparse-checkout'` and `'commit-graph'` were added the same way. |
| 4 | `breakStaleLockMs` on the config | (a) index only · (b) config too | (a) | git never breaks a config lock, and no other lock honours the option. Level: story. Trade-off: stale-config-lock -> never-break. Basis: REFERENCE(How long git waits). |
| 5 | Bad `core.configLockTimeout` | (a) refuse every config write · (b) fall back to 1000 | (a) | git refuses with no lock held. Level: story. Trade-off: valueless-key-the-pass-reads -> refuse. Basis: REFERENCE(How long git waits), D-8, R-1605. |
| 6 | Config that is a link | (a) follow it, as git · (b) keep refusing | (a) | A plain rename would replace the link by a file, so the change has to decide. Roots still bound the target. Level: story. Trade-off: linked-config -> follow. Basis: REFERENCE(The file), D-13. |
| 7 | Commands git lets go on (`submodule.add`, `init` of `active`, `deinit`, the reconnect in `update`, `rm`, `branch.delete`) | (a) go on with a logged warning · (b) refuse | (a) | git exits 0 on each row. Level: story. Trade-off: git-warns-and-goes-on -> copy-git. Basis: REFERENCE(Each command under a held lock), D-13. |
| 8 | Order of the writes in `remote.remove` and `submodule.sync` | (a) git's, at the price of one more write · (b) as today | (a) | Under (b) a refused call leaves refs deleted or modules moved where git leaves them. Level: story. Trade-off: refused-command-leftovers -> as-git. Basis: REFERENCE(Each command under a held lock), D-11. |
| 9 | Ledger row "config writes over several values" | (a) fold · (b) leave | (a) | The writes are in the functions this change edits, and a value is lost where git refuses. Level: story. Trade-off: met-again-ledger-row-in-edited-member -> fold. Basis: D-3, D-5, R-1542, R-1582. |
| 10 | `branch.delete` and `branch.rename` leave the config section | (a) fold, as the last part · (b) its own backlog row | (a) | Found by this change's own rows; the renamed branch loses its upstream. About 20 lines on writers this change edits, no new mechanism. Level: story. Trade-off: divergence-the-pins-expose -> fold. Basis: D-11; D-14 does not fit. |
| 11 | Global and system files with the Node adapter | (a) leave the refusal, ledger row · (b) let the adapter write past its roots | (a) | `scope: 'global'` throws `PERMISSION_DENIED` on a write and reads as empty. (b) changes what the adapter may reach: another mechanism. Level: story. Trade-off: scope-file-past-the-roots -> own-change. Basis: D-14, R-1507. |
| 12 | Exclusive create on OPFS | (a) leave it, documented · (b) Web Locks in the adapter | (a) | The queue covers one object. (b) is a second mechanism, for every lock. Level: story. Trade-off: opfs-exclusive-create -> own-change. Basis: D-14. |
| 13 | Missing directory of the config | (a) refuse · (b) create it, as today | (a) | git refuses. Unit fixtures without `.git` have to create it: most of the 41 unit tests that fail in proto. Level: story. Trade-off: missing-config-directory -> refuse-as-git. Basis: REFERENCE(The file). |
| 14 | Breaking mark | (a) `!` · (b) plain fix | (a) | Calls that return today throw. Level: contract. Trade-off: returning-call-now-throws -> breaking. Basis: R-1562, R-1570, R-1610, D-3. |
| 15 | Home of the wait and the queue | (a) `internal/config-lock.ts` over `withLockFile` · (b) all inside `withLockFile` | (a) | The other locks do not wait. Level: mechanics. Trade-off: config-lock-home -> small-module. Basis: R-1573, KISS. |

## Test strategy

**Unit** — `test/unit/application/primitives/internal/config-lock.test.ts`, memory context, fake timers:

- the refusal's code, `resource` and `path`; the lock and the config untouched after it; a lock released during the wait;
- timeout absent, 0, `1k`, negative, `abc`, valueless; the submodule case; the `init` case;
- a fault other than `FILE_EXISTS` is not retried; abort during the wait;
- `edit` throws, the write fails, `chmod` fails, the rename fails: lock removed, config intact, one case each;
- a refused call does not stop the queue; the queue's map is empty at the end; two paths do not wait for each other;
- 5 links and 6 links; a dangling link; a missing directory; mode passed to `chmod`.

Existing suites: `update-config.test.ts`, `config-batch.test.ts`, `submodule-write.test.ts` and `commondir-writes.test.ts` need a `.git` directory in their fixtures, and the tests that count `writeUtf8` calls must watch the rename. The two equivalence comments in `config.ts` go with the guards they describe.

**Property** — none new: no parser or serializer changes. `update-config.properties.test.ts` keeps covering the text functions.

**Interop** — one row per line of the tables above, git and tsgit on copies of one fixture, comparing outcome, config bytes, refs, index, work tree and locks. `core.configLockTimeout=0` keeps the held rows fast.

| Suite | Rows |
|---|---|
| new `test/integration/config-lock-interop.test.ts` | the wait (one row at 300 ms), order of the checks, the file, `remote.*`, `init` |
| `branch-tracking-interop.test.ts` | `branch.*`, `checkout`, `worktree.add`, branch sections |
| `sparse-checkout-worktree-config-interop.test.ts` | `sparseCheckout.*` |
| `submodule-init-sync-deinit-interop.test.ts`, `network/submodule-add-update-http-backend.test.ts` | `submodule.*`, `rm` |

**Concurrency**, in the new suite: 40 `config.set` on one object, all kept; 40 on two objects; git in a row beside tsgit in a row, where every write either tool reports is there at the end. These rows assert what is kept, never a duration.

## Out of scope

- **`mv` of a submodule** — it writes config also; backlog 32.129.
- **`core.sharedRepository`** — tsgit reads it nowhere, so a new config file gets 644 where git gives 664. A mechanism for every file, not for this one. Ledger row.
- **Global and system files with the Node adapter** — candidate 11. Ledger row.
- **What a refused `init` leaves** — git has already copied `description`, `hooks` and `info`; tsgit writes the config first and leaves less. No byte is lost (R-1496).
- **`config --edit`** — git takes no lock there, and tsgit has no such call.
- **Windows** — a rename over an open or read-only file could not be pinned here; the index lock relies on the same rename.
