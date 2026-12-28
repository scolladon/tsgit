# Plan — sparse-checkout argument checks

> Source: design doc `docs/design/sparse-checkout-argument-checks.md` · Rulings `R-1553` to `R-1562`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: read "Shared knowledge" first, then your own part.

## Shared knowledge

### Order of the parts

```
1 absent file = no sparse step ─┐
2 written order and coverage ───┼─> 3 git's grammar and escapes ──┐
4 two error codes ──────────────┴─────────────────────────────────┴─> 5 refusals and skipChecks (!) ─> 6 accepted arguments
```

Run them in this order. After part 5 the metacharacter refusal of today's normalization is still there, so `skipChecks` cannot yet select `s*r`;
part 6 lifts it. It must not be lifted before the checks of part 5 exist, or `d*` would narrow the work tree to nothing.

### Conventions every part keeps

- Interop rows are written first, with the unit rows, and seen red before the GREEN. A row marked GUARD passes already.
- Titles are split `Given` / `When` / `Then` over `describe` / `it`; bodies have Arrange / Act / Assert comments.
- `sut` is the function, never the result of a call: `check:test-pyramid` refuses `const sut = await f()`.
- Error assertions check `.data` in full (`toEqual({ code, ... })`), never the class alone.
- No phase, part, ruling or backlog number in `src` or `test`. No suppression comment. American spelling (`cspell` runs in the gate).
- `reports/api.json` is generated. Run `npm run docs:json` in every part that edits `src`, and commit the result with the part: the doc comments are in it.
  It is not in the file lists below, for nobody edits it by hand.
- Size caps are raised by the session, not by a part. Do not run the full `validate`.
- `docs/use/**` is written in the documentation phase. No gate ties an error code to `docs/use/errors.md`: `check:doc-coverage` looks only at the
  pages and index rows of commands and primitives, and no new one appears here.

### The interop file

One new file, `test/integration/sparse-checkout-argument-checks-interop.test.ts`, created by part 1 and extended by parts 2, 3, 5 and 6.
Its header is a doc comment with an `@proves` block, read by the audits:

```
@proves
  surface:        sparseCheckout
  bucket:         cross-tool-interop
  unique:         sparse-checkout refuses, reads and writes what git does, and an absent pattern file removes nothing
  interopSurface: sparseCheckout, sparseCheckoutFile
```

Helpers to import:

- from `test/integration/skip-worktree-uptodate-fixtures.ts`: `diskOf(repo)` (every path with kind and bytes, directories included), `gitIn(repo, args)`,
  `tryGitIn(repo, args)` → `{ exitCode, stdout, stderr }` (both scrub `GIT_*` and pin the dates), `PEER_URL`, `peerRootOf(repo)`, `servePeer(repo)`;
- from `test/integration/interop-helpers.ts`: `GIT_AVAILABLE`, `runGit`, `runGitEnv`; from `test/integration/merge-twin-fixtures.ts`: `POSIX`;
- from `test/integration/http-backend-transport.ts`: `backendTransport(root)`, for `pull` only.

The seed, made by git with `commit.gpgsign=false`, `user.name` and `user.email` set:

```
tracked   .gitignore ("*.log\n")  d/x  d/y  d/deep/k  e/z  top   (body: the path and a newline)
          a/m/f  a/n/f  a/q  b/c/f                               (only for the rows on file shapes)
ignored   e/keep.log   and, for the file shapes, i.log in each of d  a  a/m  b  e  z
```

Rules of the harness:

- Build a seed once, copy it for each twin (`cp` recursive, `preserveTimestamps: true`, `verbatimSymlinks: true`), then settle each copy: age every tracked file
  by ten seconds or more, `git update-index -q --refresh`, and date the index now. Otherwise the entries are racy and the rows flake.
- A row prepares both copies the same way with real git, then git drives one copy and tsgit the other.
- State compared, never narrowed: the text of `.git/config.worktree`; whether `extensions.worktreeConfig` is on; the pattern file read as latin1, or `null` when absent; `diskOf`;
  `git -c sparse.expectFilesOutsideOfPatterns=true ls-files -s -t` (stored bits; empty text when the index cannot be read); whether `.git/index.lock` exists.
  Then git's exit code against "tsgit refused", and the full `.data` of the refusal.
