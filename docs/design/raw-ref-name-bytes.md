# Design — raw bytes in a ref name

> Brief: a ref name that holds a byte outside UTF-8 becomes U+FFFD when tsgit rewrites the reftable or the `packed-refs`
> that lists it. Two names that differ only by such a byte become one, and a branch is lost (backlog 32.120).
> Status: draft → self-reviewed ×3. Linux rows run in a container. Rows 1 and 5 wait for the owner; the text is written on their recommended pick.

<!-- cspell:words DCAE FFFD udce unstorable -->

## Context

```
git branch caf\xe8 (commit one), git branch caf\xe9 (commit two), then one tsgit packRefs

                reftable                         packed-refs
git             one caf\xe8   two caf\xe9        one caf\xe8   two caf\xe9
tsgit, main     two caf\xef\xbf\xbd              two lines named caf\xef\xbf\xbd
```

tsgit holds a ref name as a string, `RefName`. Every reader decodes the bytes with `decode`, which is lossy, and every
writer encodes the string again. A name is also a map key, a sort key and a path, so the loss spreads:

| Place | Loss |
|---|---|
| `decodeSafeRefName` (`src/domain/refs/reftable/reftable-block.ts:283`), used by ref records, symbolic targets and `splitLogKey` (`reftable-log.ts:122`) | the byte |
| `encodeRefValue`, `assembleRefBlocks`, `encodeLogKey` (`reftable-writer.ts:467`, `496`, `899`) | writes the loss back |
| `mergeRefRecords` (`reftable-transaction.ts`), `mergeIterators` (`reftable-stack.ts:154`) | two records under one key: one is dropped |
| `loadPackedRefs`, `packRefs`, `dropFromPackedRefs` (`ref-store.ts:878`, `2635`, `2238`) | the byte, both ways |
| `readHeadFile` (`internal/head-file.ts:58`), `applySetSymbolic` (`ref-store.ts:1966`) | the target of HEAD and of a symref |
| the protocol, bundle, config and state-file readers and writers | the byte, one line each |

The tools exist (`src/domain/objects/encoding.ts`): `decodeEscapingInvalid` turns a byte outside a UTF-8 sequence into the
lone surrogate `U+DC00 + byte`, called **an escape** here; `encodeEscaped` is the exact inverse. Log records use them since
[raw-reflog-subjects](raw-reflog-subjects.md).

Rulings that bind: R-226 and R-249 (faithful data), R-1501 (escape-carrying strings), R-1502 and R-1514 (escapes in public
text), R-1516 (the reftable codec), R-1518 (`@{-n}` gives the well-formed name), R-1512 (names built from commit text), R-1166
(names git refuses), R-1167 (locks keyed by the loose file), R-944 (rejections per ref). Doctrine D-2, D-3, D-5, D-6, D-11, D-14, D-15.

**Pins.** git 2.56.1. macOS arm64 (APFS), and Linux arm64 in a container (overlay on ext4). `env -i`, isolated `HOME`,
`GIT_CONFIG_NOSYSTEM=1`, signing off, `gc.auto=0`, throwaways only. tsgit is 2c24c184, called **main**. **proto** is a
scratch copy with the codec, the order, the name check and the refusals below, run on the same hosts. It does not have `assertStorable`,
the `import` kind (it marks a `set` instead), the fetch that writes `FETCH_HEAD` before it refuses, or the prune and `remote rename` rules. Bytes are shown as `\xNN`.

## Requirements

1. No tsgit command changes the bytes of a ref name it does not write, on either backend: ref records, symbolic targets,
   log keys, `packed-refs` lines, `HEAD`.
2. Two names that differ by one byte stay two refs, in the store and in every result.
3. A command on a ref whose name holds a raw byte acts on that ref or refuses. It never acts on another ref.
4. Names are ordered as git orders them, by byte, wherever the order is written to disk or used for a search.
5. A name crosses fetch, push, clone, bundles, config and `FETCH_HEAD` with its bytes.
6. An ASCII name pays one regular-expression test per comparison and nothing else that shows in a measurement.

## Design

### Pin matrix

**Reftable.** git gives the same answer on macOS and Linux. It accepts a raw name everywhere.

