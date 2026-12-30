# Design — control characters in file names

> Brief: one file whose name holds a control character, such as the `Icon\r` that macOS writes, makes `status`, `add` and `stash.push` throw for the whole command (backlog 32.127).
> Status: self-reviewed ×2, revised against R-1590 to R-1598, then against R-1599 and R-1620 to R-1628, then against R-1629 to R-1635; R-1636 to R-1639 come from the review

## Context

```
work tree: Icon\r  k          (Icon\r tracked and unchanged, untracked, or ignored)

git     readdir -> ignore rules -> compare                      clean / listed / ignored
tsgit   readdir -> rejectTraversalShape -> PATHSPEC_OUTSIDE_REPO   the command stops
                   refuses 0x00-0x1F and 0x7F
```

`rejectTraversalShape` in `src/domain/working-tree-path.ts` serves three validators:

| Validator | Callers |
|---|---|
| `validateWalkedEntryPath` | `stepEntry` in `src/application/primitives/walk-working-tree.ts`, before the ignore rules. The walk serves `status`, `add`, `stash.push`, `worktree.remove`, `snapshot.workdir` and `primitives.walkWorkingTree`. |
| `validateWorkingTreePath` | `resolvePathspec` (`add`, `rm`, `grep`, `checkout` paths, and a `checkout` `rev` read as a path), `mv` (both ends), `renameInWorkingTree`, `materializeFile`, `blame` of the work tree |
| `validateWorkingTreePathOn` | `removeFile`, `removeDirectory`, `discardDirectory` in `src/application/commands/internal/working-tree.ts` (`rm`, `mv`) |

`checkout`, `merge`, `cherryPick`, `revert`, `rebase`, `reset` and `stash.apply` write through `verifyPath`, which never refused these
characters. So tsgit writes a tree its own `status` cannot read.

A second guard, `isUnsafeSubmoduleName` in `src/domain/submodule/name.ts`, refuses the same characters in a submodule name and path. R-1592 folds it.

```
.gitmodules  [submodule "t\tb"]
git     check_submodule_name -> `init` registers it
tsgit   isUnsafeSubmoduleName -> the row is dropped, `init` does nothing and reports nothing
```

R-1598 adds one more defect of the same command, with a plain name:

```
deinit p, then update --init
git     p/.git is missing -> writes it, checks the commit out     p/.git  p/a
tsgit   .git/modules/m/HEAD is there and at the pin -> nothing    p is empty, no .git
```

R-1599 and R-1620 to R-1622 settle the rest of the submodule commands: they take their paths from the index, they follow the `.git` of a submodule wherever it leads, and they refuse an occupied directory. The change is breaking.

