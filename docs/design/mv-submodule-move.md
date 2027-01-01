# Design — `mv` moves a submodule

> Brief: `mv` refuses a submodule named alone, and leaves one broken when it moves inside a directory: `.gitmodules`, the `.git` file and `core.worktree` keep the old path (backlog 32.129).
> Status: self-reviewed ×3 → accepted → implemented; six rows and four rulings added in review

## Context

```
mv(['d'], 'e'), d/s1 a submodule
                       git 2.56.1                       tsgit today
index                  e/s1, .gitmodules staged         e/s1
.gitmodules            path = e/s1                      path = d/s1
e/s1/.git              gitdir: ../../.git/modules/d/s1  the old text, wrong once the depth changes
core.worktree          ../../../../e/s1                 ../../../../d/s1
git status after       exit 0                           exit 128, cannot chdir to '../../../../d/s1'

mv(['sub'], 'new')     moved, the same four writes      MV_BAD_SOURCE
```

| Piece | Today |
|---|---|
| `src/application/commands/mv.ts` (805 lines) | `sourceExistsOnDisk` takes a file entry for a file or a link, so a submodule directory is a bad source; `executePlan` renames and moves index entries, nothing else |
| `connectWorkTreeAndGitDir` (`src/application/commands/internal/submodule-absorb.ts:300`) | git's `connect_work_tree_and_git_dir`: the `.git` file, then `core.worktree` under the module's config lock |
| `readableCheckout` (same file) | git's `read_gitfile` that dies: a `.git` file it cannot follow refuses |
| `enforceGitmodulesStaged`, `dropGitmodulesSections`, `assertNotLinked` (`src/application/commands/rm.ts`) | git's staging check, the edit of `.gitmodules`, its staging |
| `updateConfigFileEntries` (`src/application/primitives/update-config.ts`) | a `set` under the lock of `.gitmodules`, through `config-lock.ts`; a key held twice refuses |
| `warnPastConfigFault`, `readGitmodulesRows`, `gitmodulesRowAt`, `validateRows`, `isSubmoduleActive` | the rest of what git reads and warns about |

Rulings that bind: R-226, R-249, R-1220, R-1223, R-1226, R-1455, R-1459, R-1565, R-1595, R-1621, R-1635, R-1642, R-1646, R-1647. Doctrine: D-2 to D-7, D-11, D-13, D-14.

## Requirements

1. A submodule moves as git moves it, named alone or inside a directory: gitlink, `path` in `.gitmodules`, that file staged, `.git` file, `core.worktree`, and the same two pointers of every active nested submodule.
2. `git status` and `git submodule status` answer after the move wherever they do after git's own move.
3. Every refusal and every skip in the matrix below matches git's, and so does what a refused call leaves on disk.
4. Every write of `.gitmodules` and of a module's config takes the lock of that file, through the shared helper.
5. A `mv` with no submodule reads no `.gitmodules` and no `.git` file.

## Design

### Pinned matrix (git 2.56.1, scrubbed environment)

Fixture: a superproject with files `a`, `d/f`, `keep/x`, `keep/deep/y`; submodules `sub`, `d/s1`, `d/s2`, `nm` (name `other`), `nest` (which holds a populated `inner`), all absorbed. git and tsgit ran on copies of it. "BAD" is tsgit's `MV_BAD_SOURCE`, nothing changed. "broken" is: tsgit returns, moves the index entries and the directory, rewrites none of the three files, and `git status` then exits 128.

**The move**

| Row | Command | git | tsgit today |
|---|---|---|---|
| A1 | `mv sub sub2` | `.gitmodules` `path = sub2`, staged; `gitdir: ../.git/modules/sub`; `core.worktree ../../../sub2`; both status commands exit 0 | BAD |
| A2 | `mv sub e/deep/sub` | `gitdir: ../../../.git/modules/sub`, `../../../e/deep/sub` | BAD |
| A2b | `mv d/s1 up` | `gitdir: ../.git/modules/d/s1`, `../../../../up`; the module directory keeps its name | BAD |
| A3 | `mv nm nm2`, then `mv nm2 keep/nm3` | the section `[submodule "other"]` keeps its name, its `path` follows twice | BAD |
| A4 | `mv d e`; `mv d keep/deep` | both submodules rewritten, `d/f` moved | broken; the second makes tsgit's own `status` throw `GITFILE_NOT_A_REPOSITORY` |
| A4c | `mv nest nest2` | `nest` and `nest/inner` both rewritten: `../../../../../nest2/inner` | BAD |
| A4d | `mv p keep`, `p/nest` holds `inner` | three levels, all rewritten | broken |
| E3 | `mv -k sub nosuch d keep` | `sub` and `d` moved and rewritten, `nosuch` skipped | `sub` skipped, `d` broken |
| F1 | `mv sub keep`, `mv sub/ keep/` | `keep/sub` | BAD |
| F2 | `mv sub nm`, `nm` a submodule | `nm/sub`; the gitlink `nm` leaves the index | BAD; a file moved there is already as git |
| L | the superproject is a linked worktree, `mv sub e/sub` | `gitdir: ../../../work/.git/worktrees/wt/modules/sub`: the module is the one the `.git` file names | broken for a directory |