| Command on `caf\xe9` | git | main | proto |
|---|---|---|---|
| `packRefs`, `branch.create topic`, `commit` on `main` | both branches kept | **`caf\xe8` lost**, `caf\xe9` renamed | as git |
| the logs after `packRefs` | `reflog list` names both | `bad revision 'refs/heads/caf\xe8'` | as git |
| `branch.list` | two names | two entries named `cafU+FFFD` | `caf\uDCE8`, `caf\uDCE9` |
| `branch -D`, `branch -m`, `checkout`, given the listed name | done | `BRANCH_NOT_FOUND`, `REF_NOT_FOUND`, `PATHSPEC_NO_MATCH` | as git |
| `commit` while HEAD is on it | the branch moves | **a root commit** on a new branch `caf\xef\xbf\xbd`; log line `commit (initial)` | as git |
| `updateRef` through a symref to it | the target moves, the symref stays | creates `caf\xef\xbf\xbd` | as git |
| `checkout -` back to it | done | `PATHSPEC_NO_MATCH` | as git |
| `branch`, `tag` with a new raw name | created | created as `\xef\xbf\xbd` | as git |

**Files backend, a name git reads from `packed-refs`.** macOS refuses the lock file; Linux creates it.

| Command on `caf\xe9` | git, macOS | git, Linux | main | proto, both hosts |
|---|---|---|---|---|
| `pack-refs --all`, delete of another packed ref | kept | kept | **both lines renamed** | kept |
| `rev-parse`, `branch --list`, `for-each-ref` | found | found | one U+FFFD name | found |
| `checkout`, `checkout -` | done, `HEAD` holds the byte | done | `HEAD` holds `\xef\xbf\xbd` | as git |
| `symbolic-ref refs/heads/sym` to it | done | done | creates; `packRefs` then breaks it | done |
| `commit` on it, `update-ref` through a symref | exit 128 | done | commits to a new loose `caf\xef\xbf\xbd`; `caf\xe9` stays behind | refused |
| `branch`, `tag` with a new raw name | exit 128 | done | creates `\xef\xbf\xbd` | refused |
| `branch -D`, `update-ref -d` | exit 1 | done | U+FFFD deletes **one of the two**, renames the other | refused |
| `branch -m caf\xe9 plain` | exit 128, no `plain` | done | as above, plus `plain` | refused, but `plain` is left: see "Refusals" |
| `branch -m main m\xe9` | exit 128, `main` kept | done | not run | refused, `main` kept |
| `merge` fast-forward, `reset --hard` | exit 128 and 1; tree and index moved, ref not, `ORIG_HEAD` written | done | not run | the same state as macOS git |

The exact refusal on macOS, for each write:

```
fatal: cannot lock ref 'HEAD': Unable to create '<gitdir>/refs/heads/caf\xe9.lock': Illegal byte sequence
```

A real branch `caf\xef\xbf\xbd` at one beside a packed `caf\xe9` at two, files backend, both hosts:

```
git                      two caf\xe9   one caf\xef\xbf\xbd
main, branch.list        one cafU+FFFD                          the raw branch is hidden
main, then packRefs      one caf\xef\xbf\xbd                    the raw branch is lost
proto                    as git
```

So the files backend loses a branch too. The backlog entry records only the doubled line.

**A loose raw file, Linux only.** The file is `refs/heads/caf\xe9`, as git writes it there.

| Operation | git | main | proto |
|---|---|---|---|
| `branch.list` | listed | absent | absent |
| `packRefs` | packed | left loose, untouched | the same |
| `commit` while HEAD is on it | the branch moves | **a root commit** on `caf\xef\xbf\xbd` | refused, nothing written to a ref |
| **`gc` with `gc.pruneExpire=now`**, no reflog | keeps the commits | **deletes the commits only that branch reaches** | **the same as main** |

```
Linux, after tsgit maintenance({ tasks: ['gc'] })
git fsck: error: refs/heads/caf\xe9: invalid sha1 pointer 839f9dab121f5c7ebd704b4e8e2c034410ea3d71
```

The last row is why the loose half must not wait long (row 5).

**Transfer.** The peer holds `caf\xe8`, `caf\xe9`, `main` and the tag `v\xe9`.

