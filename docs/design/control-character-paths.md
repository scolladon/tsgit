# Design — control characters in file names

> Brief: one file whose name holds a control character, such as the `Icon\r` that macOS writes, makes `status`, `add` and `stash.push` throw for the whole command (backlog 32.127).
> Status: self-reviewed ×2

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

Rulings that bind: R-1051 (the walk admits `\` on a POSIX host), R-1192 (no refusal for length), R-1196 (that change shipped as a
plain fix), R-1004. Doctrine: D-5, D-6, D-10, D-11, D-14.

## Requirements

1. A name that holds a character of 0x01 to 0x1F, or 0x7F, is listed, staged, ignored, moved, removed, restored, searched and blamed as git does it, as a file and as a directory.
2. NUL, `..`, `.`, an empty component, a leading `/`, a leading `:` or drive letter, and every `.git` alias stay refused with `PATHSPEC_OUTSIDE_REPO`, with or without a control character beside them.
3. On a Windows host only the backslash keeps its refusal.
4. No signature, type or error code changes.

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

- The character loop goes, with the suppression comment above it.
- The comments of `validateWorkingTreePath` and `validateWalkedEntryPath` lose "control characters" and say that every other control character is a legal file-name byte.
- Three more comments state the old rule: two in `src/application/commands/internal/resolve-pathspec.ts` ("a control byte", "control bytes"), and the one above the `mv` factories in
  `src/domain/commands/error.ts` ("no control chars").
- Cost: the walk calls the check once per component. On 100,000 paths of five components the loop takes 22 to 33 ms, `includes` 17 to 24 ms. The check gets cheaper, so it needs no bench pair (D-7, counter-case R-1416).

### Other guards of this kind

| Place | What it does | Verdict |
|---|---|---|
| `verifyPath` and `verifyWindowsPath` (`src/domain/path/verify-path.ts`), index parse, tree writes | no control-character rule | as git |
| `src/domain/ignore`, `src/domain/attributes`, `src/domain/sparse` | none; a cone directory with a LF has its own rule, from git | as git |
| `quoteCStyle`, the patch writer | they quote these characters | as git |
| `rejectUnsafePathChars` (`src/domain/diff/patch-serializer.ts`) | checks a prefix the caller gives, not a path | stays |
| the memory, browser and node file systems | none, except that Node refuses a NUL | unchanged |
| `isUnsafeSubmoduleName` (`src/domain/submodule/name.ts`) | **refuses 0x00-0x1F and 0x7F in a submodule name and path** | a second mechanism, row 3 |

**S, the submodule guard.** `m` is the submodule's path, with a plain name; the last three rows use the path as the name.

| Row | Call | git | main |
|---|---|---|---|
| S1 | `submodule init` on `t\tb`; `update --init` and `sync` on `d\x7fl` | registered; checked out; URL rewritten | row skipped, nothing done |
| S2 | `submodule deinit <m>` | emptied | `PATHSPEC_NO_MATCH` |
| S3 | `submodule add` | added | `INVALID_OPTION`, unsafe path |
| S4 | `fsck --strict`, name `t\tb` | exit 0 | `gitmodulesName`, exit code 1 |
| S5 | `submodule add`, name `Icon\r` | exit 128: git cuts the final CR of the `.git` file, and then finds no repository | `INVALID_OPTION`, unsafe name |
| S6 | `submodule add`, name `n\nl` | exit 128: `invalid key (newline)` | `INVALID_OPTION`, unsafe name |

With that guard cut down to NUL and 0x7F, `init`, `deinit`, `sync`, `rm` and `fsck` equal git on the other characters, but S5 changes sides: tsgit adds the submodule and
writes a `.git` file git cannot follow. The name guard needs its own rules, and it is the guard of a published attack.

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

### Who relied on the refusal

The index and the trees already carry these names on main, through `checkout`, `merge` and `reset`. So each place below met them before; the change makes them more frequent.

| Consumer | What covers it |
|---|---|
| The path joined to the work-tree root | `..`, `.`, empty, NUL and `\` on Windows stay refused, per component. K and H rows. |
| Index and tree objects | Names end at a NUL or carry their length. Rows R4 and R13 compare the ids. |
| `MERGE_MSG`, `# Conflicts:` | `commentedPath` in `src/application/commands/internal/cherry-pick-state.ts` comments each line of a name. The conflict rows of W cover `n\nl` for `merge`, `cherry-pick`, `revert` and `rebase`. |
| The command line of a merge driver | `shellQuote` puts `%P` in single quotes. Row W, all eight names. |
| Clean and smudge commands, hooks | No path is given to them. |
| The pattern files, `.gitmodules`, config | No command of the R rows writes a file name there. The cone writer and the config writer keep their own LF rule. |
| Patch headers, archive | `quoteCStyle` for headers. Their paths come from trees, never through this guard. |
| Error messages and `data` | `PATHSPEC_NO_MATCH` and the `MV_*` errors now carry the name as given; `PATHSPEC_OUTSIDE_REPO` did so on main. `data` must keep the exact name. A caller that prints a message to a terminal escapes it, as for any path. git prints `?` for each control character. |
| `worktree.remove` | The throw kept every work tree with such a file. Now the dirty check decides: R17. |

## Decision candidates

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| 1 | What the guard refuses | a: NUL only · b: NUL, LF and CR | a | git takes all of them, and no line-based file receives a path from these commands. Level: story. Trade-off: control-character-in-path -> as-git. Basis: REFERENCE(R1 to R18, H), R-1051, R-1192. |
| 2 | A Windows host | a: no host rule for control characters · b: keep the refusal of 0x01 to 0x1F there · c: keep the whole refusal there | a | git for Windows checks at the index and at the file system, not at the walk nor the pathspec. The backslash rule guards a separator, and these are none. b stops `status` for one listed name. c also refuses 0x7F, which git for Windows takes. Level: story. Trade-off: control-character-on-windows -> no-host-rule. Basis: REFERENCE(git for Windows v2.56.1 source: `is_valid_win32_path` and its callers), R-1192. |
| 3 | The submodule guard, rows S | a: ledger row with S1 to S6 · b: fold · c: fold the path half only | a | It is a second mechanism: its own function, five commands, `fsck`, a network peer for the pins, and two rules of its own for a final CR and a LF. The first change works without it. c leaves the default case wrong, for the name is the path unless one is given. Level: story. Trade-off: second-name-guard -> stay-in-ledger. Basis: DOCTRINE(D-14), DOCTRINE(D-11, counter-case R-1507), PRECEDENT(R-1544). |
| 4 | The breaking mark | a: `fix(paths): …`, plain · b: with `!` | a | Calls that threw now return. No signature or code changes. Level: contract. Trade-off: verdict-only-fix -> not-breaking. Basis: R-1196, R-1588, DOCTRINE(D-6). |
| 5 | Where the interop rows go | a: one new file, a table of names by commands · b: `pathspec-backslash-interop.test.ts` | a | That file proves the backslash escape. The table reads better alone, and every consumer gets its row. Level: mechanics. Trade-off: interop-rows-home -> one-file-for-the-matrix. Basis: R-1589, DOCTRINE(D-10). |

## Test strategy

**The ten unit cases that flip.** The unit suites of the commands, the walk, the adapters and the repository ran on a patched copy: these fail, and nothing else.

| File | Line | Cases | Becomes |
|---|---|---|---|
| `test/unit/domain/working-tree-path.test.ts` | 286 | 0x01, 0x1F, 0x7F of `validateWorkingTreePath` | returned unchanged; NUL is already refused at 154 |
| the same | 308 | the 0x1F boundary | removed: the table has it |
| the same | 638 | 0x01, 0x1F, 0x7F of `validateWalkedEntryPath` | returned unchanged; NUL is already refused at 567 |
| `test/unit/application/commands/internal/resolve-pathspec.test.ts` | 213 | `a\\b\u0001` | leaves the refused table; one entry, not a must-match literal |
| `test/unit/application/commands/internal/working-tree.test.ts` | 103, 110 | 0x01, 0x1F | returned unchanged |

**New unit rows.**

- For the three validators: `Icon\r`, `a\tb`, `a\nb`, `\x1b`, `\x7f`, as a file and as a directory, on both hosts for the two that take one. With `windowsPathSyntax`, `a\\b` stays refused and `a\tb` does not.
- What the loosened guard used to stop, each alone, for each validator: `a\r/../x`, `../\r`, `a\n/./x`, `a\r//b`, `a\r\0`, `/\r`; and for the two stricter ones `a\r/.git/x`, `:\r`, `C:\r`. `..\r`, `.\n` and `.git\r` are accepted.
- `test/unit/application/primitives/walk-working-tree.test.ts`: the memory adapter lists `Icon\r` and `q\r/f`; the walk yields them on both hosts, and skips them when the ignore predicate says so.

**Properties.** `working-tree-path.properties.test.ts`: `codeUnit` starts at 0x01 and takes 0x7F; the header and the title lose "control-free". One new property: a safe path with a NUL put
anywhere is refused by the three validators. `resolve-pathspec.properties.test.ts`: `codeUnit` takes the same range. `working-tree.properties.test.ts` needs no change.

**Interop.** New file `test/integration/control-character-paths-interop.test.ts`, skipped on Windows, where the fixture cannot create the names. Rows R1 to R18 on the eight names, against a twin repository
that git runs in: index, status, disk, trees. Rows H and K. From W, the rows that read or write a path as text: the conflict stops of `merge`, `cherry-pick`, `revert` and `rebase`, `stash apply`, the merge driver, and
a `checkout` that writes the file, followed by tsgit's own `status`.

The red check: with the old loop put back, every R row and H fail, and the W rows stay green.

**Docs.**

- `docs/use/commands/add.md` and `docs/understand/security.md` already say that a control character is accepted. It was untrue for the walk and the pathspec, and becomes true. `security.md`: the paragraph on the walker says what it refuses.
- `docs/use/errors.md`, `PATHSPEC_OUTSIDE_REPO`: also a NUL.
- `docs/known-divergences.md`: one row for the submodule guard, with S1 to S6.
- `reports/api.json` is generated again.

**Parts.** 1: the guard, its comments, the unit rows and the properties. 2: the interop file. 3: the docs.

Commit: `fix(paths): accept a control character in a file name, as git does`.

## Out of scope

- **The submodule guard** (row 3).
- **The index rules on a Windows host.** `verifyWindowsPath` refuses the backslash only, where git for Windows also refuses 0x01 to 0x1F, `"*:<>?|`, the reserved names and a final space or dot. It needs the whole function and a run on Windows.
- **A backslash in `mv` and in `blame` of the work tree on a POSIX host.** Another character, with a ruling of its own for the walk (R-1051).
- **Quoted `.gitattributes` patterns with an octal escape**, such as `"e\033x"`: a ledger row already, met again. `"Icon\r"`, `"t\tb"` and `"n\nl"` match as in git.
- **Names that are not UTF-8**: R-1544.