- Run git with `--end-of-options` before the arguments, when there are any.
- Open tsgit with `openRepository({ cwd })` and `dispose()` it in a `finally`. A test that builds its own `createNodeContext` must call `disposePackRegistry(ctx)`.
- Compare twin with twin only. Never derive an expected order from `readdir`: Linux orders it another way.
- Rows whose names hold `*`, `?`, `[`, `"`, or end with `\`, and rows with a symlink, are POSIX only (`it.runIf(POSIX)`).
- Interop needs git: `describe.skipIf(!GIT_AVAILABLE)`.

### The 50 file shapes

`H` is `/*\n!/*/\n`. Each text is written to `.git/info/sparse-checkout` after `git sparse-checkout set --cone d a b e` (cone rows) or
`git sparse-checkout set --no-cone '*'` (non-cone rows); then the `i.log` files are written.

Shapes git reads as a cone (29):

```ts
const CONE_SHAPES = {
  empty: '', 'root line only': '/*\n', header: H, 'no header': '/d/\n', repeated: H + '/d/\n/d/\n',
  comment: H + '# c\n/d/\n', 'blank lines': H + '\n/d/\n\n', CRLF: '/*\r\n!/*/\r\n/d/\r\n',
  'parent line apart': H + '/d/\n/b/\n!/d/*/\n', 'header last': '/d/\n' + H, 'header reversed': '!/*/\n/*\n/d/\n',
  'trailing space': H + '/d/ \n', 'directory and child': H + '/d/\n/d/deep/\n', 'no final newline': H + '/d/',
  'exclamation mark': H + '/!d/\n', 'double slash': H + '/a//m/\n', 'dot segment': H + '/./d/\n',
  'negation line twice': H + '!/*/\n/d/\n', 'root line again': H + '/d/\n/*\n', 'parent only': H + '/a/\n!/a/*/\n',
  'star directory': H + '/*/\n', 'negation line only': '!/*/\n', 'root line twice': '/*\n/*\n',
  'child before parent': H + '/a/m/\n/a/\n!/a/*/\n', 'byte order mark': String.fromCodePoint(0xfeff) + H + '/d/\n',
  'escaped star below': H + '/a/\\*/\n', NUL: H + '/d/\0x\n',
  'child twice': H + '/a/\n!/a/*/\n/a/m/\n/a/m/\n', 'backslash before bracket': H + '/a\\\\[x/\n',
};
```

Shapes git refuses as a cone (21):

```ts
const OTHER_SHAPES = {
  'negation before its directory': H + '!/d/*/\n/d/\n', 'no closing slash': H + '/d\n', 'no opening slash': H + 'd/\n',
  'negated directory': H + '!/d/\n', bracket: H + '/d[/\n', 'lone backslash': H + '/d\\x/\n',
  'lone backslash then escape': H + '/d\\x\\\\/\n', 'two stars': H + '/d/**/\n', 'star, no slash': H + '/d/*\n',
  'parent then directory': H + '/d/\n!/d/*/\n/d/\n', 'slash only': H + '//\n', 'star below, not negated': H + '/a/*/\n',
  'negated root line': H + '!/*\n', 'spaces only': H + '   \n/d/\n', 'escaped space at the end': H + '/d/\\ \n',
  'comment after a space': H + ' # c\n/d/\n', 'escaped comment mark': H + '\\#x\n/d/\n', 'trailing tab': H + '/d/\t\n',
  'CR then space': H + '/d/\r \n', 'negation alone': H + '!/a/*/\n', 'negation twice': H + '/a/\n!/a/*/\n!/a/*/\n',
};
```

Five non-cone rows are out of scope and are not written: `NUL` with `reapply`, `add e` and `add`; `CR then space` with `add e` and `add`.

`git sparse-checkout list` C-quotes a name that holds `\` or a byte above ASCII. Undo that in the test before comparing (`backslash before bracket` prints `"a\\[x"`).
Compare `list` in cone mode only.

### Which part lands which row

| Design table | Rows | Part |
|---|---|---|
| Order of the steps | unreadable index; absent index with `d/x` (GUARD) and `/d`; `index.lock` held with `d/x`, `/d`; `add e/z` and `add /e` with the pattern file absent or not a cone | 5 |
| | `index.lock` held with `..`; `add ..` with the pattern file absent or not a cone | 6 |
| The checks | every row, except the two arguments below | 5 |
| | `./d/x`, `d//x` (from the row of accepted arguments) | 6 |
| Accepted argument | `w\s/f` tracked | 5 |
| | every other row | 6 |
| Pattern file, written | `a`+`b/c`; `d`+`d/deep`; `d`+`D/deep`; names above U+D7FF | 2 |
| | `s*r`, `q?`, `b[1]`, `c]`, `w\s` | 6 |
| Pattern file, read: the grammar | every line (unit) | 3 |
| Pattern file, read: the states | comment, no header, directory before the header, space; empty; `/b\[1]/`; `/!bang/`; absent, then `reapply` in cone mode | 3 |
| | absent, then `reapply` in non-cone mode | 1 |
| | header, `/d/`, `*.c`, then `add e`; absent, then `add e`, both modes | 5 |
| 50 shapes, both modes | `list`, `reapply`, `set b`; `add e` where git accepts it | 3 |
| | `add e` in cone mode on the 21 other shapes | 5 |
| | `add` with no argument, on every shape | 6 |
| Absent file, 51st state | `set b`, both modes (GUARD) | 1 |
| | `add` with no argument, both modes | 6 |
| Consumers, absent file | `checkout`, `reset --hard`, `reset --mixed`, `merge` (fast-forward, three-way, octopus), `cherry-pick`, `revert`, `rebase`, `stash`, `add`, `pull` fast-forward | 1 |
| Consumers, `/b\[1]/` written by git | the same twelve | 3 |
| `skipChecks` | `/d`, `!d`, `d/x`; no effect in non-cone mode | 5 |
| | `d*`, `/`, `..` | 6 |

## Part 1 — An absent pattern file removes nothing

### Context

Edit or create:

- `src/application/primitives/read-sparse-checkout.ts`
- `src/application/commands/sparse-checkout.ts`
- `test/unit/application/primitives/read-sparse-checkout.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/integration/sparse-checkout-argument-checks-interop.test.ts` (new; harness and seed as in "Shared knowledge")

git skips the sparse step when it cannot read the pattern file. tsgit reads an absent file as an empty one, so the next checkout removes every tracked file.

Now, in read-sparse-checkout.ts:

```ts
export const loadSparseMatcher = async (ctx: Context): Promise<SparseMatcher | undefined>
// !enabled -> undefined; text = await readSparsePatternText(ctx) (string | undefined)
// parsed = parseSparseCheckout(text ?? '', coneRequested): { spec, degraded }
// parsed.degraded && text !== undefined -> ctx.logger?.warn?.('.git/info/sparse-checkout is not cone-shaped; falling back to non-cone matching')
// return buildSparseMatcher(parsed.spec, await readSparseMatchOptions(ctx))
```

Its callers all treat "undefined" as "no sparse step", so they need no edit: checkout.ts, reset.ts, pull.ts (fastForwardWorkTree), stash.ts (twice), add.ts,
internal/merge-worktree-write.ts (twice), internal/octopus-worktree.ts, internal/reset-worktree.ts, primitives/apply-merge-to-worktree.ts.
The one exception is sparseCheckoutReapply in sparse-checkout.ts: it calls loadSparseMatcher, throws INVALID_OPTION "action" when it gets undefined, then parses the file a second time.
It must stop using it, or "reapply" on an absent file would claim that sparse checkout is off.