| Operation | git | main | proto |
|---|---|---|---|
| `fetch`, protocol v0 | all four | `DUPLICATE_REF`, nothing fetched | reftable: as git |
| `fetch`, protocol v2 | all four | one `origin/cafU+FFFD`, the tag `vU+FFFD` | reftable: as git |
| `fetch` into the files backend, macOS | **stores no ref at all, `main` included**; writes `FETCH_HEAD`; exit 255 | as the two rows above | refused; see "Fetch" |
| `fetch` into the files backend, Linux | all four | as above | refused |
| `FETCH_HEAD` | `branch 'caf\xe9' of …` | `\xef\xbf\xbd` | reftable: as git. Files: left empty by the refusal, which the design corrects |
| `clone`, HEAD on `main` | works on both backends and hosts; the raw names are in **`packed-refs`** | v0: `DUPLICATE_REF` | as git |
| `clone`, HEAD on `caf\xe9`, files | macOS: exit 128. Linux: done | not run | refused by design, not run |
| `fetch` after a clone, the raw branch unchanged, files | done, both hosts | not run | done by design, not run |
| `fetch --prune`, the raw branch gone from the remote, files | macOS: nothing pruned, **`main` updated**, exit 1. Linux: pruned | not run | see "Fetch" |
| `remote rename origin up`, files | macOS: exit 128, no ref moved; `remote.up` is written with its old refspec, `branch.main.remote` keeps `origin`. Linux: done | not run | see "Refusals" |
| `push`, `push HEAD:refs/heads/n\xe9`, `push :refs/heads/caf\xe8` | done | `DUPLICATE_REF`, `PUSH_SRC_REFSPEC_UNMATCHED` | as git (reftable) |
| `bundle create --all` | done | `REF_NOT_FOUND`, no bundle | as git |
| reading that bundle | the bytes | U+FFFD, twice the same name | the escapes |

**Config.** `git checkout caf\xe9` writes `[branch "caf\xe9"]`. On main, `config.set` of any key rewrites the file and turns every
raw byte in it into `\xef\xbf\xbd`: the section no longer belongs to the branch. proto keeps the file.

```
[user] name = J\xe9          commit author        log entry
git                          J\xc3\xa9            J\xe9
main                         J\xef\xbf\xbd        J\xef\xbf\xbd
proto                        J\xc3\xa9            J\xe9
```

**Order.** git sorts names by byte. UTF-16 order differs in two cases, and the first needs no raw byte:

| Names | bytes | git | `<` on strings |
|---|---|---|---|
| U+FF21 and U+1F600 | `ef bc a1`, `f0 9f 98 80` | U+FF21 first | U+1F600 first |
| `\xe9`, U+4E2D, U+E000 | `e9`, `e4 b8 ad`, `ee 80 80` | U+4E2D, `\xe9`, U+E000 | U+4E2D, U+DCE9, U+E000 |
| `\x80`, `\xc3`, U+00E9 | `80`, `c3`, `c3 a9` | `\x80`, `\xc3`, U+00E9 | U+00E9 first |

Main gets the first case wrong today, on valid names:

```
files     tsgit packRefs over U+FF21 and U+1F600
          git rev-parse --verify refs/heads/<U+FF21>    fatal: Needed a single revision
reftable  git deleted <U+1F600> in a newer table
          git branch: main <U+FF21>                     tsgit branch.list: main <U+1F600> <U+FF21>
```

The first is a `packed-refs` whose header says `sorted` and whose lines are not. The second is the merge of the tables: it takes the
smallest head by string while each table is sorted by byte, so it meets the deletion too early and the branch comes back.

**Many names.** 3,000 random names from 12 fragments (ASCII, two to four bytes, stray and cut bytes) went through a proto rewrite on each
backend. git lists the same names in the same order, finds each of the 50 names probed, and `git refs verify` is clean. Prefix lengths, suffix
lengths and block sizes come from the encoded key, `keyBytesOf`, so they count bytes already.

### The name

`RefName` keeps its type. What changes is what it may hold:

```
bytes on disk     refs/heads/caf\xe9
RefName           'refs/heads/caf\uDCE9'       the only string for those bytes
```

- `decodeSafeRefName` decodes with `decodeEscapingInvalid`. Each `encode` of a name becomes `encodeEscaped`: `reftable-block.ts:733`
  and `774`, `reftable-writer.ts:467`, `496` and `899`, and `ref-glob.ts`.