Rulings that bind: R-1590 to R-1599 and R-1620 to R-1639 (R-1593 and R-1597 are superseded by R-1599), R-1051 (the walk admits `\` on a POSIX host), R-1074 (`rm` puts the `.git` file in place of a `.git` link),
R-1192 (no refusal for length), R-1004. Doctrine: D-2, D-3, D-4, D-5, D-6, D-10, D-11, D-12, D-13.

## Requirements

1. A name that holds a character of 0x01 to 0x1F, or 0x7F, is listed, staged, ignored, moved, removed, restored, searched and blamed as git does it, as a file and as a directory.
2. NUL, `..`, `.`, an empty component, a leading `/`, a leading `:` or drive letter, and every `.git` alias stay refused with `PATHSPEC_OUTSIDE_REPO`, with or without a control character beside them.
3. On a Windows host only the backslash keeps its refusal.
4. A submodule whose name or path holds such a character is added, registered, updated, synced, deinitialised, listed, removed and checked by `fsck` as in git. No name is refused for a LF or a final CR: git's own steps decide, and a refused command leaves git's state.
5. In a submodule name or path NUL, a leading `-`, `..`, `.`, an empty segment, a backslash, a drive letter and an absolute path stay refused, with or without a control character beside them.
6. `mv` and `blame` of the work tree take a name that holds a backslash on a POSIX host. A Windows host refuses it.
7. `submodule.update` checks a submodule out again when its `.git` is missing, whatever removed it.
8. `add`, `update`, `sync`, `deinit` and `list` read a submodule's `.git` as git does, and refuse where git exits 128 on it. When it names a repository outside the superproject, they work there and write there where git writes.
9. `init`, `sync`, `deinit` and `update` take their paths from the gitlinks of the index, in index order. A path the index does not hold refuses before anything is done.
10. `add` and `update` clone into no directory that is occupied, as git.
11. The file system of a submodule context reaches the superproject and the git directory its `.git` names. The checkout of `add`, and no other step of any command, also reaches the work tree that git directory records.
12. One error code is added, `SUBMODULE_HAS_WORKTREES`. No signature is changed. Calls that returned now throw: the commit carries `!`.

## Design

### Pinned behaviour

git 2.56.1 on macOS, scrubbed environment, throwaway repositories. "main" is tsgit at a7fd43e1. "new" is the same source with the
change below, bundled outside the work tree. Each write row compares the index, `status --porcelain -z`, the files on disk, the `HEAD` tree, the state
files, the three stash trees, the sparse file and the config. Unless a row says otherwise it ran on eight names, all with one result: `Icon\r`, `t\tb`, `n\nl`, `s\x01x`,
`e\x1bx`, `d\x7fl`, `d\x01r/f`, `q\r/f`. R8, R18 and the sparse rows ran on six of
the names; R9, R17, the directory rows of R12, the deep row of R13, the last call of R14 and the directory swaps of W on three.
"throws" is `PATHSPEC_OUTSIDE_REPO`.

**R, refused on main.**

| Row | Call | git | main | new |
|---|---|---|---|---|
| R1 | `status`, file untracked | listed | throws | as git |
| R2 | `status`, file tracked and unchanged; tracked and modified | clean; modified | throws | as git |
| R3 | `status`, file named by `.gitignore` | clean | throws | as git |
| R4 | `add` all; `add .`; a glob; a literal | staged | throws | as git |
| R5 | `add . ':!<name>'` (tsgit `!<name>`) | the rest is staged | throws | as git |
| R6 | `add` of an ignored literal | exit 1, reported | throws | reported in `ignored` |
| R7 | `add` of a literal that is not there | exit 128, no match | throws | `PATHSPEC_NO_MATCH` |
| R8 | `add` of an embedded repository in such a directory | gitlink staged | throws | as git |
| R9 | `add --renormalize <name>` | staged | throws | as git |
| R10 | `rm`; `rm --cached`; `rm -r` of a directory | removed | throws | as git |
| R11 | `rm` of a modified file | exit 1 | throws | refused as for a plain name |
| R12 | `mv` from the name; to it; into a directory; a directory from it, with an untracked file inside; a directory to it | moved | throws | as git |
| R13 | `stash push -u`; the same, then `apply`; with the file ignored; with the file two directories deep | stashed; restored; kept | throws | as git |
| R14 | `checkout -- <name>`; `checkout side -- <name>`; `checkout <name>` | restored | throws | as git |
| R15 | `blame` of the work tree | 3 lines | throws | 3 lines |
| R16 | `grep` limited to the name | found | throws | as git |
| R17 | `worktree remove`, the file untracked; tracked and unchanged | exit 128, kept; removed | throws for both | `WORKTREE_DIRTY`, kept; removed |
| R18 | `status` with a submodule at such a path | clean | throws | as git |

**W, right on main, unchanged.** `checkout` that writes, removes and edits the file; over an untracked or a modified one (refused in both
tools). `reset --hard`. `merge`, `cherry-pick` and `rebase`, each on five shapes: the other side adds the file, removes it, edits it, conflicts
on it, or meets an untracked one. `revert`, clean and with a conflict. `stash push` of tracked files. `stash apply` that writes, removes,
restores or conflicts, or meets an occupied path. A side that turns a directory holding such a file, untracked or ignored, into a file.
`blame` of a commit, `grep` without a path, `check-ignore`, cone sparse checkout to and from such a directory. A merge driver that prints `%P`.

**H, hostile names in one work tree.** 24 untracked files, among them `\n`, `\r`, `\x01`, `a\n../x`, `.\x01`, `..\r`, `..\x01/f`, `.\n/f`,
`.git\r`, `.git\x01/c`, `git~1\t`, `:\x01`, `-\r`, `#\n#`, `"\t"`. git lists and stages all 24. main throws. New gives the same set and the same index.
`..\r` is not `..`: the file system reads it as an ordinary name.

**K, what stays refused.** Given to `add`. No file exists.

| Path | git | new |
|---|---|---|
| `a\0b` | cannot be passed | throws |
| `a\r/../../x`, `../\r`, `/\r` | exit 128, outside the repository | throws |
| `..\r/../x`, `.git/\r`, `a\r/.git/x`, `:\r`, `C:\r` | exit 128, no match | throws, as main does for the same shape with a plain character |
| `a\x01/..` | exit 0 | throws, as main does for `a/..` |
| `a\r/`, `a\r//b`, `./\r`, `.git\r`, `.git \r`, `\r:x` | exit 128, no match | `PATHSPEC_NO_MATCH` |

tsgit has no `clean`.

**B, a backslash on a POSIX host.** Main throws `PATHSPEC_OUTSIDE_REPO` for every row. New equals git on the index, the status and the disk, but for B4b.

| Row | Call | git | new |
|---|---|---|---|
| B1 | `mv 'a\b' z`; `mv k 'a\b'`; `mv 'a\b' 'c\d'` | moved | as git |
| B2 | `mv k 'd\e'` and `mv k 'd\e/'`, `d\e` a directory | moved into it | as git |
| B3 | `mv 'd\e' z` with an untracked file inside; `mv d 'd\e'` | the directory moves whole | as git |
| B4 | `mv k 'd\'`; `mv k` to `a\b\r` | moved: an ordinary name each time | as git |
| B4b | `mv k '..\x'` | moved | `PATHSPEC_OUTSIDE_REPO`, as on main: the file-system guard of `openRepository` reads `\` as a separator on every host, for every command that writes (`checkout` and `rm` too). It is not part of this change |
| B5 | `mv` from a missing `a\b`; the same with `-k`; from an untracked one; onto an existing one | exit 128, bad source; exit 0; exit 128, not under version control; exit 128, destination exists | `MV_BAD_SOURCE`; nothing moved; `MV_SOURCE_NOT_TRACKED`; `MV_DESTINATION_EXISTS` |
| B6 | `blame` of `a\b`, unchanged and edited; of `d\e/x` | 2 lines | 2 lines |
| B7 | `blame` of a missing `a\b`; of an untracked one | exit 128 for both, no such path in HEAD | `WORKTREE_FILE_ABSENT`; `PATH_NOT_IN_TREE`, as for a plain name |

With `windowsPathSyntax`, B1 and B6 throw `PATHSPEC_OUTSIDE_REPO` in new as on main, and `mv k` to `t\tb` moves.

**S, submodules.** The path is the name unless a row says otherwise. Names: the eight above, `I\rn` and `q/f\r`. The "safe seven" are the ten without `Icon\r`, `q/f\r` and `n\nl`. Each row compares the index, the status, the disk, `.git/config`, the list of `.git/modules`, and the module's `HEAD`, config and `.git` file.

| Row | Call | Names | git | main | new |
|---|---|---|---|---|---|
| S1 | `submodule init` | all but `n\nl` | registered | nothing done, no error | as git |
| S2 | `submodule update --init` | safe seven | checked out | nothing done, no error | as git |
| S3 | `submodule sync`; `deinit` | all but `n\nl`; the two that end in a CR are registered, not checked out | URL rewritten; emptied and unregistered | nothing done; `PATHSPEC_NO_MATCH` | as git |
| S4 | `submodule status` (tsgit `list`); `status` | all but `n\nl` | listed; clean | listed without `url`; throws | listed with `url`; clean |
| S5 | `submodule add` | safe seven | added | `INVALID_OPTION` | as git |
| S6 | `rm` of the checked-out submodule | all but `n\nl` | removed | throws | as git, with the change for S15 |
| S7 | `fsck --strict` over the committed `.gitmodules` | all but `n\nl` | exit 0, no message | `gitmodulesName`, exit code 1 | exit code 0, no finding |
| S8 | `add`, `update --init`, `rm`, the name plain and the path `Icon\r` or `n\nl` | those two | added, checked out, removed | refused or skipped | as git |
| S9 | `submodule add`, a **final CR** in the name, no repository of the shorter name | `Icon\r`, `q/f\r`, `a\r`; path the same or plain | exit 128, `gitfile does not point to a valid repository`; a second time exit 128, the path exists | `INVALID_OPTION`, nothing written | `GITFILE_NOT_A_REPOSITORY`, git's state; then `FILE_EXISTS` |
| S10 | `submodule add`, a **LF** in the name; the name ends in a LF | `n\nl`; `n\n` | exit 128, `invalid key (newline)`; exit 128 as S9 | `INVALID_OPTION`, nothing written | `INVALID_OPTION` of the config writer; `GITFILE_NOT_A_REPOSITORY`; git's state for both |
| S11 | `submodule update --init` over a committed final CR | `Icon\r`, `q/f\r`, `a\r` | registered, then exit 128; exit 128 again on a second run | nothing done, no error | registered, then `GITFILE_NOT_A_REPOSITORY`, both times, git's state |
| S12 | the same with `update = none`; `update` without `--init` | `Icon\r` | exit 0, registered; exit 0, nothing | nothing done | as git |
| S13 | A raw LF in a section name of `.gitmodules` | | every reader exits 128, `bad config line 1`; `fsck --strict` exits 0 with `gitmodulesParse` | `CONFIG_PARSE_ERROR`; `gitmodulesParse`, exit code 0 | the same as main |
| S14 | `rm` of a submodule whose repository is still in its own `.git` directory | `t\tb`, `q\r/f`, `e\x1bx`; then `Icon\r`, `q/f\r`, also with `-f` | repository moved to `.git/modules`, submodule removed; then exit 128 after the move | `SUBMODULE_NAME_NOT_FOUND` | as git; then `GITFILE_NOT_A_REPOSITORY` after the move, with git's state |
| S15 | `rm` of a submodule one or more directories deep | `d\x01r/f`, `q\r/f`, and plain `q/f`, `x/y/s` | the empty parent directories stay | they are removed | as git |

tsgit has no `submodule foreach` and no recursive clone. git's `clone --recurse-submodules` takes `t\tb` and exits 128 on `Icon\r`, as `update --init` does. A `.gitmodules` with CRLF line ends gives a path without the CR in both tools.

**What git leaves when `add` or `update` fails.** New leaves the same, item by item. No ledger row.

| | index | `.gitmodules`, `.git/config` | work tree | `.git/modules/<name>` |
|---|---|---|---|---|
| S9, `add`, final CR or LF | unchanged | unchanged | `<path>/.git` only, with the name as given | cloned, on its branch, `core.worktree` names the path |
| S10, `add`, a LF inside | **the gitlink is staged** | unchanged | checked out | the same |
| S11, `update`, final CR | unchanged | registered | `<path>/.git` only | the same |

A LF fails when git writes the config key. A final CR fails earlier, when git reads back the `.git` file it wrote: the reader cuts every final CR and LF. git also ends the file with one LF, and adds none after a name that ends in one.

**A, the shorter name is a repository too.** git reads the `.git` file back without its final CR and works in the repository that leads to; tsgit does the same (R-1596). Pinned with a submodule `a` at path `a`, and a second one named `a\r` at path `p`. `up` has two commits: `a` is pinned at the first, `p` at the second. Main drops the row or refuses the name. New equals git on every item.

| Row | Call | git |
|---|---|---|
| A1 | `add` of `a\r` beside `a`; with `a` edited; with `a` detached | exit 0; `p` holds only its `.git`; the gitlink of `p` is the commit of `a`; the files of `a` are restored |
| A2 | `update --init` of both, in either order in `.gitmodules` | exit 0; `p` is checked out; the `HEAD` of `a` moves to the commit of `p`; the `core.worktree` of `a` names `p` |
| A3 | `update` a second time | exit 1 on `a` (local changes); `p` still gets its turn |
| A4 | `sync` | both urls in `.git/config`; the remote of `a` only |
| A5 | `deinit p`; with `-f` | exit 0; `p` emptied; `core.worktree` goes from the config of `a\r`, and stays in that of `a` |
| A6 | `submodule status`; `status`; `rm p`; `rm -f p`; `deinit a`; `rm a` | listed; ` M a`; removed; removed; exit 128 and exit 1, local modifications |
| A7 | `a\r` alone, after S11: `sync`; `deinit`; `submodule status`; `status`; `rm`; `rm -f` | exit 128 each (`sync` has written `.git/config` by then) |
| A8 | `a\r` alone: `deinit -f` | exit 0, emptied and unregistered |
| A9 | `add`, where the repository read back records another work tree: another directory of the superproject, also with `branch`; a missing one; a file; an empty value; a key without a value | exit 0, checked out in that directory, `p` holds only its `.git`; exit 128 for the four others, after `p/.git` is written, nothing staged |

A9 gives `FILE_NOT_FOUND` for a missing directory and for an empty value, `NOT_A_DIRECTORY` for a file, `CONFIG_MISSING_VALUE` for a key without a value. Run through a context and through `openRepository`: index, `status`, disk, config, `.git` files, and the `HEAD`, reflog, index and config of the module are git's.

**U, `submodule update`, plain names.** The submodule was checked out by git at its pin, unless a row says otherwise.

| Row | State before the call | git | main |
|---|---|---|---|
| U1 | after `deinit`, with `--init`; the same three directories deep | checked out, `.git` and `core.worktree` written | nothing written |
| U2 | after `deinit`, without `--init` | nothing | the same |
| U3 | the directory removed; its parent removed; only `.git` removed | checked out, `.git` written | nothing written |
| U4 | after `deinit` or without `.git`, `a` edited and `z` untracked | `a` rewritten, `z` kept | nothing written |
| U5 | without `.git`, the module on a branch with a commit of its own, `--merge` or `--rebase` | `HEAD` detached at the pin, the branch kept | merged or rebased, no `.git` |
| U6 | never cloned, `update = merge` or `rebase`, or the option | `HEAD` detached at the pin | stays on the branch of the clone |
| U7 | `.git` in place, on a branch with a commit of its own, `--merge` or `--rebase` | merged; rebased | the same |
| U8 | `update = none`, never cloned, after `deinit`, or without `.git`; then `--checkout` | nothing; checked out | nothing; nothing |
| U9 | `.git` in place, `core.worktree` unset, or a file deleted by the user, at the pin | nothing | the same |
| U10 | `.git` leads nowhere, is garbage, or is an empty directory | exit 128, nothing moves | checks out in `.git/modules/<name>` |
| U11 | `.git` is a repository of its own, or names another module | git works in that one | the same as U10 |
| U12 | the path is a symbolic link | exit 1, refused | nothing, no error |
| U13 | two modules, `a` and `a/b`; `add` of `a/b` beside `a` | exit 1; exit 128, one git directory inside the other | cloned |
| U14 | three submodules: the first has local changes; the second has a url that answers nothing | exit 1, the others are updated; exit 1, the others are cloned and none is checked out | stops at the first |
| U15 | rows of `.gitmodules` in another order than the index | registered and updated in index order | in `.gitmodules` order |
| U16 | after `deinit`, the superproject is a linked worktree, opened by its path or through a link | `.git` names the module of that worktree | nothing written |
| U17 | never cloned, the directory empty or missing | checked out | the same |
| U18 | never cloned, the directory holds a file; a file the submodule also has; an empty directory; ignored files only; or is itself ignored | exit 1, `already exists and is not an empty directory`, nothing left for it | cloned into it, or refused after the clone |
| U19 | never cloned, a file at the path; a symbolic link, live or dangling | exit 1, both | cloned, then an error of the file system; cloned through a live link |
| U20 | U18 and U19 for one of three submodules | exit 1; the two others are cloned, **none is checked out**, as U14 | stops there |
| U21 | never cloned, a repository with a commit stands at the path; one without a commit | exit 0, git works in it; exit 128 | `PERMISSION_DENIED`, a clone is left |
| U22 | a gitlink without a row in `.gitmodules`; the same with `--init`; an unmerged gitlink | skipped; exit 128 after the rows before it are registered; skipped | skipped for the first two; the unmerged one is updated |
| U23 | `submodule.<name>.active` is false and a url is set; it is true, or `submodule.active` matches, and no url is set | skipped; cloned from the url of `.gitmodules` | updated; skipped |

New equals git on every U row. U18 and U19 give `TARGET_DIRECTORY_NOT_EMPTY`, a link gives `SUBMODULE_PATH_IS_SYMLINK`, U21 without a commit gives `OBJECT_NOT_FOUND`, U22 gives `SUBMODULE_NAME_NOT_FOUND`. Compared: index, `status`, disk, config, `.git` files, and the `HEAD`, reflog and config of each module.

A checkout of the commit a detached `HEAD` already names adds no reflog entry in git. `checkout` of tsgit adds one, on main too. U1, U3 and U4 show it, so it is fixed here.

**D, `submodule add` before the clone.** Plain names. git leaves nothing behind in every refused row.

| Row | State before the call | git | main | new |
|---|---|---|---|---|
| D1 | a directory at the path: empty, holding a file, holding ignored files | exit 128, `already exists and is not a valid git repo` | cloned into it, or refused after the clone | `FILE_EXISTS` |
| D2 | a file at the path; a symbolic link at it or above it | exit 128 | refused after the clone; cloned through a live link | `TARGET_DIRECTORY_NOT_EMPTY`; `SUBMODULE_PATH_IS_SYMLINK` |
| D3 | a repository with a commit at the path | **exit 0, recorded as the submodule** | `PERMISSION_DENIED`, a clone is left | `FILE_EXISTS`, nothing written |
| D4 | a repository without a commit at the path | exit 128 | as D3 | `FILE_EXISTS` |
| D5 | `p` is tracked; `p/x` is tracked, `p` there or deleted | exit 128, exists in the index | refused; the index gets both `p` and `p/x` | `SUBMODULE_PATH_EXISTS` for both |
| D6 | the name belongs to another path | exit 128 | the row of the other submodule is rewritten, unless its module is there | `INVALID_OPTION` of `submodule.add.name` |
| D7 | `.gitmodules` is recorded, and missing from the work tree | exit 128 | a new file with one row: the other rows are lost | `FILE_NOT_FOUND` of `.gitmodules` |

D3 stays a feature gap: `git submodule add` can record a repository that is there already. New differs from git on that row only.

**V, the other readers of `.git`, and the paths of a call, plain names.**

| Row | Call | git | main | new |
|---|---|---|---|---|
| V1 | `sync`, `.git` leads nowhere or is garbage | `.git/config` written, then exit 128 | writes the url of `.git/modules/<name>` | as git |
| V2 | `sync`, `.git` missing or an empty directory | exit 0, the module keeps its url | writes it, `syncedRemote: true` | as git, `false` |
| V3 | `sync`, `.git` a repository of its own, or another module; the path a symbolic link | that repository gets the url; exit 128, nothing written | writes the url of `.git/modules/<name>` | as git |
| V4 | `deinit`, `.git` leads nowhere or is garbage; with `-f` | exit 128; emptied | emptied | as git |
| V5 | `deinit`, `.git` missing and the files there; the module on another commit | exit 128, local modifications; **the files stay** | **emptied** | as git |
| V6 | `deinit` of a directory emptied by hand; of a missing one | exit 0; exit 0 and the directory comes back | `SUBMODULE_HAS_MODIFICATIONS`; `FILE_NOT_FOUND` | as git |
| V7 | `deinit`, `.git` a repository of its own: no module yet; a module there; an empty directory | moved to `.git/modules`, emptied; exit 128; exit 128 | emptied, **the repository is lost** | as git |
| V8 | `submodule status`, `.git` leads nowhere or is garbage | exit 128 | listed | as git |
| V9 | a row `b` without a gitlink, no path given (`deinit --all`): `init`, `sync`, `deinit`, `update` | `b` is left out, no message | acted on; `update` leaves it out | as git |
| V10 | the same, called with `b`; with `a b`; with `a nope` | exit 1, `did not match any file(s) known to git`, **nothing is done for `a`** | acted on; `a nope` refuses | `PATHSPEC_NO_MATCH`, nothing done |
| V11 | called with a tracked file `k`; with `a k`; with `c b a` | exit 0, nothing; `a` only; index order | `PATHSPEC_NO_MATCH`; the order of `.gitmodules` | as git |
| V12 | a gitlink without a row: `init`; `sync`; `deinit` | exit 128 once the paths before it are registered; nothing; nothing | not seen | as git, `SUBMODULE_NAME_NOT_FOUND` |
| V13 | a row without a url: `init`; `sync` | `active` written, then exit 128; an empty url written | skipped, both | as git; `INVALID_OPTION` for `init` |
| V14 | `.gitmodules` missing from the work tree; unmerged; two rows for one path | the staged file is read; no row at all; the last row counts | no row; the rows of the file; the first | as git |
| V15 | `init`, the url set and `update` not; `submodule.active` set | `update` is written; only matching paths, and no `active` key | nothing written; every row | as git |
| V16 | `sync` with `submodule.<name>.active` false and a url; true and no url | skipped; the url is written | the opposite | as git |
| V17 | `sync`, the submodule has one remote, `upstream`; its branch follows `other`; `other` already has the new url | that remote gets the url | `origin` gets it, and is created when missing | as git |
| V18 | `deinit` without `force`: the gitlink staged and not committed; a pin staged at another commit; `.gitmodules` edited and not staged; no commit yet | exit 128, **the files stay** | **emptied** | as git, `SUBMODULE_HAS_MODIFICATIONS` |
| V19 | `deinit`: a file at the path; a symbolic link, also with `-f` | exit 0, unregistered, the file stays; exit 128 | `NOT_A_DIRECTORY`; `SUBMODULE_HAS_MODIFICATIONS`, unregistered with `-f` | as git |

V8 is row 32.98 of `docs/known-divergences.md`. The row goes. V15 is 32.20 of the backlog. It is done here.

`list` has no such cause: its paths come from the tree of `ref`, which is its documented contract. `git submodule status` has no such option.

**O, a `.git` that names a repository outside the superproject.** R-1621: as git. No checkout, clone or fetch writes a `.git`, so only someone who can write to the disk makes one.
Seven shapes: a file with an absolute path, with a relative one, over a repository that sets `core.worktree`, over a linked worktree; a symbolic link to the repository, to such a link, and to a `.git` file. Ten calls each, through a context and through `openRepository`. Compared: the superproject, and every file of the outside repository.

| Row | Call | git | main |
|---|---|---|---|
| O1 | `update` at the pin | exit 0, no commit moves; a `core.worktree` set there is rewritten to the path | a file: clones into `.git/modules/<name>`, then `CHECKOUT_OVERWRITE_DIRTY`; a link: the same, then `PERMISSION_DENIED` |
| O2 | `update`, the pin moved; the same with `--merge` | the outside `HEAD`, index and reflog move, the files change; an edited file refuses, exit 1 | as O1 |
| O3 | `sync`, also `--recursive` | the url is written in the outside config; over a linked worktree, in the `config` file of that worktree's own git directory | ignores it |
| O4 | `submodule status` (`list`) | listed | the same |
| O5 | `deinit`, a file or a link to a file; edited; edited with `-f` | emptied, the outside repository is not touched; exit 128; emptied | emptied, also when edited |
| O6 | `deinit`, a link to a repository; edited; edited with `-f` | the repository moves to `.git/modules/<name>`, and a `.git` file that names it is written at its old place; exit 128 after the move; as the first | ignores it, emptied |
| O7 | `rm`, a file; a link | removed, outside not touched; the repository moves, as O6 | the same; the same without the file at the old place (R-1074) |

New equals git on every O row, with two exceptions. O7 with a link keeps the state of R-1074. `deinit` and `rm` over a repository whose `core.worktree` names another directory are refused by git (exit 128, exit 1): the nested check it runs cannot start there. New goes on, as main. The compared files are those of the path, so an edited one is still refused.

An adapter that cannot reach outside its root answers without a write. Memory adapter, run: a `.git` file gives `GITFILE_NOT_A_REPOSITORY` for `update`, `sync`, `list` and `deinit`, and `deinit` with `force` empties the directory. A `.git` link gives `NOT_A_REPOSITORY` for `update`, `syncedRemote: false` for `sync`, and `SUBMODULE_HAS_MODIFICATIONS` for `deinit`.
Browser adapter, by reading: it has no symbolic link; a path with `..` throws `PERMISSION_DENIED` inside, which the reader turns into `GITFILE_NOT_A_REPOSITORY`; an absolute path is read below the root of the store, where nothing is found.
The work tree `add` checks out in follows the same bound. Memory adapter, run: inside the root it is as git; outside it gives `PERMISSION_DENIED`, with `<path>/.git` written and nothing staged. Browser adapter, by reading: inside the root it is as git; an outside path is read below the root, and gives `FILE_NOT_FOUND`.

**N, hostile names, each alone.** Given to new as the name with a plain path, and as the path with a plain name. "refused" is `INVALID_OPTION` with nothing written.

| Value | `add` as a name | `add` as a path | a `.gitmodules` row of that name |
|---|---|---|---|
| `q/f\r`, `a\r` | as S9: no name rule | added, an ordinary name | kept; as S11 |
| `..\r/x`, `..\x7f/..\x01`, `\r-u`, `a\x1b]0;t\x07` | added, under `.git/modules/<name>` | added | kept |
| `a\n/../../x`, `../x\r`, `a\r/../x`, `a\r/./x`, `a\r//x`, `/\r`, `C:\r`, `a\r\x` (a backslash), `a\r/`, `-\x01`, `..` | refused | refused | dropped; `CONFIG_PARSE_ERROR` with the LF |
| `x\n[core]\n\tfsmonitor=y` | as S10: no config is written | added; git reads back one `path` value and no `core` key | `CONFIG_PARSE_ERROR` |
| `a\0b` | refused | refused | no row can hold it |

