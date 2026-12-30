# `blame`

Line-by-line **authorship** for a file at a committed revision, faithful to
`git blame`. The history is walked backwards: for each suspect commit the file is
diffed against every parent; lines unchanged from a parent pass down to that
parent, and lines that differ from **all** parents (or reach a root commit) are
blamed there. The result is **structured data** — the library renders no
`^abc1234 (Author …)` or `--porcelain` text. Assembling that display from the
per-line fields is the caller's job, per the
[structured-output rule (R-249)](../../RULINGS.md).

## Signature

```ts
repo.blame(path: string, opts?: BlameOptions): Promise<BlameResult>;

interface BlameOptions {
  readonly rev?: string;                                  // commit-ish to blame as-of; default 'HEAD'
  readonly worktree?: boolean;                            // blame the working tree (git's bare `git blame`); mutually exclusive with rev
  readonly range?: { readonly start: number; readonly end: number }; // 1-based inclusive line window (git -L)
}

interface BlameResult {
  readonly path: FilePath;                  // the queried path (final name)
  readonly lines: ReadonlyArray<BlameLine>; // every reported line, in final-file order
}

// Fields shared by every line, committed or not.
interface BlameLineBase {
  readonly finalLine: number;               // 1-based line number in the queried file
  readonly sourceLine: number;              // 1-based line number in the originating blob
  readonly sourcePath: FilePath;            // path the file had in the originating version (rename-aware)
  readonly previous?: { readonly commit: ObjectId; readonly path: FilePath }; // where the committed base lives
  readonly content: Uint8Array;             // the line's bytes (newline-terminated except a final no-LF line)
}

interface CommittedBlameLine extends BlameLineBase {
  readonly committed: true;
  readonly commit: ObjectId;                // commit this line is blamed to
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
  readonly summary: string;                 // commit subject (first message line)
  readonly boundary: boolean;               // blamed commit is a root (no parents)
}

// git's zero-oid "Not Committed Yet" pseudo-commit. The library emits none of
// git's fabricated oid / identity / timestamp / summary — `committed: false`
// signals it; the caller reconstructs the display (see below).
interface UncommittedBlameLine extends BlameLineBase {
  readonly committed: false;
}

type BlameLine = CommittedBlameLine | UncommittedBlameLine;
```

## Behaviour

- **Committed content (default):** blames `rev` (default `HEAD`); on a clean tree
  this equals `git blame -- <path>`. Omitting `rev` keeps the committed-rev
  semantics ([R-258](../../RULINGS.md)) — it does
  **not** silently switch to the worktree.
