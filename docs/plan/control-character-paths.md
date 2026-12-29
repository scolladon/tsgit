# Plan — control characters in paths, and submodules read as git reads them

> Source: design doc `docs/design/control-character-paths.md` · Rulings R-1590 to R-1599 (R-1593 and R-1597 are superseded by R-1599) and R-1620 to R-1635
> The plan is the implementation script AND the knowledge handoff. A part agent starts
> with zero context: read `Common ground`, then your part. The design holds the full row tables.

## Waves

| Wave | Parts that can run at the same time | Each needs |
|---|---|---|
| 1 | 1 path guard · 2 submodule name guard · 3 reader and connector of `.git` · 4 no-op detached switch | nothing |
| 2 | 5 `mv` · 6 `rm` · 7 checkout reader file | 5: 1 · 6: 1, 2, 3 · 7: 3 |
| 3 | 8 `blame` and the walk · 9 selection and `init` | 8: 1, 5 · 9: 2, 6 |
| 4 | 10 checks of `add` | 3, 9 |
| 5 | 11 `add` works where `.git` leads | 7, 10 |
| 6 | 12 selection of `update` | 11 |
| 7 | 13 two passes of `update` | 4, 7, 12 |
| 8 | 14 `sync` and `list` | 7, 13 |
| 9 | 15 `deinit` | 6, 14 |
| 10 | 16 docs, ledger, API report | 8, 15 |

```
1 --> 5 --> 8 ---------------------------------------------.
1,2,3 --> 6 --> 9 --> 10 --> 11 --> 12 --> 13 --> 14 --> 15 --> 16
3 ------> 7 ----------------^               ^
4 ------------------------------------------'
```

Parts of one wave share no file. Parts 1, 5 and 8 all write the interop file of paths, and 6, 9 to 15 the one of submodules: never run two of those together.

## Common ground

**Reference.** `<prototype>/w/src` holds the whole change, proven against git 2.56.1. It is a reference, not a source to paste: it has no tests, several functions are over 20 lines or nested too deep, imports are unsorted, and some doc comments sit above the wrong function. Each part says what to reshape. Probe scripts that print git's state next to tsgit's are beside it: `x1` (V9 to V15), `x2` (V6, V18, V19, D1 to D7, U18 to U21, U23), `e1` and `e2` (U1 to U9), `e3` (U10 to U15, V1 to V3), `e4` (D), `e6` (U14, U20), `r1` (V4 to V7), `c1` and `c2` (A), `s1` (S1 to S7), `o1` (O). `<prototype>/lib.mjs` is a working seed and compare helper.

**Style.** Functions under 20 lines, early return, nesting of 2 at most, immutable data, no boolean parameter, no `any`, no swallowed error. Comments say why. No suppression directive of any kind may be added. When an edit removes the line a `// Stryker disable` comment stands on, the comment goes too. No plan, ruling or row number in source, test titles or commit messages.

**Exports.** Every new export of this plan is **internal**: no barrel, no facade, no API report entry, no README line. No public signature, type or error code changes.

**Tests.** `describe('Given …')` > `describe('When …')` > `it('Then …')`, AAA comments, the subject named `sut`. An error is asserted on its whole `data` with `toEqual`, never on the class or the code alone. Each arm of a guard has its own case. A refusal case also asserts what did not change (index, `.git/config`, disk, `.git/modules`, and `transport` not called where a clone could have run).

**Interop.** Integration files carry the `@proves` header (surface, bucket, unique, interopSurface): copy the form of test/integration/prior-checkout-interop.test.ts. git runs through test/integration/interop-helpers.ts (`GIT_AVAILABLE`, `git`, `runGit`, `runGitEnv`, `tryRunGitWithExit`, `makePeerPair`, `initBothRepos`), which scrubs `GIT_*` and turns signing off. `POSIX` comes from test/integration/merge-twin-fixtures.ts. Contexts are closed with `trackedContexts` of test/integration/repository-lifecycle.js. The pinned results below were measured on 2.56.1. A test runs git itself and compares; it does not hard-code git's text.

**RED and GUARD.** A RED row fails on the tree as the part finds it. A GUARD row passes already and is added to keep it so. When a row listed as RED passes at once, or a GUARD fails, stop and find out why before writing code. An existing case that must change is a "flip": the part that causes it edits it.

**Gate.** Commit on the part gate alone. The session runs `npm run validate`.

## Part 1 — The path guard accepts control characters

Needs: nothing. Wave 1.

### Context

Edits `src/domain/working-tree-path.ts`, `test/unit/domain/working-tree-path.test.ts`, `test/unit/domain/working-tree-path.properties.test.ts`, `test/unit/application/commands/internal/resolve-pathspec.test.ts`, `test/unit/application/commands/internal/working-tree.test.ts`. Creates `test/integration/control-character-paths-interop.test.ts`.

- Private `rejectTraversalShape(component: string, original: string): void` refuses an empty component, `.`, `..`, then loops over the characters and refuses 0x00 to 0x1F and 0x7F. The loop is the bug. It serves three validators: `validateWorkingTreePath(input)`, `validateWorkingTreePathOn(input, host)`, `validateWalkedEntryPath(input, host)`. `reject(original)` throws `pathspecOutsideRepo`: data `{ code: 'PATHSPEC_OUTSIDE_REPO', path }`.
- Target, the comment `// Stryker disable next-line EqualityOperator …` above the loop goes with it:

```ts
const NUL = '\0';

const rejectTraversalShape = (component: string, original: string): void => {
  if (component === '') reject(original); // empty component → trailing slash or // sequence.
  if (component === '.' || component === '..') reject(original);
  if (component.includes(NUL)) reject(original);
};
```

- Doc comments: in `validateWorkingTreePath` drop the "allowed-char set" bullet and say that every control character other than NUL is a legal file-name byte; in `validateWalkedEntryPath` drop "control characters".
- Unit helpers there: `expectReject`, `expectWalkedEntryReject`, `POSIX_HOST`. Add a Windows host `{ windowsPathSyntax: true }`.
- Properties: `codeUnit` is an integer from 0x20 that excludes `/`, `\` and 0x7F.
- Interop API: `openRepository({ cwd })` of src/index.node.js, then `status`, `add(paths, { all, renormalize })`, `rm(paths, { cached, recursive })`, `stash.push({ includeUntracked })`, `stash.apply`, `checkout({ paths, source })`, `grep({ patterns, paths })`, `worktree.remove`, `merge`, `cherryPick`, `revert`, `rebase`. Check each option name in src/application/commands before use.

### Pinned behaviour

Names: `Icon\r`, `t\tb`, `n\nl`, `s\x01x`, `e\x1bx`, `d\x7fl`, `d\x01r/f`, `q\r/f`. Same result for all. Today every R row and H throws `PATHSPEC_OUTSIDE_REPO`.

| Row | Call | git, and the target |
|---|---|---|
| R1 to R3 | `status`: untracked; tracked clean; tracked modified; ignored by `.gitignore` | listed; clean; modified; clean |
| R4, R5 | `add` all; `.`; a glob; the literal; `.` with `!<name>` | staged; the rest is staged |
| R6, R7 | `add` of an ignored literal; of one that is not there | reported in `ignored`; `PATHSPEC_NO_MATCH` |
| R8, R9 | `add` of an embedded repository in such a directory; with `renormalize` | gitlink staged; staged |
| R10, R11 | `rm`; `cached`; `recursive` on a directory; `rm` of a modified file | removed; refused as for a plain name |
| R13 | `stash push -u`; then `apply`; the file ignored; the file two directories deep | stashed; restored; kept; stashed |
| R14 | `checkout -- <name>`; from `side`; `checkout <name>` | restored |
| R16 | `grep` limited to the name | found |
| R17 | `worktree remove`, the file untracked; tracked and unchanged | `WORKTREE_DIRTY`, kept; removed |
| R18 | `status` with a submodule at such a path | clean |
| H | 24 untracked files, among them `\n`, `\r`, `\x01`, `a\n../x`, `.\x01`, `..\r`, `..\x01/f`, `.\n/f`, `.git\r`, `.git\x01/c`, `git~1\t`, `:\x01`, `-\r`, `#\n#`, `"\t"` | all listed, all staged, the same index |
| K, given to `add`, no file | `a\0b`, `a\r/../../x`, `../\r`, `/\r`, `..\r/../x`, `.git/\r`, `a\r/.git/x`, `:\r`, `C:\r`, `a\x01/..` | `PATHSPEC_OUTSIDE_REPO` |
| K | `a\r/`, `a\r//b`, `./\r`, `.git\r`, `.git \r`, `\r:x` | `PATHSPEC_NO_MATCH` |

W, right on main and unchanged: the conflict stops of `merge`, `cherry-pick`, `revert` and `rebase`; `stash apply`; a merge driver printing `%P`; a `checkout` that writes the file. The one new step is tsgit's own `status` after that `checkout`.

R12 is added by part 5, R15 by part 8.

### TDD steps

1. RED `working-tree-path.test.ts`, table over the three validators, each value as a file and as a directory, on both hosts for the two that take one: `Given a component holding <Icon\r | a\tb | a\nb | \x01 | \x1b | \x1f | \x7f>` > `When validated` > `Then the path is returned unchanged`. Fails: the character loop throws.
2. RED, same file: `Given a component that only looks like a traversal` > `Then the path is returned unchanged` for `..\r`, `.\n`, `.git\r`. Fails: same loop.
3. GUARD, same file, each value alone per validator: `a\r/../x`, `../\r`, `a\n/./x`, `a\r//b`, `a\r\0`, `/\r` are refused, and for the two stricter validators `a\r/.git/x`, `:\r`, `C:\r`. They pass already, for the loop stops them. After GREEN only the shape rules do, so assert the exact `data`. Also GUARD: with `windowsPathSyntax`, `a\b` is refused.
4. RED `resolve-pathspec.test.ts`: `Given a backslash body with a control byte` > `Then it is one entry and not a must-match literal` for `a\\b\u0001`. Fails: refused.
5. RED `working-tree-path.properties.test.ts`: `codeUnit` starts at 0x01 and takes 0x7F, header and title lose "control-free". Fails: refused. GUARD property: `Given a safe path with a NUL put anywhere` > `Then the three validators refuse it`.
6. RED interop: a table of calls over the eight names, one twin pair per row (git in one, tsgit in the other), comparing `ls-files -s -z`, `status --porcelain -z`, the files on disk, `write-tree`, and the three stash trees where a stash is made. Rows R1 to R11, R13, R14, R16 to R18, H, second K line. Fails: throws. GUARD: first K line, and the W rows.
7. GREEN: the guard above. Flips: `working-tree-path.test.ts` 0x01, 0x1f, 0x7f leave the two refused `it.each` tables, the table keeps 0x00, and the 0x1f boundary case goes; `resolve-pathspec.test.ts` row `a control byte` leaves the refused table; `working-tree.test.ts` rows `\x01` and `0x1F` leave the refused table and get an accepted case.
8. REFACTOR: comments.

Traps: NUL needs a case where it is the only fault. `.` and `..` need separate cases. The interop file is skipped when git is missing or on Windows (`describe.skipIf(!GIT_AVAILABLE || !POSIX)`).