A url with a LF or a CR is `INVALID_URL` on main and in new. The guard never sees a url.

### The change

`src/domain/working-tree-path.ts`:

```ts
const NUL = '\0';

const rejectTraversalShape = (component: string, original: string): void => {
  if (component === '') reject(original); // empty component → trailing slash or // sequence.
  if (component === '.' || component === '..') reject(original);
  if (component.includes(NUL)) reject(original);
};
```

This function serves the three validators of the work tree. The submodule guard is the second block below.

- The character loop goes, with the suppression comment above it.
- The comments of `validateWorkingTreePath` and `validateWalkedEntryPath` lose "control characters" and say that every other control character is a legal file-name byte.
- Three more comments state the old rule: two in `src/application/commands/internal/resolve-pathspec.ts` ("a control byte", "control bytes"), and the one above the `mv` factories in
  `src/domain/commands/error.ts` ("no control chars").
- Cost: the walk calls the check once per component. On 100,000 paths of five components the loop takes 22 to 33 ms, `includes` 17 to 24 ms. The check gets cheaper, so it needs no bench pair (D-7, counter-case R-1416).

**A backslash in `mv` and `blame`.** `validateWorkingTreePathOn(path, ctx)` replaces the host-blind check at both ends in `mv.ts`, at both ends in `renameInWorkingTree`, and in `seedWorkingTree` of `blame.ts`.
`parseRequest` takes the context; one function, `validatedEnd(ctx, end)`, serves the sources and the destination.