New symbol, **internal**: warnIfDegraded(ctx, parsed) in read-sparse-checkout.ts, one home for the warning text. Import it by its path in sparse-checkout.ts; do not add it to primitives/index.ts.

Target shape of the reapply:

```ts
const sparse = await readSparseConfig(ctx);
if (!sparse.enabled) throw invalidOption('action', 'reapply requires sparse checkout to be enabled');
const text = await readSparsePatternText(ctx);
const parsed = parseSparseCheckout(text ?? '', sparse.cone);
if (text !== undefined) warnIfDegraded(ctx, parsed);
const matchOptions = await readSparseMatchOptions(ctx);
const applied = await applySparseCheckout(ctx, {
  ...applyOpts(buildSparseMatcher(parsed.spec, matchOptions), input?.force),
  ...(text === undefined ? {} : coneOpts(parsed.spec, matchOptions)),
});
return toApplied(sparse.cone, applied);
```

The "Stryker disable" comment above the second parse goes away with that line. The unused import of loadSparseMatcher goes too.

Not in this part: "reapply" in cone mode on an absent file. git keeps the root files, tsgit still removes them, because an empty text is not yet a cone. Part 3 lands that row.

Consumer rows. Seed plus these branches: "ff" one commit ahead of main (top edited); "up" one commit off main that edits d/y, so that merging or rebasing onto "ff" from it is three-way;
"o" at main. main has two commits, so that HEAD can be reverted. The state "absent" is made in both twins by a refused git command, "git sparse-checkout set --cone top"
(exit 128: sparse on, cone on, no pattern file). A second state, "git sparse-checkout set --cone d" then the file deleted, runs with "checkout o" and with reset --hard.

```
start  git                                     tsgit
main   checkout -q ff                          checkout({ rev: 'ff' })
main   reset -q --hard HEAD                    reset({ mode: 'hard', rev: 'HEAD' })
main   reset -q --mixed HEAD                   reset({ mode: 'mixed', rev: 'HEAD' })
main   merge -q ff                             merge.run({ rev: 'ff' })
up     merge -q --no-edit ff                   merge.run({ rev: 'ff' })
main   merge -q --no-edit ff up                merge.run({ rev: ['ff', 'up'] })
main   cherry-pick ff                          cherryPick.run({ commits: ['ff'] })
main   revert --no-edit HEAD                   revert.run({ commits: ['HEAD'] })
up     rebase -q ff                            rebase.run({ upstream: 'ff' })
main   edit top; stash push -q; stash pop -q   stash.push({}); stash.pop({})
main   edit e/z; add e/z                       add(['e/z'])
main   pull -q o ff                            pull({ remote: 'o', ref: 'ff' })
```

For pull, follow runConsumer and contextOf in test/integration/skip-worktree-uptodate-interop.test.ts: a bare clone "peer.git" under peerRootOf(repo), remote "o", pull.rebase=false;
git pulls from the path, then servePeer(tsgitRepo) and a context with backendTransport(peerRootOf(repo)) drive tsgit.
Ids of the commits a row creates depend on the clock: compare the tree of HEAD there, not its id. Config, pattern file, disk, bits and lock are compared for every row.

### TDD steps

1. RED (interop): the twelve consumer rows on the absent file, and the two rows on the deleted file. They fail where the command rewrites the work tree or the bits: tsgit builds a matcher that includes nothing.
   A row that already passes (check each) is a GUARD, and is kept as one.
2. RED (unit, `read-sparse-checkout.test.ts`): flip the two rows with no pattern file. "Given core.sparseCheckout = true with no pattern file" expects `undefined`; "Given cone mode with no pattern file"
   expects `undefined` and no warning. They fail because a function is returned.
3. GREEN: `if (text === undefined) return undefined;` in `loadSparseMatcher`, `warnIfDegraded` extracted, and the doc comment says that an absent file means no sparse step.
4. RED (unit, `sparse-checkout.test.ts`), after step 3: the existing "Given sparse on in cone mode and no pattern file / When reapply runs" fails, because `loadSparseMatcher` now returns `undefined` and the verb throws `INVALID_OPTION`.
5. GREEN: `sparseCheckoutReapply` in the target shape.
6. GUARD (unit, `sparse-checkout.test.ts`): `reapply` on a file that is not a cone logs the warning once, with its exact text; on an absent file it logs nothing; on an absent file in cone mode, an ignored `docs/x.log` stays.
   They pass after step 5, and pin what the new body must keep.
7. GUARD (interop): absent file, then `reapply` in non-cone mode (no file left, as git), and `set b` in both modes.
8. REFACTOR: none expected beyond the imports. `npm run docs:json`.

Tests that flip: the two rows of step 2. Nothing else.

### Gate

```bash
npx vitest run test/unit/application/primitives/read-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/read-sparse-checkout.ts src/application/commands/sparse-checkout.ts test/unit/application/primitives/read-sparse-checkout.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:spelling
```

### Commit

`fix(sparse-checkout): apply no pattern when the pattern file is absent, as git does`

## Part 2 — The cone file is written in git's order

### Context

Edit:

- `src/domain/sparse/cone.ts`
- `src/application/commands/sparse-checkout.ts`
- `test/unit/domain/sparse/cone.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/integration/sparse-checkout-argument-checks-interop.test.ts`

Now, in cone.ts:

```ts
const normalizeConeDir = (raw: string): string                              // private, with rejectBadSegment
export const buildConeSpec = (dirs: ReadonlyArray<string>): ConeSpec        // normalizes, keeps covered directories
export const serializeCone = (spec: ConeSpec): string                       // one list, sorted by string order
```

After:

```ts
export const normalizeConeDirs = (dirs: ReadonlyArray<string>): ReadonlyArray<string>    // today's rules, moved out
export const buildConeSpec = (dirs: ReadonlyArray<string>, options: SparseMatchOptions = {}): ConeSpec
export const serializeCone = (spec: ConeSpec): string    // header, parents, then directories
```