**What stands at the path**

| Row | State | git | tsgit today |
|---|---|---|---|
| B1 | empty directory, not checked out | moved; `.gitmodules` rewritten; no `.git`, no config written | BAD; broken in a directory |
| B2 | no directory | exit 128 `bad source` | BAD, same |
| B2d | no directory, inside `d` | exit 128 `bad source, source=d/s1, destination=e/s1`, nothing moved; `-k`: the rest moves, `d/s1` stays in the index | **returns**, index moved to a path with nothing on disk |
| C1 | `.git` is a directory | moved; `.gitmodules` rewritten; the repository is left as it is | BAD |
| R3 | `.git` is a link to the module directory | as C1: neither pointer is written | BAD |
| R3b | `.git` is a link to a pointer file | written through the link | BAD |
| R5 | `.git` is a directory that is no repository | as C1 | BAD |
| R1 | the `.git` file names a repository outside the superproject | both pointers written, there too | BAD |
| R2 | absolute pointers | rewritten as relative ones | BAD |
| H8, R4 | `core.worktree` absent, or naming another directory | written | BAD |
| R8 | not active in `.git/config` | moved and rewritten all the same | BAD |
| G3 | a file or a link stands there | renamed as a file; `.gitmodules` not touched | same |
| G4 | `.git` file that names nothing, or is malformed | exit 128 `gitfile does not point to a valid repository: sub/.git` or `invalid gitfile format`, nothing moved, under `-k` too | BAD; broken in a directory |
| M1 | the gitlink is unmerged | exit 128 `source directory is empty`; `-k` skips; in a directory the member stays in the index, `-k` moves the rest | BAD; `MV_SOURCE_CONFLICTED` in a directory |

**`.gitmodules`**

| Row | State | git | tsgit today |
|---|---|---|---|
| D1 | content differs from the index | exit 128 `Please stage your changes to .gitmodules or stash them to proceed`, before anything moves; under `-k`, `-f`, `-n` too | BAD; broken in a directory; `-k` skips `sub` and moves the rest |
| D1t | touched, or its mode alone differs | moved; the new mode is staged; under `core.fileMode=false` the recorded mode is | BAD |
| D2 | unmerged | the directory is renamed, then exit 128 `Cannot change unmerged .gitmodules`; index untouched | BAD |
| D3 | untracked, ignored or not | rewritten and **staged** | BAD |
| B4 | no file, recorded or not | moved, no word about it, nothing staged, the two pointers written | BAD |
| B3 | no section for the path | the same, with `warning: Could not find section in .gitmodules where path=sub` | BAD |
| Q1 | skip-worktree, absent | as B4 | BAD |
| Q2 | skip-worktree or assume-unchanged, edited | rewritten and staged, the flag cleared | BAD |
| P1 | a bad `update` mode, a key without a value, a malformed line, in any section | the first submodule is renamed, then exit 128; `-n` passes | BAD |
| P2 | an untracked link | rewritten through the link, both pointers written, then exit 128 `invalid path '.gitmodules'`; index untouched | BAD |
| T2, T3 | a link over a tracked file; intent-to-add | exit 128 `Please stage your changes` | BAD |
| P3 | CRLF file, `core.autocrlf=input` | the blob staged holds LF; with `core.safecrlf=true`, exit 128 after the moves | BAD |
| P5 | `mv .gitmodules sub keep` / `mv sub .gitmodules keep` | as B4 / the moves, then exit 128 `unable to stat '.gitmodules'` | BAD |