- `mergeRefRecords`, the log shadow keys, `packedNameIndex` and `matches` in `iterateReftableLogs` keep comparing strings. They are right
  as soon as one string stands for one name.
- An escape stands for `80` to `FF` only, so it can never spell a line feed, a space, `/` or a control byte. The gate of
  `isSafeRefName` stays complete for the line-oriented outputs.

**One string for one name.** `decodeEscapingInvalid` gives one string per byte sequence. A caller can type another one:

```
'caf\uDCC3\uDCA9'         encodes to caf c3 a9, the bytes of 'café'         two strings, one ref
'a\uDCE2\uDC80\uDCAE'     encodes to U+202E, which the name check refuses    the check is stepped over
'a\uD800'                 encodes to a U+FFFD                                another ref
```

So `validateRefName` refuses a name that is not what its bytes decode to (row 3):

```ts
// ref-validation.ts, after throwIfBadChars; the test skips every name without a surrogate
if (SURROGATE.test(name) && decodeEscapingInvalid(encodeEscaped(name)) !== name)
  throw invalidRef('ref name must be the spelling of its bytes');
```

Main accepts all three and creates branches of U+FFFD. A decoded name always passes.

**`@{-n}`.** `branchLeft` returns the slice of the reflog message as it is. The re-decode that R-1518 asked for goes.

### The order

```ts
// src/domain/refs/ref-name-order.ts
/** git's order, by byte. `<` agrees with it unless a name holds a unit from U+D800 up. */
export const compareRefNames = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!BEYOND_BYTE_ORDER.test(a) && !BEYOND_BYTE_ORDER.test(b)) return a < b ? -1 : 1;   // /[\uD800-\uFFFF]/
  return compareBytes(encodeEscaped(a), encodeEscaped(b));
};
```

It replaces the three private copies (`ref-store.ts:688`, `reftable-ref-store.ts:139`, `reftable-transaction.ts:331`) and
`compareRefName` (`commands/branch.ts:156`), and it is used at each `<` on a name:

| File | Where |
|---|---|
| `ref-store.ts` | `:532` prune order, `:608` smallest name, `:783` the bisection, `:814` the prefix index |
| `reftable-stack.ts:99` | `minName` |
| `packed-refs.ts` | `:112` `serializePackedRefs`, `:141` and `:147` `keptAfterDrops` |
| `ref-name-conflict.ts` | `smallestNameUnder`, `transactionNamesOf` |
| `commands/tag.ts:90`, `name-rev.ts:102`, `bundle-create.ts:119`, `internal/fetch-ref-map.ts:248` | listings |

`name + '/'` as a seek floor stays right: the byte order of `<name>/` is that of the encoded string.

Sorting 20,000 ASCII names: 6.0 to 7.1 ms with `<`, 9.5 to 11.3 ms here, 20.6 to 39.0 ms with a loop over units. No bench pair: below 1 µs a name,
once per listing (D-7, second counter-case).

### The files backend

A name holding an escape has no path in the `FileSystem` port: its paths are strings, and Node writes a lone surrogate as `\xef\xbf\xbd`.
That is how main reaches another ref's file. So the store never builds a path from such a name:

| Route in `createFilesRefStore` | For a name with an escape |
|---|---|
| `resolveDirectAt` | reads `packed-refs` only. A regular file in the way still hides it: `isBlockedAt` is asked about the deepest directory without an escape |
| `readReflog`, `readReflogLenient`, `hasReflog` | no log |
| `looseDuplicates` | no loose copy, so `packRefs` removes no other ref's file |
| `applyRefUpdates`, `moveReflog`, `copyReflog` | refused, before anything is written |
| `reflog-store.ts`, `record-ref-update.ts` through `refReflogPath` | the same two answers: read as no log, append refused |

Contents keep their bytes: `HEAD`, a symref body and `packed-refs` are read with `read` and `decodeEscapingInvalid`, and written with
`encodeEscaped`. `TEXT_ENCODER` and `TEXT_DECODER` leave the file.

**Refusals (row 4).** `unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8')`. The name is not
echoed. macOS git refuses the same writes; Linux git makes them. `applyRefUpdates` checks every name of the run first, so a run is refused whole,
as a git transaction is. Two commands write in several steps and need the answer before the first one:

```ts
/** Refuses the names this backend cannot store. Reftable: none. */
readonly assertStorable: (names: ReadonlyArray<RefName>) => void;
```