### Gate

`npx vitest run test/unit/domain/working-tree-path.test.ts test/unit/domain/working-tree-path.properties.test.ts test/unit/application/commands/internal/resolve-pathspec.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/control-character-paths-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/working-tree-path.ts test/unit/domain/working-tree-path.test.ts test/unit/domain/working-tree-path.properties.test.ts test/unit/application/commands/internal/resolve-pathspec.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/control-character-paths-interop.test.ts && npm run check:spelling`

### Commit

`fix(paths): accept a control character in a file name, as git does`

## Part 2 — The submodule name guard accepts control characters

Needs: nothing. Wave 1.

### Context

Edits `src/domain/submodule/name.ts`, `test/unit/domain/submodule/name.test.ts`, `test/unit/domain/submodule/arbitraries.ts`, `test/unit/application/primitives/parse-gitmodules.test.ts`, `test/unit/application/primitives/parse-gitmodules.properties.test.ts`. Creates `test/unit/domain/submodule/name.properties.test.ts`.

- `isUnsafeSubmoduleName(name: string): boolean` keeps its signature. `hasControlChar`, `CONTROL_CHAR_MAX`, `DEL_CHAR` and the suppression comment go. `const NUL = '\0'` and `if (name.includes(NUL)) return true;` take the place of the `hasControlChar` line. Order, drive-letter rule and segment rules do not change. The doc comment loses "or other control characters".
- Do not add a second predicate for a LF or a final CR: git has none.
- Callers, unchanged: `parseGitmodules`, `isActionableRow` and `assertAddInputs` in src/application/commands/submodule.ts, `validateGitmodulesBlob` of `fsck`.
- `arbitraries.ts`: `arbSegment` also feeds the url generators. Widen `arbSafeSubmoduleName` only, with a segment generator of its own that adds control characters without a LF. The url generators keep `arbSegment`. Its present users are three cases of test/unit/domain/submodule/gitlink-path.properties.test.ts, which must stay green.
- `parse-gitmodules.properties.test.ts`: `arbSafeName` is a `constantFrom` list; add `t\tb`, `Icon\r`, `q\r/f`. `arbUnsafeName`: add `a\r/../x`. No LF: a raw LF in a section name is a parse error, as in git.
- `parseGitfilePointer(content)` of src/domain/worktree/gitfile.ts returns `{ kind: 'ok', path }` and cuts every final CR and LF.

### Pinned behaviour

| Name | Safe |
|---|---|
| `q/f\r`, `a\r`, `a\n`, `a\rb`, `a\r/b`, `..\r/x`, `..\x7f/..\x01`, `\r-u`, `a\x1b]0;t\x07`, TAB, 0x1F, 0x7F inside a name | yes |
| `a\n/../../x`, `../x\r`, `a\r/../x`, `a\r/./x`, `a\r//x`, `/\r`, `C:\r`, `a\r\\x`, `a\r/`, `-\x01`, `..`, `a\0b` | no |

### TDD steps

1. RED `name.test.ts`: `Given a .gitmodules subsection name` > `When the name holds a control character other than NUL` > `Then <label> returns false`, one row per value of the first line. Fails: `hasControlChar` returns true. Flip: the TAB, 0x1f and DEL rows leave the unsafe table.
2. GUARD, same file: every value of the second line, each alone, returns true. They pass today through `hasControlChar`; after GREEN each must be stopped by its own rule.
3. RED `parse-gitmodules.test.ts`: `Given a section named <t\tb | Icon\r | q\r/f>` > `When parsed` > `Then the row is kept with its name`. Fails: dropped. GUARD: `a\r/../x` is dropped.
4. RED properties: `name.properties.test.ts`, `Given a safe name with a control character other than NUL put inside a segment` > `Then it stays safe`; and `parseGitfilePointer` of the pointer to a safe name gives back the name without its final run of CR and LF, and nothing else is lost (GUARD, the parser is right today). `Given a safe name with a NUL put anywhere` > `Then it is unsafe` (GUARD). The widened generators of the two `parse-gitmodules` cases fail first.
5. GREEN, then REFACTOR of the comments.

Traps: insert the character strictly inside or after a segment made of letters, so that the property never builds an empty segment. Budget: `numRuns` 100, as the siblings.

### Gate

`npx vitest run test/unit/domain/submodule test/unit/application/primitives/parse-gitmodules.test.ts test/unit/application/primitives/parse-gitmodules.properties.test.ts test/unit/application/commands/submodule && npm run check:types && ./node_modules/.bin/biome check src/domain/submodule/name.ts test/unit/domain/submodule test/unit/application/primitives/parse-gitmodules.test.ts test/unit/application/primitives/parse-gitmodules.properties.test.ts && npm run check:spelling`

### Commit

`fix(submodule): accept a control character in a submodule name, as git does`

## Part 3 — One reader and one connector of `.git`

Needs: nothing. Wave 1. No interop row here: `rm` reaches this code, and part 6 adds the rows.

### Context

Edits `src/application/commands/internal/submodule-absorb.ts` and `test/unit/application/commands/internal/submodule-absorb.test.ts`.

Now, in the source:

| Symbol | Signature |
|---|---|
| `readableCheckout` | private `(ctx, path): Promise<RepositoryCheckout \| undefined>` |
| `refuseNestedModuleDir` | private `(ctx, name): Promise<void>`, throws `SUBMODULE_GIT_DIR_NESTED` |
| `connectWorkTreeAndGitDir` | private `(ctx, path, moduleDir): Promise<Context>`: writes `<path>/.git`, then `core.worktree` |
| `removeDotGitLink` | private `(ctx, path)`: removes `.git` when it is a link |
| `relocateGitDir`, `absorbGitDir`, `absorbNested` | private `(ctx, path, rows, checkout)`, `(ctx, path, rows)`, `(child)` |
| `absorbGitDirs` | exported `(ctx, scanner, gitlinks, rows)`; its caller is src/application/commands/rm.ts and stays as it is |

After:

- `readableCheckout`, `refuseNestedModuleDir`, `connectWorkTreeAndGitDir` are exported (internal). `badToRemoveSubmodule` stays private, although `<prototype>` exports it: nothing uses it.
- `type PointerWriter = (ctx: Context, path: FilePath, pointer: string) => Promise<void>`; `connectWorkTreeAndGitDir` takes a last `writePointer: PointerWriter = writeInCheckout`.
- Both ends of the pointer are real paths: `const from = (await realPathOf(ctx, checkoutDir)) ?? checkoutDir`, the same for the module directory, and `relativePathBetween` runs on those in both directions. `realPathOf` is in src/application/primitives/internal/real-path.ts.
- The pointer gets a final LF only when it does not end in one.
- `export type DotGitLink = 'replace' | 'write-through'`. `pointerWriter(ctx, path, realGitDir, link)` takes the place of `removeDotGitLink`: no link, write in the checkout; `'replace'`, remove the link and write in the checkout; `'write-through'`, write the pointer at `realGitDir`, the old place of the repository, through `worktreeScopedFs(ctx, realGitDir)`, and leave the link.
- `link` is the last parameter of `relocateGitDir`, `absorbGitDir`, `absorbNested`, required there. In `absorbGitDirs` it is `link: DotGitLink = 'replace'`.
- `absorbGitDir` calls `await readableCheckout(ctx, path)` after the move and before `absorbNested`: git reads the file back.

`<prototype>` is close to final here; format it and keep the doc comment of the removed function's reason on `DotGitLink`.

Test helpers in the file: `linkDotGitTo`, `repositoryLinkedFromBeside`, `dotGitAsEmptyDirectory`, `refusalOf`, `ROWS_SUB`, `isSymbolicLink`, and `withSubmodule`, `embedRepository`, `withNestedSubmodule` of test/unit/application/commands/submodule-fixtures.ts.

### Pinned behaviour

- A repository in `<path>/.git` whose name in `.gitmodules` ends in a CR: git moves it to the module directory of that name, writes the file, reads it back without the CR, and exits 128 (`gitfile does not point to a valid repository`). The move stays. Here: `GITFILE_NOT_A_REPOSITORY`.
- `rm` over a `.git` link replaces the link by the file. `deinit` leaves the link and the file lands at the old place of the repository.
- In a linked worktree opened through a symbolic link, `<path>/.git` names the module by the real path.

### TDD steps

1. RED: `Given an embedded repository whose name ends in a carriage return` > `When it is absorbed` > `Then the repository has moved and the file it left refuses`: `refusalOf(absorbGitDirs(ctx, scanner, ['sub'], [{ name: 'a\r', path: 'sub', url }]))` equals the whole `GITFILE_NOT_A_REPOSITORY` data, and the module directory `a\r` holds `HEAD`. Fails: returns.
2. RED: `Given a module directory whose name ends in a line feed` > `When it is connected` > `Then the pointer ends in one line feed`. Fails: not exported; two line feeds.
3. RED: `Given a checkout reached through a symbolic link` > `When it is connected` > `Then both pointers name the real paths`. Fails: built from the paths as given.
4. RED: `Given a .git link to a repository beside the checkout` > `When it is absorbed with the link written through` > `Then the link stays and the file is at the old place`; the same one level down in a nested submodule. Fails: the parameter does not exist and the link is replaced.
5. GUARD: the same two with the default keep replacing the link. `Given a readable checkout` (repository, missing `.git`) for the exported reader.
6. GREEN per cycle, then REFACTOR.

Traps: assert the text of the pointer and of `core.worktree` exactly. The read-back needs a case where the pointer is good and the nested submodules are still absorbed.

### Gate

`npx vitest run test/unit/application/commands/internal/submodule-absorb.test.ts test/unit/application/commands/rm.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/submodule-absorb.ts test/unit/application/commands/internal/submodule-absorb.test.ts && npm run check:spelling`

### Commit

`fix(rm): read back the .git file of a moved submodule repository, as git does`

## Part 4 — A detached HEAD that stays logs nothing

Needs: nothing. Wave 1.

### Context

Edits `src/application/commands/checkout.ts`, `test/unit/application/commands/checkout-head-stay.test.ts`, `test/integration/prior-checkout-interop.test.ts`.

- `finishSwitch(ctx, finish: SwitchFinish)`: `const { opts, priorHead, oid, oldOid } = finish;` … `if (!stays) await moveHeadForSwitch(ctx, finish, attached);`.
- Target, with a named predicate:

```ts
/** git writes neither HEAD nor its reflog when a detached HEAD already names the commit. */
const isAlreadyThere = ({ priorHead, oid, oldOid }: SwitchFinish, attached: RefName | undefined): boolean =>
  priorHead.kind === 'direct' && attached === undefined && oid === oldOid;
```

- Unit helpers of the test file: `seedMain()` gives `{ ctx, runner, tip }`, `reflogMessages(ctx)`, `readHeadRaw(ctx)`.
- The interop file has `build(dir)`, `pair`, `newestHeadSubject(dir)`.

### Pinned behaviour

`HEAD` detached at a commit, then `checkout --detach`, `checkout <oid>`, `checkout -f <oid>`: exit 0, no new line in the `HEAD` reflog. From a branch to the oid of its tip, and from a detached `HEAD` to a branch at the same commit: one new line each. The post-checkout hook runs in every case.

