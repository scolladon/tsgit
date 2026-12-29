# Design — control characters in file names

> Brief: one file whose name holds a control character, such as the `Icon\r` that macOS writes, makes `status`, `add` and `stash.push` throw for the whole command (backlog 32.127).
> Status: self-reviewed ×2, then revised against R-1590 to R-1598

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

Rulings that bind: R-1590 to R-1598, R-1051 (the walk admits `\` on a POSIX host), R-1192 (no refusal for length), R-1196 (that change shipped as a
plain fix), R-1004. Doctrine: D-3, D-4, D-5, D-6, D-10, D-11, D-12, D-13.

## Requirements

1. A name that holds a character of 0x01 to 0x1F, or 0x7F, is listed, staged, ignored, moved, removed, restored, searched and blamed as git does it, as a file and as a directory.
2. NUL, `..`, `.`, an empty component, a leading `/`, a leading `:` or drive letter, and every `.git` alias stay refused with `PATHSPEC_OUTSIDE_REPO`, with or without a control character beside them.
3. On a Windows host only the backslash keeps its refusal.
4. A submodule whose name or path holds such a character is added, registered, updated, synced, deinitialised, listed, removed and checked by `fsck` as in git. No name is refused for a LF or a final CR: git's own steps decide, and a refused command leaves git's state.
5. In a submodule name or path NUL, a leading `-`, `..`, `.`, an empty segment, a backslash, a drive letter and an absolute path stay refused, with or without a control character beside them.
6. `mv` and `blame` of the work tree take a name that holds a backslash on a POSIX host. A Windows host refuses it.
7. `submodule.update` checks a submodule out again when its `.git` is missing, whatever removed it.
8. `add`, `update`, `sync`, `deinit` and `list` read a submodule's `.git` as git does, and refuse where git exits 128 on it.
9. No submodule command writes outside the roots of the repository: its git directory and its work tree.
10. No signature, type or error code changes.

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

**B, a backslash on a POSIX host.** Main throws `PATHSPEC_OUTSIDE_REPO` for every row. New equals git on the index, the status and the disk.

| Row | Call | git | new |
|---|---|---|---|
| B1 | `mv 'a\b' z`; `mv k 'a\b'`; `mv 'a\b' 'c\d'` | moved | as git |
| B2 | `mv k 'd\e'` and `mv k 'd\e/'`, `d\e` a directory | moved into it | as git |
| B3 | `mv 'd\e' z` with an untracked file inside; `mv d 'd\e'` | the directory moves whole | as git |
| B4 | `mv k '..\x'`; `mv k 'd\'`; `mv k` to `a\b\r` | moved: an ordinary name each time | as git |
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
| S9 | `submodule add`, a **final CR** in the name, no repository of the shorter name | `Icon\r`, `q/f\r`, `a\r`; path the same or plain | exit 128, `gitfile does not point to a valid repository`; a second time exit 128, the path exists | `INVALID_OPTION`, nothing written | `GITFILE_NOT_A_REPOSITORY`, git's state; then `TARGET_DIRECTORY_NOT_EMPTY` |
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

New equals git on every U row: index, `status`, disk, config, `.git` files, and the `HEAD`, reflog and config of each module.

A checkout of the commit a detached `HEAD` already names adds no reflog entry in git. `checkout` of tsgit adds one, on main too. U1, U3 and U4 show it, so it is fixed here.

**V, the other readers of `.git`, plain names.**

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

V8 is row 32.98 of `docs/known-divergences.md`. The row goes.

**O, a `.git` file that names a repository outside the superproject.** Only a user can write one: no checkout writes a `.git`.

| Call | git | main | new |
|---|---|---|---|
| `update`; `sync` | works there; writes the url there | ignores the file, works in `.git/modules/<name>` | `PERMISSION_DENIED`, nothing changed there |
| `deinit -f` | the directory is emptied, the other repository is left alone | the same | the same |
| `deinit`, `.git` a symbolic link to a repository outside | moves that repository to `.git/modules/<name>`; then exit 128, or 0 with `-f` | ignores it, the directory is emptied | nothing moved; `SUBMODULE_HAS_MODIFICATIONS` over an edited file, emptied with `-f` |
| `update`; `sync`, the same link | work there | `PERMISSION_DENIED`; ignores it | `PERMISSION_DENIED`, nothing changed there |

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

`src/application/commands/internal/submodule-checkout.ts` holds the reader, moved there from `submodule-absorb.ts`, and:

- `checkedOutRepository(ctx, path)`: the context of the repository `.git` leads to, `undefined` when there is none. **It keeps the file system of the superproject**, which the reader itself may widen. That keeps every write inside, and gives row O.
- The two refusals `deriveSubmoduleContext` made on the way stay, in one function of `submodule-context.ts` it shares with the reader's callers: a hostile path (`INVALID_INDEX_ENTRY`), and a name with no path on this host (`UNSUPPORTED_OPERATION`).
- `recordWorkTree(child)`, git's `ensure_core_worktree`: a `core.worktree` that is set is rewritten to the submodule's path, an unset one stays unset.
- `inRecordedWorkTree(child)`: the context at the work tree the repository names, for `add` only. `update` has just rewritten the key, `add` has not (A1 against A2).

`connectWorkTreeAndGitDir` of `submodule-absorb.ts` writes the `.git` file and `core.worktree` for `rm`. `add` and `update` now use it too. It takes real paths, so that a linked worktree gets a right pointer (U16), and adds no LF after a name that ends in one (S10). `submoduleGitfile` and `submoduleCoreWorktree` in `src/domain/submodule/gitlink-path.ts` lose their last caller and go, with their tests.

**`submodule.add`**, git's order:

```
name rules -> nested module -> clone -> write .git -> read it back     S9 stops here
  -> checkout there -> stage the gitlink                               S10 stops after it
  -> .gitmodules -> stage it -> .git/config
```

`stageSubmodule` staged both entries under one lock. It becomes `stageEntry`, called twice, as git runs `add` twice. The files of a fresh clone are written without force; those of a repository that was there are forced, as git's `checkout -f` (A1).

**`submodule.update`**, two passes in index order, as git's:

```
pass 1, each row   valueless keys -> register if --init -> mode; none ends the row
                   symbolic link refused -> is <path>/.git there?
                     yes  nothing
                     no   nested module refused
                          module there: remove its index      not there: clone
                          write .git and core.worktree
pass 2, each row   read .git back -> recordWorkTree -> the pin is there
                     .git was missing   checkout of the pin, detached, whatever the mode
                     else               the mode, as on main
```

- The clone question becomes "is `<path>/.git` there", not "is `.git/modules/<name>/HEAD` there". That alone is the fix of R-1598.
- The checkout of pass 2 is forced, except over a repository this call has just cloned. The index was removed, so an untracked file stays (U4).
- `materializeWorktreeFromHead` leaves this file: the checkout does the work once. It stays a public primitive.
- A refusal git reports with exit 1 does not stop the pass (U14): a clone that fails in pass 1, and `CHECKOUT_OVERWRITE_DIRTY` in pass 2. The first one is thrown at the end of its pass. An abort, a wrong key and every other error stop at once.
- `cloned` keeps its meaning. `changed` is true when the checkout ran, as git then prints `checked out`. `mode` is the mode applied: `checkout` for U5 and U6. `entries` follow the index.
- **`checkout`**, `finishSwitch`: a detached `HEAD` that stays on its commit is not written, so it logs nothing.

**`submodule.sync`**: per row, the link refusal, then `.git/config`, then the remote of the repository read back (V1 to V3). The descent of `recursive` reads `.git` too. The batch of config writes goes, as git writes row by row.

**`submodule.deinit`**: when `.git` is a directory itself, not a link to one, `absorbGitDirs`; then without `force`, `gitlinkLocalModification`. Both serve `rm` already, and both are what git calls. A row without a gitlink in the index keeps the check of main. The directory is made again when it was missing. `core.worktree` is still unset by name (A5).

**`submodule.list`**: `readableCheckout` on each entry before the diff config (V8).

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
| `.git/modules/<name>` and the work tree | A `..` segment, an empty one and a NUL stay refused. A module inside another one is refused (U13), and so is a symbolic link on the path (U12). |
| The repository read back, and its work tree | The child keeps the file system of the superproject. A write outside its git directory and its work tree is refused (row O). |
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
| 4 | The breaking mark | a: `fix(paths): …`, plain · b: with `!` | a | **Settled: R-1593.** Row 12 asks about one refusal that the ruling did not see. Level: contract. Trade-off: verdict-only-fix -> not-breaking. Basis: R-1593. |
| 5 | Where the interop rows go | a: one new file, a table of names by commands · b: `pathspec-backslash-interop.test.ts` | a | **Settled: R-1594.** Rows S and B go there too. Level: mechanics. Trade-off: interop-rows-home -> one-file-for-the-matrix. Basis: R-1594. |
| 6 | A backslash in `mv` and `blame` on a POSIX host | a: fold · b: ledger | a | **Settled: R-1595.** Level: story. Trade-off: backslash-in-mv-and-blame -> fold. Basis: R-1595, REFERENCE(B1 to B7). |
| 7 | A second predicate for a LF and a final CR | a: none, git's own steps decide · b: a rule in `name.ts`, asked by `add` and `update` · c: a rule for the LF only | a | git has no such rule. After S10 it leaves the clone, the files and a staged gitlink; an up-front rule leaves nothing. The config writer already refuses the LF where git does. Cost: `add` stages in two steps. Level: mechanics. Trade-off: cr-and-lf-rule-home -> none. Basis: R-1596, REFERENCE(S9, S10), DOCTRINE(D-12). |
| 8 | A final CR when the shorter name is a repository | a: refuse any final CR · b: copy git | b | **Settled: R-1596.** Level: story. Trade-off: final-cr-with-shorter-name -> copy-git. Basis: R-1596, REFERENCE(A1 to A8). |
| 9 | What a refused `add` or `update` leaves | a: nothing · b: git's state | b | With the read-back every item matches: clone, `.git` file, staged gitlink, `.gitmodules`, `.git/config`, `HEAD` and config of the module. No ledger row. Level: mechanics. Trade-off: state-after-a-refused-add -> as-git. Basis: REFERENCE(S9 to S11, A7), DOCTRINE(D-11). |
| 10 | `rm` that moves an embedded repository under a name with a final CR (S14) | a: read `.git` back after the move · b: refuse by name before | a | The same reader as `add` and `update`. git's verdict and state for every shape. Level: mechanics. Trade-off: rm-final-cr -> read-back. Basis: R-1596, REFERENCE(S14). |
| 11 | The empty parent directories after `rm` of a submodule (S15) | a: fold · b: ledger | a | **Settled: R-1598.** Level: story. Trade-off: rm-submodule-parents -> fold. Basis: R-1598, DOCTRINE(D-11). |
| 12 | The breaking mark for `submodule.update` | a: plain · b: `!` | a | **Settled: R-1597.** R-1597 speaks of a name git cannot check out. The read-back of R-1596 gives the same verdict to other calls that returned: rows U10, U12, U13, V1, V4, V5, V7 and V8. Each is a state git exits on. Level: contract. Trade-off: update-now-refuses-final-cr -> not-breaking. Basis: R-1597, PRECEDENT(R-1588). |
| 13 | The `update` after a `deinit` (U1 to U9, U14, U15) | a: ask for `<path>/.git`, two passes in index order · b: keep one pass, and connect inside it | a | b leaves other modules checked out when one fails, and gives A2 another result when `.gitmodules` has another order. Level: mechanics. Trade-off: update-loop-shape -> two-passes. Basis: R-1598, REFERENCE(U1 to U15). |
| 14 | A `.git` file that names a repository outside (row O) | a: the file system of the superproject refuses it · b: work there, as git · c: ignore the file, as main | a | b writes outside the repository, which D-4 keeps for the user. c works in a repository the submodule is not. One ledger row. Level: story. Trade-off: gitfile-outside -> refuse. Basis: DOCTRINE(D-4), PRINCIPLE(contained writes). |
| 15 | `sync`, `deinit` and `list` over a `.git` that is not the module (rows V) | a: fold, with the shared reader · b: only the rows A needs · c: ledger | a | A4, A5 and A7 need the reader in the three. V5 and V7 lose files on main. V8 is a ledger row met again, in a file this change edits. Level: story. Trade-off: other-gitfile-readers -> fold. Basis: DOCTRINE(D-3, D-5, D-11), REFERENCE(V1 to V8). |
| 16 | A symbolic link on the path, a module inside another (U12, U13) | a: refuse, with the two functions of `rm` · b: leave | a | One call each, in the function this change rewrites. Level: contract. Trade-off: link-and-nested-module -> refuse. Basis: DOCTRINE(D-3), PATTERN(src/application/commands/internal/submodule-absorb.ts). |
| 17 | The reflog entry of a checkout that moves nothing | a: fix in `checkout.ts` · b: step around it in `update` | a | b leaves `checkout` wrong. Level: mechanics. Trade-off: no-op-detached-switch -> no-entry. Basis: DOCTRINE(D-2), REFERENCE(U1). |
| 18 | A directory that already holds files, or exists, where nothing was cloned yet | a: leave main: refuse only when a file would be overwritten · b: refuse as git, plain · c: refuse as git, with `!` | a | git refuses `update` of a directory that is not empty (exit 1) and `add` of any existing one (exit 128). Main clones into it when no file is in the way: callers have it working. No file is lost either way. Level: contract. ASK(leave\|refuse, plain\|refuse with `!`): D-3 folds a refusal mismatch and marks it breaking, and R-1593 and R-1597 keep this change plain. |

## Test strategy

**The unit cases that flip, eighteen.** The whole change was put in a copy outside the work tree. The unit suites of the domain, the commands and the primitives ran on it (1,067 files), then 48 integration files: submodules, raw names, `checkout`, `mv`, `rm`, `fsck`, sha256 and worktrees.
These fail, and nothing else. No property case and no integration case flips.

| File | Line | Cases | Becomes |
|---|---|---|---|
| `test/unit/domain/working-tree-path.test.ts` | 286 | 0x01, 0x1F, 0x7F of `validateWorkingTreePath` | returned unchanged; NUL is already refused at 154 |
| the same | 308 | the 0x1F boundary | removed: the table has it |
| the same | 638 | 0x01, 0x1F, 0x7F of `validateWalkedEntryPath` | returned unchanged; NUL is already refused at 567 |
| `test/unit/application/commands/internal/resolve-pathspec.test.ts` | 213 | `a\\b\u0001` | leaves the refused table; one entry, not a must-match literal |
| `test/unit/application/commands/internal/working-tree.test.ts` | 103, 110 | 0x01, 0x1F | returned unchanged |
| `test/unit/domain/submodule/name.test.ts` | 20, 22, 25 | TAB, 0x1F, 0x7F | accepted; NUL stays refused at 19 |
| `test/unit/application/commands/submodule-update.test.ts` | 383, 398 | the first `update` of a new clone rebases or merges a branch | the module is checked out first, then put on the diverging branch; the new clone detaches (U6) |
| the same | 430 | a new clone at the pin, `merge`: `changed: false` | the same: `mode: 'checkout'`, `changed: true` |
| `test/unit/application/commands/submodule-write.test.ts` | 516 | `sync` of a module without a `.git` in the directory | the fixture gets its `.git`; without one, `syncedRemote: false` (V2) |
| `test/unit/application/commands/submodule-sync-recursive.test.ts` | 63 | the same, two levels | the fixture gets both `.git` files, `objects` and `refs` |

The cases of `gitlink-path.test.ts` (lines 11 to 47) and of its property sibling (16 to 61) for the two functions that go are removed with them; line 84 compares with a literal. `relativePathBetween` keeps its own.

**New unit rows.**

- For the three validators: `Icon\r`, `a\tb`, `a\nb`, `\x1b`, `\x7f`, as a file and as a directory, on both hosts for the two that take one. With `windowsPathSyntax`, `a\\b` stays refused and `a\tb` does not.
- What the loosened guard used to stop, each alone, for each validator: `a\r/../x`, `../\r`, `a\n/./x`, `a\r//b`, `a\r\0`, `/\r`; and for the two stricter ones `a\r/.git/x`, `:\r`, `C:\r`. `..\r`, `.\n` and `.git\r` are accepted.
- `test/unit/application/primitives/walk-working-tree.test.ts`: the memory adapter lists `Icon\r` and `q\r/f`; the walk yields them on both hosts, and skips them when the ignore predicate says so.
- `mv` and `blame`: a source, a destination and a blamed path with a backslash, each alone, on a POSIX context; the same three with `windowsPathSyntax: true` are refused with the path in `data`. `renameInWorkingTree`: each end alone on both hosts.
- `name.test.ts`: every value of table N, each alone. `a\n`, `a\r`, `a\rb` and `a\r/b` are accepted.
- `parse-gitmodules.test.ts`: a row named `t\tb`, `Icon\r` and `q\r/f` is kept; `a\r/../x` is dropped.
- New `internal/submodule-checkout.test.ts`: the reader on a missing `.git`, a pointer that ends in CR, LF and CRLF, one with a LF inside, one that leads nowhere, garbage, an empty directory, a repository directory, one that leads outside (the first write is refused). `recordWorkTree`: key set, set to the right value (no write), unset. `inRecordedWorkTree`: the same three.
- `submodule-add.test.ts`: a final CR refuses with `GITFILE_NOT_A_REPOSITORY`, the clone and `.git` in place, index and config untouched; the same beside its shorter name works there, and restores an edited file; a LF refuses with the gitlink staged and `.gitmodules` untouched; a module inside another.
- `submodule-update.test.ts`: rows U1 to U15, each arm alone. Two rows of `.gitmodules` in the wrong order. For each pass: one refusal that lets the next row run, one that does not (an abort in pass 1, `OBJECT_NOT_FOUND` in pass 2).
- `submodule-absorb.test.ts`: the pointer of a linked worktree; a name that ends in a LF.
- `checkout.test.ts`: a detached `HEAD` that stays logs nothing; the same commit from a branch, or to a branch, still logs.
- `submodule-write.test.ts`: `init`, `sync` and `deinit` of `t\tb` and `Icon\r`; rows V1 to V7. `submodule.test.ts`: V8. `fsck-special-blobs.test.ts`: no `gitmodulesName` for these, still one for `../x\r`.
- `rm.test.ts`: the parent directory of a submodule stays; a file before it, after it, and in a directory above it; an embedded repository under a final CR refuses with `force`.

**Properties.** `working-tree-path.properties.test.ts`: `codeUnit` starts at 0x01 and takes 0x7F; the header and the title lose "control-free". One new property: a safe path with a NUL put
anywhere is refused by the three validators. `resolve-pathspec.properties.test.ts`: `codeUnit` takes the same range. `working-tree.properties.test.ts` needs no change.
New file `test/unit/domain/submodule/name.properties.test.ts`: a safe name with a control character other than NUL put anywhere inside a segment stays safe, and with a NUL it does not; and `parseGitfilePointer` of the pointer to a safe name
gives back that name without its final run of CR and LF, and nothing else is lost. The safe-name generators of `parse-gitmodules.properties.test.ts` and `test/unit/domain/submodule/arbitraries.ts` take control characters, without a LF.

**Interop.** New file `test/integration/control-character-paths-interop.test.ts`, skipped on Windows, where the fixture cannot create the names. Rows R1 to R18 on the eight names, against a twin repository
that git runs in: index, status, disk, trees. Rows H, K, B. From W, the rows that read or write a path as text: the conflict stops of `merge`, `cherry-pick`, `revert` and `rebase`, `stash apply`, the merge driver, and
a `checkout` that writes the file, followed by tsgit's own `status`.

A second new file, `test/integration/submodule-gitfile-interop.test.ts`, on every host that can create the names: rows S, N and A through `http-backend-transport.ts`, on the ten names, then U, V and O with a plain name. Each compares the items listed above row S1 and those listed under table U.
`checkout-interop.test.ts` gets the no-op detached switch.

The red check: with the old loop put back, every R row and H fail, and the W rows stay green. With the old `name.ts`, S1 to S11 and S14 fail. With the old `submodule.ts`, S9 to S11, every A row but A6, U1, U3 to U6, U10 to U16 and V fail. With the old check in `mv.ts` and `blame.ts`, every B row fails.

**Docs.**

- `docs/use/commands/add.md` and `docs/understand/security.md` already say that a control character is accepted. It was untrue for the walk and the pathspec, and becomes true. `security.md`: the paragraph on the walker says what it refuses.
- `docs/use/errors.md`, `PATHSPEC_OUTSIDE_REPO`: also a NUL.
- `docs/understand/security.md`, the submodule names: a NUL, not "other control characters". A module inside another one is refused. The page says such a name surfaces as `UNSUPPORTED_OPERATION`; the code drops the row or gives `INVALID_OPTION`. The sentence goes with the edit.
- `docs/use/commands/submodule.md`, lines 55, 108 and 184: the same. `update`: a submodule whose `.git` is missing is checked out again; the first checkout is always detached; the order of `entries`; `cloned`, `changed`; what stops and what does not. `add`, `update`, `sync`, `deinit`, `list`: the refusal of a `.git` that leads nowhere, or outside. `sync`: `syncedRemote`. `deinit`: a repository in the directory is moved first.
- `docs/use/commands/mv.md` and `blame.md`: a `\` is an ordinary byte on a POSIX host, refused under Windows path syntax. `docs/use/commands/rm.md`: the parent directories of a removed submodule stay.
- `docs/known-divergences.md`: row 32.98 goes (V8). One new row: a `.git` that leads outside is refused, and a repository it links to is not moved (rows O).
- `reports/api.json` is generated again.

**Parts.**

| Part | Content | Files | Needs |
|---|---|---|---|
| 1 | The path guard, its comments, its unit rows and properties | `working-tree-path.ts`, `resolve-pathspec.ts`, `error.ts` | |
| 2 | The backslash in `mv`, `renameInWorkingTree` and `blame`, with unit rows | `mv.ts`, `blame.ts`, `internal/working-tree.ts` | |
| 3 | The submodule guard, with the `.gitmodules` and `fsck` unit rows, properties | `name.ts` | |
| 4 | The reader of `.git`: the new file, `connectWorkTreeAndGitDir`, and S14 | `internal/submodule-checkout.ts`, `internal/submodule-absorb.ts`, `submodule-context.ts` | |
| 5 | The no-op detached switch | `checkout.ts` | |
| 6 | The parent directories after `rm` (S15) | `rm.ts` | |
| 7 | `add` and `update`; `gitlink-path.ts` loses its two functions | `submodule.ts` | 3, 4, 5 |
| 8 | `sync`, `deinit` and `list` | `submodule.ts` | 7 |
| 9 | The interop file of paths: R, H, K, W and B | one new test file | 1, 2 |
| 10 | The interop file of submodules: S, N, A, U, V and O | one new test file | 6, 8 |
| 11 | The docs, the ledger rows and `reports/api.json` | docs | 8 |

```
1, 2 ------------> 9
3, 4, 5 -> 7 -> 8 --> 10, 11      1 to 6 share no source file: they can run together
6 ------------------> 10          9 can run beside 7, 8, 10 and 11
```

Commit: `fix(paths): accept a control character in a file name, as git does`.

## Out of scope

- **The index rules on a Windows host.** `verifyWindowsPath` refuses the backslash only, where git for Windows also refuses 0x01 to 0x1F, `"*:<>?|`, the reserved names and a final space or dot. It needs the whole function and a run on Windows.
- **The rest of the submodule name rule.** git takes a leading `-`, `.`, an empty segment, a backslash and a drive letter in a name. tsgit refuses them on main and here.
- **`mv` of a submodule**, plain name: git moves it and edits `.gitmodules`, tsgit gives `MV_BAD_SOURCE`.
- **`add` of a repository that stands at the path**: git records it, tsgit refuses. `PERMISSION_DENIED` on main and in new. A feature.
- **The reflog of `add` with `branch`**: when the branch is there already, git logs `branch: Reset to origin/<b>`, tsgit logs that it was created. Plain name, main too.
- **`list` with `recursive`** still goes down by name.
- **A row of `.gitmodules` without a gitlink in the index**: `sync` and `deinit` act on it, where git takes its paths from the index (nothing, and exit 1). Plain name, main too. `update` already asks the index.
- **Quoted `.gitattributes` patterns with an octal escape**, such as `"e\033x"`: a ledger row already, met again. `"Icon\r"`, `"t\tb"` and `"n\nl"` match as in git.
- **Names that are not UTF-8**: R-1544.