- normalizeConeDirs is new and **internal**: exported from cone.ts for the command, not from sparse/index.ts (as coneDirectoryMatcher is today). It keeps today's refusals (INVALID_OPTION "patterns") until part 6.
- buildConeSpec takes directories that are already normalized. This matters for "add": a directory read back from the file must not go through the argument rules again.
- buildConeSpec drops a directory when a proper ancestor is in the list. With ignoreCase the comparison folds with asciiLower (src/domain/pretty/ascii.ts, already imported). It does not merge "d" and "D":
  git writes both. The parents are the proper ancestors of what is left; with ignoreCase the first spelling of a parent wins.
- compareRefNames(a, b) in src/domain/refs/ref-name-order.ts is git's byte order. Import it in cone.ts and in the command.
- The "Stryker disable next-line ArithmeticOperator" comment in properAncestors rests on a filter that this part removes ("recursive.has"). A loop that also yields the directory itself would now drop every directory,
  so the mutant is no longer equivalent. Remove the comment.

In sparse-checkout.ts: specToList ("list" sorts by string order), buildSpecAndText(useCone, patterns), combineSpecAndText(useCone, existing, added). Both builders get the match options, read with
readSparseMatchOptions(ctx) before the call. The cone branch of "add" becomes

```ts
buildConeSpec([...current.recursive, ...normalizeConeDirs(added)], matchOptions)
```

Other callers of buildConeSpec: test/unit/application/commands/internal/apply-sparse-checkout.test.ts and test/unit/domain/sparse/parse-sparse-checkout.test.ts. They pass clean names and need no edit.

Bytes git writes after the header:

```
set a b/c              /b/  !/b/*/  /a/  /b/c/
set d/deep a/m b       /a/  !/a/*/  /d/  !/d/*/  /a/m/  /b/  /d/deep/
set b b/c a/m          /a/  !/a/*/  /a/m/  /b/
set d d/deep           /d/                         (either order)
set d D/deep           ignorecase on:  /d/         off:  /D/  !/D/*/  /D/deep/  /d/
set d/deep D/x         ignorecase on:  /d/  !/d/*/  /D/x/  /d/deep/
set d D                /D/  /d/                    (both values)
two directories named U+1F600 and U+FF5E:  U+FF5E first
```

### TDD steps

1. RED (interop, through `set --cone`, and through `add` after `set --cone nope`): `a`+`b/c`; `d`+`d/deep`; `d`+`D/deep` with `core.ignorecase` true and false; the two names above U+D7FF, with `list` compared as well.
   They fail on the pattern file: one sorted list, covered directories kept, string order.
2. RED (unit, `cone.test.ts`): `serializeCone` puts parents first (flips the case for `src/app` and `docs`: now `/src/`, `!/src/*/`, `/docs/`, `/src/app/`); parents and directories in byte order, one test for each list.
   Fails: one interleaved list.
3. GREEN: `serializeCone` with the two lists.
4. RED (unit, `cone.test.ts`): coverage. `['src', 'src/app']` gives only `src` (flips "a directory that is also an ancestor of another: it stays recursive"); the other order; a covering directory two levels up;
   `['d', 'D/deep']` with `ignoreCase`; `['d/deep', 'D/x']` with `ignoreCase` keeps the parent `d` only. Fails: everything stays.
   GUARD beside them: `['d', 'D/deep']` without `ignoreCase`, and `['a-b', 'a']`, keep both.
5. GREEN: `buildConeSpec(dirs, options)` and `normalizeConeDirs`. Move the existing tests on separators and refused segments to `normalizeConeDirs`, with the same expectations.
6. RED (unit, `sparse-checkout.test.ts`): "Given a cone repo / When add" expects `/*\n!/*/\n/src/\n!/src/*/\n/docs/\n/src/app/\n` (flips the interleaved order; it goes red at step 3); `list` returns a U+FF5E name before a U+1F600 one; `set` with `core.ignorecase = true` drops
   `SRC/app` beside `src`. The last two fail: string order, options not passed.
7. GREEN: `specToList` with `compareRefNames`, the match options passed to both builders.
8. REFACTOR: keep functions under 20 lines. `npm run docs:json`.

Tests that flip: in `cone.test.ts`, the ancestor in the list and the interleaved order; in `sparse-checkout.test.ts`, the interleaved order.

### Gate

```bash
npx vitest run test/unit/domain/sparse test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/internal/apply-sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/sparse/cone.ts src/application/commands/sparse-checkout.ts test/unit/domain/sparse/cone.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:spelling
```

### Commit

`fix(sparse-checkout): write the cone file in git's order, without covered directories`

## Part 3 — The cone file is read with git's grammar and escapes

### Context

Edit:

- `src/domain/sparse/cone.ts`
- `src/domain/sparse/sparse-pattern.ts`
- `test/unit/domain/sparse/cone.test.ts`
- `test/unit/domain/sparse/cone.properties.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/integration/sparse-checkout-argument-checks-interop.test.ts`

Reading and writing the escapes land together: writing alone would make tsgit remove the directory it has just written.

Now: parseCone(text: string): ConeSpec | undefined asks for the header in the first two lines, then pairs. parseConeDirLine is its helper. serializeCone writes names as they are.
Callers of parseCone: only parseSparseCheckout in parse-sparse-checkout.ts, which falls back to non-cone patterns on undefined. Everything goes through it: loadSparseMatcher, list, add, reapply. No caller changes.

SparseSpec, cone member, gets one optional member. It is **public** (the type is in the domain barrel) and additive; its only surface gate is the generated API report:

```ts
/** The file's last root line is the one that includes everything: no directory limits the cone. */
readonly full?: true;
```

coneMatcher and coneDirectoryMatcher return a constant "true" function when spec.full is true, tested once when the matcher is built.
buildConeSpec never sets it, so "add" on such a file writes a normal cone, as git does.

Lines first: split at "\n"; skip the empty ones and those that start with "#"; then cut one trailing "\r", then everything from a NUL, then unescaped trailing spaces with
stripTrailingSpaces from src/domain/ignore/parse-gitignore.ts. A line of spaces only becomes empty after the skip, and is not a cone. The byte order mark is already cut by readSparsePatternText.