`validateWorkingTreePath` and its alias `validatePath` stay. `resolvePathspec` calls it with each backslash replaced by a stand-in, so its backslash rule never fires there. `materializeFile` is the other user, and only tests call that one.

**Submodules.** `src/domain/submodule/name.ts`:

```ts
const NUL = '\0';

export const isUnsafeSubmoduleName = (name: string): boolean => {
  if (name.startsWith('-')) return true;
  if (name.includes('\\')) return true;
  if (name.includes(NUL)) return true; // was: any control character
  /* drive letter and segment rules unchanged */
};
```

No second predicate: git has no rule for a LF or a final CR, so tsgit has none. `parseGitmodules`, `isActionableRow`, `assertAddInputs` and `validateGitmodulesBlob` of `fsck` keep the one predicate, for names and paths. A LF in a section name never arrives from a file: the parser refuses it (S13).

**One reader of `.git`.** git's rule is already in the source: `parseGitfilePointer` (`src/domain/worktree/gitfile.ts`) cuts every final CR and LF, `probeGitlinkCheckout` classifies what the file leads to, and `readableCheckout` in `submodule-absorb.ts` turns that into git's refusals. `submodule.ts` does not use them: it goes straight to `.git/modules/<name>`. That is the cause of rows A, U and V.

```
        path/.git  -->  readableCheckout  -->  repository        checkedOutRepository(ctx, path)
rm        used             used                                  (new, internal/submodule-checkout.ts)
add, update, sync, deinit, list      -> now the same reader
```

`src/application/commands/internal/submodule-checkout.ts` is what the submodule commands call. `readableCheckout` stays in `submodule-absorb.ts` and is exported:

- `checkedOutRepository(ctx, path)`: `(await readableCheckout(ctx, path))?.context()`, the context of the repository `.git` leads to, `undefined` when there is none. It keeps the file system the reader opened.

  ```
  readableCheckout           -> worktreeScopedFs(ctx, [gitDir] or [gitDir, commonDir])
  inRecordedWorkTree (add)   -> worktreeScopedFs(child, [gitDir, commonDir, recorded work tree])
    node            ctx.worktreeFs(paths): the roots of the superproject + those paths, nothing else
    memory, browser no wider file system: the one of the superproject, bounded by its root
  ```

  The first line is the call `rm` and `status` make on main. Its roots are the directories of the repository read back, never a work tree that its config names. `update`, `sync`, `deinit`, `rm` and `list` have that reach and no more. The second line is for the checkout of `add` only (R-1629, R-1635).
- The two refusals `deriveSubmoduleContext` made on the way stay, in one function of `submodule-context.ts` it shares with the reader's callers: a hostile path (`INVALID_INDEX_ENTRY`), and a name with no path on this host (`UNSUPPORTED_OPERATION`).
- `recordWorkTree(child)`, git's `ensure_core_worktree`: a `core.worktree` that is set is rewritten to the submodule's path, an unset one stays unset.
- `inRecordedWorkTree(child)`: the context at the work tree the repository records, for `add` only. `update` has just rewritten the key, `add` has not (A1 against A2).

  ```
  core.worktree   unset, or the path of the submodule  -> the context as it is
                  no value                             -> CONFIG_MISSING_VALUE     (assertNoValuelessConfig)
                  empty, or nothing there              -> FILE_NOT_FOUND
                  not a directory                      -> NOT_A_DIRECTORY
                  another directory                    -> its layout and cwd are that one, its file system reaches it
  ```

  The path is resolved with `realPathOf`, from the git directory, because git enters it with `chdir`. The gitlink of `<path>` is still staged through the context of the superproject.

`connectWorkTreeAndGitDir` of `submodule-absorb.ts` writes the `.git` file and `core.worktree` for `rm`. `add` and `update` now use it too. It takes real paths, so that a linked worktree gets a right pointer (U16), and adds no LF after a name that ends in one (S10). When `.git` was a link whose repository has moved, a `DotGitLink` says what comes next: `'replace'` for `rm` (R-1074), `'write-through'` for `deinit` (O6). `submoduleGitfile` and `submoduleCoreWorktree` in `src/domain/submodule/gitlink-path.ts` lose their last caller and go, with their tests.

**Which submodules a call takes.** One selection for `init`, `sync`, `deinit` and `update`, git's `module_list_compute`:

```
paths given?  one that no index entry has  -> PATHSPEC_NO_MATCH, nothing done     (V10)
index entries -> gitlinks only -> one per path across stages -> index order       (V9, V11)
each path     -> the name that took that path last in .gitmodules, none once a
                 name has left the path                                           (V12, V14)
```

`selectGitlinks(index, paths)` and `rowAt(rows, path)` replace `selectRows` and `gitlinkFromIndex`. `readGitmodulesRows` of `internal/submodule-state.ts` replaces `readWorktreeGitmodules`: `rm` and `status` use it already.
A tracked path that is not a submodule is accepted and selects nothing. `paths` stays an exact match, without globs, as on main.

**`submodule.init`**: path by path, each write before the next path is read (V12, V13). `active` is written when `isSubmoduleActive` says no; `url` and `update` each when the config has none. Under a set `submodule.active` and no path given, git judges every path before it writes the first one, and so does tsgit.

**`submodule.add`**, git's order:

```
name rules -> .gitmodules there? -> link on the path? -> path in the index?     D7, D2, D5
  -> index locked?
  -> directory there? -> name used elsewhere?                          D1, D3, D6
  -> a directory at .git/modules/<name>?
  -> nested module -> something at the path? -> clone                  U13, D2
  -> write .git -> read it back                                        S9 stops here
  -> checkout in the work tree it records                              A9
  -> the url in .git/config                                            S10 writes none
  -> stage the gitlink: left out below a .git, refused outside the sparse checkout,
     then at a path the index cannot hold
  -> .gitmodules -> stage it -> active in .git/config                  S10 stops before it
```

`stageSubmodule` staged both entries under one lock. The gitlink is now staged alone, and drops the entry of a file above its path. `.gitmodules` goes through `add` with `force`, as git runs `add --force .gitmodules`. `active` is written only where no `submodule.active` pattern covers the path. The files of a fresh clone are written without force; those of a repository that was there are forced, as git's `checkout -f` (A1).

**`submodule.update`**, two passes in index order, as git's:

```
pass 0             with --init, the whole of `init`                  U22 stops here
pass 1             the update modes of .gitmodules, all of them, and a key without a value
pass 1, each row   unmerged or no row: skipped                       U22
                   mode; none ends the row -> not active: skipped    U23
                   symbolic link refused -> is <path>/.git there?
                     yes  nothing
                     no   nested module refused
                          a directory there: remove its index
                          not there: is the path free? clone          U18, U19
                          write .git and core.worktree
pass 2, each row   symbolic link refused again -> read .git back -> recordWorkTree -> the pin is there
                     .git was missing   checkout of the pin, detached, whatever the mode
                     else               the mode, as on main
```

- The url is the one of the config, else the one of `.gitmodules`, resolved (U23). With neither, `INVALID_OPTION`.
- The clone question becomes "is `<path>/.git` there", then "is `.git/modules/<name>` a directory", not "is `.git/modules/<name>/HEAD` there". The first question alone is the fix of R-1598. A clone takes its git directory before the first request, with a `HEAD` only one can create, and one that fails removes only what it made there (`internal/git-dir-undo.ts`).
- The checkout of pass 2 is forced, except over a repository this call has just cloned. The index was removed, so an untracked file stays (U4).
- `materializeWorktreeFromHead` leaves this file: the checkout does the work once. It stays a public primitive.
- A refusal git reports with exit 1 does not stop the pass (U14): a clone that fails or an occupied path in pass 1, and `CHECKOUT_OVERWRITE_DIRTY` in pass 2. The first one is thrown at the end of its pass. An abort, a wrong key and every other error stop at once.
- `cloned` keeps its meaning. `changed` is true when the checkout ran, as git then prints `checked out`. `mode` is the mode applied: `checkout` for U5 and U6. `entries` follow the index.
- **`checkout`**, `finishSwitch`: a detached `HEAD` that stays on its commit is not written, so it logs nothing.