### TDD steps

1. RED unit: `Given a detached HEAD` > `When checkout names the commit it is on` > `Then no reflog entry is added and HEAD is unchanged`, with `{ rev: tip }`, then `{ rev: tip, detach: true }`, then `force`. Fails: one more entry.
2. GUARD unit, each alone: from a branch to its own tip, one entry (kills `priorHead.kind`); from detached to a branch at the same commit, one entry (kills `attached`); from detached to another commit, one entry (kills the oid compare); the hook ran and the result still has `detached: true` and `id: tip`.
3. RED interop: `Given a detached HEAD, When its own commit is checked out again` > `Then the HEAD reflog has the lines git's has`. Fails: one line more.
4. GREEN, REFACTOR.

### Gate

`npx vitest run test/unit/application/commands/checkout test/integration/prior-checkout-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/checkout.ts test/unit/application/commands/checkout-head-stay.test.ts test/integration/prior-checkout-interop.test.ts && npm run check:spelling`

### Commit

`fix(checkout): log nothing when a detached HEAD stays on its commit, as git does`

## Part 5 — A backslash in `mv` on a POSIX host

Needs: part 1. Wave 2.

### Context

Edits `src/application/commands/mv.ts`, `src/application/commands/internal/working-tree.ts`, `src/domain/commands/error.ts` (one comment), `test/unit/application/commands/mv.test.ts`, `test/unit/application/commands/internal/working-tree.test.ts`, `test/integration/control-character-paths-interop.test.ts`.

- `mv.ts` now: `validatedSource(source: string): FilePath`, `parseRequest([first, ...rest]: NamedSources, destination: string): MvRequest`, one call `parseRequest(named, destination)`. Both ends use `validatePath`, the host-blind `validateWorkingTreePath`.
- After: `const validatedEnd = (ctx: Context, end: string): FilePath => validateWorkingTreePathOn(stripTrailingSlash(wellFormed(end)), ctx)`; `parseRequest(ctx, named, destination)`. `validatePath` leaves the import.
- `renameInWorkingTree(ctx, rawFrom, rawTo)`: `validateWorkingTreePathOn(raw, ctx)` at both ends. The alias `validatePath` stays exported: src/application/commands/internal/resolve-pathspec.ts and `materializeFile` use it.
- `error.ts`: the comment above the `mv` refusal factories says "no control chars, no traversal"; it becomes "no NUL, no traversal".
- `mv.test.ts` has `seedRows`, `indexView`, `captureError`, `exists`. A Windows context is `{ ...ctx, windowsPathSyntax: true }`.

### Pinned behaviour

Today every row throws `PATHSPEC_OUTSIDE_REPO`.

| Row | Call | git, and the target |
|---|---|---|
| B1 | `mv 'a\b' z`; `mv k 'a\b'`; `mv 'a\b' 'c\d'` | moved |
| B2 | `mv k 'd\e'` and `mv k 'd\e/'`, `d\e` a directory | moved into it |
| B3 | `mv 'd\e' z` with an untracked file inside; `mv d 'd\e'` | the directory moves whole |
| B4 | `mv k '..\x'`; `mv k 'd\'`; `mv k` to `a\b\r` | moved, an ordinary name each time |
| B5 | from a missing `a\b`; the same with `-k`; from an untracked one; onto an existing one | `MV_BAD_SOURCE`; nothing moved; `MV_SOURCE_NOT_TRACKED`; `MV_DESTINATION_EXISTS` |
| R12 | the eight names of part 1: from the name; to it; into a directory; a directory from it with an untracked file inside; a directory to it | moved |

With `windowsPathSyntax`, B1 throws `PATHSPEC_OUTSIDE_REPO` naming the path, and `mv k` to `t\tb` moves.

### TDD steps

1. RED `mv.test.ts`: `Given a tracked file whose name holds a backslash` > `When it is the source on a POSIX host` > `Then it moves`; the destination alone; a second source alone. Fails: `PATHSPEC_OUTSIDE_REPO`.
2. GUARD `mv.test.ts`: source, second source and destination, each alone, with `windowsPathSyntax`, refuse with the exact path in `data`, nothing moved. They pass because the check is host-blind.
3. RED `working-tree.test.ts`, `renameInWorkingTree`: each end alone with a backslash on a POSIX host moves. GUARD: each end alone refuses on a Windows host.
4. RED interop B1 to B5. GUARD interop R12: part 1 made it pass.
5. GREEN, REFACTOR (the comment).

Traps: the trailing slash of the destination still decides "into a directory" (B2, second call).

### Gate

`npx vitest run test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/control-character-paths-interop.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/mv.ts src/application/commands/internal/working-tree.ts src/domain/commands/error.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/internal/working-tree.test.ts test/integration/control-character-paths-interop.test.ts && npm run check:spelling`

### Commit

`fix(mv): move a path that holds a backslash on a POSIX host, as git does`

## Part 6 — `rm` of a submodule keeps its parent directories

Needs: parts 1, 2, 3. Wave 2. This part creates the submodule harness that parts 9 to 15 use: make it complete now, so that they only add rows.

### Context

Edits `src/application/commands/rm.ts`, `test/unit/application/commands/rm.test.ts`, `test/unit/application/commands/fsck-special-blobs.test.ts`, `docs/use/commands/rm.md`. Creates `test/integration/submodule-gitfile-fixtures.ts` and `test/integration/submodule-gitfile-interop.test.ts`.

- `removeFromWorkTree` calls `removeWorkingTree(ctx, workDir, entries, gitmodules.refusesEdit)`, then `pruneEmptiedDirectories(ctx, workDir, <every entry path>, new Set<string>())` once, gitlinks included. git prunes after each file, never after a submodule.
- Target: only file paths start a prune. Those met so far are pruned before each submodule goes; the rest at the end. The call leaves `removeFromWorkTree`.
- `<prototype>` does it with a reassigned `let files` and a closure: reshape. Cut the entries into runs first (a pure function, `[files…, gitlink]…`, then the last files), then for each run remove, and prune the files of the run before its gitlink. Keep `GITMODULES_UNMERGED` thrown right after the gitlink's directory goes, before any later prune.
- `guardRemoval` stays private here. Part 15 exports it.
- `rm.test.ts`: `withCommittedSubmodule`, `withStagedGitmodules(text)`, `embedSubmoduleRepository(ctx)`, `expectError`, `work`.
- `fsck-special-blobs.test.ts`: `initCtx`, `EVIL_GITMODULES`, findings with `msgId`.
- The rm page: the bullet "Without `cached`, directories the removal leaves empty are pruned, as git does." gets: the parent directories of a removed submodule stay.

Harness in the fixtures file, built from interop-helpers.ts, rebase-patch-fixtures.ts (`DATED_ENV`, `write`, `commitAll`, `gitlink`) and http-backend-transport.ts (`backendTransport(root)`). raw-submodule-name-fixtures.ts is the model for the peer: `PEER_URL = 'http://peer.example/up/.git'`, git reaches it with `-c url.<up>.insteadOf=<PEER_URL>` and `-c protocol.file.allow=always`, tsgit through the transport, both with `LC_ALL=C`. It exports:

| Export | What |
|---|---|
| `NAMES`, `SAFE_NAMES` | the eight names of part 1 plus `I\rn` and `q/f\r`; those without `Icon\r`, `q/f\r`, `n\nl` |
| `upstream`, `FIRST`, `SECOND` | the peer and the oids of its two commits |
| `row(name, path, extra?)` | one `.gitmodules` section, the name and the path escaped as git writes them |
| `registered(dir, subs)`, `updated(dir, subs)` | a committed superproject with gitlinks and rows; the same after git's `submodule update --init` |
| `moduleState(dir)` | see below |
| `runBoth(seed, gitArgs, call, { times? })` | seeds two directories the same way, runs git in one and `call(ctx)` in the other, gives git's exit code, tsgit's result or error `data`, and both states |
| `outsideState(dir)` | every file of a directory outside the superproject, for the last rows of parts 13 to 15 |

`moduleState` holds: `ls-files -s -z`; `status --porcelain -z`; every file and directory below the work tree with its text; .git/config; the list of module directories; per module `HEAD`, `config`, the subjects and oids of its `HEAD` reflog; every .git file. Leave out the config lines `logallrefupdates`, `ignorecase`, `precomposeunicode`, replace the directory's own path by a label, and never compare a commit made by the call under test by its oid: compare its tree and subject.

### Pinned behaviour

| Row | Call | git | Before this part |
|---|---|---|---|
| S15 | `rm` of a submodule at `q/f`, `x/y/s`, `d\x01r/f`, `q\r/f` | removed, the empty parent directories stay | parents removed |
| S6 | `rm` of the checked-out submodule, name and path the same | removed | right, but for the parents |
| S7 | `fsck --strict` over the committed `.gitmodules`, all names but `n\nl` | exit 0, no message | right since part 2 |
| S8 | `rm`, plain name at the path `Icon\r` or `n\nl` | removed | right |
| S14 | `rm` with the repository in the submodule's own `.git`: `t\tb`, `q\r/f`, `e\x1bx`; then `Icon\r`, `q/f\r`, also with `force` | moved to `.git/modules`, removed; exit 128 after the move, `GITFILE_NOT_A_REPOSITORY` | right since part 3 |
| A6 | `a` at path `a` and `a\r` at path `p`, both git-made, `a` on another commit: `rm p`; `rm -f p`; `rm a` | removed; removed; exit 1, local modifications | right |
| A7 | `a\r` alone, registered, its `.git` leading nowhere: `rm`; `rm -f` | exit 128, `GITFILE_NOT_A_REPOSITORY` | right |
| O7 | `.git` a file naming a repository outside; a link to one | removed, the outside untouched; the repository moves to `.git/modules/<name>` | right. For the link, git leaves a `.git` file at the old place and tsgit does not: settled, so that one file is left out of the compare |

### TDD steps

1. RED unit: `Given a submodule two directories deep` > `When rm names it` > `Then the parent directories stay`. Fails: pruned.
2. RED unit, each alone: a file beside the submodule's parent, before it in index order, `rm` of both: git's result for the directory of the file and for that of the submodule; a file after it; a file in a directory above the submodule. Take the expected tree from git (`<prototype>` agrees). GUARD: `rm` of files only prunes as before.
3. GUARD unit: an embedded repository under a name that ends in a CR refuses with `force`, `data` equal to `GITFILE_NOT_A_REPOSITORY`, the repository moved.
4. GUARD unit, `fsck-special-blobs.test.ts`: a `.gitmodules` blob naming `t\tb` or `Icon\r` has no `gitmodulesName` finding; one naming `../x\r` has one.
5. RED interop S15 and the two deep names of S6. GUARD interop: the rest of S6, S7, S8, S14, A6, A7, O7.
6. GREEN, REFACTOR, then `rm.md`.

Traps: a run with no file must not call the prune with a gitlink path. Order matters: a file removed after the submodule prunes at the end only.

### Gate

`npx vitest run test/unit/application/commands/rm.test.ts test/unit/application/commands/fsck-special-blobs.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rm.ts test/unit/application/commands/rm.test.ts test/unit/application/commands/fsck-special-blobs.test.ts test/integration/submodule-gitfile-fixtures.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(rm): keep the parent directories of a removed submodule, as git does`