The grammar, checked against git on the 50 shapes. State is local to one parse. Keep each function under 20 lines:

```ts
// a '*', '?' or '[' without a backslash right before it, or a backslash before any other character
const NOT_A_DIRECTORY = /\*\*|(?<!\\)(?:[*?[]|\\(?![*?[\\]))/;
const CHILDREN = '/*';

const unescapeConePath = (pattern: string): string => {
  const plain = pattern.replace(/\\(.)/g, '$1');                 // once, left to right
  return plain.length > 2 && plain.endsWith(CHILDREN) ? plain.slice(1, -2) : plain.slice(1);
};

// per line; returns false when the file is not a cone
if (line === '/*' || line === '!/*/') { full = line === '/*'; return true; }   // the last one wins
const negative = line.startsWith('!');
const pattern = line.slice(negative ? 1 : 0, -1);
if (!line.endsWith('/') || pattern.length < 2 || !pattern.startsWith('/')) return false;
const children = pattern.endsWith(CHILDREN);
if (pattern.includes('**') || NOT_A_DIRECTORY.test(children ? pattern.slice(0, -1) : pattern)) return false;
const dir = unescapeConePath(pattern);
if (children && pattern.length > 2) {                            // the line of a parent, negated
  if (!negative || !recursive.delete(dir)) return false;
  parents.add(dir);
  return true;
}
if (negative || parents.has(dir)) return false;
recursive.add(dir);
return true;
```

Three quirks of git to copy, not to repair: only the character right before a glob character counts, so the shape "backslash before bracket" is a cone; the final "/*" is cut after the unescape, so an escaped star below "a" reads as "a";
a line with only a star between its slashes is the directory "*".