**`submodule.sync`**: per path, `isSubmoduleActive` (V16), the link refusal, then `.git/config`, then the remote of the repository read back (V1 to V3). The remote is the one that already has the url, else `defaultRemoteName` of `internal/default-remote.ts` (V17). Its url is resolved a second time: where the remote of the superproject is a relative path, it gets one `../` per component of the submodule's path.
It is written in the `config` of the git directory itself, not of the common one (O3). The descent of `recursive` reads `.git` too. The settings of `.git/config` are written in one go (`internal/config-batch.ts`), before a checkout that leads to that file is touched, before a submodule with submodules of its own is entered, and before a refusal is thrown, so the file ends as git's writes path by path leave it. `init` does the same.

**`submodule.deinit`**: git's `rm -n` is the gate, not only the state of the files.

```
per path  link refused -> no row: nothing -> is the path a directory?
            yes   .git is a directory, or a link to one: absorbGitDirs          V7, O6
                  a repository with linked worktrees refuses before the move
                  without force: guardRemoval of rm.ts, on what the path names   V4 to V6, V18
                  emptied
            no    a file stays, a missing directory is made                      V19, V6
          core.worktree unset by name (A5) -> section removed from .git/config
```

`guardRemoval` is exported from `rm.ts`. Its refusals `RM_STAGED_AND_LOCAL_CHANGES`, `RM_STAGED_CHANGES`, `RM_LOCAL_MODIFICATIONS` and `GITMODULES_NOT_STAGED` become `SUBMODULE_HAS_MODIFICATIONS`, the one git prints. Every other error goes through. The path is read as a pathspec, and an entry outside the sparse checkout is not among those it names: a path that names none refuses the same way (`internal/submodule-removal.ts`).

**`submodule.list`**: the link refusal and `readableCheckout` on each entry before the diff config (V8).

**`rm`:**

- **`rm`, S14.** `absorbGitDir` in `src/application/commands/internal/submodule-absorb.ts` moves the repository and writes a `.git` file. It then calls the reader on that file before it goes into the nested submodules, as git does. The state is git's.
- **`rm`, S15.** `src/application/commands/rm.ts` prunes emptied directories once, after everything is gone, from the paths of files and submodules alike. git prunes after each file and never after a submodule. So: only the paths of files start a prune; those collected so far are pruned before each submodule is removed, and the rest at the end. Without a submodule nothing changes.
- The comments of `name.ts` and of `isActionableRow` lose "control characters".

**What stops an injection**, now that a name may hold a CR, an ESC or a DEL and a path also a LF:

| Where it goes | What stops it |
|---|---|
| A section header, in `.git/config` and `.gitmodules` | `rejectSubsection` refuses a LF and a NUL. `"` and `\` are escaped. A CR stays inside the quotes, and git reads it back. |
| A value: `path`, `core.worktree` | `renderValue` writes a LF as `\n` and a TAB as `\t`, and quotes a value with a CR. The `x\n[core]…` row of N shows it. |
| The `.git` file | It holds the name, not the path, as one last line. The reader takes the whole rest of the file as one path, a LF included, and cuts the end. What is read back decides, not what was written. |
| `.git/modules/<name>` and the work tree | A `..` segment, an empty one and a NUL stay refused. A module inside another one is refused (U13), and so is a symbolic link on the path (U12), asked again before the checkout of `update`. |
| The repository read back | Its file system reaches the superproject and the git directory `.git` names, nothing else. A checkout writes at the path of the submodule, except that of `add`: it writes in the work tree the repository records, as git does, and its file system reaches that one directory more (A9, R-1629, R-1635). No checkout, clone or fetch writes a `.git`; when one made on the disk leads outside, git's behaviour is the rule (O, R-1621). |
| A command line | tsgit starts no process with a submodule name or path. A leading `-` stays refused. |
| `submodule.<name>.*` options of an error | `INVALID_OPTION` prints a control character as `\x0D`, except a TAB and a LF. |

### Other guards of this kind

| Place | What it does | Verdict |
|---|---|---|
| `verifyPath` and `verifyWindowsPath` (`src/domain/path/verify-path.ts`), index parse, tree writes | no control-character rule | as git |
| `src/domain/ignore`, `src/domain/attributes`, `src/domain/sparse` | none; a cone directory with a LF has its own rule, from git | as git |
| `quoteCStyle`, the patch writer | they quote these characters | as git |
| `rejectUnsafePathChars` (`src/domain/diff/patch-serializer.ts`) | checks a prefix the caller gives, not a path | stays |
| `rejectSubsection`, `renderValue` (`src/application/primitives/internal/config-write-shared.ts`) | refuse or escape a LF | as git, and S5 and S8 rely on them |
| the url check of `clone` | refuses a control character in a url | stays |
| the memory, browser and node file systems | none, except that Node refuses a NUL | unchanged |
| `isUnsafeSubmoduleName` (`src/domain/submodule/name.ts`) | refused 0x00-0x1F and 0x7F in a submodule name and path | changed here, rows S |

git's own name rule refuses only an empty name and a `..` segment. tsgit stays stricter for the other shapes, as on main.

### Windows

No git for Windows was run. This is source reading, at the tag `v2.56.1.windows.1`:

- `is_valid_win32_path` (`compat/mingw.c`) refuses a character above 0x00 and below 0x20, and `"` `*` `:` `<` `>` `?` `|`, some reserved names, and a final space or dot. **It does not refuse 0x7F.**
- It returns "valid" at once when `core.protectNTFS` is false. The default is true.
- Its callers are `verify_path` in `read-cache.c` (an entry that goes into the index), `mingw_mkdir`, and the functions of `compat/mingw.c` that open a file.
- **Neither the directory walk nor the pathspec parser calls it.** git for Windows has no refusal where this guard stands.

What "a Windows host" can mean for each entry of the guard:

| Entry | On Windows, without a host rule |
|---|---|
| A walk | Win32 reserves 0x01 to 0x1F in file names (its documented naming rule, not run here), so `readdir` does not normally return one. If one is listed all the same, refusing it stops the whole `status`, which is this bug again. |
| A pathspec | A tracked name, from an index written elsewhere, can be named in `rm` with `cached`. Any other matches nothing. |
| An `lstat`, or the destination of `mv` | The system call fails before the index is written. libuv reports `ERROR_INVALID_NAME` as `ENOENT` (`src/win/error.c`, source reading), so a missing name gives no match. |

A backslash is refused there because Windows reads it as a separator: `..\x` leaves the directory. A control character separates nothing.

The submodule guard takes no host: it refuses a backslash everywhere, as on main, and git's name rule does not depend on the host either. On Windows, `init` writes the config, and the clone of `update` is expected to fail at the file system (not run).

### Who relied on the refusal

The index and the trees already carry these names on main, through `checkout`, `merge` and `reset`. So each place below met them before; the change makes them more frequent.