The text of the edit was compared for 20 shapes: comments, CRLF, header and key on one line, `PATH`, no final newline, a continued value, a byte order mark, a doubled section, and new paths that hold a space, `#`, `;`, `"`, `\`, a tab, a CR, an accent, a leading or a trailing space. `updateConfigFileEntries` writes git's bytes in every one. git rewrites one line and keeps the rest. Two sections that name one path: the later one is rewritten, which is `gitmodulesRowAt`'s answer. A `path` held twice in one section: `warning: submodule.sub.path has multiple values`, not rewritten, not staged, exit 0. A name git calls suspicious (`../x`): as B3.

**Destinations and order of the checks**

| Row | Command | git | tsgit today |
|---|---|---|---|
| E2 | `mv sub a`, `-f` or not; `mv sub keep` with `keep/sub` there | exit 128 `destination already exists`; `-k` skips | BAD |
| F0 | `mv sub sub/x` | exit 128 `can not move directory into itself` | BAD |
| E4 | dirty `.gitmodules` and a second fault | the staging check comes after `bad source`, `into itself` and `destination already exists` of the same source, and before a missing parent | — |
| O | `mv d nosuch keep`, a fault in a member of `d` | `bad source, source=nosuch`: every named source is checked first, then the members | the member's fault when it is a conflict |
| F7 | `mv sub lk/sub`, `lk` a link to a directory | moved, with `-k` or not; the pointers name the real path | BAD |
| F7d | `mv -k d lk/d` | the directory is renamed, the submodules move in the index, `d/f` is skipped | the two submodules are skipped also |
| W5 | `mv p lk/p`, `p` holds only a submodule | moved | `MV_DESTINATION_BEYOND_SYMLINK` |
| F3, F4 | outside the repository; `mv sub/f x` | refused; `not under version control` | same |

**Failures while it runs.** The index is never written once git exits 128.

| Row | State | git leaves |
|---|---|---|
| H1 | `.gitmodules.lock` held | exit 0 with a warning; everything moved, pointers written, `.gitmodules` neither edited nor staged |
| H2 | the module's `config.lock` held; the config unreadable; `core.worktree` held twice | exit 128; directory renamed, `.gitmodules` edited and not staged, `.git` file written, config as it was; `-k` too |
| H5 | the `.git` file is read-only | exit 128; renamed, `.gitmodules` edited |
| R7 | bad `core.configLockTimeout` | exit 128 at the edit of `.gitmodules`; renamed only |
| H3 | `index.lock` held | exit 128, nothing done |
| H4 | the rename is refused | exit 128, nothing done; `-k` skips |
| I2 | `mv nm sub d keep`, the config of `sub` locked | `nm` whole; `sub` renamed, not its config; `d` not touched |
| I1 | `mv d nm keep`, the config of `d/s1` locked | `d` and `nm` renamed, **`nm` whole**, `d/s1` stopped at its config, `d/s2` not reached |
| H4d | `mv -k d keep/d`, `keep` read-only | exit 128 `could not create directories for keep/d/s1/.git`; `d` whole, `.gitmodules` edited. tsgit today returns and **deletes `d`** |
| F6d | `mv -k d zz/y`, no `zz` | exit 0: index moved, `d` deleted, `zz/y/s1/.git` and `zz/y/s2/.git` written alone in new directories |

**Nested submodules** (`mv nest nest2`): what git does to `inner`, one read of the index of `nest` at a time.

| Row | State of `inner` | git |
|---|---|---|
| S1 | not active | left alone |
| S4 | no `.gitmodules` row in `nest` | left alone, so `git status` exits 128 afterwards |
| S6 | active, its directory gone | `inner/` made again with its `.git` file |
| S3 | active, never cloned | `.git` file and a `modules/inner/config` with `core.worktree` made; `git status` exits 128 afterwards |
| S2 | its `.git` is a directory | exit 128 `Is a directory`, after `nest` is whole |
| S7, S8 | bad `update` mode in the nested `.gitmodules`; unreadable index of `nest` | exit 128, after `nest` is whole |
| H9 | config of `inner` locked | exit 128; `nest` whole, the `.git` file of `inner` written |
| S9 | `nest` has a `.git` directory | nothing nested is visited |
| S10 | active, named `x/y`, and `modules/x` is the repository of another nested submodule | exit 128 `refusing to create/use '…/modules/x/y' in another submodule's git dir`, after `nest` and the nested ones before it are whole; neither its directory nor its module directory is made. tsgit throws `SUBMODULE_GIT_DIR_NESTED` (R-1627). Found while implementing: such a layout is made by hand, git's own `submodule add` refuses it |

### Rows found in review

Pinned against git 2.56.1 by the reviewers' probes and by the session's. "before" is the branch before the review fixes.