## Part 7 — The repository a submodule's `.git` leads to

Needs: part 3. Wave 2. Three functions with no caller yet: parts 11, 13, 14 and 15 call them. Their unit rows are here.

### Context

Creates `src/application/commands/internal/submodule-checkout.ts` and `test/unit/application/commands/internal/submodule-checkout.test.ts`. Edits `src/application/primitives/internal/submodule-context.ts` and `test/unit/application/primitives/internal/submodule-context.test.ts`.

```ts
/** The repository `<path>/.git` leads to, with the file system the reader opened; none when there is none. */
export const checkedOutRepository = async (ctx: Context, path: FilePath): Promise<Context | undefined>;
/** git's `ensure_core_worktree`: a recorded work tree is rewritten to the submodule's path, an unset one stays unset. */
export const recordWorkTree = async (child: Context): Promise<void>;
/** The context at the work tree the repository records. */
export const inRecordedWorkTree = async (child: Context): Promise<Context>;
// submodule-context.ts
export const reachesModule = async (ctx: Context, name: string, treeRelPath: FilePath): Promise<boolean>;
```

- `checkedOutRepository` is `(await readableCheckout(ctx, path))?.context()`.
- `recordWorkTree`: `findLastEntry(child, 'core', 'worktree')` of config-read.ts; undefined, return; the value equal to `relativePathBetween(gitDir, workDir)`, return without a write; else one `set` through `updateConfigOperations`.
- `inRecordedWorkTree`: `assertNoValuelessConfig(child, 'core', undefined, ['worktree'])` first. Then:

| `core.worktree` | Result |
|---|---|
| unset, or the path of the submodule | the context as it is |
| no value | `CONFIG_MISSING_VALUE` |
| empty, or nothing there | `FILE_NOT_FOUND` |
| not a directory | `NOT_A_DIRECTORY` |
| another directory | `layout.workDir` and `cwd` are that one; file system `worktreeScopedFs(child, [gitDir, commonGitDir(child), workDir])`, and nothing wider |

  The path is resolved from the git directory with `realPathOf`, links followed, as `chdir` does. `deriveContext(child, { fs, layout, cwd })` makes the context.
- `reachesModule` takes over the first lines of `deriveSubmoduleContext`: `validateIndexPath` of the path (`INVALID_INDEX_ENTRY` for a hostile one), then false when neither `hasModulePath` nor `isCheckedOut`, then `moduleGitDir(ctx, name)` for its refusal (`UNSUPPORTED_OPERATION`), then true. `deriveSubmoduleContext` calls it and behaves as before.
- `<prototype>` has all four; split `enterWorkTree` (resolve, compare, open) and format.
- For a directory outside the roots, the unit case uses a node context: `createNodeContext({ workDir })` in a mktemp directory, as test/unit/application/primitives/ref-store-symlinked-refs.test.ts does. A memory context is bounded by its root.

### Pinned behaviour

`<path>/.git`: missing, `undefined`; a pointer ending in CR, LF or CRLF, the repository without that end; a LF inside, one path with the LF in it; leading nowhere, `GITFILE_NOT_A_REPOSITORY`; garbage, `NOT_A_REPOSITORY`; an empty directory, `undefined`; a repository directory, that repository; leading outside, reached and written through a node context, `GITFILE_NOT_A_REPOSITORY` through a memory one.

### TDD steps

1. RED `checkedOutRepository`: one case per line above, `Given a .git file that <…>` > `When the checkout is read` > `Then …`, on `layout.gitDir` or the whole `data`. Fails: the module does not exist.
2. RED `recordWorkTree`: unset (the config file is byte for byte the same), already right (no write: compare the text of a config with odd spacing), set to something else (rewritten to the exact relative path).
3. RED `inRecordedWorkTree`: unset; the path of the submodule; another directory of the superproject; a relative and an absolute value; through a link; a directory outside, reached and written with a node context and `PERMISSION_DENIED` with a memory one; a missing directory; a file; an empty value; a key without a value. Each alone.
4. RED: the context of `inRecordedWorkTree` cannot write outside its three roots, and `checkedOutRepository` does not reach the recorded work tree.
5. RED `reachesModule`: hostile path; a name with no path on this host, checked out and not; a plain one. GUARD: the existing cases of `deriveSubmoduleContext`.
6. GREEN per cycle, REFACTOR.

Traps: the empty value and the missing directory give the same code from two arms; assert the path in `data`. `''` must not be read as "unset".

### Gate

`npx vitest run test/unit/application/commands/internal/submodule-checkout.test.ts test/unit/application/primitives/internal/submodule-context.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/submodule-checkout.ts src/application/primitives/internal/submodule-context.ts test/unit/application/commands/internal/submodule-checkout.test.ts test/unit/application/primitives/internal/submodule-context.test.ts && npm run check:spelling`

### Commit

`refactor(submodule): read the repository a submodule's .git leads to`

## Part 8 — A backslash in `blame`, and the walk

Needs: parts 1 and 5 (it writes the same interop file). Wave 3.

### Context

Edits `src/application/commands/blame.ts`, `src/application/commands/internal/resolve-pathspec.ts` (comments), `test/unit/application/commands/blame.test.ts`, `test/unit/application/primitives/walk-working-tree.test.ts`, `test/unit/application/commands/internal/resolve-pathspec.properties.test.ts`, `test/integration/control-character-paths-interop.test.ts`.

- `seedWorkingTree(sb, workDir, path, range)` calls `validateWorkingTreePath(path)`; it becomes `validateWorkingTreePathOn(path, sb.ctx)`. The import follows.
- `resolve-pathspec.ts`: the comment of `BACKSLASH_STAND_IN` says "or a control byte", the one of `validatePathspecBody` lists "control bytes": both become "a NUL" / "NUL".
- `resolve-pathspec.properties.test.ts` has the same `codeUnit` generator part 1 widened (0x20 up, without 0x7F).
- `walk-working-tree.test.ts` runs on the memory adapter.

### Pinned behaviour

| Row | Call | git, and the target | Now |
|---|---|---|---|
| B6 | `blame` of the work tree on `a\b`, unchanged and edited; on `d\e/x` | 2 lines | `PATHSPEC_OUTSIDE_REPO` |
| B7 | a missing `a\b`; an untracked one | exit 128 both; `WORKTREE_FILE_ABSENT`; `PATH_NOT_IN_TREE` | the same throw |
| R15 | the eight names of part 1 | 3 lines | right since part 1 |

With `windowsPathSyntax`, B6 throws `PATHSPEC_OUTSIDE_REPO`.

### TDD steps

1. RED unit `blame.test.ts`: `Given a tracked file whose name holds a backslash` > `When its work tree content is blamed on a POSIX host` > `Then its lines are reported`. Fails: throws. GUARD: with `windowsPathSyntax: true` it refuses, `data` naming the path.
2. GUARD unit `walk-working-tree.test.ts`: the memory adapter lists `Icon\r` and `q\r/f`; the walk yields both on a POSIX and on a Windows host, and skips each when the ignore predicate says so. Green since part 1.
3. GUARD property: `codeUnit` from 0x01, with 0x7F. Green since part 1.
4. RED interop B6, B7. GUARD interop R15.
5. GREEN, REFACTOR (comments).

### Gate

`npx vitest run test/unit/application/commands/blame.test.ts test/unit/application/primitives/walk-working-tree.test.ts test/unit/application/commands/internal/resolve-pathspec.properties.test.ts test/integration/control-character-paths-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/blame.ts src/application/commands/internal/resolve-pathspec.ts test/unit/application/commands/blame.test.ts test/unit/application/primitives/walk-working-tree.test.ts test/unit/application/commands/internal/resolve-pathspec.properties.test.ts test/integration/control-character-paths-interop.test.ts && npm run check:spelling`

### Commit

`fix(blame): blame a path that holds a backslash on a POSIX host, as git does`

## Part 9 — `submodule.init` takes its paths from the index

Needs: parts 2 and 6. Wave 3. First of the seven parts that edit `submodule.ts` one after the other.

### Context

Edits `src/application/commands/submodule.ts`, `src/application/commands/internal/submodule-active.ts`, `test/unit/application/commands/submodule-write.test.ts`, `test/unit/application/commands/submodule-update.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

New private functions, which parts 12, 14 and 15 reuse:

```ts
/** git's `module_list_compute`: the gitlinks of the index in its order, one per path. */
const selectGitlinks = ({ entries }: GitIndex, paths: ReadonlyArray<string> | undefined): ReadonlyArray<IndexEntry>;
/** The last actionable `.gitmodules` row with that path. */
const rowAt = (rows: ReadonlyArray<GitmodulesRow>, path: FilePath): PathedRow | undefined;
```

- `selectGitlinks`: the first of `paths` that no index entry has, of any mode, throws `pathspecNoMatch(path)`; then the entries of mode `GITLINK`, without a second one of the same path (index order puts the stages side by side), kept when `paths` is absent or names them. `paths` is an exact match.
- `hasActivePathspecs(ctx: Context): Promise<boolean>` in `submodule-active.ts` (internal export): the key `submodule.active` has at least one value, a valueless one included. The file has `ACTIVE_PATHSPECS_KEY` and `getAllConfigValues`.
- Rows come from `readGitmodulesRows(ctx, { workDir, entries })` of src/application/commands/internal/submodule-state.ts: work tree file, else staged blob, else `HEAD`; none while unmerged.
- `initSubmodules(ctx, opts, shared?)` keeps its signature. Gone: `registerOps`, `initEntry`, `initSelectedEntries`, `registrationOps`. `selectRows` and `readWorktreeGitmodules` stay, for `sync`, `deinit` and `update`, until parts 12, 14 and 15.
- `submoduleUpdate` still calls `initSubmodules(ctx, { paths: [row.path] }, resolveUrl)` for a row that has a gitlink. Leave it.
- The order for each path, each write before the next path is read:

```
row, and is it active (isSubmoduleActive)?
no `paths` given and submodule.active is set: skip what is not active
no row                         -> submoduleNameNotFound(path)
not active                     -> write active = true
no url in config nor in row    -> invalidOption(`submodule.<name>.url`, 'no url in .gitmodules')
url and update                 -> written each when the config has none (url resolved, update validated)
entry { name, path, url, registered: the url was written, update? }
```

- `<prototype>` has this as one long loop in `initSubmodules`. Split: `initSubmodules` reads and loops, `registerSubmodule(run, path)` does one path, `registrationOps(known, row, update, url)` builds the operations. `run` is one readonly object with `ctx`, `rows`, `updateModes`, `resolveUrl`.
- The doc comments of `submoduleInit`, `SubmoduleInitOptions.paths` and `isActionableRow` ("control chars" becomes "a NUL") follow.

Fixture. `seed(parts)` of `submodule-write.test.ts` writes `HEAD`, `.gitmodules` and config. It now also: takes the safe paths of its `.gitmodules`, writes one gitlink for each with `seedIndex(ctx, rows)` of test/unit/application/commands/add-index-fixtures.ts (`{ path, text, mode: FILE_MODE.GITLINK }`), and commits that index on `main`, before it writes `parts.head` and before the config, because two cases write a malformed `core.maxTreeDepth`. Cases of `sync` and `deinit` in the same file must stay green with it: their code does not read the index yet.

### Pinned behaviour

| Row | State and call | git, and the target | Now |
|---|---|---|---|
| S1 | `init`, name and path the same, every name but `n\nl` | registered | right since part 2; the row `active`, `url` order is compared |
| V9 | a row `b` without a gitlink, no `paths` | left out | registered |
| V10 | the same with `['b']`; `['a', 'b']`; `['a', 'nope']` | exit 1, `PATHSPEC_NO_MATCH`, **nothing done for `a`** | registered for the first two; the third is right, so GUARD |
| V11 | with a tracked file `['k']`; `['a', 'k']`; `['c', 'b', 'a']` | exit 0, nothing; `a` only; index order | `PATHSPEC_NO_MATCH`; order of `.gitmodules` |
| V12, U22 | a gitlink without a row, after a good one | exit 128 once the paths before it are registered: `SUBMODULE_NAME_NOT_FOUND { path }` | not seen |
| V13 | a row without a url | `active` written, then exit 128: `INVALID_OPTION` of `submodule.<name>.url` | skipped |
| V14 | `.gitmodules` missing from the work tree; unmerged; two rows for one path | the staged file is read; no row, so exit 128; the last row counts | no row; the rows of the file; the first |
| V15 | the url set and `update` not; `submodule.active` set | `update` written; only matching paths, and no `active` key | nothing written; every row |
| V15 | `active = false` and a url set | `active` becomes true, the url stays | nothing written |
| N | a `.gitmodules` row, plain path, named `q/f\r`, `a\r`, `..\r/x`, `..\x7f/..\x01`, `\r-u`, `a\x1b]0;t\x07` | registered | right since part 2 |
| N | named `../x\r`, `a\r/../x`, `a\r/./x`, `a\r//x`, `/\r`, `C:\r`, `a\r\x` with a backslash, `a\r/`, `-\x01` | tsgit is stricter than git on part of these, as before: the row is dropped, `SUBMODULE_NAME_NOT_FOUND`. Unit suite only, no compare with git | nothing done |
| N | a name with a raw LF | `CONFIG_PARSE_ERROR` | the same |