| Consumer | What covers it |
|---|---|
| The path joined to the work-tree root | `..`, `.`, empty, NUL and `\` on Windows stay refused, per component. K and H rows. |
| Index and tree objects | Names end at a NUL or carry their length. Rows R4 and R13 compare the ids. |
| `MERGE_MSG`, `# Conflicts:` | `commentedPath` in `src/application/commands/internal/cherry-pick-state.ts` comments each line of a name. The conflict rows of W cover `n\nl` for `merge`, `cherry-pick`, `revert` and `rebase`. |
| The command line of a merge driver | `shellQuote` puts `%P` in single quotes. Row W, all eight names. |
| Clean and smudge commands, hooks | No path is given to them. |
| The pattern files, `.gitmodules`, config | No command of the R rows writes a file name there. The submodule commands do: see "What stops an injection". The cone writer and the config writer keep their own LF rule. |
| Patch headers, archive | `quoteCStyle` for headers. Their paths come from trees, never through this guard. |
| Error messages and `data` | `PATHSPEC_NO_MATCH` and the `MV_*` errors now carry the name as given; `PATHSPEC_OUTSIDE_REPO` did so on main. `data` must keep the exact name. A caller that prints a message to a terminal escapes it, as for any path. git prints `?` for each control character. |
| `.git/modules/<name>` | Rows N and A. |
| `worktree.remove` | The throw kept every work tree with such a file. Now the dirty check decides: R17. |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What the guard refuses | a: NUL only · b: NUL, LF and CR | a | **Settled: R-1590.** git takes all of them, and no line-based file receives a path from these commands. Level: story. Trade-off: control-character-in-path -> as-git. Basis: R-1590, REFERENCE(R1 to R18, H). |
| 2 | A Windows host | a: no host rule for control characters · b: keep the refusal of 0x01 to 0x1F there · c: keep the whole refusal there | a | **Settled: R-1591.** git for Windows checks at the index and at the file system, not at the walk nor the pathspec. Level: story. Trade-off: control-character-on-windows -> no-host-rule. Basis: R-1591. |
| 3 | The submodule guard, rows S | a: ledger row · b: fold · c: fold the path half only | b | **Settled: R-1592**, against the first recommendation. Level: story. Trade-off: second-name-guard -> fold. Basis: R-1592, DOCTRINE(D-11). |
| 4 | The breaking mark | a: `fix(paths): …`, plain · b: with `!` | b | **Settled: R-1599**, which supersedes R-1593. Level: contract. Trade-off: submodule-gitfile-refusals-mark -> breaking. Basis: R-1599, DOCTRINE(D-3). |
| 5 | Where the interop rows go | a: one new file, a table of names by commands · b: `pathspec-backslash-interop.test.ts` | a | **Settled: R-1594.** Rows B go there too; the submodule rows have a file of their own. Level: mechanics. Trade-off: interop-rows-home -> one-file-for-the-matrix. Basis: R-1594. |
| 6 | A backslash in `mv` and `blame` on a POSIX host | a: fold · b: ledger | a | **Settled: R-1595.** Level: story. Trade-off: backslash-in-mv-and-blame -> fold. Basis: R-1595, REFERENCE(B1 to B7). |
| 7 | A second predicate for a LF and a final CR | a: none, git's own steps decide · b: a rule in `name.ts`, asked by `add` and `update` · c: a rule for the LF only | a | **Settled: R-1623.** git has no such rule. After S10 it leaves the clone, the files and a staged gitlink; an up-front rule leaves nothing. The config writer already refuses the LF where git does. Cost: `add` stages in two steps. Level: mechanics. Trade-off: cr-and-lf-rule-home -> none. Basis: R-1623, R-1596, REFERENCE(S9, S10), DOCTRINE(D-12). |
| 8 | A final CR when the shorter name is a repository | a: refuse any final CR · b: copy git | b | **Settled: R-1596.** Level: story. Trade-off: final-cr-with-shorter-name -> copy-git. Basis: R-1596, REFERENCE(A1 to A8). |
| 9 | What a refused `add` or `update` leaves | a: nothing · b: git's state | b | **Settled: R-1624.** With the read-back every item matches: clone, `.git` file, staged gitlink, `.gitmodules`, `.git/config`, `HEAD` and config of the module. No ledger row. Level: mechanics. Trade-off: state-after-a-refused-add -> as-git. Basis: R-1624, REFERENCE(S9 to S11, A7), DOCTRINE(D-11). |
| 10 | `rm` that moves an embedded repository under a name with a final CR (S14) | a: read `.git` back after the move · b: refuse by name before | a | **Settled: R-1625.** The same reader as `add` and `update`. git's verdict and state for every shape. Level: mechanics. Trade-off: rm-final-cr -> read-back. Basis: R-1625, R-1596, REFERENCE(S14). |
| 11 | The empty parent directories after `rm` of a submodule (S15) | a: fold · b: ledger | a | **Settled: R-1598.** Level: story. Trade-off: rm-submodule-parents -> fold. Basis: R-1598, DOCTRINE(D-11). |
| 12 | The breaking mark for `submodule.update` | a: plain · b: `!` | b | **Settled: R-1599**, which supersedes R-1597. Rows U10, U12, U13, U18, U19, U22, D1, V1, V4, V5, V7, V8, V10, V12, V13, V18 and V19 return on main and throw in new. Level: contract. Trade-off: update-now-refuses-final-cr -> breaking. Basis: R-1599, DOCTRINE(D-3). |
| 13 | The `update` after a `deinit` (U1 to U9, U14, U15) | a: ask for `<path>/.git`, two passes in index order · b: keep one pass, and connect inside it | a | **Settled: R-1626.** b leaves other modules checked out when one fails, and gives A2 another result when `.gitmodules` has another order. Level: mechanics. Trade-off: update-loop-shape -> two-passes. Basis: R-1626, R-1598, REFERENCE(U1 to U15). |
| 14 | A `.git` that names a repository outside (rows O) | a: the file system of the superproject refuses it · b: work there, as git · c: ignore it, as main | b | **Settled: R-1621**, against the first recommendation. The refusal, its requirement and its ledger row are gone. Level: story. Trade-off: gitfile-outside-the-repository -> copy-git. Basis: R-1621, DOCTRINE(D-13), REFERENCE(O1 to O7). |
| 15 | `sync`, `deinit` and `list` over a `.git` that is not the module (rows V) | a: fold, with the shared reader · b: only the rows A needs · c: ledger | a | **Settled: R-1622.** A4, A5 and A7 need the reader in the three. V5 and V7 lose files on main. V8 is a ledger row met again, in a file this change edits. Level: story. Trade-off: other-gitfile-readers -> fold. Basis: R-1622, DOCTRINE(D-3, D-5, D-11), REFERENCE(V1 to V8). |
| 16 | A symbolic link on the path, a module inside another (U12, U13) | a: refuse, with the two functions of `rm` · b: leave | a | **Settled: R-1627.** One call each, in the function this change rewrites. Level: contract. Trade-off: link-and-nested-module -> refuse. Basis: R-1627, DOCTRINE(D-3), PATTERN(src/application/commands/internal/submodule-absorb.ts). |
| 17 | The reflog entry of a checkout that moves nothing | a: fix in `checkout.ts` · b: step around it in `update` | a | **Settled: R-1628.** b leaves `checkout` wrong. Level: mechanics. Trade-off: no-op-detached-switch -> no-entry. Basis: R-1628, DOCTRINE(D-2), REFERENCE(U1). |
| 18 | A directory that holds files, or exists, where nothing was cloned yet | a: refuse as git · b: clone into it when no file is in the way | a | **Settled: R-1620.** Level: contract. Trade-off: occupied-submodule-directory -> refuse-as-git. Basis: R-1620, REFERENCE(U17 to U21, D1 to D4). |
| 19 | Where `init`, `sync`, `deinit` and `update` take their paths | a: the gitlinks of the index · b: the rows of `.gitmodules` | a | **Settled: R-1631** for `init`, as R-1622 did for the others. `init` has the same cause, in the same function. Level: contract. Trade-off: submodule-path-source -> index. Basis: R-1631, R-1622, REFERENCE(V9 to V14), DOCTRINE(D-5). |
| 20 | The error when `add` meets an existing directory | a: `FILE_EXISTS` · b: `TARGET_DIRECTORY_NOT_EMPTY` · c: a new code | a | **Settled: R-1632.** git says "already exists", also for an empty one, so b would be false there. c adds to the public surface. The occupied path of `update` keeps b: git says "not an empty directory". Level: contract. Trade-off: add-existing-directory-code -> file-exists. Basis: R-1632, R-1620, REFERENCE(D1). |
| 21 | The `.git` file after `deinit` has moved the repository behind a link | a: written through the link, as git · b: in place of the link, as `rm` · c: a for both | a | **Settled: R-1633.** R-1621 asks for git's writes. R-1074 settles `rm` alone, and its text stands. Level: mechanics. Trade-off: pointer-after-a-moved-link -> per-command. Basis: R-1633, R-1621, R-1074, REFERENCE(O6, O7). |
| 22 | The gate of `deinit` | a: `guardRemoval` of `rm` · b: the state of the submodule only | a | **Settled: R-1634.** git runs `rm -n`. With b, V18 empties a directory git keeps. Level: contract. Trade-off: deinit-gate -> rm-guard. Basis: R-1634, DOCTRINE(D-3, D-5), REFERENCE(V18). |
| 23 | Activity, the copy of `update` by `init`, the remote `sync` writes, the checks of `add` (U23, V13 to V17, D5 to D7) | a: fold · b: ledger | a | **Settled: R-1630.** The new selection rewrites these lines. D5 to D7 damage the index or lose rows on main. The tally went to the owner, as D-11 asks. Level: contract. Trade-off: submodule-check-folds -> one-change. Basis: R-1630, DOCTRINE(D-3, D-5, D-11), REFERENCE(U23, V13 to V17, D5 to D7). |
| 24 | How far the file system of a submodule context reaches | a: the superproject and the git directory read back; for the checkout of `add`, also the work tree it records · b: the recorded work tree in every command | a | **Settled: R-1635.** The reader of `rm` and `status` already has the first reach. Only `add` works in a recorded work tree, so no other command needs more. Level: mechanics. Trade-off: submodule-file-system-roots -> per-command-need. Basis: R-1635, R-1621, R-1629, PATTERN(src/application/commands/internal/submodule-absorb.ts). |
| 25 | The work tree `add` checks out in | a: the one the repository read back records, wherever it is · b: the same, bounded to the roots of the superproject | a | **Settled: R-1629**, against the first recommendation. Level: story. Trade-off: add-recorded-work-tree -> copy-git. Basis: R-1629, DOCTRINE(D-13), REFERENCE(A1, A9). |

## Test strategy

**The unit cases that flip, fifty-four.** The whole change was put in a copy outside the work tree, and the unit suites of the domain, the commands, the primitives and the repository ran on it (1,097 files), then 84 integration files (8 of them skip themselves on macOS): submodules, raw names, `checkout`, `mv`, `rm`, `blame`, `fsck`, sha256 and worktrees.
These fail, and nothing else. No property case and no integration case flips.

| File | Line | Cases | Becomes |
|---|---|---|---|
| `test/unit/domain/working-tree-path.test.ts` | 286 | 0x01, 0x1F, 0x7F of `validateWorkingTreePath` | returned unchanged; NUL is already refused at 154 |
| the same | 308 | the 0x1F boundary | removed: the table has it |
| the same | 638 | 0x01, 0x1F, 0x7F of `validateWalkedEntryPath` | returned unchanged; NUL is already refused at 567 |
| `test/unit/application/commands/internal/resolve-pathspec.test.ts` | 213 | `a\\b\u0001` | leaves the refused table; one entry, not a must-match literal |
| `test/unit/application/commands/internal/working-tree.test.ts` | 103, 110 | 0x01, 0x1F | returned unchanged |
| `test/unit/domain/submodule/name.test.ts` | 20, 22, 25 | TAB, 0x1F, 0x7F | accepted; NUL stays refused at 19 |
| `test/unit/application/commands/submodule-add.test.ts` | 279 | `add` with a branch over a directory that holds a file | refused, `FILE_EXISTS`, nothing cloned (D1) |
| `test/unit/application/commands/submodule-update.test.ts` | 135 | `[submodule] active = maybe` with a url | no entry: the key is a pathspec that does not match (U23); a second case with `.` updates |
| the same | 278 | `init` over a row without a url | `INVALID_OPTION` of `submodule.lib.url`, no clone (V13) |
| the same | 383, 398 | the first `update` of a new clone rebases or merges a branch | the module is checked out first, then put on the diverging branch; the new clone detaches (U6) |
| the same | 430 | a new clone at the pin, `merge`: `changed: false` | the same: `mode: 'checkout'`, `changed: true` |
| `test/unit/application/commands/submodule-write.test.ts` | 49 to 1035 | 33 cases of `init`, `sync` and `deinit` whose rows have no gitlink in the index | the fixture records them, see below; six also change what they expect |
| `test/unit/application/commands/submodule-sync-recursive.test.ts` | 51, 67 | the same, two levels | the fixture gets both indexes, both `.git` files, `objects` and `refs` |