| Row | State | git | before |
|---|---|---|---|
| J1f | `mv -f a x/a keep`, `keep/a` tracked and on disk | exit 0; `keep/a` holds the bytes of `x/a`; `a` and `x/a` leave the index; the same with `-f -k`. Without `-f`: exit 128 `destination exists, source=a, destination=keep/a`, and `-k` alone moves nothing | threw `MV_MULTIPLE_SOURCES_SAME_TARGET`; under `skipErrors` kept the bytes of `a` |
| E5 | `mv -f a b keep`, `keep/b` a directory | exit 128 `Cannot overwrite, source=b, destination=keep/b`, nothing moved; `-n` refuses too | moved `a`, then threw `PERMISSION_DENIED`; `dryRun` answered a plan |
| L2 | the checkout of the moved submodule is a linked worktree: its `.git` file names `worktrees/<id>`, which holds `commondir`; it holds an active nested submodule | the nested `.git` file and `core.worktree` are rewritten; `core.worktree` goes to the config of the named directory | returned; the nested one kept the old place; `git status` exit 128 |
| R9 | a `gitdir:` value whose `..` follows a symbolic link | the path is resolved as the kernel resolves it, and the repository reached that way is connected | the `..` was collapsed as text, so another repository was connected |
| R6 | `gitdir: own`, a repository inside the moved checkout | exit 0; `nest2/.git` holds `gitdir: ../nest/own`; `nest/own` is made again and holds a `config` alone | `FILE_NOT_FOUND` after the rename |
| W1 | `commondir` in the named directory names any repository on disk, and a nested `.git` is a link into it; the nested one is not active in that repository's config | exit 0, nothing written in that repository | the move wrote the pointer there: its file system reached whatever `commondir` named |
| W1, active | the same, the nested one active in that repository's config; a nested `.git` linked into it, a nested path linked to it, or the config of the moved one linked to its config | exit 0, and git writes in that repository | the same write. After the fix tsgit refuses `PERMISSION_DENIED` and writes nothing there: a recorded difference (R-1672, R-1680), in the ledger row on a move through a link that leaves the work tree |

What follows from them: `force` covers a file or a link at the target and nothing else (R-1678), and a target that exists takes no part in the shared-target rule (R-1677). The `gitdir:` line is resolved through the links on its way, in the reader every submodule command shares (R-1679). A move reads through `commondir` and writes in the named directory only (R-1680).

### Rules `mv` shares between a submodule and any other source

A submodule meets them for the first time, and today each differs from git for a file or a directory as well. All sit in functions this change edits.

| Row | Command | git | tsgit today |
|---|---|---|---|
| G1 | `mv keep e`, `keep/x` gone from disk | exit 128 `bad source, source=keep/x`; `-k` moves the rest, `keep/x` stays in the index; `-n` refuses too | **returns**, index moved to a file that does not exist |
| Z1 | `mv d e`, a directory stands at the file `d/f` | exit 128 `Directory d/f is in index and no submodule?`, under `-k` too, and for `mv -k a b` | returns; `-k` skips |
| F5 | `mv keep fresh/`, `mv sub sub2/`, one source that is a directory, or a link to one, and no `fresh` | renamed to `fresh` | `MV_DESTINATION_DIRECTORY_MISSING` |
| Y10 | `mv nosuch fresh/` | `bad source` | `MV_DESTINATION_DIRECTORY_MISSING` |
| X1 | `mv sub d fresh/` | `destination 'fresh/' is not a directory` | `MV_DESTINATION_DIRECTORY_MISSING` |
| L1 | `mv -k a zz/y`, `mv -k a fresh/` | exit 0, skipped | throws |
| F6 | `mv -k sub zz/y`; `mv -k keep zz/y`; `mv -n sub zz/y` | skipped; index moved and `keep` **deleted** (R-1220); exit 0. The parent of a directory is only met by the rename | throws |
| J1 | `mv -k a x/a keep` | the first moves, the second is skipped | throws |
| J2 | `mv z x/z keep`, two directories without a common name | the first is renamed, the second rename fails, exit 128; `-k`: both move in the index, `x/z` deleted | throws, nothing moved |
| U2 | the same with a common name `a` | exit 128 `multiple sources for the same target, source=x/z/a`, nothing moved | same, naming `x/z` |
| G2 | `mv sub x/sub keep` | as J2; `-k` moves the first and skips the second | BAD |
| K1 | `mv a keep/x`, `mv sub a`, the target tracked, merged or not, and absent from disk | moved without `-f`; the entries at or beneath the target leave the index | `MV_DESTINATION_EXISTS` |

### Shape

```
src/application/commands/mv.ts                       public types, mv(), the index write      ~300 lines
src/application/commands/internal/mv-plan.ts         request -> plan, every planning refusal  moved out, then changed
src/application/commands/internal/submodule-move.ts  new: what a moved gitlink needs
src/application/commands/internal/gitmodules-file.ts new: moved out of rm.ts, used by rm and mv
```