Written: a backslash goes before "*", "?", "[" and the backslash itself, never before "]": dir.replace(/[*?[\\]/g, '\\$&'). Sort first, escape after.

The doc comments of parseCone, serializeCone and the two matchers change with this. In parse-sparse-checkout.ts a comment says that parseNonCone mirrors the CRLF handling of parseCone: still true, leave it.

### TDD steps

1. RED (interop): on the 50 shapes, `list` (cone mode), `reapply` and `set b` (both modes), and `add e` in cone mode on the 29 cone shapes and in non-cone mode on the 50, without the five rows out of scope.
   One `it` per shape and mode, a fresh pair of copies for each verb, all outcomes in one compared object. Red in cone mode on the shapes today's parser rejects: `reapply` falls back to patterns and `add e` drops `d`.
   The design's states are among them: the empty file, the comment, no header, the directory before the header, the space. `/!bang/` gets a row of its own, with `!bang/f` tracked. `set b` and the non-cone rows are GUARDs.
2. RED (interop, POSIX): a file git wrote for `b[1]` (`git sparse-checkout set --cone --skip-checks 'b[1]'`, with `b[1]/f` tracked and edited on `ff`): `reapply`, then the twelve consumers of part 1. Red: `b[1]/` is removed.
   Empty file: `checkout o` and `reset --hard`. Red: every file is removed.
3. RED (interop and unit): the absent file, then `reapply` in cone mode, keeps the root files and cleans nothing. Unit row in `sparse-checkout.test.ts`: seed a root file `top.md` beside the usual tree; it stays, and an ignored `docs/x.log` stays.
   Red: the root file is removed, for an empty text falls back to non-cone.
4. RED (unit, `cone.test.ts`): the grammar as two `it.each` tables, one per verdict: each line of the design's table, plus each trim on its own (CR, NUL, spaces, an escaped space kept), a repeated directory, a directory already a parent, a parent line far from its directory,
   `/a/m/` before `/a/`. Assert `recursive`, `parents` and `full` in full. Flip the row `/!weird/`: it gives the directory `!weird`. The other malformed rows stay as they are, and so do CRLF and the CR in the middle.
   The lines today's parser already judges as git does are GUARDs.
5. GREEN: the new `parseCone`, with `full` in the type.
6. RED (unit): `full` in `coneMatcher` and in `coneDirectoryMatcher`, each with and without `ignoreCase`: a deep path outside every directory is in. Red: false.
7. GREEN: the early return in both.
8. RED (unit): `serializeCone` for `s*r`, `q?`, `b[1]`, `w\s`, and a parent that needs an escape on both of its lines. Red: written as they are. GUARD: `c]` is written as it is.
9. GREEN: the escape.
10. GUARD (properties, `cone.properties.test.ts`; the file exists, add a `describe`). They pass, for steps 5 to 9 are in.
    - `parseCone(serializeCone(spec))` equals `spec` (`numRuns` 200). Segments `fc.stringMatching(/^[ab*?[\]\\!#]{1,3}$/)`, one to three per directory, the segment `*` left out below another one: git reads it back as its parent. Build the spec with `buildConeSpec`.
    - `serializeCone(buildConeSpec(dirs))` is the same for a shuffled list (`numRuns` 100, `ignoreCase` off).
    - Normalizing twice gives what normalizing once gives (`numRuns` 100), over texts joined from `a`, `.`, `..`, the empty segment, `a\b`, `b[1]`, with spaces, tabs and newlines at the outer ends only. A text that `normalizeConeDirs` refuses is skipped with `fc.pre`.
      It holds under today's rules and must hold, unedited, under those of part 6.
11. REFACTOR: `npm run docs:json`.

Tests that flip: `/!weird/` in `cone.test.ts`.

### Gate

```bash
npx vitest run test/unit/domain/sparse test/unit/application/commands/sparse-checkout.test.ts test/unit/application/primitives/read-sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/sparse/cone.ts src/domain/sparse/sparse-pattern.ts test/unit/domain/sparse/cone.test.ts test/unit/domain/sparse/cone.properties.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:spelling
```

### Commit

`fix(sparse-checkout): read and escape the cone file with git's grammar`

## Part 4 — Two error codes for the sparse-checkout refusals

### Context

Edit:

- `src/domain/commands/error.ts`
- `src/domain/error.ts`
- `test/unit/domain/exhaustiveness.ts`
- `test/unit/domain/commands/error.test.ts`
- `test/integration/sparse-checkout.test.ts`
- `test/integration/sparse-reset-merge.test.ts`

This part is on its own because a new code touches four files at once, and part 5 has no room for them. The two integration tests are here because they name a tracked file as a cone, which part 5 refuses.

Public decision: the two codes are **public**, as members of the CommandError union. The type SparseDirectoryFault and the two factories are **internal**, exported from error.ts only, as OctopusFailureReason and octopusMergeFailed are;
the barrel of src/domain/commands does not change.

In commands/error.ts, put the members after SPARSE_PATTERN_FILE_TOO_LARGE and the factories after sparsePatternFileTooLarge:

```ts
  /** git's refusal of a cone directory: `directory` is the argument as given. */
  | { readonly code: 'SPARSE_DIRECTORY_INVALID'; readonly directory: string; readonly reason: SparseDirectoryFault }
  /** git's refusals of `sparse-checkout add` over a pattern file it cannot extend. */
  | { readonly code: 'SPARSE_PATTERNS_UNUSABLE'; readonly reason: 'absent' | 'not-cone' }

export type SparseDirectoryFault =
  | 'leading-slash' | 'leading-exclamation-mark' | 'glob-character' | 'tracked-path' | 'outside-repository' | 'nul-byte';

export const sparseDirectoryInvalid = (directory: string, reason: SparseDirectoryFault): TsgitError => ...
export const sparsePatternsUnusable = (reason: 'absent' | 'not-cone'): TsgitError => ...
```

In src/domain/error.ts, the switch of extractDetail (cases next to SPARSE_PATTERN_FILE_TOO_LARGE):

```ts
case 'SPARSE_DIRECTORY_INVALID':
  return `invalid sparse directory "${sanitizeForDisplay(data.directory)}": ${data.reason}`;
case 'SPARSE_PATTERNS_UNUSABLE':
  return `existing sparse-checkout patterns are ${data.reason}`;
```

sanitizeForDisplay is in the same file. The payload keeps the raw argument.
exhaustiveness.ts has one long switch of bare cases: add the two beside SPARSE_PATTERN_FILE_TOO_LARGE (line 168). error.test.ts under commands has the factory tests (model: "Given the octopusMergeFailed error helper", line 686)
and the table of messages (line 1905 on). test/unit/domain/error.test.ts tests the guard on an unknown code and needs no row.

The factories have no caller in src until part 5. knip accepts that: an export used by a test counts as used (checked with the pinned version).

The two integration tests: in sparse-checkout.test.ts, "Given an index tsgit wrote with a skip-worktree entry" (line 370 on); in sparse-reset-merge.test.ts, "Given a sparse repo where tsgit ran reset --mixed" (line 161 on).
Both call sparseCheckout.set with patterns "kept.ts" in cone mode. "kept.ts" is a root file, so any cone keeps it: pass the directory "kept" instead, and leave the assertions alone.

### TDD steps

1. RED (unit, `commands/error.test.ts`): one row per factory with `toEqual` on the full `.data`; an `it.each` over the six reasons; messages for both codes and both reasons, and one with a control character and a non-ASCII letter in the directory:
   escaped in the message, raw in the payload. Red: the imports do not exist.
2. GREEN: the union members, the type, the factories, the two cases of the switch, the two cases of `exhaustiveness.ts` (without them `check:types` fails).
3. GUARD (integration): the two tests with the directory `kept`. They pass on today's code and after part 5.
4. REFACTOR: none. `npm run docs:json`.

Tests that flip: none. Two change their input.

### Gate

```bash
npx vitest run test/unit/domain/commands/error.test.ts test/unit/domain/error.test.ts test/integration/sparse-checkout.test.ts test/integration/sparse-reset-merge.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/commands/error.ts src/domain/error.ts test/unit/domain/exhaustiveness.ts test/unit/domain/commands/error.test.ts test/integration/sparse-checkout.test.ts test/integration/sparse-reset-merge.test.ts && npm run check:spelling
```

### Commit

`feat(sparse-checkout): add the error codes of the argument refusals`

## Part 5 — The refusals, and skipChecks

### Context

Edit:

- `src/domain/sparse/cone.ts`
- `src/application/commands/sparse-checkout.ts`
- `test/unit/domain/sparse/cone.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/integration/sparse-checkout-argument-checks-interop.test.ts`

In place from the earlier parts: normalizeConeDirs(dirs) and buildConeSpec(dirs, options) in cone.ts; git's grammar in parseCone; sparseDirectoryInvalid(directory, reason) and sparsePatternsUnusable(reason) in src/domain/commands/error.ts.

New in cone.ts, **internal** (exported for the command, not from sparse/index.ts):

```ts
export const assertConeArguments = (dirs: ReadonlyArray<string>, isTracked: (dir: string) => boolean): void
```

Two passes. First pass, argument after argument: leading "/" → leading-slash; leading "!" → leading-exclamation-mark; any of * ? [ ] → glob-character. Second pass: the first argument that isTracked says yes to → tracked-path.
It reads the raw text, before any trim: " d/x" is not tracked, and "d/x/" neither.

New option, **public**: "skipChecks?: boolean" on SparseCheckoutSetInput and SparseCheckoutAddInput, with a doc comment: skips the checks on the arguments and nothing else, as git's --skip-checks; no effect in non-cone mode.
Surface gates of that option: only the generated API report. The namespace binder passes the input through, and there is no new command, key or barrel entry.

The order of the steps:

```
set   assertSparseReady -> (empty list: refused, until part 6) -> readSparseConfig -> readRawIndex -> record mode -> checks -> normalize -> apply (lock) -> write
add   assertSparseReady -> (empty list: refused, until part 6) -> readSparseConfig -> on? -> readRawIndex -> checks -> normalize -> read pattern file -> usable? -> apply (lock) -> write
```

- readRawIndex(ctx) is in src/application/primitives/read-index.ts. It is called in both modes: git dies on an unreadable index before it writes any config, whatever the arguments. An absent index gives no entries.
- The mode is recorded today inside applyAndPersist, through options.recordMode. Move that step into sparseCheckoutSet, and drop recordMode from PersistOptions. startConfig stays: the apply reads the index itself, under the lock and under the config from before the mode was recorded.
- The apply does not reuse the index read here.
- Lookup, private to the command: isTrackedIn(index) returns (dir) => boolean. Binary search of index.entries, which are in byte order, comparing pathBytesOf(entry) (src/domain/git-index/index-path-key.ts) with encodeEscaped(dir)
  through compareBytes (both in src/domain/objects/encoding.ts); true when an entry is found and its flags.stage is 0. A path has either one entry at stage 0 or entries at stages 1 to 3, so any hit decides. No linear pass.
  Models of the loop: lowerBound in src/domain/git-index/directory-file-conflict.ts, firstAtOrAfter in src/application/primitives/materialize-tree.ts.
- The mode of "add" is sparse.cone, not the shape of the file. An absent file refuses in both modes, "absent". A file that does not parse as a cone refuses in cone mode only, "not-cone". This replaces the fallback in combineSpecAndText that keeps only the added directories.
- The check on the file comes after the checks and the normalization of the arguments, and before the lock.

After a refused "set": config.worktree holds sparseCheckout = true and sparseCheckoutCone = true; pattern file, index and work tree as before. After a refused "add": nothing changed.

Still refused by today's normalization after this part, with skipChecks: "*", "?", ".", "..", an empty segment, a control character (INVALID_OPTION "patterns"). Part 6 lifts them. Do not write those rows here.

### TDD steps

1. RED (interop), each for `set --cone` and for `add` after `git sparse-checkout set --cone d`, with config, file, disk, bits and lock compared, and the full `.data`:
   - each fault alone: `d/x`; `e/z`; `top`; a tracked symlink `link`; a gitlink `sub`; an entry with the skip-worktree bit; an entry staged; an entry added with `-N`; `/d`; `/d/x`; `!d`; `d[`; `d]`; `d*`; `d?`; `/`; `w\s/f` tracked (POSIX);
   - the pairs: `d`+`d/x`; `top`+`d/x`; `/d`+`d/x`; `d/x`+`/d`; `d*`+`!d`; `!d`+`d*`; `d*`+`/d`; `d/x`+`..`;
   - the starting modes: off, cone on, non-cone on, each with `--cone`, with neither option and with `--no-cone`, for `d/x` and `/d`; `add` in non-cone mode;
   - `skipChecks` with `/d`, `!d`, `d/x`, on both verbs, and with `cone: false`;
   - order: unreadable index (garbage bytes) with `d` and `d/x`, `set` and `add`; absent index with `/d`; `.git/index.lock` present with `d/x` and `/d`;
   - `add e` on the 21 shapes git refuses, on `H + '/d/\n*.c\n'`, and on an absent file in both modes; `add e/z` and `add /e` on an absent file and on one that is not a cone.
   Red: the cone is applied, or the refusal has another code, or the config is missing. The rows of the modes that git accepts are GUARDs.
2. GUARD (interop): an unmerged `d/x` with all stages, and with stage 1, 2 or 3 alone; `d/x/`, `sub/`, `link/x`, a path untracked, missing, or removed from the index with `rm --cached`; `D/X` with `core.ignorecase` true and false; absent index with `d/x`. git exits 0, and so does today's code.
   They pin that the check looks for the exact text at stage 0. git also warns on stderr for `--no-cone d/x`; tsgit says nothing, and the test does not compare it.
3. RED (unit, `cone.test.ts`): `assertConeArguments`: one test per guard with `code`, `directory` and `reason`; `*`, `?`, `[`, `]` one by one; the first argument wins between two patterns; a pattern wins over a tracked file that stands before it; the first tracked one wins between two;
   no throw for `d`, `d!`, `d/`. Red: no such export.
4. GREEN: `assertConeArguments`.
5. RED (unit, `sparse-checkout.test.ts`): `set` on a tracked file refuses, the mode is recorded and no pattern file is written; with `index.lock` present the refusal is still the argument's; an unreadable index refuses with `INVALID_INDEX_HEADER` and no `config.worktree`;
   an argument with an escaped byte (`r` then U+DCFF, entry with `pathBytes`) is refused; first, middle and last entry are found. Red: the call resolves, or fails elsewhere.
   GUARD beside them: the U+FFFD twin of the escaped name, an entry at stage 2, and `skipChecks: true` on `docs/guide.md` are applied.
6. GREEN: `sparseCheckoutSet` in the new order, `isTrackedIn`, `skipChecks`.
7. RED (unit): the same faults through `sparseCheckoutAdd`, with nothing written; the pattern file absent, in both modes, and not a cone: `SPARSE_PATTERNS_UNUSABLE` with its reason, the file text unchanged; an argument refusal wins over both.
   Red: the file is rewritten.
8. GREEN: `sparseCheckoutAdd`.
9. REFACTOR: `applyAndPersist` takes one object for spec and text; remove the dead fallback and its comment; update the file header, which still tells the old order. `npm run docs:json`.

Tests that flip, in `sparse-checkout.test.ts`: "Given a cone repo whose pattern file was hand-written non-cone-shaped / When add a directory" (the rebuild) and "Given non-cone enabled with no pattern file / When add". Both now refuse.

### Gate

```bash
npx vitest run test/unit/domain/sparse test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/raw-sparse-pattern.test.ts test/integration/sparse-checkout.test.ts test/integration/sparse-reset-merge.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts test/parity && npm run check:types && ./node_modules/.bin/biome check src/domain/sparse/cone.ts src/application/commands/sparse-checkout.ts test/unit/domain/sparse/cone.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:spelling
```

### Commit

`fix(sparse-checkout)!: refuse the cone arguments git refuses`

## Part 6 — Every argument git accepts

### Context

Edit:

- `src/domain/sparse/cone.ts`
- `src/application/commands/sparse-checkout.ts`
- `test/unit/domain/sparse/cone.test.ts`
- `test/unit/application/commands/sparse-checkout.test.ts`
- `test/integration/sparse-checkout-twin-fixtures.ts`
- `test/integration/sparse-checkout-argument-checks-interop.test.ts`

normalizeConeDirs gets its final rules and an optional second parameter; the refusals of normalizeConeDir and rejectBadSegment go away:

```ts
export const normalizeConeDirs = (
  dirs: ReadonlyArray<string>,
  options: { readonly windowsPathSyntax?: boolean } = {},
): ReadonlyArray<string>
```

For each argument: a NUL anywhere → sparseDirectoryInvalid(raw, 'nul-byte'). Trim space, tab, CR and LF at both ends (not other white space: no String.trim, which also cuts U+00A0, vertical tab and form feed). With windowsPathSyntax, turn each backslash into "/".
Split at "/"; skip empty and "." segments; ".." drops the last kept one, and with none left → sparseDirectoryInvalid(raw, 'outside-repository'). Join. An empty result is the root and is left out of the list. The payload holds the raw argument.

The command passes ctx.windowsPathSyntax === true (optional member of the Context port, src/ports/context.ts; set by the Node adapter on Windows).
The property on normalizing twice, in cone.properties.test.ts, calls the function with one argument and must pass unedited.

The "at least one pattern" guards of both verbs go away. With no argument:

```
set, cone       header only                              root files stay
set, non-cone   the two lines of the header              root files stay
add, cone       the file rewritten from its directories  nothing added
add, non-cone   the kept lines rewritten                 nothing added
add, file absent, or not a cone in cone mode             refused as in part 5
```

A name with a newline is written as it is, over two lines, so later reads do not see a cone: that is git's behavior.
The order is unchanged: a refused ".." leaves the mode recorded for "set", nothing for "add", and it is thrown before the pattern file is read and before the lock.

In sparse-checkout-twin-fixtures.ts, COMMANDS.setUnderLink is labeled "set --skip-checks deep/zz" but calls set without the option: pass skipChecks: true. The suites that use it stay green.

### TDD steps

1. RED (interop, `set --cone` and `add`):
   - `./d`; `./d/x`; `d//x`; `d/./deep`; `d/../e`; `./top`; the empty text; `.`; `d/..`; two spaces; the empty text with `d`; ` d `; `d` + LF; ` d/x`; `..`; `../x`; `d/../../e`; `d` + LF + `e`;
   - `d\x` everywhere (on Windows both tools read a separator, so the row compares twins and names no path); `d\` (POSIX);
   - no argument: `set` in both modes; `add` in both modes, on the 50 shapes without the two rows out of scope, and on an absent file;
   - with `skipChecks`: `d*`, `/`, `..`, and `s*r`, `q?`, `b[1]`, `c]`, `w\s`, `!bang` as tracked directories, each followed by `reapply` and `list` (POSIX);
   - order: `index.lock` present with `..`; `add ..` on an absent file and on one that is not a cone.
   Red: refused, refused with another code, or applied as another directory. Check that a refused `set ..` leaves the config.
2. GUARD (interop): `#c`, and `"d"` (POSIX: a quote is not allowed in a Windows file name).
3. RED (unit, `cone.test.ts`, on `normalizeConeDirs`): each rule on its own; ` d/x` trimmed; `a/..` gives an empty list; `..` first, and after everything is dropped, with the full `.data`; a NUL with the full `.data`, inside a name and at its end;
   `src\app` stays one name without `windowsPathSyntax`; a 2000-character refused name comes back whole in `directory`. Red: other refusals, another name, or a clamped one.
   GUARD: U+00A0, vertical tab and form feed are kept; `src\app` is `src/app` with `windowsPathSyntax: true`.