- `renameBranch` calls it with `from` and `to`. Without it, `branch.rename` leaves `plain` behind.
- `remoteRename` calls it with every ref it is about to move, after the config step git has already done at that point.
- `fetch` calls it with the targets it is about to change.

A commit, a fast-forward or a `reset --hard` on such a branch stops at the ref write, after the objects and the tree. That is what macOS git
does, state for state (last row of the files table).

**Fetch (row 8).** git writes `FETCH_HEAD`, then fails the one transaction. tsgit stores refs one by one and writes
`FETCH_HEAD` last. `applyRefsAndBuildResult` judges the map first; if one ref to be written is not storable, it writes `FETCH_HEAD` and throws, with no
ref stored. A raw ref that is already up to date is not written, so a clone goes on fetching while its raw branches stand still.
Pruning is apart: git reports the stale ref it cannot delete, prunes none, stores the rest and exits 1. So tsgit keeps that refusal, does the store and
`FETCH_HEAD`, and throws it at the end.

**Clone (row 6).** git's clone writes the fetched refs straight to `packed-refs`, so a raw name needs no path. A new update kind does
that for the names that need it:

```ts
| { readonly kind: 'import'; readonly name: RefName; readonly id: ObjectId; readonly reflog?: ReflogAppend }
```

Reftable: the same as `set`. Files: a name without an escape is written as `set` writes it today; the names with one are merged into `packed-refs`
in one rewrite, peeled by `buildPackedEntry`, with no log. `writeFetchedRefs` uses it for `refs/remotes/origin/*` and `refs/tags/*`. The local
branch of HEAD stays a `set`: a raw one is refused, as macOS git refuses it.

### Every other text that holds a name

Once a name carries escapes, a reader that still gives U+FFFD no longer matches it. `branch.caf\xe9.merge` would not be found, and a
push would not see the remote's branch. So these move together (row 7). Each is a swap of the decoder or the encoder.

| Text | Reader | Writer |
|---|---|---|
| v0 and v2 advertisement, symref capability, wanted refs | `protocol/upload-pack.ts:166`, `264`, `423`, `461`; `v2/ls-refs.ts:109`; `v2/fetch.ts:93`, `117`, `133` | `v2/ls-refs.ts:23` (`ref-prefix`) |
| push commands, certificate, report | `protocol/receive-pack.ts:166` | `receive-pack.ts:49`, `92`–`122` |
| bundle header | `bundle/parse-bundle-header.ts:162`, `205`, and `byteLength` (`:22`) | already escapes |
| `FETCH_HEAD` | `internal/fetch-head.ts:112` | `:97` |
| config file | `config-read.ts:738`, `833`, `2701`; `config-scoped-read.ts:133` | `update-config.ts`, five writes; `update-config-sections.ts:260`, `291`, and its read |
| `rebase-merge/head-name`, `BISECT_START` | `rebase-state.ts:451`; `checked-out-branches.ts:30` | already escapes; git writes the second |
| a submodule's `HEAD` | `internal/gitlink-head.ts:239` | — |

`byteLength` in the bundle parser finds the start of the pack. It must use the encoder that matches the decoder (lesson 093). proto reads a git
bundle with raw names.

The config row covers more than names. Any raw byte in the file survives a tsgit write, `config.get` returns the escape, and `user.name`
closes its ledger row. A config value used as a path or an argument still reaches the system as U+FFFD, as on main.

### Every reader of a name

Lesson 093: each place that measures, slices, sorts or maps a name.

| Reader | What it takes | Verdict |
|---|---|---|
| prefix and suffix lengths, varints, block sizes, restarts (`reftable-writer.ts`) | the encoded key | bytes, right |
| `lookupReftableRef`, `findInBlock`, the ref index | the encoded target | bytes, right |
| `refNamePrefixes`, `shortBranchName`, `startsWith` | cuts at `/`, ASCII prefixes | right |
| `rewriteSymbolicTarget` (`remote.ts:296`) | cuts at a length in units; git cuts bytes | right under `refs/remotes/<from>/`, where both share the prefix; a target elsewhere, cut inside a character, differs on main too: not run |
| `heldBranches`, prune's `fetched` set, `byName` maps | equality | right, one string per name |
| `compileRefGlob`, `compilePathnameGlob` (`ref-glob.ts`) | encoded text | `encodeEscaped` |
| `fsck` name checks | `isSafeRefName` | a raw name is good, as for git |
| reflog messages, `MERGE_MSG`, conflict markers, `git-rebase-todo` | text around the name | already written with `encodeEscaped`; now they hold git's byte |
| a hook's arguments, `GIT_*` variables, a loose path | the operating system | U+FFFD in arguments, as on main; no path is built |
| `rebase --rebase-merges` labels | built from commit text | unchanged, R-1512 |