The first step is a move with no change of behaviour: `parseRequest` to `buildPlan`, `validateMove`, `classifySource`, `refuseDestination` and `refusal` go to `mv-plan.ts`.

```ts
// gitmodules-file.ts
/** git's `is_staging_gitmodules_ok`: throws GITMODULES_NOT_STAGED. */
export const assertGitmodulesStaged = (ctx: Context, index: IndexState): Promise<void>;
/** git's `stage_updated_gitmodules`: the entry of the working file, converted and with its mode. */
export const stagedGitmodules = (ctx: Context, previous: IndexEntry | undefined): Promise<StageZeroEntry>;

// submodule-move.ts
/** The repository a populated gitlink is connected to; none for an empty directory or a `.git` directory. */
export const connectedRepository = (ctx: Context, path: FilePath): Promise<RepositoryCheckout | undefined>;

export interface SubmoduleMover {
  readonly follow: (move: GitlinkMove) => Promise<void>;
  /** Whether `.gitmodules` was edited and has to be staged. */
  readonly editedGitmodules: () => boolean;
}
export const createSubmoduleMover = (ctx: Context, source: GitmodulesSource): SubmoduleMover;

interface GitlinkMove {
  readonly from: FilePath;
  readonly to: FilePath;
  readonly repository: RepositoryCheckout | undefined;
}
```

`PlanItem.kind` gains `'submodule'`: a merged gitlink with a directory on disk. A gitlink with anything else on disk stays `'file'` (G3). Each planned gitlink carries its `repository`, read while planning.

### Planning

```
the mode of the destination
  exists as a directory        -> into it
  several sources              -> MV_DESTINATION_NOT_DIRECTORY           (before the slash is looked at)
  absent, final slash          -> rename when stat(source) is a directory; else the file check below refuses

pass 1, each named source      lstat -> into itself -> destination exists -> by kind:
  submodule                    unmerged -> assertGitmodulesStaged -> connectedRepository
  directory                    has members, else empty
  file                         tracked, unmerged, destination, collision, missing parent, beyond a link
pass 2, the members of each directory, in index order
  not addressable (raw name)   as today
  absent                       bad source, naming the member
  file entry, directory there  MV_BAD_SOURCE, thrown under skipErrors too
  gitlink, directory there     unmerged -> assertGitmodulesStaged -> connectedRepository
  file                         unmerged, collision, beyond a link
```

- The first refusal in this order is thrown. Under `skipErrors` each is collected, except the staging check, an unreadable `.git` file and a directory at a file entry, which throw.
- `assertGitmodulesStaged` runs once per call, for the first gitlink that reaches it.
- A gitlink is not subject to the collision, missing parent and beyond-a-link checks: git tests them on files only. A submodule source never takes the case-variant escape, and `force` does not cover it.
- **Destination taken** means present on disk. The index is no longer asked; `applyToIndex` already drops what a new entry replaces.
- **Presence of the members**: one `readdir` per directory that holds members, then an `lstat` for a name it does not list (a case-insensitive disk, a normalised name). 5,000 files in 50 directories, medians of three runs: `mv` 34 to 38 ms, the listing 5 to 7 ms, one `lstat` per member 15 to 18 ms.
- **An absent skip-worktree member** moves in the index as today and is not followed: without `--sparse` git refuses it, and that row stays in the ledger (Out of scope).
- `dryRun` returns after planning, so it meets D1 and G4 and not a missing parent, a lock or a bad `.gitmodules`.

### Execution

```
1  each named source, in order:    rename; then follow it, when it is a submodule
2  each directory, in order, each gitlink member in index order:   follow
   follow   a  .gitmodules: path      warn and go on, or refuse
            b  .git file              refuse        both only when `repository` is there
            c  core.worktree          refuse
            d  nested gitlinks        b, c, d of each
3  index entries in memory, refresh, abandoned sources removed, as today
4  .gitmodules staged, when a) wrote it
5  index lock committed
```