4. GREEN: the new `normalizeConeDirs`; delete `rejectBadSegment` and the `invalidOption` import of `cone.ts`.
5. RED (unit, `sparse-checkout.test.ts`): the empty lists of both verbs in both modes, with file text and disk; `set ..` records the mode and throws `SPARSE_DIRECTORY_INVALID` with `outside-repository`; `add ..` wins over an absent pattern file; `d\x` with `windowsPathSyntax` true and unset on the context.
   Red: `INVALID_OPTION` for the empty lists, and the wrong directory for `windowsPathSyntax: true`; the rows on `..` and on the unset option pass once step 4 is in, and are GUARDs.
6. GREEN: the guards removed, the option passed, the two default lines for a non-cone `set` with no argument (a named constant).
7. GUARD (integration): `setUnderLink` with `skipChecks: true`.
8. REFACTOR: drop what is dead. `npm run docs:json`.

Tests that flip: in `cone.test.ts`, refused segments, metacharacters, the newline, the 128-character clamp, backslash to `/` (now only with `windowsPathSyntax`); in `sparse-checkout.test.ts`, both empty lists.

### Gate

```bash
npx vitest run test/unit/domain/sparse test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-argument-checks-interop.test.ts test/integration/sparse-checkout-uptodate-interop.test.ts test/integration/sparse-checkout-flag-out-interop.test.ts test/integration/sparse-checkout-worktree-config-interop.test.ts test/integration/sparse-checkout-kept-directory-order-interop.test.ts test/parity && npm run check:types && ./node_modules/.bin/biome check src/domain/sparse/cone.ts src/application/commands/sparse-checkout.ts test/unit/domain/sparse/cone.test.ts test/unit/application/commands/sparse-checkout.test.ts test/integration/sparse-checkout-twin-fixtures.ts test/integration/sparse-checkout-argument-checks-interop.test.ts && npm run check:spelling
```

### Commit

`fix(sparse-checkout): accept the cone arguments git accepts`