### Changes

| # | Part | Commit | Lines | Needs |
|---|---|---|---|---|
| 1 | Order: `compareRefNames` and its sites | `fix(refs):` | 90 | — |
| 2 | Name codec and `validateRefName`; reftable; files contents; `@{-n}` | `fix(refs)!:` | 200 | 1 |
| 3 | Files backend: no path, refusals, `assertStorable`, rename and copy | `fix(refs)!:` | 180 | 2 |
| 4 | Protocol, `FETCH_HEAD`, bundle, fetch refusal, clone import | `fix(fetch):` | 190 | 2, 3 |
| 5 | Config and state files | `fix(config):` | 90 | 2 |
| 6 | Docs, ledger, `reports/api.json` | `docs(...)` | 80 | all |

Lines are source and docs, without tests. Parts 2 and 5 land in one push: between them a raw branch loses its config section. The whole is above M. The parts
do not stand alone (row 7), and the piece that does is already split off (row 5).

Gzip, scratch build: node entry +295 B, browser entry +297 B, before `assertStorable` and `import`. A cap is raised in a `chore(size):` commit
if the clean build needs it.

Docs: `docs/use/commands/branch.md`, `tag.md`, `checkout.md`, `fetch.md`, `clone.md`, `config.md`, `docs/use/primitives/update-ref.md` and
`internals.md` (the escape, out and in; the refusal). Ledger: the `(user.name bytes)` and `(bundle prerequisite comment)` rows go. New
row: Linux loose raw names, unless row 5 folds or schedules them.

### Public surface