- **Interleaving** is git's (I1, I2): what a refused call leaves depends on it.
- **The missing parent of a directory or of a submodule** is checked right before its rename and throws `MV_DESTINATION_DIRECTORY_MISSING`; under `skipErrors` it is a refused rename. The check stays explicit because a port's `rename` makes missing parents.
- **A second directory for one target** is refused by the rename (`DIRECTORY_NOT_EMPTY`). `moveTreeEntryByEntry` would merge the two trees where the port has no `renameDirectory`: it gets the same refusal.
- **Step 2 runs after a refused rename too**, under `skipErrors` (H4d, F6d). There `follow` makes the missing directories first, and its refusal stops the call before `d` is deleted.
- **a)** in git's order: no working file, return; unmerged, `GITMODULES_UNMERGED`; rows read once per call from the working file and `validateRows`; no row, a logged warning; else `updateConfigFileEntries` in `warnPastConfigFault`, which already lets a bad `core.configLockTimeout` and an abort through.
- **b), c)** are `connectWorkTreeAndGitDir(ctx, to, gitDir)`, `gitDir` from the `.git` file and not from the name (L, R1). It gains the file system of the checkout, so that a repository outside the superproject is written (R-1621). Nothing widens the reach of a write: a nested path that is a link out of the superproject refuses `PERMISSION_DENIED`, where git writes a `.git` file beyond the link (T5).
- **d)** opens the repository just connected and stops when it is none (S3). For each gitlink of its index, one per path: row by path through `readGitmodulesRows` and `validateRows`, `isSubmoduleActive`, then b, c, d at `<to>/<row.path>` with `<gitDir>/modules/<row.name>`, made when missing.
- **Step 4**: `lstat`, `indexModeFromStat` with the recorded mode, `validateIndexPath` (P2), then `convertToGit` with `route: 'write'` and the attributes of the path, as `add` does. A gone file refuses `FILE_NOT_FOUND` (P5).

Nothing is undone after a refusal, as in git: the index still names the old paths, and the repository and every working file exist.

### `rm` through the shared staging

`rm` stages `.gitmodules` with mode `100644` and its raw bytes. Pinned: `chmod 755 .gitmodules; git add; git rm sub` keeps `100755`, tsgit records `100644`; a CRLF file under `core.autocrlf=input` is staged with LF by git, with 12 CR by tsgit. `rm` takes `stagedGitmodules`, and both rows get right.

### Surface

| | Change |
|---|---|
| `MvOptions`, `MvResult`, `MvMove` | none; `moved` lists the gitlink like any entry, the edit of `.gitmodules` is not reported, as in `rm` |
| `MvSkipReason` | `'destination-directory-missing'` and `'multiple-sources-same-target'` join, named after the codes they stand for |
| errors | no new code. `mv` can now throw `GITMODULES_NOT_STAGED`, `GITMODULES_UNMERGED`, `GITFILE_NOT_A_REPOSITORY`, `GITFILE_TOO_LARGE`, `NOT_A_REPOSITORY`, `RESOURCE_LOCKED` with `resource: 'config'`, `CONFIG_MULTIPLE_VALUES`, `CONFIG_BAD_NUMERIC_VALUE`, `CONFIG_MISSING_VALUE`, `CONFIG_PARSE_ERROR`, `INVALID_OPTION`, `SUBMODULE_GIT_DIR_NESTED` (S10), and from the staging of `.gitmodules`: `EOL_ROUND_TRIP_UNSAFE` (P3), `INVALID_INDEX_ENTRY` (P2), `FILE_NOT_FOUND` (P5) |
| warnings | `ctx.logger?.warn` for a missing section and for a refused edit |

The commit is breaking: `fix(mv)!`. Docs: `docs/use/commands/mv.md` (a section on submodules, the two reasons, Throws, the trailing slash, a replaced index entry), `docs/use/commands/rm.md` (mode and conversion), `docs/known-divergences.md`, `reports/api.json`.

### Size caps

Raised on clean builds, three times, as each gate met them: after the last part, and after each of the two review rounds.

| Cap | main | After the change |
|---|---|---|
| Browser bundle (no-build) | 414 kB | 415.3 kB, measured 415.24 |
| Full library | 475 kB | 476.5 kB, measured 476.44 |
| Chunk `commands-internal` | 121 kB | 123.2 kB, measured 123.11 |
| Tarball | 1688 KiB | 1689 KiB, measured 1728771 bytes |