### TDD steps

1. RED unit, flips: the fixture first, all present cases green. Then the ones that change: row "an unsafe-named submodule section is dropped" leaves the table and gives `SUBMODULE_NAME_NOT_FOUND`; so does the escaping path only if its gitlink is in the index (an unsafe path gets none: that row stays); "a submodule section without a url is skipped" gives `INVALID_OPTION`; `Given only a url-less submodule row and no config file` now writes `active` and refuses. `submodule-update.test.ts`, `When --init reaches a pinned row whose .gitmodules has no url`: `Then it refuses with INVALID_OPTION naming submodule.lib.url and clones nothing`. Fail: skipped, or `REMOTE_ADVERTISES_NO_REFS`.
2. RED unit, selection: V9, V10, V11, one case per call; for V10 the config text is unchanged. Fail as the "Now" column says.
3. RED unit, rows: V12, V13, V14, one case per state, each with a good path before it that is registered.
4. RED unit, activity: V15, each of the three; `submodule.active` set with `paths` given still writes `active`; a gitlink without a row that no pathspec can match is skipped when `submodule.active` is set. `t\tb` and `Icon\r` are registered (GUARD).
5. RED interop: V9 to V15 for `init`, `U22` with `init`. GUARD interop: S1, N.
6. GREEN per cycle, REFACTOR.

Traps: `rowAt` last against first; one entry per path needs an unmerged gitlink in stages 1, 2, 3 (`unmergeEntry` of submodule-fixtures.ts); `registered` is about the url alone.

### Gate

`npx vitest run test/unit/application/commands/submodule test/unit/application/commands/internal/submodule-active.test.ts test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts src/application/commands/internal/submodule-active.ts test/unit/application/commands/submodule-write.test.ts test/unit/application/commands/submodule-update.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: register the submodules the index records, as git does`

## Part 10 — `submodule.add` checks its target before the clone

Needs: parts 3 and 9. Wave 4.

### Context

Edits `src/application/commands/submodule.ts`, `src/application/commands/internal/submodule-state.ts`, `test/unit/application/commands/submodule-add.test.ts`, `test/unit/application/commands/submodule-update.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

- `submoduleAdd` now: `assertAddInputs`, `validateRefName` of the branch, `assertPathFree(ctx, path)`, url, `cloneSubmoduleInto`, … Target order, after the branch check:

```
assertGitmodulesWritable(ctx, workDir)                              D7  fileNotFound('.gitmodules')
validateSubmodulePath(ctx, createLeadingPathScanner(ctx), path)     D2  SUBMODULE_PATH_IS_SYMLINK
assertPathFree: the path, or an entry below it                      D5  SUBMODULE_PATH_EXISTS
a directory at the path                                             D1, D3, D4  fileExists(path)
the name used by a row with another path                            D6  invalidOption('submodule.add.name', "'<name>' already used for path '<used>'")
cloneSubmoduleInto: refuseNestedModuleDir(ctx, name)                U13 SUBMODULE_GIT_DIR_NESTED
                    something there that is not an empty directory  D2  targetDirectoryNotEmpty(path)
                    clone
```

- `assertGitmodulesWritable(ctx, workDir)` returns when the file is in the work tree; else refuses when a stage-0 `.gitmodules` is in the index, or `headGitmodulesBlob(ctx)` finds one. Export the latter from `submodule-state.ts` (internal; private now).
- `assertPathFree` adds `entry.path.startsWith(`${path}/`)`.
- `cloneSubmoduleInto(ctx, workDir, child, resolvedUrl, name, path)` is shared with `submoduleUpdate`. The two checks go there, so a first clone by `update` starts to refuse too: rows U13 and U18, U19 below. That is wanted.
- `validateSubmodulePath`, `isEmptyDirectory`, `refuseNestedModuleDir` are in src/application/commands/internal/submodule-absorb.ts, `lstatIfReachable(fs, path)` in src/application/primitives/internal/fs-probes.ts, `createLeadingPathScanner` in src/application/primitives/internal/symlinked-leading-path.ts.
- Reshape: put the four checks of `submoduleAdd` in one `assertAddTarget(ctx, workDir, name, path)`, with `assertNameFree` and `assertNoDirectory` as small functions. Read the index once and pass it.
- Tests: `seedSuper()` gives `{ ctx, remote }`; `SUB_URL`; `indexEntry(path, id)`.

### Pinned behaviour

git leaves nothing behind in a refused `add`. "Now" for D1 to D4 is a clone, or a throw after it.

| Row | State | git | Target |
|---|---|---|---|
| D1 | a directory at the path: empty; holding a file; ignored files only | exit 128, already exists | `FILE_EXISTS` |
| D2 | a file; a symbolic link at the path, live or dangling; a link above it | exit 128 | `TARGET_DIRECTORY_NOT_EMPTY`; `SUBMODULE_PATH_IS_SYMLINK` |
| D3 | a repository with a commit at the path | exit 0, recorded | `FILE_EXISTS`, nothing written: a known feature gap, asserted in the unit suite only |
| D4 | a repository without a commit | exit 128 | `FILE_EXISTS` |
| D5 | `p` tracked, there or deleted; `p/x` tracked, `p` there or deleted | exit 128 | `SUBMODULE_PATH_EXISTS`; `p` alone is right today |
| D6 | the name belongs to another path, its module there or not | exit 128 | `INVALID_OPTION` |
| D7 | `.gitmodules` recorded and missing from the work tree | exit 128 | `FILE_NOT_FOUND` of `.gitmodules` |
| U13 | `add` of `a/b` beside the module `a`; `update` of both | exit 128; exit 1 | `SUBMODULE_GIT_DIR_NESTED` |
| U18 | `update` with `init`, never cloned, one submodule: the directory holds a file; a file the submodule also has; an empty directory; ignored files only; is itself ignored | exit 1, nothing left for it | `TARGET_DIRECTORY_NOT_EMPTY` |
| U19 | the same with a file at the path | exit 1 | `TARGET_DIRECTORY_NOT_EMPTY`; the link is part 12 |
| N, `add` | as a name or as a path: `a\n/../../x`, `../x\r`, `a\r/../x`, `a\r/./x`, `a\r//x`, `/\r`, `C:\r`, a backslash, `a\r/`, `-\x01`, `..`, `a\0b` | git refuses, or is less strict: unit suite only, no compare with git | `INVALID_OPTION`, nothing written |

### TDD steps

1. RED unit: D1 (three states), D2 (file, link at it, link above), D3, D4. `Given <state> at the path` > `When add names it` > `Then it refuses with <code> and nothing is requested`. Assert the whole `data`, no transport call, no module directory, `.gitmodules` and config unchanged. Flip: `Then the checkout is forced over an untracked file already in the path` becomes D1 with a branch.
2. RED unit: D5 with only `p/x` tracked; `px` tracked does not refuse (GUARD, kills the missing slash). The N values, each alone, as a name and as a path (GUARD).
3. RED unit: D6; the same name with the same path goes on (GUARD). D7 from the index alone, and from `HEAD` alone; no `.gitmodules` anywhere goes on (GUARD).
4. RED unit: `a/b` beside a repository under the module directory `a`, for `add` and for `update`. U18, U19 in `submodule-update.test.ts`.
5. RED interop: D1, D2, D4, D5 (`p/x`), D6, D7, U13 for `add`, U18, U19 with one submodule. GUARD interop: D5 with `p`; an `update` into a missing or an empty directory (U17).
6. GREEN per cycle, REFACTOR.

Traps: each check has a case that only it can stop. The order shows when two apply: a link at a tracked path gives the link refusal.

### Gate

`npx vitest run test/unit/application/commands/submodule test/unit/application/commands/internal/submodule-state.test.ts test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts src/application/commands/internal/submodule-state.ts test/unit/application/commands/submodule-add.test.ts test/unit/application/commands/submodule-update.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: refuse an occupied or unusable target before the clone, as git does`

## Part 11 — `submodule.add` works in the repository its `.git` leads to

Needs: parts 7 and 10. Wave 5.

### Context