The fixture of `submodule-write.test.ts`: `seed` writes one gitlink per safe path of its `.gitmodules` with `seedIndex` of `add-index-fixtures.ts`, then commits the index, for `deinit` compares it with `HEAD` (V18). The cases of the malformed `core.maxTreeDepth` write their config after that. With this, six cases still change:

| Line | Case | Becomes |
|---|---|---|
| 230, unsafe name | the row is dropped, its gitlink stays | `SUBMODULE_NAME_NOT_FOUND` (V12) |
| 230, no url; 400 | the row is skipped, no config is written | `INVALID_OPTION`; `active` is written (V13) |
| 512 | `sync` of a module without a `.git` in the directory | the fixture gets its `.git`; without one, `syncedRemote: false` (V2) |
| 666; 861 | files in a directory without a `.git`; the same for the first of two modules | `SUBMODULE_HAS_MODIFICATIONS`, the files stay (V5), cleared with `force`; the first one gets its `.git` |

The cases of `gitlink-path.test.ts` (lines 11 to 47) and of its property sibling (16 to 61) for the two functions that go are removed with them; line 84 compares with a literal. `relativePathBetween` keeps its own.

**New unit rows.**

- For the three validators: `Icon\r`, `a\tb`, `a\nb`, `\x1b`, `\x7f`, as a file and as a directory, on both hosts for the two that take one. With `windowsPathSyntax`, `a\\b` stays refused and `a\tb` does not.
- What the loosened guard used to stop, each alone, for each validator: `a\r/../x`, `../\r`, `a\n/./x`, `a\r//b`, `a\r\0`, `/\r`; and for the two stricter ones `a\r/.git/x`, `:\r`, `C:\r`. `..\r`, `.\n` and `.git\r` are accepted.
- `test/unit/application/primitives/walk-working-tree.test.ts`: the memory adapter lists `Icon\r` and `q\r/f`; the walk yields them on both hosts, and skips them when the ignore predicate says so.
- `mv` and `blame`: a source, a destination and a blamed path with a backslash, each alone, on a POSIX context; the same three with `windowsPathSyntax: true` are refused with the path in `data`. `renameInWorkingTree`: each end alone on both hosts.
- `name.test.ts`: every value of table N, each alone. `a\n`, `a\r`, `a\rb` and `a\r/b` are accepted.
- `parse-gitmodules.test.ts`: a row named `t\tb`, `Icon\r` and `q\r/f` is kept; `a\r/../x` is dropped.
- New `internal/submodule-checkout.test.ts`: the reader on a missing `.git`, a pointer that ends in CR, LF and CRLF, one with a LF inside, one that leads nowhere, garbage, an empty directory, a repository directory, one that leads outside: reached and written through a node context, `GITFILE_NOT_A_REPOSITORY` through a memory one. `recordWorkTree`: key set, set to the right value (no write), unset. `inRecordedWorkTree`: unset and the path of the submodule give the context back; another directory of the superproject; a directory outside its roots, reached and written through a node context, `PERMISSION_DENIED` through a memory one; a missing directory, a file, an empty value and a key without a value, each alone.
- `submodule-add.test.ts`: a final CR refuses with `GITFILE_NOT_A_REPOSITORY`, the clone and `.git` in place, index and config untouched; the same beside its shorter name works there, and restores an edited file; add, where the repository read back records another work tree: the files are written there, `<path>` holds only its `.git`, and a missing directory refuses with nothing staged; a LF refuses with the gitlink staged and `.gitmodules` untouched; a module inside another. Rows D1 to D7, each alone, with no request sent and nothing under `.git/modules`.
- `submodule-update.test.ts`: rows U1 to U23, each arm alone. Two rows of `.gitmodules` in the wrong order. For each pass: one refusal that lets the next row run, one that does not (an abort in pass 1, `OBJECT_NOT_FOUND` in pass 2).
- `submodule-absorb.test.ts`: the pointer of a linked worktree; a name that ends in a LF; a `.git` link with each `DotGitLink`, one level and nested.
- `checkout.test.ts`: a detached `HEAD` that stays logs nothing; the same commit from a branch, or to a branch, still logs.
- `submodule-write.test.ts`: `init`, `sync` and `deinit` of `t\tb` and `Icon\r`; rows V1 to V7 and V9 to V19, for `init`, `sync` and `deinit` each. For V10, the first path is good and the config stays as it was. `submodule.test.ts`: V8. `fsck-special-blobs.test.ts`: no `gitmodulesName` for these, still one for `../x\r`.
- `rm.test.ts`: the parent directory of a submodule stays; a file before it, after it, and in a directory above it; an embedded repository under a final CR refuses with `force`.

**Properties.** `working-tree-path.properties.test.ts`: `codeUnit` starts at 0x01 and takes 0x7F; the header and the title lose "control-free". One new property: a safe path with a NUL put
anywhere is refused by the three validators. `resolve-pathspec.properties.test.ts`: `codeUnit` takes the same range. `working-tree.properties.test.ts` needs no change.
New file `test/unit/domain/submodule/name.properties.test.ts`: a safe name with a control character other than NUL put anywhere inside a segment stays safe, and with a NUL it does not; and `parseGitfilePointer` of the pointer to a safe name
gives back that name without its final run of CR and LF, and nothing else is lost. `inRecordedWorkTree` gets no property: the path it resolves is the one `relativePathBetween` writes, and that function keeps its round-trip property.
The safe-name generators of `parse-gitmodules.properties.test.ts` and `test/unit/domain/submodule/arbitraries.ts` take control characters, without a LF.

**Interop.** New file `test/integration/control-character-paths-interop.test.ts`, skipped on Windows, where the fixture cannot create the names. Rows R1 to R18 on the eight names, against a twin repository
that git runs in: index, status, disk, trees. Rows H, K, B. From W, the rows that read or write a path as text: the conflict stops of `merge`, `cherry-pick`, `revert` and `rebase`, `stash apply`, the merge driver, and
a `checkout` that writes the file, followed by tsgit's own `status`.

A second new file, `test/integration/submodule-gitfile-interop.test.ts`, on every host that can create the names: rows S, N and A through `http-backend-transport.ts`, on the ten names, then U, D, V and O with a plain name. For O the outside repository is a second temporary directory, compared file by file. A9 is the row "add, where the repository read back records another work tree". Each compares the items listed above row S1 and those listed under table U.
`checkout-interop.test.ts` gets the no-op detached switch.

The red check: with the old loop put back, every R row and H fail, and the W rows stay green. With the old `name.ts`, S1 to S11 and S14 fail. With the old `submodule.ts`, S9 to S11, every A row but A6, U1, U3 to U6, U8, U10 to U16, U18 to U23, D1 to D7 but the first case of D5, O1 to O3, O5, O6 and V fail. With `checkedOutRepository` on the file system of the superproject, O1 to O3 fail. Without `inRecordedWorkTree`, A1 and A9 fail. With the file system of `checkedOutRepository` kept for the checkout of `add`, the unit case of a directory outside the roots fails. With the old check in `mv.ts` and `blame.ts`, every B row fails.

**Docs.**

- `docs/use/commands/add.md` and `docs/understand/security.md` already say that a control character is accepted. It was untrue for the walk and the pathspec, and becomes true. `security.md`: the paragraph on the walker says what it refuses.
- `docs/use/errors.md`: `PATHSPEC_OUTSIDE_REPO`: also a NUL. The new places of `FILE_EXISTS` (D1), `TARGET_DIRECTORY_NOT_EMPTY` (D2, U18), `SUBMODULE_NAME_NOT_FOUND` (V12), `SUBMODULE_PATH_IS_SYMLINK`, `SUBMODULE_GIT_DIR_NESTED`, `GITFILE_NOT_A_REPOSITORY`, `SUBMODULE_HAS_MODIFICATIONS` (V18), `PATHSPEC_NO_MATCH` (V10).
- `docs/understand/security.md`, the submodule names: a NUL, not "other control characters". A module inside another one is refused. A submodule's `.git` that names a repository outside is followed, and written, as git does; no checkout, clone or fetch writes a `.git`. `add` checks out in the work tree that the repository records, as git does. An adapter that cannot reach either refuses. The page says such a name surfaces as `UNSUPPORTED_OPERATION`; the code drops the row or gives `INVALID_OPTION`. The sentence goes with the edit.
- `docs/use/commands/submodule.md`, lines 55, 108 and 184: the same, and the index as the source of the paths. **What a caller must know of the calls that now throw**, one table in that page:

  | Call | Returned, now throws | What to do |
  |---|---|---|
  | `add` | an existing directory, even empty; a name another path uses; `.gitmodules` missing from the work tree | remove the directory; give another `name`; restore the file |
  | `update` | a directory that is not empty, never cloned; a `.git` that leads nowhere; a symbolic link on the path; a name git cannot check out | empty the directory; repair or remove the `.git` |
  | `update` with `init`, `init` | a gitlink without a row or without a url | add the row, or give `paths` |
  | `init`, `sync`, `deinit` | a path in `paths` that is not in the index | stage the gitlink first |
  | `sync`, `list` | a `.git` that leads nowhere | the same as `update` |
  | `deinit` without `force` | a gitlink or `.gitmodules` with changes not committed or not staged; files in the directory without a `.git` | commit or stage them, or pass `force` |

  And what changes without a throw: `update` checks out again when `.git` is missing, always detached the first time; one failed submodule does not stop the others, and the error comes at the end; `entries` follow the index; `cloned`, `changed`, `mode`, `syncedRemote`; `sync` and `update` follow `active`; `deinit` moves a repository in the directory first; a `.git` that leads outside is followed.