The bytes are the follow-up writes of a moved submodule, the planning rules of `mv`, and the pointer reader that resolves a `gitdir:` line as the kernel does: runtime code in every form of the package.

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What follows a moved submodule | (a) the gitlink, `.gitmodules`, the `.git` file, `core.worktree`, nested ones included · (b) refuse a source that holds a submodule | (a) | git does it, and (b) keeps refusing a working call. Level: story. Trade-off: moved-submodule -> follow-as-git. Basis: REFERENCE(A1 to A4d), R-226. |
| 2 | A later step fails | (a) stop there, nothing undone, as git · (b) undo the renames and edits | (a) | The index is not written and no content is lost. An undo is a second set of writes that can fail too. Level: story. Trade-off: refused-command-leftovers -> as-git. Basis: REFERENCE(H2, H5, I1, I2), R-1647. |
| 3 | `.gitmodules` cannot be edited: locked, `path` held twice, no section | (a) warn and go on · (b) refuse | (a) | git exits 0. Level: story. Trade-off: git-warns-and-goes-on -> copy-git. Basis: REFERENCE(H1, B3), R-1646. |
| 4 | Edges where git leaves a submodule its own `status` cannot read (S3, S4), or deletes a source whose rename was refused (F6d) | (a) copy git · (b) skip or refuse | (a) | Level: story. Trade-off: refused-directory-rename -> copy-git. Basis: REFERENCE(S3, S4, F6d), D-4, D-13, R-1220. |
| 5 | The shared rules that differ for any source (G1, Z1, F5, L1, F6, J1, J2, K1) | (a) fold them all · (b) fold for a submodule source only · (c) the ledger | (a) | Each sits in a function this change edits, and a submodule source meets each. (b) would write a rule twice, one of them wrong. G1 returns with an index that names absent files. They are the size of the submodule half: the tally is eight rows. Level: story. Trade-off: divergence-in-edited-function -> fold. Basis: D-3, D-5, R-1585, R-1654. |
| 6 | Two directories for one target (J2) | (a) the second rename refuses, the first stays moved · (b) keep refusing both before anything moves | (a) | (b) needs a check git has not, and is wrong under `skipErrors`. The index is untouched and both trees are on disk. Level: story. Trade-off: refused-command-leftovers -> as-git. Basis: REFERENCE(J2, G2), R-1647. |
| 7 | A target the index holds and the disk does not (K1) | (a) free, as git · (b) keep asking `force` | (a) | What is replaced has no working file. A unit test pins (b) for an unmerged target; no ruling does. Level: story. Trade-off: tracked-target-absent-on-disk -> free-as-git. Basis: REFERENCE(K1), R-226. |
| 8 | Order of the refusals | (a) named sources, then members · (b) source by source, as today | (a) | It decides which fault a call names. Level: story. Trade-off: mv-check-order -> as-git. Basis: REFERENCE(O, E4), R-1565. |
| 9 | Code for a member absent from disk, and for a directory at a file entry | (a) `MV_BAD_SOURCE` naming the member · (b) a new code | (a) | Same code as the source named alone. Level: contract. Trade-off: absent-member-error -> bad-source. Basis: REFERENCE(G1), PATTERN(`memberBadSource` in `mv.ts`). |
| 10 | Unmerged gitlink | (a) `MV_SOURCE_CONFLICTED` / `'conflicted'` · (b) `MV_SOURCE_DIRECTORY_EMPTY`, after git's words | (a) | Both refuse where git does; the ruling names unmerged paths. Level: contract. Trade-off: unmerged-gitlink-error -> conflicted. Basis: R-1459. |
| 11 | How a skip for a missing parent and for a shared target is reported | (a) two new reasons, after their codes · (b) `'rename-failed'` | (a) | No rename was tried. Level: contract. Trade-off: new-skip-reason -> name-of-the-code. Basis: R-202, R-1459. |
| 12 | Errors of the `.gitmodules` and `.git` checks | (a) those `rm` and `status` throw · (b) codes of `mv` | (a) | Same fault, same functions. Level: contract. Trade-off: submodule-check-error -> existing-code. Basis: PATTERN(`rm.ts`), R-1642. |
| 13 | Breaking mark | (a) `!` · (b) plain fix | (a) | Calls that return today throw: G1, D1, G4. `MvSkipReason` widens. Level: contract. Trade-off: returning-call-now-throws -> breaking. Basis: D-3, R-1570, R-1610. |
| 14 | `rm` stages the wrong mode and bytes | (a) one shared function, `rm` fixed · (b) a second function for `mv` | (a) | Level: story. Trade-off: divergence-in-edited-seam -> fold. Basis: D-2, D-5, R-1608. |
| 15 | An absent skip-worktree member, which git refuses without `--sparse` | (a) keep the ledger row, widened to members · (b) refuse, with a `sparse` option | (a) | (b) is an option, two moves across the cone, and its own pins. Refusing with no option leaves no way to move such a directory. Level: story. Trade-off: mv-sparse-option -> own-change. Basis: D-14, R-201. |
| 16 | A path that leads out of the superproject through a link (T5) | (a) keep the containment · (b) write there, as git | (a) | Only a repository that a `.git` file names is reached. Level: story. Trade-off: submodule-file-system-roots -> per-command-need. Basis: R-1635, R-625. |
| 17 | Presence of the members | (a) one listing per directory, `lstat` for a miss · (b) one `lstat` per member | (a) | A third of the cost. Level: mechanics. Trade-off: member-presence -> listing. Basis: the measure under Planning; owner principle, performance above simplicity. |
| 18 | Performance gate | (a) a bench pair, `mv` of 5,000 files beside a floor twin of the same call plus its listings · (b) none | (a) | git does this work and main skips it. The ratio is set once both are measured. Level: mechanics. Trade-off: skipped-work-gate -> floor-twin. Basis: D-7. |
| 19 | Home of the code | (a) `mv-plan.ts`, `submodule-move.ts`, `gitmodules-file.ts` · (b) all in `mv.ts` | (a) | `mv.ts` has 805 lines. Level: mechanics. Trade-off: shared-check-location -> small-module. Basis: R-1573, R-1653. |
| 20 | Home of the interop rows | (a) a new `mv-submodule-interop.test.ts` on the submodule fixtures; the shared rules in `mv-interop.test.ts` · (b) all in `mv-interop.test.ts` | (a) | Level: mechanics. Trade-off: interop-rows-home -> existing-harness. Basis: R-1589, R-1569. |