| Member | Change |
|---|---|
| every returned ref or branch name | an escape where U+FFFD stood |
| every accepted name | an escape names its byte; a string that is not the spelling of its bytes throws `INVALID_REF` |
| a write to a raw name on the files backend | throws `UNSUPPORTED_OPERATION` where main wrote another ref: breaking (D-3) |
| `config.get`, `getAll`, `list` | an escape where U+FFFD stood |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What a public result shows for a raw byte in a ref name | **a** the escape · **b** U+FFFD in the result, the escape inside the store · **c** U+FFFD in `name`, the exact name in a second field | a | **a**: `branch.list` gives two distinct names and each can be passed back. Printed as UTF-8 it shows U+FFFD, `JSON.stringify` writes `\udce9`, and `encodeURIComponent` throws on it. **b**: `caf\xe8` and `caf\xe9` are two entries with one name; neither can be passed to `checkout` or `branch.delete`; if a real `cafU+FFFD` exists, `branch.delete` of a listed raw name deletes that other branch. `checkout -` works and returns a name it would not accept. Every command that returns a name needs a conversion. **c** has the faults of b for a caller that ignores the new field. a supersedes R-1518 and narrows the last sentence of D-15 to paths; R-985 (index paths) and R-1512 (names built from commit text) stay as they are. ASK(a\|b\|c): D-15 says names stay on the decoded view, and R-1518 refused the escape in a name because the ref store gave U+FFFD. |
| 2 | What a caller's escape in a ref name means | **a** the byte, on every command that takes a name · **b** refused · **c** U+FFFD, as main | a | git takes the bytes as an argument. A name that is shown and refused is the fault of 1b. c acts on another ref. It holds under 1a and 1c. Trade-off: raw-byte-in-caller-ref-name -> escape-in. Basis: R-226, R-1501, the pick of row 1. |
| 3 | A name that is not the spelling of its bytes: `\uDCC3\uDCA9` for `é`, a lone `\uD800` | **a** refuse, `INVALID_REF` · **b** respell it, as R-985 does for index paths · **c** accept | a | c gives two map keys for one ref and lets U+202E past the name check. b needs every caller to use the returned value; `update-ref.ts:82`, `fetch.ts:770`, `submodule.ts:790` and every `isSafeRefName` take the refusal alone. Main turns these into branches of U+FFFD. Trade-off: ref-name-not-its-spelling -> refuse. Basis: PATTERN(src/domain/refs/ref-validation.ts), DOCTRINE(D-12). |
| 4 | A write to a raw name on the files backend, until paths can hold the byte | **a** refuse, on every host · **b** main: write the U+FFFD file · **c** write it to `packed-refs` | a | a is macOS git. On Linux git writes, and there a `fetch` that succeeded with a wrong name now throws. b moves a ref the caller did not name, and hides or overwrites a real one. c succeeds where macOS git refuses, and on Linux an existing loose file would shadow the new value. Trade-off: raw-name-without-a-path -> refuse. Basis: R-226, DOCTRINE(D-3), PATTERN(R-1166). |
| 5 | Loose raw names on Linux (32.28's port) | **a** their own change, ranked right after this one · **b** a, and until then `gc` prunes nothing when the walk lists a loose ref whose file is not found · **c** fold them here | a | They need paths that hold bytes: about 30 call sites of the Node adapter, `readdir` with byte names, the containment check, and the worktree paths that R-973 and R-985 keep off the disk. An estimate of 350 source lines, size M to L, with a CI job that runs on Linux only. Parts 1 to 5 work without it. Until it ships, tsgit does not see such a branch, and **its `gc` deletes that branch's commits**, as on main. b costs a few dozen lines (an estimate, not written) that the next change removes. ASK(a\|b\|c): D-14 splits a second mechanism, D-5 folds a proven data loss in an edited seam whatever its rarity; and the rank, above 32.115 or not, is the owner's. |
| 6 | How `clone` stores a raw name on the files backend | **a** in `packed-refs`, raw names only · **b** every fetched ref in `packed-refs`, as git · **c** refuse the clone | a | git's clone of such a repository works on both hosts because it packs. c would refuse it. b changes the layout and the logs of every clone, which this change does not need: the refs read the same. Trade-off: clone-raw-name-storage -> packed-raw-only. Basis: R-226, owner principle (no scope inflation). |
| 7 | Protocol, bundle, `FETCH_HEAD`, config and state files | **a** in this change · **b** stores first, the rest as its own change | a | Under b, `branch.caf\xe9.merge` and the advertised names stop matching the store: pull, push and tracking lose the match main has by accident, U+FFFD on both sides. They are the same codec, one swap each. The config swap also stops `config.set` from destroying raw bytes, proven above. Trade-off: every-text-holding-a-ref-name -> fold. Basis: DOCTRINE(D-2), DOCTRINE(D-5), DOCTRINE(D-11). |
| 8 | A fetch that brings a raw name to the files backend | **a** write `FETCH_HEAD`, store nothing, throw · **b** reject that ref in `updatedRefs`, store the others · **c** store up to the first raw name, then throw | a | a is macOS git: `main` is not stored either. b invents a rejection git does not have; R-944 lists the two git reports per ref. c depends on the order of the map. Trade-off: fetch-unstorable-name -> all-or-nothing. Basis: R-226, DOCTRINE(D-13). |
| 9 | The order of valid names above U+D7FF | **a** fold it here · **b** its own item | a | This change needs the comparator for the escapes, and its sites are the same. Left alone, `packRefs` hides a branch from git, and a deleted branch comes back. Trade-off: ref-name-order -> byte-order. Basis: DOCTRINE(D-5), DOCTRINE(D-11), R-226. |
| 10 | The error of the refusal in row 4 | **a** `UNSUPPORTED_OPERATION` · **b** `INVALID_REF` · **c** a new code | a | git calls the name valid (`check-ref-format` exits 0) and fails at the file. `INVALID_REF` is read as "no such ref" by `isSafeRefName` and its callers. A new code widens the public union for one case that row 5 removes. Trade-off: unstorable-ref-name-code -> unsupported-operation. Basis: PATTERN(src/domain/error.ts), YAGNI. |

## Test strategy

**Interop, red first.** New `test/integration/raw-ref-name-interop.test.ts`, on the model of `raw-reflog-interop.test.ts`: one seed per backend,
copied for each tool, then `for-each-ref`, `reflog list`, `HEAD`, `packed-refs` and the config compared as bytes.

The files seed is written by hand into `packed-refs`, since macOS cannot create the refs. A raw name goes to git through
`sh -c 'git … "$(printf "caf\351")"'`.

| Group | Rows | Host |
|---|---|---|
| rewrites | `packRefs`, `branch.create`, `commit`, `reflog delete`, `branch.delete` of another ref; both backends | all but Windows |
| on a raw branch, reftable | `commit`, `checkout`, `checkout -`, `branch.delete`, `branch.rename` both ways, `updateRef` through a symref, `tag.create` | all but Windows |
| on a raw branch, files | the writes of the files table: git's exit is not 0, tsgit throws, both leave the same refs, index and tree | macOS only |
| beside a real U+FFFD branch | `branch.list`, `packRefs`, `branch.delete` of each | all but Windows |
| order | U+FF21 and U+1F600: `packRefs`, then git finds both; a deletion in a second table | all |
| transfer | `fetch` v0 and v2, with `--prune`, and again with nothing new; `push` of three kinds, `clone` on both backends, `remote rename`, `FETCH_HEAD`, bundle both ways | all but Windows; `fetch` to files: macOS |
| config | `config.set` keeps the section; `user.name` in the commit and the log | all |
| Linux loose names | `branch.list` and `commit`: the values of the ledger row, so row 5's change has to flip them | Linux only |

The CI Linux job is the first run of the last row there; its values were pinned in a container. Order rows with valid names use loose files on
macOS: APFS accepts them. Windows was not pinned.

**Unit.**

| Suite (`test/unit/`) | Rows |
|---|---|
| `domain/refs/ref-name-order.test.ts`, new | each pair of the order table; equal names; a prefix; one name beyond U+D7FF on either side alone |
| `domain/refs/ref-validation.test.ts` | an escape passes; the three misspellings are refused, with their reason; an astral name passes |
| `domain/refs/reftable/*` | a raw byte in a name, a target and a log key, both ways; two names a byte apart in one block and in two tables; a deletion met early |
| `domain/refs/packed-refs.test.ts` | the byte order; `packedRefsWithout` drops one of two names a byte apart |
| `application/primitives/ref-store.test.ts` | each route of the files table, with a loose U+FFFD file present: it is never read, locked or removed; a run refused whole; `import` |
| `application/commands/fetch`, `clone`, `branch` | `FETCH_HEAD` written and no ref stored; a raw ref up to date; `assertStorable` before the first write of a rename |

What the old forms refused stays tested (lesson 095): a dangerous name still fails with `INVALID_REFTABLE` or `INVALID_PACKED_REFS`, raw byte or not;
U+202E is refused in both spellings.

The suites nearest the change ran on proto: 201 files pass, 9 fail, 35 tests. Thirty-one count, stub or fail `readUtf8`; the call is now `read`. Four
expect U+FFFD and flip: three rows of `prior-checkout-resolvers.test.ts`, one of `receive-pack.test.ts`.

**Properties** (lenses 1 and 4): any safe bytes as names come back from `serializeReftable` and `serializePackedRefs` unchanged and in
`compareBytes` order; `compareRefNames(a, b)` has the sign of `compareBytes` on the encoded names, over ASCII, astral, U+E000 to U+FFFF and escapes.

**Mutation**, one narrowed bucket at concurrency 1: `ref-name-order.ts`, `ref-validation.ts`, `packed-refs.ts`, `ref-name-conflict.ts`,
`reftable-stack.ts`, the changed lines of `reftable-block.ts`, `reftable-writer.ts`, `ref-store.ts`, `fetch.ts` and `clone.ts`.

## Out of scope

- **Loose raw names on Linux** (row 5): they need paths that hold bytes, the port 32.28 describes. What stays wrong until then: the table "A
  loose raw file", and each refusal of the files table that Linux git would accept.
- **The message bytes of a clean `cherry-pick`** (32.115): the next item.
- **`rebase --rebase-merges` labels** (R-1512): built from well-formed text, unchanged.
- **Arguments and environment of a child process**: a hook that receives a raw name gets U+FFFD, as on main. Node's `spawn` takes strings. Not run.
- **U+202A to U+202E and U+2066 to U+2069 in a name**: tsgit refuses what git accepts. The ledger has it, and the check is deliberate.
- **The layout of a clone** (row 6b): tsgit writes loose refs where git packs. The refs read the same.