- `docs/use/commands/mv.md` and `blame.md`: a `\` is an ordinary byte on a POSIX host, refused under Windows path syntax. `docs/use/commands/rm.md`: the parent directories of a removed submodule stay.
- `docs/known-divergences.md`: row 32.98 goes (V8). One new row: `deinit` and `rm` go on over a repository whose `core.worktree` names another directory, where git refuses (rows O). `docs/BACKLOG.md`: 32.20 is done (V15), and leaves row 4e of the release order.
- `reports/api.json` is generated again.

**Parts.**

| Part | Content | Files | Needs |
|---|---|---|---|
| 1 | The path guard, its comments, its unit rows and properties | `working-tree-path.ts`, `resolve-pathspec.ts`, `error.ts` | |
| 2 | The backslash in `mv`, `renameInWorkingTree` and `blame`, with unit rows | `mv.ts`, `blame.ts`, `internal/working-tree.ts` | |
| 3 | The submodule guard, with the `.gitmodules` and `fsck` unit rows, properties | `name.ts` | |
| 4 | The reader of `.git`: the new file, `connectWorkTreeAndGitDir`, `DotGitLink`, S14; `inRecordedWorkTree` with its reach and its unit rows | `internal/submodule-checkout.ts`, `internal/submodule-absorb.ts`, `submodule-context.ts` | |
| 5 | The no-op detached switch | `checkout.ts` | |
| 6 | The parent directories after `rm` (S15); `guardRemoval` exported | `rm.ts` | |
| 7 | The selection from the index, and `init`; the fixture of `submodule-write.test.ts` | `submodule.ts`, `internal/submodule-active.ts` | 3 |
| 8 | `add`, its checkout in the recorded work tree included, with the unit row | `submodule.ts`, `internal/submodule-state.ts` | 4, 7 |
| 9 | `update`; `gitlink-path.ts` loses its two functions | `submodule.ts`, `gitlink-path.ts` | 5, 8 |
| 10 | `sync`, `deinit` and `list` | `submodule.ts` | 6, 9 |
| 11 | The interop file of paths: R, H, K, W and B | one new test file | 1, 2 |
| 12 | The interop file of submodules: S, N, A (A9 included), U, D, V and O | one new test file | 10 |
| 13 | The docs, the ledger rows and `reports/api.json` | docs | 10 |

```
1, 2 -------------------> 11             1 to 6 share no source file: they can run together
3 -> 7 -> 8 -> 9 -> 10 --> 12, 13        7 to 10 all edit submodule.ts: one after the other
     4 ---^    ^     ^                   11 can run beside 7 to 10, 12 and 13
          5 ---'  6 -'
```

**What each part finds in the source.** Paths are below `src/`; C is `application/commands`, P is `application/primitives`.

| Part | Symbol and its signature on main | After |
|---|---|---|
| 1 | `domain/working-tree-path.ts`: `rejectTraversalShape(component: string, original: string): void` | the same |
| 2 | `C/mv.ts`: `validatedSource(source: string): FilePath`; `parseRequest([first, ...rest]: NamedSources, destination: string): MvRequest`. `C/blame.ts`: `seedWorkingTree`. `C/internal/working-tree.ts`: `renameInWorkingTree` | `validatedEnd(ctx: Context, end: string): FilePath`; `parseRequest` takes `ctx` first |
| 3 | `domain/submodule/name.ts`: `isUnsafeSubmoduleName(name: string): boolean`; `hasControlChar`, `CONTROL_CHAR_MAX`, `DEL_CHAR` | the same; the three others go |
| 4 | `C/internal/submodule-absorb.ts`: private `readableCheckout(ctx, path)`, `refuseNestedModuleDir(ctx, name): Promise<void>`, `connectWorkTreeAndGitDir(ctx, path, moduleDir)`, `removeDotGitLink(ctx, path)`, `relocateGitDir(ctx, path, rows, checkout)`, `absorbGitDir(ctx, path, rows)`, `absorbNested(child)`; exported `absorbGitDirs(ctx, scanner, gitlinks, rows)`, `validateSubmodulePath(ctx, scanner, path)`, `isEmptyDirectory(ctx, absolute)` | the first three exported; `connectWorkTreeAndGitDir` takes a last `writePointer`; `pointerWriter` replaces `removeDotGitLink`; the last four take a last `link: DotGitLink`, `'replace'` by default in `absorbGitDirs` |
| 4 | `P/internal/submodule-context.ts`: `deriveSubmoduleContext(ctx, name, treeRelPath, visited?)`, private `hasModulePath`, `isCheckedOut` | new export `reachesModule(ctx: Context, name: string, treeRelPath: FilePath): Promise<boolean>`, which the first one calls |
| 4 | none | new `C/internal/submodule-checkout.ts`: `checkedOutRepository(ctx: Context, path: FilePath): Promise<Context \| undefined>`, `recordWorkTree(child: Context): Promise<void>`, `inRecordedWorkTree(child: Context): Promise<Context>`, which calls `assertNoValuelessConfig(ctx, section, subsection, keys)`, `realPathOf(ctx, absolute)`, `worktreeScopedFs(ctx, paths)` and `commonGitDir(ctx)`, all there on main |
| 5 | `C/checkout.ts`: `finishSwitch(ctx: Context, finish: SwitchFinish): Promise<CheckoutResult>` | the same |
| 6 | `C/rm.ts`: private `guardRemoval(ctx, workDir, index, removed, opts)`, `removeFromWorkTree`, `removeWorkingTree`; `pruneEmptiedDirectories(ctx, workDir, paths, new Set())` | `guardRemoval` exported |
| 7 | `C/submodule.ts`: `readWorktreeGitmodules`, `selectRows(rows, paths)`, `registerOps`, `initEntry`, `initSelectedEntries`, `registrationOps`, `initSubmodules(ctx, opts, shared?)`. `C/internal/submodule-state.ts`: `readGitmodulesRows(ctx, { workDir, entries }): Promise<ReadonlyArray<GitmodulesRow>>` | `selectGitlinks({ entries }: GitIndex, paths): ReadonlyArray<IndexEntry>`, `rowAt(rows, path): PathedRow \| undefined`; the first six go once parts 9 and 10 have moved over. New `hasActivePathspecs(ctx: Context): Promise<boolean>` in `submodule-active.ts` |
| 8 | `C/submodule.ts`: `assertPathFree(ctx, path)`, `writeGitmodulesEntry(ctx, workDir, name, path, rawUrl, branch)`, `stageSubmodule(ctx, workDir, path, subHead, gitmodulesBytes)`, `cloneSubmoduleInto(ctx, workDir, child, resolvedUrl, name, path)`, `checkoutTrackingBranch(child, branch)`. `C/internal/submodule-state.ts`: private `headGitmodulesBlob(ctx)` | `stageEntry(ctx, entry: StageZeroEntry)`, `assertGitmodulesWritable(ctx, workDir)`; `headGitmodulesBlob` exported |
| 9 | `C/submodule.ts`: `gitlinkFromIndex(index, path)`, `resolveUpdateMode(opts, config, gitmodulesMode, name)`, `reconcileSubmodule(child, pinned, mode)`. `domain/submodule/gitlink-path.ts`: `submoduleGitfile(name, path)`, `submoduleCoreWorktree(name, path)` | `resolveUpdateMode` and `reconcileSubmodule` stay; the three others go |
| 10 | `C/submodule.ts`: `syncSubmoduleRemote`, `syncLevel(ctx, opts, depth, visited)`, `assertSubmoduleClean(child, path)`, `forgetWorkTree(child)`, `clearDirectory(ctx, dir)`, `clearWorktree`, `collectCheckingDiffConfig`. `C/internal/default-remote.ts`: `defaultRemoteName(config, explicit, branch)`. `C/internal/submodule-active.ts`: `isSubmoduleActive(ctx, name, path)` | `assertSubmoduleClean` goes |

The `C/submodule.ts` of these tables is one file while the parts are written. Each verb has since its own module, `C/internal/submodule-<verb>.ts`, and `C/submodule.ts` only re-exports them.

Fixtures: `test/unit/application/commands/submodule-fixtures.ts` (`withSubmodule`, `withNestedSubmodule`, `embedRepository`, `recordGitlink`, `unmergeEntry`, `advanceSubmodule`), `add-index-fixtures.ts` (`seedIndex`), `test/integration/raw-submodule-name-fixtures.ts`, `interop-helpers.ts`. `submodule-init-sync-deinit-interop.test.ts` stays green as it is.

Commit: `fix(paths)!: accept a control character in a file name, as git does`.

## Out of scope

- **The index rules on a Windows host.** `verifyWindowsPath` refuses the backslash only, where git for Windows also refuses 0x01 to 0x1F, `"*:<>?|`, the reserved names and a final space or dot. It needs the whole function and a run on Windows.
- **The rest of the submodule name rule.** git takes a leading `-`, `.`, an empty segment, a backslash and a drive letter in a name. tsgit refuses them on main and here.
- **`mv` of a submodule**, plain name: git moves it and edits `.gitmodules`, tsgit gives `MV_BAD_SOURCE`.
- **`add` of a repository that stands at the path** (D3): git records it, tsgit gives `FILE_EXISTS`. A feature.
- **`add` of an ignored path**: git exits 1 and names `-f`, tsgit adds it, on main too. It needs a `force` option.
- **The reflog of `add` with `branch`**: when the branch is there already, git logs `branch: Reset to origin/<b>`, tsgit logs that it was created. Plain name, main too.
- **`list` with `recursive`** still goes down by name.
- **Pathspec globs in `paths`** of the submodule commands: git takes them, tsgit matches exact paths, on main too.
- **Quoted `.gitattributes` patterns with an octal escape**, such as `"e\033x"`: a ledger row already, met again. `"Icon\r"`, `"t\tb"` and `"n\nl"` match as in git.
- **Names that are not UTF-8**: R-1544.