Edits `src/application/commands/submodule.ts`, `src/domain/submodule/gitlink-path.ts`, `test/unit/domain/submodule/gitlink-path.test.ts`, `test/unit/domain/submodule/gitlink-path.properties.test.ts`, `test/unit/application/commands/submodule-add.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

- `cloneSubmoduleInto`: the two writes at its end (`core.worktree` with `submoduleCoreWorktree`, .git with `submoduleGitfile`) become `await connectWorkTreeAndGitDir(ctx, path, child.layout.gitDir)`. `update` uses the function too and gets the same files.
- `submoduleGitfile`, `submoduleCoreWorktree` and `segmentCount` lose their last caller and go. In `gitlink-path.test.ts` lines 11 to 47 go, and the case "the main layout equals submoduleCoreWorktree" compares with the literal `'../../../../x/y'`. In the property file the first three `describe` go. `relativePathBetween` keeps its cases.
- `submoduleAdd` after the clone:

```
reached = inRecordedWorkTree(checkedOutRepository(ctx, path), or notARepository('<path>/.git'))
fresh   = reached.layout.gitDir is the one just cloned
branch given  checkoutTrackingBranch(reached, branch)
else          checkout(reached, { rev: 'HEAD', force: !fresh })       replaces materializeWorktreeFromHead
gitlink = the HEAD commit of reached, staged through ctx               first lock
.gitmodules written, then staged                                       second lock
.git/config url, active
```

- `stageSubmodule(ctx, workDir, path, subHead, gitmodulesBytes)` becomes `stageEntry(ctx: Context, entry: StageZeroEntry): Promise<void>`, called twice, as git runs `add` twice. It keeps `rewriteStageZero` and the `finally` release. The suppression comment inside the old function goes with its line; `release()` in the `finally` must now be covered by a real case (a lock left free after a refusal).
- `materializeWorktreeFromHead` stays imported: `update` uses it until part 13.
- The config writer refuses a LF in a subsection (`INVALID_OPTION`), which is what stops a name with a LF after the gitlink is staged. Do not check it earlier.
- `<prototype>` calls these `stage`, `leadsTo`, `reachedOrRefuse`. Split `submoduleAdd`: `checkOutAdded(reached, opts, fresh)` gives branch and commit; `recordAdded(...)` does the staging and the files.

### Pinned behaviour

| Row | Call | git | Target |
|---|---|---|---|
| S5 | `add`, name and path the same, the safe names | added | the same |
| S8 | `add`, plain name, path `Icon\r` or `n\nl` | added | the same |
| S9 | the name ends in a CR: `Icon\r`, `q/f\r`, `a\r`, path the same or plain | exit 128; a second time exit 128, the path exists | `GITFILE_NOT_A_REPOSITORY`; then `FILE_EXISTS` |
| S9 | what is left | index, `.gitmodules`, `.git/config` unchanged; `<path>/.git` alone, with the name as given; the module cloned, on its branch, `core.worktree` naming the path | the same |
| S10 | `n\nl` | exit 128, `invalid key (newline)`; **the gitlink is staged**, the files checked out, `.gitmodules` and config unchanged | `INVALID_OPTION` of the config writer, the same state |
| S10 | `n\n` | as S9; the `.git` file ends in one LF | `GITFILE_NOT_A_REPOSITORY` |
| A1 | `add` of `a\r` at `p` beside `a` at `a`; with a file of `a` edited; with `a` detached | exit 0; `p` holds only its `.git`; the gitlink of `p` is the commit of `a`; the files of `a` are restored | the same |
| A9 | the repository read back records another work tree: another directory of the superproject, also with `branch` | exit 0, checked out in that directory, `p` holds only its `.git` | the same |
| A9 | it records a missing directory; an empty value; a file; a key without a value | exit 128, after `p/.git` is written, nothing staged | `FILE_NOT_FOUND`; `FILE_NOT_FOUND`; `NOT_A_DIRECTORY`; `CONFIG_MISSING_VALUE` |
| N | as a name: `..\r/x`, `..\x7f/..\x01`, `\r-u`, `a\x1b]0;t\x07`; as a path also `q/f\r`, `a\r` | added | the same |
| N | the path `x\n[core]\n\tfsmonitor=y`, plain name | added; one `path` value read back, no `core` key | the same |

### TDD steps

1. RED unit: S9, one name. `Given a name that ends in a carriage return` > `When add runs` > `Then it refuses and leaves the clone and the .git file`. Whole `data`; index and config untouched. Fails: added. Then the second call gives `FILE_EXISTS`.
2. RED unit: S10, `n\nl`: the gitlink is staged, `.gitmodules` is not written, the config is unchanged, and the index lock is free. Fails: nothing staged.
3. RED unit: A1, with an edited file restored; A9, another directory of the superproject (files there, `p` only its `.git`), and with `branch`; a missing directory refuses with nothing staged.
4. GUARD unit: a plain `add` keeps `result.branch`, the remote's `HEAD` branch, the two index entries, the reflog, `core.worktree` and the text of `.git`; the unmerged cases at the end of the file stay green.
5. RED interop: S9, S10, A1, A9. GUARD interop: S5, S8, N (the name guard of part 2 opened them; check the module config, now written by the connector).
6. GREEN per cycle; the domain functions and their tests go in the last one. REFACTOR.

One known difference stays: when the branch is there already, git logs `branch: Reset to origin/<b>` and tsgit logs a creation. For A1 and A9 with `branch`, leave the reflog of that branch out of the compare.

Traps: `force` true against false needs both sides: A1 with an edit, and a fresh clone. The gitlink is staged through the superproject's context, not through `reached`.

### Gate

`npx vitest run test/unit/domain/submodule test/unit/application/commands/submodule test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts test/integration/raw-submodule-name-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts src/domain/submodule/gitlink-path.ts test/unit/domain/submodule test/unit/application/commands/submodule-add.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule): add works in the repository its .git file leads to, as git does`

## Part 12 — `submodule.update` selects as git does

Needs: part 11. Wave 6. One pass still; part 13 makes it two.

### Context

Edits `src/application/commands/submodule.ts`, `test/unit/application/commands/submodule-update.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

In `submoduleUpdate(ctx, opts)`:

- `selectGitlinks(index, opts.paths)`, `rowAt(rows, path)` and `readGitmodulesRows` take the place of `selectRows`, `gitlinkFromIndex` (removed) and `readWorktreeGitmodules`.
- With `init`, `initSubmodules(ctx, opts, resolveUrl)` runs once, whole, before the loop, then the config is read.
- The order in the loop, per entry:

```
stage not 0, or no row            skipped
valueless update                  assertNoValuelessConfig(ctx, 'submodule', name, ['update'])
valueless url, when none is set   assertNoValuelessConfig(ctx, 'submodule', name, ['url'])
not active                        skipped        isSubmoduleActive(ctx, name, path)
mode none                         an entry, nothing done
url: config, else the row's, resolved, else invalidOption(`submodule.<name>.url`, 'no url in .gitmodules')
validateSubmodulePath             SUBMODULE_PATH_IS_SYMLINK
then as today
```

- `resolveUpdateMode` and `reconcileSubmodule` stay. Split the loop body: `selectedUpdate(run, entry)` decides, `updateUrl(run, row)` resolves.
- The option comment "Default: every registered submodule" becomes "every active submodule of the index".
- Tests: `seedSuper({ register, update, pinnedOverride })`, `seedSuperWithConfigText(text)`, `entry(path, id, mode)`.

### Pinned behaviour

| Row | State | git, and the target | Now |
|---|---|---|---|
| U15 | rows of `.gitmodules` in another order than the index | registered and updated in index order; `entries` too | order of `.gitmodules` |
| U22 | a gitlink without a row; the same with `init`; an unmerged gitlink | skipped; exit 128 after the paths before it are registered, nothing cloned, `SUBMODULE_NAME_NOT_FOUND`; skipped | skipped; skipped; updated |
| U23 | `submodule.<name>.active = false` and a url; `active = true` and no url; `submodule.active` matches and no url | skipped; cloned from the resolved url of `.gitmodules`; the same | updated; skipped; skipped |
| U12, U19 | the path is a symbolic link, live or dangling | exit 1, `SUBMODULE_PATH_IS_SYMLINK` | nothing; cloned through it |
| V9, V10, V11 | as in part 9, for `update` with and without `init` | the same selection | the old one |
| V13, V14 | `update` with `init`: a row without a url after a good one; `.gitmodules` missing from the work tree; two rows for one path | exit 128 before any clone, `INVALID_OPTION`; the staged file is read; the last row counts | the good one is cloned; no row; the first |
| U2, U17 | after `deinit`, without `init`; never cloned, directory empty or missing | nothing; checked out | right |
| S2 | `update --init`, the safe names | checked out | right since part 2 |

### TDD steps

1. RED unit, flip: `Then a subsectionless [submodule] active does NOT refuse…` with `active = maybe`: no entry, for the key is a pathspec that does not match; a second case with `active = .` updates. Fails: updated.
2. RED unit: U23, three cases, the clone url asserted on the transport's request; a relative url is resolved.
3. RED unit: two rows in the wrong order; the unmerged gitlink; the gitlink without a row, with `init` (the first path is registered, nothing is cloned) and without (GUARD).
4. RED unit: a link at the path, a link above it. V9, V10, V11 for `update`.
5. RED interop: U12, U15, U19 for the link, U22, U23, V9 to V14. GUARD interop: U2, U17, S2.
6. GREEN per cycle, REFACTOR.

Traps: valueless `update` is refused before a valueless `url`, and before the activity: the existing cases of co-occurring keys pin it.

### Gate

`npx vitest run test/unit/application/commands/submodule test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts test/unit/application/commands/submodule-update.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: update the active submodules of the index, in its order, as git does`

## Part 13 — `submodule.update` in two passes

Needs: parts 4, 7, 12. Wave 7.

### Context

Edits `src/application/commands/submodule.ts`, `test/unit/application/commands/submodule-update.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

```
pass 1, each row   refusals of part 12, then: is <path>/.git there? (lstatIfReachable)
                     yes  nothing
                     no   module there (HEAD): refuseNestedModuleDir, remove its index, connectWorkTreeAndGitDir
                          not there: cloneSubmoduleInto
pass 2, each row   link refused again, with a new scanner
                   checkedOutRepository, or notARepository('<path>/.git')
                   recordWorkTree(child)
                   readObject(child, pinned)                       OBJECT_NOT_FOUND
                     .git was missing   checkout(child, { rev: pinned, detach: true, force })
                     else               reconcileSubmodule(child, pinned, mode)