## Test strategy

Each part starts red with its rows. Order of the parts: the move of the planning code; `gitmodules-file.ts` with `rm`; the two passes and the presence of members; the destination rules; the submodule source and its refusals; `follow` and the order; nested submodules; docs and bench.

**Unit** (memory context, Given / When / Then)

| Suite | Cases |
|---|---|
| `test/unit/application/commands/mv.test.ts` | each planning refusal of a submodule, alone and as a member; the order E4 and O; which refusals throw under `skipErrors`; `dryRun`; the eight shared rules, one test per operand; a member missing from the listing and found by `lstat`; a call without a gitlink reads no `.gitmodules`. Three tests change their verdict: a trailing slash (`:806`) keeps its file half, the unmerged absent target (`:3164`) moves, and the collision (`:842`) gains its `skipErrors` half |
| new `internal/submodule-move.test.ts` | a) no file, unmerged, no row, row, refused edit, rows read once; b) and c) order; `.git` directory; repository outside the roots; d) inactive, no row, absent directory, not a repository, three levels, one visit for an unmerged path |
| new `internal/gitmodules-file.test.ts` | content, mode alone, intent-to-add, absent; staged mode under both values of `core.fileMode`; conversion; a link |
| `working-tree` suite | the entry-by-entry move onto a directory that is not empty |

An error is asserted by its data, never by its class. The guards on `kind`, `skipErrors` and `repository` each get a test that trips them alone.

**Interop**: `mv-submodule-interop.test.ts` runs `runBoth` of `submodule-gitfile-fixtures.ts`, which already compares index, `status`, every `.git` file, the work tree and each module's config. One row per line of the matrices, a refused row included, so that leftovers are compared too. The fixtures gain a nested submodule and a superproject in a linked worktree. After each row that git completes, `git submodule status --recursive` runs on both sides. Locked rows set `core.configLockTimeout=0`. Rows with a read-only directory or a link skip Windows, as the existing ones do. The two rows of `rm` go to the suite that holds its `.gitmodules` rows.

**Property**: none new. The change adds no parser, matcher or serializer, so none of the four lenses fits: orchestration and command facades are the listed exceptions. The halves it calls have theirs already (`relativePathBetween`, `setConfigEntryInText`).

**Parity**: the `mv` scenario gains a directory with an absent destination and a final slash; no submodule, for the three drivers cannot clone alike.

## Out of scope

- **`--sparse`**, and the refusal git has without it: candidate 15. The ledger row on sources outside the cone gains the absent member (`d/s1` skip-worktree and absent, `mv d e`: git exits 1). A submodule present on disk outside the cone moves in git without the option, and does here.
- **Writes through a link that leaves the superproject**: candidate 16. The ledger row 32.86 gains T5.
- **A submodule name that holds a backslash**: tsgit drops such a row (`isUnsafeSubmoduleName`), git on POSIX reads it. A move then warns as in B3 and leaves the old `path`. The guard belongs to every submodule command and to `fsck`, and has a Windows side of its own. Ledger row, reported to the caller.
- **`.gitmodules` that is a directory**: git warns and goes on; the shared reader throws `PERMISSION_DENIED`, in `status` too. No byte is lost. Ledger row.
- **Overlapping sources** `mv nest nest/f keep`: both refuse, with another fault named. Not observable beyond the code.