- **Working tree (`worktree: true`):** git's bare `git blame <path>`
  ([R-270](../../RULINGS.md)). Lines matching the
  committed history blame to their real commits; **uncommitted** lines (modified,
  or in a staged-but-never-committed file) blame to git's zero-oid "Not Committed
  Yet" pseudo-commit, reported as `committed: false`
  ([R-271](../../RULINGS.md)). The
  library emits none of git's fabricated `00000000` / `Not Committed Yet` /
  current-time / `Version of <p> from <p>` — reconstruct them from `committed:
  false` (see the example). Mutually exclusive with `rev` (`INVALID_OPTION`).
  **In a bare repository, `worktree: true` blames HEAD instead of refusing** —
  `blame` is keyed on `layout.bare` (git's `is_bare_repository()`), not general
  work-tree presence, matching git's own bare-repo behaviour. A non-bare
  repository with no resolved work tree (e.g. opened at `cd .git`) still refuses
  `WORK_TREE_REQUIRED`, since that shape is not bare.
- **Worktree contents are converted before being blamed.** In `worktree` mode a
  regular file goes through the check-in conversion (`core.autocrlf`,
  `core.eol`, `text`/`eol`/`ident` attributes, clean filter), as git's
  `fake_working_tree_commit` does, so a CRLF file under `core.autocrlf=true`
  blames to its committed LF lines instead of reading wholly modified.
  Symlinks are blamed as their target. The index-CRLF rule (`text=auto` family)
  reads the blamed path's stage 0 entry, else its stage 2 entry. The comparison
  never raises a `core.safecrlf` refusal and yields no notice.
- **Denormalized per line:** each `BlameLine` carries its blamed commit's
  author / committer / summary / boundary / previous inline; the renderer dedups
  per-commit headers (`--porcelain`) from the per-line fields
  ([R-257](../../RULINGS.md)).
- **Commit text:** the author and committer names, emails and `summary` are converted through each commit's `encoding` header, with the same raw byte escape as [`log`](log.md#commit-text).
- **Merges:** a line is blamed to the parent it is unchanged from; only lines
  differing from **every** parent stay on the merge.
- **Unparsable parents:** as git's `pass_blame` does, a parent that cannot be read (`Could not read <id>`) or is not a commit (`Object <id> not a commit`) is skipped with a `ctx.logger` warning carrying `{ id }`, and its lines stay with the child; any other failure refuses. Equally-dated suspects are processed in the order they were scheduled.
- **Renames:** renames are followed by default — when the path is absent in a
  parent, the file is located under its previous name and `sourcePath` reflects it.
  Reuses the diff's content-similarity rename detection (git's default ≥50%), so a
  pure `git mv` **and** a rename-with-edit in one commit are both followed, matching
  `git blame`'s default rename following. The blamed path is the only rename
  destination considered (git's `single_follow`), so every copy of a file made
  alongside its delete follows back to the original, and unrelated adds in the
  commit never compete for the source.
- **`range` (`-L`):** restricts the reported lines to a 1-based inclusive window;
  an inverted range is swapped rather than refused (git's `-L` semantics), and
  `end` past the last line is clamped. A start below 1, a start past the last
  line, or a non-integer bound refuses (`INVALID_OPTION`).
- **Indent heuristic:** `diff.indentHeuristic` (default on) decides where an
  ambiguous block of added lines sits, so which lines are attributed to which
  commit, as in git.
- **Revision resolution:** `rev` is read as git's `get_oid_basic` reads it: the
  first candidate namespace whose ref resolves wins (`refs/tags/<name>` before
  `refs/heads/<name>`, so a tag `x` shadows a branch `x`), whatever object it
  holds, and a later candidate is never tried. A name ambiguous between
  namespaces logs `refname '<name>' is ambiguous.` on `ctx.logger.warn` once,
  before any refusal. A named object that does not read refuses `BAD_OBJECT`
  (`revision`: `rev` as given). One that reads but does not peel to a commit
  refuses `BLAME_NON_COMMIT` (`revision`): a tag of a tree, a tree id, or a tag
  whose chain stops reading past the first hop (its target is missing or does
  not parse).
- **Refusals:** a path absent from `rev` refuses (`PATH_NOT_IN_TREE`). In
  `worktree` mode against a non-bare repository with no work tree, `blame`
  refuses `WORK_TREE_REQUIRED` before any path check. Otherwise: an untracked
  path (in neither HEAD nor the index) refuses `PATH_NOT_IN_TREE`, a tracked
  path missing from disk refuses `WORKTREE_FILE_ABSENT`, an unborn HEAD refuses
  `REF_NOT_FOUND`, and a path escaping the repository (`..`, absolute, `.git`)
  refuses `PATHSPEC_OUTSIDE_REPO`. In `worktree` mode a `\` is an ordinary byte
  on a POSIX host, and refuses `PATHSPEC_OUTSIDE_REPO` under Windows path syntax.

- `CONFIG_MISSING_VALUE` / `CONFIG_BAD_BOOLEAN_VALUE` / `CONFIG_UNKNOWN_VALUE` — a malformed `[diff "<driver>"]` key: a valueless `textconv`, `command`, `funcname`, `xfuncname`, `wordregex` or `algorithm` (`CONFIG_MISSING_VALUE`), or a `cachetextconv`, `trustexitcode` or `binary` value outside git's boolean grammar (`binary` also takes `auto`; `CONFIG_BAD_BOOLEAN_VALUE`), or a `diff.algorithm` that is valueless (`CONFIG_MISSING_VALUE`) or names no algorithm (`CONFIG_UNKNOWN_VALUE`), or a `diff.indentHeuristic` outside git's boolean grammar (`CONFIG_BAD_BOOLEAN_VALUE`). Raced by config line against the eager `core.*` keys, the lower line refused. `diff.renameLimit`, `diff.renames`, `diff.suppressBlankEmpty` and `diff.ignoreSubmodules` are not read.

## Examples

```ts
const { lines } = await repo.blame('src/index.ts');
// caller renders git's default line from the data, narrowing on `committed`:
for (const line of lines) {
  const text = new TextDecoder().decode(line.content).replace(/\n$/, '');
  const sha = line.committed
    ? (line.boundary ? '^' : '') + line.commit.slice(0, 7)
    : '00000000'; // the "Not Committed Yet" pseudo-commit
  const who = line.committed ? line.author.name : 'Not Committed Yet';
  console.log(`${sha} (${who} ${line.finalLine}) ${text}`);
}

await repo.blame('src/index.ts', { rev: 'v2.0' });                   // as of a tag
await repo.blame('src/index.ts', { range: { start: 10, end: 20 } }); // -L 10,20
await repo.blame('src/index.ts', { worktree: true });                // bare `git blame` (uncommitted lines → committed: false)
```

## See also

- Primitives: [`readObject`](../primitives/read-object.md), [`readBlob`](../primitives/read-blob.md), [`diffTrees`](../primitives/diff-trees.md)
- Related commands: [`log`](log.md), [`show`](show.md), [`diff`](diff.md)
- Rulings: [R-257](../../RULINGS.md), [R-258](../../RULINGS.md), [R-950](../../RULINGS.md)
- Roadmap: Phase 23 — Inspection (v3)