```

- `force` is false only over a repository this call has just cloned and that `.git` leads to; true otherwise. The index was removed, so an untracked file stays.
- `entries`: `cloned` when this call cloned; `changed` true when the checkout of a missing `.git` ran; `mode` the mode applied, so `checkout` there whatever was configured; `none` gives `changed: false, cloned: false` in its place in the order.
- Refusals that do not stop the pass, the first one thrown at the end of its pass: in pass 1 every `TsgitError` of the link check, the occupied path, the nested module and the clone, except `OPERATION_ABORTED`; in pass 2 `CHECKOUT_OVERWRITE_DIRTY` only. Everything else stops at once. When pass 1 has a refusal, pass 2 does not run.
- `materializeWorktreeFromHead` leaves this file. It stays a public primitive with its own tests.
- `<prototype>` has both passes inside `submoduleUpdate`, about 60 lines, with one-line `if` bodies. Shape: `prepareUpdates(run, selected)` and `checkOutPrepared(run, prepared)` for the passes, `prepareOne`, `layDown`, `updateOne`, and one helper that runs a list and keeps the first tolerated refusal, `runTolerating(items, tolerated, step)`, used by both passes. `interface Prepared extends Omit<SubmoduleUpdateEntry, 'changed'> { readonly connected: boolean }`.
- The doc comment of `submoduleUpdate` says: `.git` decides, not the module directory; two passes; the first refusal is thrown at the end.

### Pinned behaviour

| Row | State before the call | git, and the target |
|---|---|---|
| U1, U3 | after `deinit` with `init`, also three directories deep; the directory removed; its parent removed; only `.git` removed | checked out, `.git` and `core.worktree` written |
| U4 | after `deinit` or without `.git`, `a` edited and `z` untracked | `a` rewritten, `z` kept |
| U5 | without `.git`, the module on a branch with a commit of its own, `merge` or `rebase` | `HEAD` detached at the pin, the branch kept |
| U6 | never cloned, `merge` or `rebase`, configured or as `mode` | `HEAD` detached at the pin |
| U7 | `.git` in place, on a branch with a commit of its own, `merge`; `rebase` | merged; rebased. Compare trees and subjects, not oids |
| U8 | `update = none`, never cloned, after `deinit`, without `.git`; then `mode: 'checkout'` | nothing; checked out |
| U9 | `.git` in place, `core.worktree` unset, or a file deleted by the user, at the pin | nothing |
| U10 | `.git` leads nowhere; is garbage; is an empty directory | exit 128, nothing moves: `GITFILE_NOT_A_REPOSITORY`; `NOT_A_REPOSITORY`; `NOT_A_REPOSITORY` |
| U11 | `.git` is a repository of its own, or names another module | git works in that one |
| U13, U14, U20 | three submodules: the first dirty; the second with a url that answers nothing; one with an occupied path or a link at it | exit 1, the others updated; exit 1, the others cloned and **none checked out**, for the last two |
| U16 | after `deinit`, in a linked worktree opened by its path or through a link | `.git` names the module of that worktree |
| U21 | never cloned, a repository with a commit at the path; one without | exit 0, git works in it; exit 128, `OBJECT_NOT_FOUND` |
| S8 | `update --init`, plain name, path `Icon\r` or `n\nl` | checked out |
| S11 | `init`, a committed name that ends in a CR: `Icon\r`, `q/f\r`, `a\r` | registered, then exit 128, `GITFILE_NOT_A_REPOSITORY`, on a second run too; left: `<path>/.git` only, the module cloned |
| S12 | the same with `update = none`; without `init` | exit 0, registered; exit 0, nothing |
| A2 | `a` at path `a`, pinned at the first commit, `a\r` at path `p`, pinned at the second; `init`, both orders in `.gitmodules` | exit 0; `p` checked out; the `HEAD` of `a` moves to the commit of `p`; the `core.worktree` of `a` names `p` |
| A3 | the same a second time | exit 1 on `a` (local changes); `p` still gets its turn |
| O1 | `.git` names a repository outside, at the pin: a file with an absolute path, with a relative one, over a repository that sets `core.worktree`, over a linked worktree; a link to it, to such a link, to a `.git` file | exit 0, no commit moves; a `core.worktree` set there is rewritten to the path |
| O2 | the pin moved; with `merge`; an edited file | the outside `HEAD`, index and reflog move and the files change; exit 1 |

Memory adapter: a `.git` file that leads outside gives `GITFILE_NOT_A_REPOSITORY`, a link gives `NOT_A_REPOSITORY`.

Right already, so GUARD: U7, U8 without `mode`, U9, S12, A3. The rest is RED.

### TDD steps

1. RED unit, `.git` decides: U1, U3, U4, U5, U8 with `mode`, on `withSubmodule` of submodule-fixtures.ts or after a first `submoduleUpdate`. Fail: `.git` is not written.
2. RED unit, first clone: U6. Flips: the two cases of `seedDivergent` (`rebase`, `merge`): check the module out first (one `submoduleUpdate` with `mode: 'checkout'`), then put it on the diverging branch, then update; `Given a freshly cloned submodule already sitting at the pinned commit`: `mode: 'checkout'`, `changed: true`, `cloned: true`.
3. RED unit, the reader: U10 (three), U11 (two), U21, S11, and the memory rows above. `recordWorkTree` is seen: a stale `core.worktree` is rewritten, an unset one stays unset.
4. RED unit, the passes: a dirty first row lets the second run and its refusal comes at the end; `OBJECT_NOT_FOUND` in pass 2 stops at once; a failed clone lets the next clone run and nothing is checked out; an abort in pass 1 stops at once; two refusals, the first is thrown.
5. RED interop: every row above but those said to be right. O rows through a context and through `openRepository`, the outside compared file by file with `outsideState`. Then the GUARD rows named above.
6. GREEN per cycle, REFACTOR.

Traps: `connected` needs a row where the module is there and `.git` is not, and one where both are missing. A link placed at the path between the passes needs no test through git, only the unit case that pass 2 asks again. No reflog line for a checkout at the commit `HEAD` is on (part 4).

### Gate

`npx vitest run test/unit/application/commands/submodule test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts test/integration/raw-submodule-name-interop.test.ts test/integration/submodules.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts test/unit/application/commands/submodule-update.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: update checks out where .git is missing and lets the others run, as git does`

## Part 14 — `submodule.sync` and `submodule.list` read `.git`

Needs: parts 7 and 13. Wave 8.

### Context

Edits `src/application/commands/submodule.ts`, `test/unit/application/commands/submodule-write.test.ts`, `test/unit/application/commands/submodule-sync-recursive.test.ts`, `test/unit/application/commands/submodule.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

`syncLevel(ctx, opts, depth, visited)`, per path of `selectGitlinks`, in this order:

```
no row, or not active (isSubmoduleActive)      skipped
url = the row's, resolved, or '' without one
reachesModule(ctx, name, path)                 its two refusals
validateSubmodulePath                          SUBMODULE_PATH_IS_SYMLINK, nothing written
submodule.<name>.url written in .git/config
syncSubmoduleRemote(ctx, path, url): checkedOutRepository, none -> false
```

- The batch of config writes goes: git writes path by path.
- The remote (`syncSubmoduleRemote`): the one of the child whose url already is the new one, else `defaultRemoteName(config, explicit, branch)` of src/application/commands/internal/default-remote.ts with `explicit` undefined and the short name of the child's branch. Written in the `config` of the git directory itself: for a context with a `commonDir`, a context whose layout lacks it.
- The descent of `recursive` uses `checkedOutRepository(ctx, path)` for the child, skips one whose git directory is in `visited`, and goes on with the child's git directory added.
- Suppression comments: the one on the line that built `childGitDir` from a template goes with the line. The one on the recursive call claims the `visited` array is inert; it is not any more, since `.git` can lead to a repository already visited. Drop that claim, keep the depth claim, and cover `visited` with a case.
- `collectCheckingDiffConfig` (`list`): before the diff config, `validateSubmodulePath` and `readableCheckout` on each entry. The paths of `list` still come from the tree of `ref`.
- `<prototype>` keeps the whole of `syncLevel` in one function: split `syncSelected(run, path)`, `descend(...)`, `remoteToSync(child, url)`, `atPrivateConfig(child)`. Its comment "Update a checked-out submodule's own remote" stands above the wrong function.
- Fixtures: `submodule-sync-recursive.test.ts`, `seedNested` gets both indexes with their gitlink (`seedIndex`), both `.git` files, and `objects` and `refs` in both modules, so that the reader takes them as repositories.

### Pinned behaviour

| Row | State | git, and the target | Now |
|---|---|---|---|
| S3 | `sync`, name and path the same, all but `n\nl`; the two that end in a CR registered, not checked out | url rewritten | right since part 2 where the module is there |
| S4, A6 | `list`, all but `n\nl`; `status`; two submodules `a` and `a\r` | listed with `url`; clean; listed, ` M a` | right |
| V1 | `sync`, `.git` leads nowhere; is garbage | `.git/config` written, then exit 128: `GITFILE_NOT_A_REPOSITORY`; `NOT_A_REPOSITORY` | writes the module's url |
| V2 | `.git` missing or an empty directory | exit 0, the module keeps its url, `syncedRemote: false` | writes it, `true` |
| V3 | `.git` a repository of its own, or another module; the path a link | that repository gets the url; exit 128, nothing written | the module of that name |
| V8, A7 | `list`, `.git` leads nowhere or is garbage | exit 128, the codes of V1 | listed |
| V9 to V12 | as in part 9, for `sync`; a gitlink without a row | the same selection; nothing | acted on |
| V13 | a row without a url | an empty url written, in `.git/config` and in the remote | skipped |
| V14 | `.gitmodules` missing, unmerged, two rows | staged file; nothing; the last row | the old reader |
| V16 | `active = false` and a url; `active = true` and no url | skipped; the url is written | the opposite |
| V17 | one remote, `upstream`; the branch follows `other`; `other` already has the new url | that remote gets the url | `origin`, created when missing |
| A4, A7 | `a` and `a\r`; `a\r` alone | both urls in `.git/config`, the remote of `a` only; exit 128 with `.git/config` written | not so |
| O3 | `.git` leads outside, also with `recursive` | the url is written in the outside config; over a linked worktree, in the `config` file of that worktree's own git directory | ignores it |
| O4 | `list` | listed | right |

Memory adapter: a `.git` link that leads outside gives `syncedRemote: false`, a file `GITFILE_NOT_A_REPOSITORY`.

### TDD steps

1. RED unit: V2 (missing, empty directory), V1 (config written, then the whole `data`), V3 (own repository, another module, link). Flip: `Given an initialised, checked-out submodule` gets its `.git` file and stays true; without one, `syncedRemote: false`.
2. RED unit: V16 (two), V9 to V12, V13, V14. For V10 the config text is unchanged.
3. RED unit: V17, three cases, each alone; an attached branch without a remote, and a detached child, fall back as `defaultRemoteName` says (GUARD on its rules). A child in a linked worktree: the private `config` file is written, the common one is not.
4. RED unit, `submodule-sync-recursive.test.ts`: the fixture; the two present cases; `Given a nested submodule whose .git leads to a repository already visited` > `Then it is not entered twice`.
5. RED unit, `submodule.test.ts`: V8, leading nowhere and garbage, and a link at the path; an entry whose path is not there is still listed (GUARD).
6. RED interop: V1 to V3, V8, V9 to V14, V16, V17, A4, A7, O3. GUARD interop: S3, S4, A6, O4.
7. GREEN per cycle, REFACTOR.

Traps: the url of the row is written even when it is the same. `[...remote]` picks the first in config order.

### Gate

`npx vitest run test/unit/application/commands/submodule test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts test/integration/raw-submodule-name-interop.test.ts test/integration/submodules.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts test/unit/application/commands/submodule-write.test.ts test/unit/application/commands/submodule-sync-recursive.test.ts test/unit/application/commands/submodule.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: sync and list follow the .git of each submodule, as git does`

## Part 15 — `submodule.deinit` keeps what git keeps

Needs: parts 6 and 14. Wave 9.

### Context

Edits `src/application/commands/submodule.ts`, `src/application/commands/rm.ts`, `test/unit/application/commands/submodule-write.test.ts`, `test/integration/submodule-gitfile-interop.test.ts`.

`submoduleDeinit(ctx, opts)`, after its option checks, per path of `selectGitlinks(index, opts.all === true ? undefined : opts.paths)`, each one finished before the next:

```
validateSubmodulePath                              also with force
no row                                             nothing
reachesModule(ctx, name, path)
a directory at the path?
  yes  .git is a directory, or a link to one   ->  absorbGitDirs(ctx, scanner, [path], [row], 'write-through')
       without force: git's `rm -n` refuses    ->  submoduleHasModifications(path)
       emptied; core.worktree unset in the module of that name
  no   a file stays; a missing directory is made
section removed from .git/config when it is there
entry { name, path, url: row.url ?? '', cleared }
```

- `guardRemoval(ctx, workDir, index, removed, opts)` of `rm.ts` gets an `export` (internal). Call it with the entry of the path at stage 0, or at stage 2 when unmerged, and `{}` as options. `RM_STAGED_AND_LOCAL_CHANGES`, `RM_STAGED_CHANGES`, `RM_LOCAL_MODIFICATIONS` and `GITMODULES_NOT_STAGED` become `SUBMODULE_HAS_MODIFICATIONS`. Every other error goes through.
- `.git` a directory through links: `statOrUnreachable(ctx, …)` of src/application/primitives/internal/gitlink-head.ts.
- `core.worktree` is unset by name, through `deriveSubmoduleContext(ctx, name, path)` read before the directory is emptied (row A5).
- Gone: `assertSubmoduleClean`, `selectRows`, `readWorktreeGitmodules`, and any import only they used. `forgetWorkTree`, `clearDirectory`, `clearWorktree` stay.
- `<prototype>` has one 45-line function: split `assertDeinitScope(opts)`, `deinitOne(run, entry)`, `clearCheckout(run, entry, row)`, `unregister(run, name)`, and `wouldRefuseRemoval` with its code set. Its comment "Refuse when a checked-out submodule has local modifications" stands above the code set.

### Pinned behaviour

| Row | State | git, and the target | Now |
|---|---|---|---|
| S3 | name and path the same, all but `n\nl`; the two that end in a CR registered, not checked out | emptied and unregistered | right since part 2 |
| V4 | `.git` leads nowhere or is garbage; with `force` | exit 128, `GITFILE_NOT_A_REPOSITORY`, `NOT_A_REPOSITORY`; emptied | emptied |
| V5 | `.git` missing and the files there; the module on another commit | exit 128, local modifications; **the files stay** | **emptied** |
| V6 | the directory emptied by hand; missing | exit 0; exit 0 and the directory comes back | `SUBMODULE_HAS_MODIFICATIONS`; `FILE_NOT_FOUND` |
| V7 | `.git` a repository of its own: no module yet; a module there; `.git` an empty directory | moved to `.git/modules`, emptied; exit 128; exit 128 | emptied, **the repository is lost** |
| V9 to V12, V14 | as in part 9, for `deinit` | the same selection; a gitlink without a row does nothing | acted on |
| V18 | without `force`: the gitlink staged and not committed; the pin staged at another commit; `.gitmodules` edited and not staged; no commit yet | exit 128, **the files stay**, `SUBMODULE_HAS_MODIFICATIONS` | **emptied** |
| V18 | each of them with `force`; `.gitmodules` edited and staged | exit 0, emptied | right |
| V19 | a file at the path; a link, also with `force` | exit 0, unregistered, the file stays; exit 128, `SUBMODULE_PATH_IS_SYMLINK` | `NOT_A_DIRECTORY`; unregistered with `force` |
| A5 | `a` and `a\r` at `p`: `deinit p`; with `force` | exit 0; `p` emptied; `core.worktree` goes from the config of `a\r` and stays in that of `a` | not so |
| A6 | `deinit a` | exit 128, local modifications | the same |
| A7, A8 | `a\r` alone, `.git` leading nowhere: `deinit`; with `force` | exit 128, `GITFILE_NOT_A_REPOSITORY`; exit 0, emptied and unregistered | `SUBMODULE_HAS_MODIFICATIONS`; right |
| O5 | `.git` a file, or a link to a file, naming a repository outside; edited; edited with `force` | emptied, the outside untouched; exit 128; emptied | emptied, also when edited |
| O6 | `.git` a link to a repository outside; edited; edited with `force` | the repository moves to `.git/modules/<name>` and a `.git` file naming it is written at its old place; exit 128 after the move; as the first | emptied |

One difference stays and is not a test against git: over a repository whose `core.worktree` names another directory, git refuses and tsgit goes on. Part 16 records it.

Memory adapter: a `.git` file that leads outside gives `GITFILE_NOT_A_REPOSITORY`, a link `SUBMODULE_HAS_MODIFICATIONS`, and `force` empties the directory for the file.

### TDD steps

1. RED unit, flips: `Given an un-checked-out submodule with a populated worktree`: refuses, the files stay (V5), and with `force` clears; `Given two submodules where the second is dirty`: the first gets its `.git` and is finished before the second refuses. Check that the fixture's `.gitmodules` does not count as "edited and not staged" for the cases that must pass; stage it in `seed` when it does.
2. RED unit, the gate: V18, one case per state, each also with `force` (GUARD); the four codes become one, and another error goes through unchanged (a fault of the file system, the case at `Given a submodule whose config makes the file system itself fail` shows how).
3. RED unit, the directory: V6 (two), V19 (file, link, link with `force`), V4 (two, and `force`).
4. RED unit, the repository in the directory: V7 (three), with the history found again under `.git/modules/<name>`; O6 inside the root of the memory adapter: the link stays and the file is at the old place.
5. RED unit, selection: V9 to V12, V14; for V10 nothing changes. GUARD unit: `deinit` of `t\tb` and `Icon\r`; an unmerged gitlink is judged by our side.
6. RED interop: V4 to V7, V9 to V12, V18, V19, A5 without `force`, A7, O5 edited, O6. GUARD interop: S3, V18 with `force`, A5 with `force`, A6, A8, O5 not edited.
7. GREEN per cycle, REFACTOR.

Traps: `cleared` is false for a directory already empty and for a missing one. The section of the config is removed only when it is there. `force` skips the gate alone, not the link check nor the move.

### Gate

`npx vitest run test/unit/application/commands/submodule test/unit/application/commands/rm.test.ts test/integration/submodule-gitfile-interop.test.ts test/integration/submodule-init-sync-deinit-interop.test.ts test/integration/raw-submodule-name-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/submodule.ts src/application/commands/rm.ts test/unit/application/commands/submodule-write.test.ts test/integration/submodule-gitfile-interop.test.ts && npm run check:spelling`

### Commit

`fix(submodule)!: deinit refuses what git refuses and keeps an embedded repository`

## Part 16 — Docs, ledger rows and the API report

Needs: parts 8 and 15. Wave 10. No `src/` change. `docs/use/commands/rm.md` is done in part 6. The backlog is not touched here.

### Context

Edits `docs/use/commands/submodule.md`, `docs/use/commands/mv.md`, `docs/use/commands/blame.md`, `docs/use/errors.md`, `docs/understand/security.md`, `docs/known-divergences.md`. The generated API report is written by a command, see the steps.

### Content

- `submodule.md`, lines 55, 108 and 184: a name or a path refuses a NUL, not "control characters"; a name that ends in a CR, or holds a LF, is refused by the step that git fails on, and what that leaves. `init`, `sync`, `deinit` and `update` take their paths from the index. Then one table, "Calls that now throw":

  | Call | Returned, now throws | What to do |
  |---|---|---|
  | `add` | an existing directory, even empty; a name another path uses; `.gitmodules` missing from the work tree | remove the directory; give another `name`; restore the file |
  | `update` | a directory that is not empty, never cloned; a `.git` that leads nowhere; a symbolic link on the path; a name git cannot check out | empty the directory; repair or remove the `.git` |
  | `update` with `init`, `init` | a gitlink without a row or without a url | add the row, or give `paths` |
  | `init`, `sync`, `deinit`, `update` | a path in `paths` that is not in the index | stage the gitlink first |
  | `sync`, `list` | a `.git` that leads nowhere | the same as `update` |
  | `deinit` without `force` | a gitlink or `.gitmodules` with changes not committed or not staged; files in the directory without a `.git` | commit or stage them, or pass `force` |

  And what changes without a throw: `update` checks out again when `.git` is missing, always detached the first time; one failed submodule does not stop the others, and the error comes at the end; `entries` follow the index; the meaning of `cloned`, `changed`, `mode`, `syncedRemote`; `sync` and `update` follow `active`; `sync` writes the remote git writes; `init` writes `active`, `url` and `update` each when missing; `deinit` moves a repository in the directory first; a `.git` that leads outside is followed. `add` of a repository that stands at the path is not supported: `FILE_EXISTS`.
- `errors.md`: `PATHSPEC_OUTSIDE_REPO` (line 133), also a NUL. The new places of `FILE_EXISTS` (42; `submodule.add` over a directory), `TARGET_DIRECTORY_NOT_EMPTY` (302; `add` over a file, a first clone by `update`), `SUBMODULE_NAME_NOT_FOUND` (298; `init`, `update` with `init`), `SUBMODULE_PATH_IS_SYMLINK` (297), `SUBMODULE_GIT_DIR_NESTED` (301), `GITFILE_NOT_A_REPOSITORY` (284), `PATHSPEC_NO_MATCH` (132), and `SUBMODULE_HAS_MODIFICATIONS` (`deinit`: the gate of `rm`).
- `security.md`: line 45, what the walker refuses: an empty component, `.`, `..`, a NUL, and a backslash under Windows path syntax. Line 140: a submodule name refuses a NUL, not "NUL or other control characters". The sentence near line 142 that says such a name surfaces as `UNSUPPORTED_OPERATION` goes: the row is dropped, or `INVALID_OPTION`. Add: a module inside another one is refused; a symbolic link on a submodule's path is refused; a submodule's `.git` that names a repository outside is followed, and written, as git does; no checkout, clone or fetch writes a `.git`; `add` checks out in the work tree that the repository records, as git does; an adapter that cannot reach either refuses.
- `mv.md` near line 126 and `blame.md` near lines 117 to 123: a `\` is an ordinary byte on a POSIX host, refused `PATHSPEC_OUTSIDE_REPO` under Windows path syntax.
- `known-divergences.md`: the row 32.98, line 113, goes. One new row in the form of its neighbours: `submodule.deinit` and `rm` go on over a submodule whose repository records another directory in `core.worktree`, where git 2.56.1 refuses with exit 128 and exit 1, because the nested check it runs cannot start there. A link whose repository moved: `rm` replaces it, git writes the file at the old place; the page or the register already has it, so add nothing when it does.
- `docs/use/commands/add.md` already says that a control character is accepted. Read it once: it is now true, no edit.

### TDD steps

1. GUARD: `npm run check:spelling` and `npm run check:doc-coverage` pass before the edits, so a red after them comes from the edits.
2. Edit the six pages. Each statement about a code or a state is checked against the landed tests, not against this plan.
3. Generate `reports/api.json` with `npm run docs:json`. Read its diff: ids and doc comments only, no signature. A changed signature is a defect of an earlier part: stop and report it.
4. Re-read the six pages for "control character" and for `UNSUPPORTED_OPERATION` beside submodule names: none may state the old rule.

### Gate

`npm run check:types && npm run check:doc-coverage && npm run check:spelling` (Biome ignores every file this part writes)

### Commit

`docs(submodule): describe the paths, refusals and state that now follow git`
