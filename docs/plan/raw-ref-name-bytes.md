# Plan — raw bytes in a ref name

> Source: design doc `docs/design/raw-ref-name-bytes.md` · Rulings `R-1523 … R-1532`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

<!-- cspell:words DCAE DCC DCE DCFF DFFF FFFD udce unstorable AUTOCOMPACTION EILSEQ octals bisection -->

## Sizing rules

- One part, one agent, one commit, each green on its own. Tests fold into the part whose code they exercise.
- At most 6 created or edited files (the code-quoted paths of `### Context`) and about 5 RED→GREEN cycles.
- A file named in several parts is there on purpose: the store and its suite carry the order, the paths, the bytes and the
  import in turn, each with its own red rows, and one part for them all is past the size limit.
- The parts run in order in one working tree. They ship in one push: between parts 6 and 19 a raw branch is read by some
  readers as an escape and by others as U+FFFD.

## Read first, every part

Line numbers are those of the branch before part 1. Earlier parts move them: go by the symbol.

```
bytes on disk      refs/heads/caf\xe9
string in tsgit    'refs/heads/caf\uDCE9'      an escape = lone surrogate U+DC00 + byte, for 80..FF
```

**Tools that exist** in src/domain/objects/encoding.ts: `decodeEscapingInvalid(bytes): string`, its exact inverse
`encodeEscaped(text): Uint8Array`, `hasEscapedBytes(text): boolean`, `compareBytes(a, b): number`, `encode`, `decode`,
`REPLACEMENT_CHARACTER`.

**The refusal** of a name the files backend has no path for is
`unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8')`, whose data is
`{ code: 'UNSUPPORTED_OPERATION', operation: 'write a loose ref', reason: 'the ref name holds a byte that is not UTF-8' }`.
Tests assert the whole `data` object. The name is not in it.

**Tests.** `describe('Given …')` > `describe('When …')` > `it('Then …')`; `// Arrange`, `// Act`, `// Assert`; the thing
under test is `sut`. An error is caught and its `.data` compared, never `toThrow(Class)`. A row that must not throw into a
green test calls `expect.unreachable()`. Write an escape as `'\uDCE9'` in test source, never as a raw character. Two valid
names carry the order rows: `'\uFF21'` (bytes `ef bc a1`) and `'\u{1F600}'` (bytes `f0 9f 98 80`): git sorts the first one
first, `<` sorts it last.

**Interop.** One suite, test/integration/raw-ref-name-interop.test.ts, created in part 2 and extended by most parts. Its
model is test/integration/raw-reflog-interop.test.ts: `initRepo`, `shell`, `latin1`, `idOf`, `withRepository`, `Row`,
`runRow`. Rows are RED first and are written in the part that turns them green. Hosts:

| Rows | Gate |
|---|---|
| valid names only | every host |
| raw names on reftable, or read from `packed-refs` | `describe.skipIf(!POSIX)`, `POSIX = process.platform !== 'win32'` |
| files backend, git refuses the write | `describe.skipIf(process.platform !== 'darwin')`: Linux git creates the lock file |
| loose raw file names | `describe.skipIf(process.platform !== 'linux')`: APFS refuses the name. First run on CI Linux |

git runs with `GIT_*` scrubbed and signing off: use `runGit`, `runGitBytes`, `tryRunGitWithExit`, `runGitEnv` of
test/integration/interop-helpers.ts and `DATED_ENV`, `git`, `write`, `commitAll` of
test/integration/rebase-patch-fixtures.ts. Node cannot pass a raw byte in `argv`: use `sh -c` with `"$(printf 'caf\351')"`
(octals: `\350` is e8, `\351` is e9). Compare refs as bytes: `runGitBytes([...'for-each-ref'...])` read as latin1. Never
let a stray repository on the way: throwaways live under one `mkdtempSync` root removed in `afterAll`.

**Rules.** No phase, ruling or backlog number in source or test. No suppression directive (`Stryker disable`,
`biome-ignore`, `v8 ignore`, `@ts-ignore`): where a comment of that kind sits on a line you delete, it goes with the line;
add none. Functions under 20 lines, early returns, `readonly`, no `any`. Imports sorted by biome. If biome wraps a snippet
differently, biome wins. Property tests: `numRuns` 200, 100 or 50, `endOnFailure: true`, no seed. Commit form:
`git commit -m "<message>"`, one line, no AI trace, never `--no-verify`. Run `npm run validate` before the commit. Leave
docs/, reports/api.json and the backlog alone: the documentation phase owns them. If `check:size` is red after
`rm -rf dist .wireit` and a rebuild, raise the cap in its own `chore(size):` commit before the part's commit.

**Public surface.** Every new symbol of this plan is **internal**: nothing is added to a barrel (src/index*.ts,
src/application/primitives/index.ts, src/application/commands/index.ts), to the `Repository` facade or to an error union,
so no surface gate is owed. `RefStore` and `RefUpdate` are not exported from any barrel.

## Part 1 — The byte order, and packed-refs

### Context

Creates `src/domain/refs/ref-name-order.ts`, `test/unit/domain/refs/ref-name-order.test.ts` and
`test/unit/domain/refs/ref-name-order.properties.test.ts`. Edits `src/domain/refs/packed-refs.ts`,
`test/unit/domain/refs/packed-refs.test.ts` and `test/unit/domain/refs/arbitraries.ts`.

```ts
// ref-name-order.ts, internal
import { compareBytes, encodeEscaped } from '../objects/encoding.js';

const BEYOND_BYTE_ORDER = /[\uD800-\uFFFF]/;

/** git's order, by byte. `<` agrees with it unless a name holds a unit from U+D800 up. */
export const compareRefNames = (a: string, b: string): number => {
  if (a === b) return 0;
  if (!BEYOND_BYTE_ORDER.test(a) && !BEYOND_BYTE_ORDER.test(b)) return a < b ? -1 : 1;
  return compareBytes(encodeEscaped(a), encodeEscaped(b));
};
```

No `u` flag on the expression: an astral character must match through its surrogate units.

packed-refs.ts sites: `serializePackedRefs` (`:112`, the nested ternary on `a.name` and `b.name` becomes
`compareRefNames(a.name, b.name)`); `keptAfterDrops` (`:141` `[...names].sort()` → `.sort(compareRefNames)`; `:147`
`(dropping[next] as string) < (entry.name as string)` → `compareRefNames(dropping[next] as string, entry.name) < 0`).

Order table, from git 2.56.1:

| Names | git's order |
|---|---|
| U+FF21, U+1F600 | U+FF21, U+1F600 |
| `\uDCE9`, U+4E2D, U+E000 | U+4E2D (`e4…`), `\uDCE9` (`e9`), U+E000 (`ee…`) |
| `\uDC80`, `\uDCC3`, U+00E9 | `\uDC80` (`80`), `\uDCC3` (`c3`), U+00E9 (`c3 a9`) |

arbitraries.ts gains `arbRawRefName(): fc.Arbitrary<RefName>`: refs/heads/x followed by 0 to 8 byte fragments drawn with
`fc.constantFrom` (`61`, `62`, `2d`, `c3 a9`, `e4 b8 ad`, `ee 80 80`, `ef bc a1`, `f0 9f 98 80`, `e9`, `80`, `c3`,
`e2 82`, `ff`), concatenated as bytes and passed to `decodeEscapingInvalid`. Part 6 reuses it. packed-refs.test.ts has the
describes `parsePackedRefs`, `serializePackedRefs`, `packedRefsWithout`; ids `SHA1`…`SHA4` are there.

### TDD steps

1. RED `ref-name-order.test.ts`, `it.each` over each adjacent pair of the table both ways (`Math.sign` −1 and 1), equal
   names (0), a prefix before its extension, and one name beyond U+D7FF on the left alone and on the right alone. Fails:
   the module does not exist. GREEN: the module above.
2. RED `ref-name-order.properties.test.ts`: `Math.sign(compareRefNames(a, b))` equals
   `Math.sign(compareBytes(encodeEscaped(a), encodeEscaped(b)))` over pairs of `arbRawRefName()`, 200 runs. Fails:
   `arbRawRefName` is not exported. GREEN: the arbitrary.
3. RED `packed-refs.test.ts`, `serializePackedRefs` of U+1F600 then U+FF21 writes U+FF21 first. Fails: today's `<` writes
   U+1F600 first. GREEN: the `:112` site.
4. RED `packedRefsWithout`, content `[z, U+FF21, U+1F600]`, already in byte order, in which U+1F600 and U+FF21 are both
   dropped: neither is left. Fails: `dropping` is sorted U+1F600, U+FF21, so the walk passes U+1F600 and keeps its line.
   GREEN: the `:141` and `:147` sites.
5. GUARD: ASCII names keep the order the existing `serializePackedRefs` rows pin; `compareRefNames` answers `<` for them.
6. REFACTOR: none expected.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/refs/ref-name-order.test.ts test/unit/domain/refs/ref-name-order.properties.test.ts test/unit/domain/refs/packed-refs.test.ts test/unit/domain/refs/packed-refs.properties.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/refs/ref-name-order.ts src/domain/refs/packed-refs.ts test/unit/domain/refs/ref-name-order.test.ts test/unit/domain/refs/ref-name-order.properties.test.ts test/unit/domain/refs/packed-refs.test.ts test/unit/domain/refs/arbitraries.ts
npx cspell --no-progress src/domain/refs/ref-name-order.ts src/domain/refs/packed-refs.ts test/unit/domain/refs/ref-name-order.test.ts test/unit/domain/refs/ref-name-order.properties.test.ts test/unit/domain/refs/packed-refs.test.ts test/unit/domain/refs/arbitraries.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): write packed-refs in the byte order of the names, as git does`

## Part 2 — The byte order in the reftable merge and the name conflicts

### Context

Edits `src/domain/refs/ref-name-conflict.ts`, `test/unit/domain/refs/ref-name-conflict.test.ts`,
`src/domain/refs/reftable/reftable-stack.ts` and `test/unit/domain/refs/reftable/reftable-stack.test.ts`. Creates
`test/integration/raw-ref-name-interop.test.ts`.

`compareRefNames(a, b)` is in src/domain/refs/ref-name-order.ts (part 1).

- ref-name-conflict.ts: `smallestNameUnder` `:54` `(sorted[middle] as RefName) < floor` →
  `compareRefNames(sorted[middle] as RefName, floor) < 0`; `transactionNamesOf` `:67` `.sort((a, b) => (a < b ? -1 : 1))`
  → `.sort(compareRefNames)`.
- reftable-stack.ts: `minName` `:99` `head.name < min` → `compareRefNames(head.name, min) < 0`. Each table is sorted by
  byte; the merge takes the smallest head by string, so it meets the deletion in the newer table before the live record of
  the older one.

Unit helpers in reftable-stack.test.ts: `buildRefBlock`, `buildReftable`, `buildReftableHeader`, and a one-record table
builder just above `:85`; a deletion is `value: { kind: 'deletion' }`. `createReftableStack` takes the tables oldest
first: copy an existing two-table row.

The interop file starts with this header, then the helpers copied from raw-reflog-interop.test.ts (`BACKENDS`, `POSIX`,
`ROW_TIMEOUT = 60_000`, `root`, `initRepo`, `shell`, `latin1`, `idOf`, `withRepository`, `Row`, `runRow`):

```ts
/**
 * Cross-tool interop — ref names git orders and stores by byte, bytes outside UTF-8 included.
 *
 * @proves
 *   surface:        branch
 *   bucket:         cross-tool-interop
 *   unique:         a ref name keeps its bytes and git's order through every tsgit command
 *   interopSurface: branch, looseRef, reftable
 */
```

New helper: `refsOf(dir)` = latin1 of `git for-each-ref --format='%(contents:subject) %(refname)'`.

Order row, reftable, every host (no raw byte, so `git branch` takes the names in `argv`):

```
main, U+FF21, U+1F600; git pack-refs; then with GIT_TEST_REFTABLE_AUTOCOMPACTION=false git branch -D U+1F600
tables.list has 2 lines
git branch            main U+FF21
tsgit today           main U+1F600 U+FF21       the deleted branch is back
```

### TDD steps

1. RED interop: the row above, `repo.branch.list()` names equal to git's. Fails: U+1F600 is listed again. GREEN: `:99`,
   with step 4.
2. RED `transactionNamesOf(['refs/heads/\u{1F600}', 'refs/heads/\uFF21'])` lists U+FF21 first in `sorted`. Fails: `<` puts
   U+1F600 first. GREEN: `:67`.
3. RED `smallestNameUnder` over the byte-sorted `[refs/heads/\uFF21/x, refs/heads/\u{1F600}/x]` asked for what is under
   `refs/heads/\u{1F600}` returns that second name. Fails: the bisection by `<` stops on the first and answers
   `undefined`. GREEN: `:54`.
4. RED unit, two tables: the older holds U+FF21 and U+1F600, the newer deletes U+1F600; the merged iteration gives U+FF21
   alone. Fails: U+1F600 comes back. GREEN: `:99`.
5. GUARD: an ASCII stack merges as the existing rows pin.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/refs/ref-name-conflict.test.ts test/unit/domain/refs/ref-name-conflict.properties.test.ts test/unit/domain/refs/reftable/reftable-stack.test.ts test/unit/domain/refs/reftable/reftable-stack.properties.test.ts test/integration/raw-ref-name-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/refs/ref-name-conflict.ts src/domain/refs/reftable/reftable-stack.ts test/unit/domain/refs/ref-name-conflict.test.ts test/unit/domain/refs/reftable/reftable-stack.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/domain/refs/ref-name-conflict.ts src/domain/refs/reftable/reftable-stack.ts test/unit/domain/refs/ref-name-conflict.test.ts test/unit/domain/refs/reftable/reftable-stack.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): keep a branch deleted in a newer reftable deleted, whatever its name`

## Part 3 — The byte order in the two stores

### Context

Edits `src/application/primitives/ref-store.ts`, `src/application/primitives/reftable-ref-store.ts`,
`src/application/primitives/reftable-transaction.ts`, `test/unit/application/primitives/ref-store.test.ts`,
`test/unit/application/primitives/reftable-transaction.test.ts` and `test/integration/raw-ref-name-interop.test.ts`.

Import `compareRefNames` from src/domain/refs/ref-name-order.ts and delete the three private copies with their comments:
ref-store.ts `:688`, reftable-ref-store.ts `:139`, reftable-transaction.ts `:331` (and the docblock above it). The comment
in `sortLogRecords` that points at "`compareRefNames`'s own `>` branch above" is reworded to stand alone.

Sites of `<` on a name in ref-store.ts:

| Line | Symbol | Becomes |
|---|---|---|
| `:516` | `smallerName` | `b !== undefined && compareRefNames(b, a) < 0` |
| `:532` | `byDescendingName` | `compareRefNames(b.name, a.name)` |
| `:608` | `smallestDuplicateName` | `compareRefNames(name, smallest) < 0` |
| `:783` | `packedNameIndex`, a bisection of `packed-refs` | `compareRefNames(entry.name, name) < 0` |
| `:814` | `buildSmallestUnderIndex` | `compareRefNames(name, known) < 0` |

`listRefs` and `listRefNames` of both stores already sort with `compareRefNames` or a comparator over it: they follow.

Unit fixtures: `buildSeededContext({ refs, packedRefs })`, `createRefStore`, `getRefStore` in ref-store.test.ts;
`liveRef`, `ref`, `oid`, `withReftableStorage`, `applyReftableUpdates`, `createReftableRefStore`, `loadReftableStack` in
reftable-transaction.test.ts.

Interop order row, files: branches U+FF21 and U+1F600 (loose, APFS takes them), tsgit `packRefs`, then
`git rev-parse --verify refs/heads/<name>` for each. git today: `fatal: Needed a single revision` for U+FF21.

### TDD steps

1. RED interop, `BACKENDS`: the row above. Fails: git does not find U+FF21. GREEN with steps 2 and 3.
2. RED unit: a `packed-refs` text with the `sorted` header and lines in byte order (main, U+FF21, U+1F600);
   `resolveDirect` finds each of the three. Fails: U+1F600 is `missing`, the bisection goes left of it. GREEN: `:783`.
3. RED unit: `listRefNames()` of a files store over the two names gives U+FF21 first; the same through
   `createReftableRefStore`. Fails: both give U+1F600 first. GREEN: the private copies go.
4. RED unit, reftable-transaction: one `applyReftableUpdates` that sets both names writes a table that iterates U+FF21
   first and answers a lookup of each. Fails: the records are laid out U+1F600 first. GREEN: the copy at `:331` goes.
5. RED unit, ref-store: `applyRefUpdates` with both names twice each refuses the byte-smallest duplicate, and a create of
   `refs/heads/q` over existing `refs/heads/q/\uFF21` and `refs/heads/q/\u{1F600}` names U+FF21 in the refusal (one loose,
   one packed, so `smallerName` decides; then both packed, so `:814` decides). Copy the assertion form of the describe
   "Given a ref and refs under its name coexisting across loose and packed storage". Fails: each names U+1F600. GREEN:
   `:516`, `:608`, `:814`.
6. RED: `:532`, the prune order. It shows as the order of lock files taken by `packRefs`, pinned today in the describe
   "Given more packable loose refs than the ioBound limit" for ASCII names: add the U+FF21, U+1F600 pair there (U+1F600 is
   pruned first). Fails: U+FF21 is pruned first. GREEN: `:532`.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/ref-store-transaction-names.test.ts test/unit/application/primitives/ref-store-transaction-prepare.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/packed-refs-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/ref-store.ts src/application/primitives/reftable-ref-store.ts src/application/primitives/reftable-transaction.ts test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/primitives/ref-store.ts src/application/primitives/reftable-ref-store.ts src/application/primitives/reftable-transaction.ts test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/reftable-transaction.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): search and list refs in the byte order of their names, as git does`

## Part 4 — The byte order in branch, tag and fetch listings

### Context

Edits `src/application/commands/branch.ts`, `test/unit/application/commands/branch.test.ts`,
`src/application/commands/tag.ts`, `test/unit/application/commands/tag.test.ts`,
`src/application/commands/internal/fetch-ref-map.ts` and `test/unit/application/commands/internal/fetch-ref-map.test.ts`.

After part 3 `RefStore.listRefs` returns git's order. Two commands sort again by string and undo it:

- branch.ts `:125` `branches.sort((a, b) => compareRefName(a.name, b.name));` — delete it, and delete the exported
  `compareRefName` (`:156`) with its docblock. Nothing else uses it.
- tag.ts `:87-90`: the comment, the `Stryker disable` line and `tags.sort(…)` — delete all four lines.
- fetch-ref-map.ts `byName` (`:246`): `left.name < right.name ? -1 : 1` → `compareRefNames(left.name, right.name)` (from
  src/domain/refs/ref-name-order.ts). `findNonLocalTags` sorts an advertisement with it, which is not store order, so the
  sort stays.

**Existing test that goes:** branch.test.ts, `describe('Given two ref names to compare')` (`:1953-1981`) with the import
`:9`. Its three rows are covered by ref-name-order.test.ts.

### TDD steps

1. RED branch.test.ts: `branchList` over U+FF21 and U+1F600 lists U+FF21 first. Fails: re-sorted by string. GREEN: the
   deletion in branch.ts and of the obsolete describe.
2. RED tag.test.ts: the same for `tagList`. GREEN: the deletion in tag.ts.
3. RED fetch-ref-map.test.ts: `findNonLocalTags` over an advertisement of `refs/tags/\u{1F600}` then `refs/tags/\uFF21`,
   both present in `local.objects`, maps U+FF21 first. Fails: U+1F600 first. GREEN: `byName`.
4. GUARD: the existing order rows of both listings, which prove the store's order is enough.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/branch.test.ts test/unit/application/commands/tag.test.ts test/unit/application/commands/internal/fetch-ref-map.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/branch.ts test/unit/application/commands/branch.test.ts src/application/commands/tag.ts test/unit/application/commands/tag.test.ts src/application/commands/internal/fetch-ref-map.ts test/unit/application/commands/internal/fetch-ref-map.test.ts
npx cspell --no-progress src/application/commands/branch.ts test/unit/application/commands/branch.test.ts src/application/commands/tag.ts test/unit/application/commands/tag.test.ts src/application/commands/internal/fetch-ref-map.ts test/unit/application/commands/internal/fetch-ref-map.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): list branches and tags in the byte order of their names`

## Part 5 — The byte order in name-rev, describe and bundles

### Context

Edits `src/application/commands/name-rev.ts`, `test/unit/application/commands/name-rev.test.ts`,
`src/application/commands/describe.ts`, `test/unit/application/commands/describe.test.ts`,
`src/application/commands/bundle-create.ts` and `test/unit/application/commands/bundle-create.test.ts`.

`enumerateRefs(ctx)` returns `RefStore.listRefNames()`, in git's order since part 3. Each command filters it and then
calls `.sort()`, by string. Delete the call; the filter keeps the order.

- name-rev.ts `:102` `….filter((ref) => filter.qualifies(ref)).sort()`, and the comment above it with its
  `Stryker disable` line.
- describe.ts `:222` `.sort()` after the filter on `HEAD` and `TAGS_PREFIX`.
- bundle-create.ts `:119` `allRefs.filter((r) => (r as string).startsWith(prefix)).sort() as RefName[]`.

Probed with git 2.56.1, two lightweight tags on `HEAD~1`:

```
                          git                  tsgit today
describe --tags           U+FF21-1-g…          U+1F600
name-rev --tags HEAD~1    U+FF21               U+1F600
bundle create --all       main U+FF21 U+1F600  main U+1F600 U+FF21
```

### TDD steps

1. RED name-rev.test.ts: `nameRev(ctx, 'HEAD~1', { tags: true })` over the two tags answers `ref: 'refs/tags/\uFF21'`.
   Fails: U+1F600. GREEN.
2. RED describe.test.ts: `describe(ctx, 'HEAD', { tags: true })` answers `tag: 'refs/tags/\uFF21'`. Fails: U+1F600. GREEN.
3. RED bundle-create.test.ts: `refs` of `bundleCreate(ctx, { all: true })` names U+FF21 before U+1F600. Fails: the
   reverse. GREEN.
4. GUARD: the reverse-alphabetical tie rows of name-rev and describe.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/name-rev.test.ts test/unit/application/commands/name-rev-skip.test.ts test/unit/application/commands/name-rev-tip-table.test.ts test/unit/application/commands/describe.test.ts test/unit/application/commands/describe.properties.test.ts test/unit/application/commands/bundle-create.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/name-rev.ts test/unit/application/commands/name-rev.test.ts src/application/commands/describe.ts test/unit/application/commands/describe.test.ts src/application/commands/bundle-create.ts test/unit/application/commands/bundle-create.test.ts
npx cspell --no-progress src/application/commands/name-rev.ts test/unit/application/commands/name-rev.test.ts src/application/commands/describe.ts test/unit/application/commands/describe.test.ts src/application/commands/bundle-create.ts test/unit/application/commands/bundle-create.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): name a commit by the tag git picks when names sort differently by byte`

## Part 6 — A ref name in a reftable keeps its bytes

### Context

Edits `src/domain/refs/reftable/reftable-block.ts`, `src/domain/refs/reftable/reftable-writer.ts`,
`test/unit/domain/refs/reftable/reftable-writer.test.ts`,
`test/unit/domain/refs/reftable/reftable-writer.properties.test.ts`, `test/integration/raw-ref-name-interop.test.ts` and
`test/integration/raw-reflog-interop.test.ts`.

| File | Line | Now | Becomes |
|---|---|---|---|
| reftable-block.ts | `:13` | imports `decode`, `encode` | `decodeEscapingInvalid`, `encodeEscaped` |
| | `:284` `decodeSafeRefName` | `decode(bytes)` | `decodeEscapingInvalid(bytes)` |
| | `:733` `lookupReftableRef`, `:774` `iterateReftableRefsFrom` | `encode(name)`, `encode(from)` | `encodeEscaped(…)` |
| reftable-writer.ts | `:467` `encodeRefValue` | `encode(value.target)` | `encodeEscaped(…)` |
| | `:496` `assembleRefBlocks` `keyBytesOf` | `encode(r.name)` | `encodeEscaped(…)` |
| | `:899` `encodeLogKey` | `encode(name)` | `encodeEscaped(…)` |

`splitLogKey` (reftable-log.ts `:122`) goes through `decodeSafeRefName`: no edit. `isSafeRefName` inside
`decodeSafeRefName` stays: a dangerous name still fails with `INVALID_REFTABLE`, raw byte or not. Prefix, suffix and block
lengths come from the encoded key, so they count bytes already. Keep `encode` where the writer uses it on text that is not
a name.

Interop seed, reftable: `main` at two commits "one" and "two", then through `shell`
`git branch "$(printf 'caf\350')" HEAD~1 && git branch "$(printf 'caf\351')" && git branch other`.

**Existing test that flips:** raw-reflog-interop.test.ts `:625-650`, "Given git left a branch whose name is not UTF-8":
`result.listed` now holds the escape (`'refs/heads/caf\uDCE9'`, and `'refs/heads/caf\uDCE2\uDC82'` for the cut character):
give the two `it.each` rows a `name`. The refusal half stays as it is until part 7.

### TDD steps

1. RED interop, reftable, `describe.skipIf(!POSIX)`, `it.each` of rows run by both tools, then `refsOf` and
   `git reflog list` compared as bytes: `packRefs`; `branch.create('topic')`; a commit on `main`;
   `branch.delete('other')`; `reflog` delete of one entry of `main`. Fails today: `caf\xe8` is gone and `caf\xe9` is
   `caf\xef\xbf\xbd`.
2. RED interop, reftable, on the raw branch: `checkout` of `'caf\uDCE9'` then `commit`; `branch.delete`; `branch.rename`
   to and from a raw name; `updateRef` through a symref to it; `tag.create('v\uDCE9')`; a real branch `caf\xef\xbf\xbd`
   beside `caf\xe9`, then `packRefs` and the delete of each. Fails today: `BRANCH_NOT_FOUND`, `REF_NOT_FOUND`, or a root
   commit. GREEN with step 3.
3. RED reftable-writer.properties.test.ts: records named by `arbRawRefName()` (test/unit/domain/refs/arbitraries.ts),
   deduplicated and sorted by `compareRefNames`, come back from `serializeReftable` then `iterateReftableRefs` with the
   same names in the same order, 100 runs. Fails: a raw byte comes back as U+FFFD. And reftable-writer.test.ts: names
   `refs/heads/caf\uDCE8` and `refs/heads/caf\uDCE9` in one table, a symbolic target `refs/heads/caf\uDCE9`, and a lookup
   of each by name; the file's bytes hold `e8` and `e9`, not `ef bf bd`. Same reason. GREEN: the ref record sites and
   `decodeSafeRefName`.
4. RED reftable-writer.test.ts: a log record under `refs/heads/caf\uDCE9` reads back under that name. Fails: its key is
   written `ef bf bd`. GREEN: `encodeLogKey`.
5. GUARD: a name whose bytes hold `e9` and a space is refused by the reader as `INVALID_REFTABLE`; `isSafeRefName` sees
   the space today too.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/refs/reftable test/unit/application/primitives/reftable-transaction.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/refs/reftable/reftable-block.ts src/domain/refs/reftable/reftable-writer.ts test/unit/domain/refs/reftable/reftable-writer.test.ts test/unit/domain/refs/reftable/reftable-writer.properties.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npx cspell --no-progress src/domain/refs/reftable/reftable-block.ts src/domain/refs/reftable/reftable-writer.ts test/unit/domain/refs/reftable/reftable-writer.test.ts test/unit/domain/refs/reftable/reftable-writer.properties.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs)!: keep the bytes of a ref name in a reftable, as git does`

## Part 7 — One string for one name, and the previous branch

### Context

Edits `src/domain/refs/ref-validation.ts`, `test/unit/domain/refs/ref-validation.test.ts`,
`src/application/commands/internal/prior-checkout.ts`,
`test/unit/application/commands/internal/prior-checkout-resolvers.test.ts`,
`test/integration/raw-ref-name-interop.test.ts` and `test/integration/raw-reflog-interop.test.ts`.

A caller can spell one ref two ways; the check refuses every string that is not what its bytes decode to:

```ts
// ref-validation.ts, in validateRefName right after throwIfBadChars(name)
const SURROGATE = /[\uD800-\uDFFF]/;   // module constant
if (SURROGATE.test(name) && decodeEscapingInvalid(encodeEscaped(name)) !== name) {
  throw invalidRef('ref name must be the spelling of its bytes');
}
```

| Name | Bytes | Answer |
|---|---|---|
| `a\uDCE9` | `61 e9` | passes |
| `a\u{1F600}` | valid | passes |
| `caf\uDCC3\uDCA9` | those of `café` | refused |
| `a\uDCE2\uDC80\uDCAE` | those of U+202E, which `throwIfBadChars` refuses in its plain spelling | refused |
| `a\uD800`, `a\uDC41` | none | refused |

Data: `{ code: 'INVALID_REF', reason: 'ref name must be the spelling of its bytes' }`.

prior-checkout.ts `branchLeft` `:22`: `decodePreservingBom(encodeEscaped(target.slice(0, end)))` → `target.slice(0, end)`;
the import of `decodePreservingBom, encodeEscaped` and the sentence of the docblock on the re-decode go.

**Existing tests that flip:** prior-checkout-resolvers.test.ts `:149`, "Given HEAD left a branch whose name is not UTF-8",
three rows: `expected` becomes `'\uDCE9'`, `'\uDCE2\uDC82'`, `'\uDCE9\uDCE9'`, the title "the name keeps $label".
raw-reflog-interop.test.ts `:625-650`: `branch.delete({ name: '@{-1}' })` now finds the branch: assert that it resolves
and that git no longer lists the branch, instead of the `BRANCH_NOT_FOUND` data.

### TDD steps

1. RED raw-ref-name-interop.test.ts, reftable: git checks out `caf\xe9` then `main`; tsgit `checkout('-')` and git
   `checkout -` leave the same `HEAD`, refs and logs. Fails before step 4: `PATHSPEC_NO_MATCH`.
2. RED ref-validation.test.ts: the four refused spellings, each its own row, data as above. Fails: `validateRefName`
   returns the name. GREEN: the check.
3. GUARD: `a\uDCE9` and `a\u{1F600}` pass; U+202E in its plain spelling is refused with its own reason, as today.
4. RED prior-checkout-resolvers.test.ts, the three flipped rows (fails: U+FFFD), and raw-reflog-interop.test.ts, the
   flipped rows (fails: `BRANCH_NOT_FOUND`). GREEN: the slice.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/refs/ref-validation.test.ts test/unit/domain/refs/ref-validation.properties.test.ts test/unit/application/commands/internal/prior-checkout-resolvers.test.ts test/unit/application/commands/internal/prior-checkout.test.ts test/unit/application/commands/branch-prior-checkout.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/refs/ref-validation.ts test/unit/domain/refs/ref-validation.test.ts src/application/commands/internal/prior-checkout.ts test/unit/application/commands/internal/prior-checkout-resolvers.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npx cspell --no-progress src/domain/refs/ref-validation.ts test/unit/domain/refs/ref-validation.test.ts src/application/commands/internal/prior-checkout.ts test/unit/application/commands/internal/prior-checkout-resolvers.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/raw-reflog-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs)!: refuse a ref name that is not the spelling of its bytes`

## Part 8 — The files backend builds no path from a raw name

### Context

Creates `src/application/primitives/internal/loose-ref-name.ts`. Edits `src/application/primitives/path-layout.ts`,
`src/application/primitives/reflog-store.ts`, `test/unit/application/primitives/reflog-store.test.ts`,
`src/application/primitives/ref-store.ts` and `test/unit/application/primitives/ref-store.test.ts`.

A path of the `FileSystem` port is a string, and Node writes a lone surrogate as `ef bf bd`: the file of another ref. So:

```ts
// loose-ref-name.ts, internal
import { unsupportedOperation } from '../../../domain/error.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { RefName } from '../../../domain/objects/object-id.js';

export const hasLoosePath = (name: RefName): boolean => !hasEscapedBytes(name);

/** Refuses when one of `names` has no path; the refusal does not echo it. */
export const assertLoosePaths = (names: ReadonlyArray<RefName>): void => {
  if (names.every(hasLoosePath)) return;
  throw unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8');
};
```

| Where | Edit |
|---|---|
| path-layout.ts `refReflogPath` | first line `assertLoosePaths([name]);`. It covers `appendReflog` and record-ref-update.ts without an edit there |
| ref-store.ts `moveReflog` `:1863`, `copyReflog` `:1873` | `assertLoosePaths([from, to]);` first: their `hasReflog(from)` would answer `false` for a raw `from` and return in silence |
| reflog-store.ts `reflogExists` | `return hasLoosePath(ref) && ctx.fs.exists(refReflogPath(ctx, ref));` |
| reflog-store.ts `deleteReflog` | `if (!hasLoosePath(ref)) return;` first |
| ref-store.ts `readReflogBytes` `:1808` | `if (!hasLoosePath(name)) return undefined;` first |
| ref-store.ts `hasReflog` `:1887` | `if (!hasLoosePath(name)) return false;` first |
| ref-store.ts `looseDuplicates` `:2572` | `packable.filter((entry) => hasLoosePath(entry.name)).map(…)` |
| ref-store.ts `applyRefUpdates` `:2495` | `assertLoosePaths(updates.map(({ name }) => name));` before `assertTransactionPrepares` |
| ref-store.ts `resolveDirectAt` `:1088` | `if (!hasLoosePath(name)) return resolveWithoutPath(name, dir, loose);` before the loose probe |

```ts
/** The nearest directory above `loose` whose path holds no escape. */
const deepestPath = (loose: string): string => {
  const dir = dirname(loose);
  return hasLoosePath(dir as RefName) ? dir : deepestPath(dir);
};

// beside resolveAfterLooseMiss, inside createFilesRefStore
/** `packed-refs`' answer for a name that has no loose path. A regular file above the name still
 *  hides it, so the deepest directory that has a path is asked about. */
async function resolveWithoutPath(name: RefName, dir: string, loose: string): Promise<ResolveDirectResult> {
  const packed = await resolvePacked(name);
  if (packed.kind === 'missing') return MISSING;
  return (await isBlockedAt(deepestPath(loose), dir)) ? MISSING : packed;
}
```

A symref target is content, not a path: `setSymbolic` of `refs/heads/sym` to a raw target is allowed. The reftable store
builds no path and is not touched; `refReflogPath` has no caller there.

In the tests the wrong file is `${gitDir}/refs/heads/caf\uFFFD` (the memory adapter keeps `caf\uDCE9` apart, so also seed
a file at the escaped path): each row proves neither is read, locked, written nor removed, with `instrumentedContext`
(fixtures.ts, `log` of `{ method, path }`). `packed-refs` still reads as U+FFFD until part 10, so the "found in
`packed-refs`" and "hidden by a file" rows wait for it.

### TDD steps

1. RED ref-store.test.ts: `applyRefUpdates` of `refs/heads/caf\uDCE9`, one row per kind (`set`, `setSymbolic`, `delete`,
   `reflogOnly`, `reflogReplace`), is refused with the data of the refusal. Fails: it writes, or finds nothing to delete
   and succeeds. And a run of `refs/heads/ok` then `refs/heads/caf\uDCE9` leaves `refs/heads/ok` unwritten, as a git
   transaction does (fails: it is written). GREEN: the check.
2. RED: `resolveDirect('refs/heads/caf\uDCE9')` with a loose file at the escaped path is `missing`, no path under
   `refs/heads/` is read. Fails: it answers that file. GREEN: `resolveWithoutPath`. `readReflog` gives `[]` and
   `hasReflog` `false` with a log file at the escaped path. Fails: they read it.
3. RED: `moveReflog` and `copyReflog` with a raw `from`, then a raw `to`: refused, nothing written. Fails: the file moves
   to the escaped path. GREEN: the assertion in each.
4. RED reflog-store.test.ts: `appendReflog` refused; `reflogExists` false and `deleteReflog` a no-op with a file at the
   escaped path. Fails: the file is written, found and removed. GREEN.
5. GUARD: `setSymbolic` of `refs/heads/sym` to `refs/heads/caf\uDCE9` is not refused; part 10 pins the bytes it writes.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/reflog-store.test.ts test/unit/application/primitives/record-ref-update.test.ts test/unit/application/primitives/path-layout.test.ts test/unit/application/primitives/update-ref.test.ts test/unit/application/primitives/ref-store-transaction-prepare.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/internal/loose-ref-name.ts src/application/primitives/path-layout.ts src/application/primitives/reflog-store.ts src/application/primitives/ref-store.ts test/unit/application/primitives/reflog-store.test.ts test/unit/application/primitives/ref-store.test.ts
npx cspell --no-progress src/application/primitives/internal/loose-ref-name.ts src/application/primitives/path-layout.ts src/application/primitives/reflog-store.ts src/application/primitives/ref-store.ts test/unit/application/primitives/reflog-store.test.ts test/unit/application/primitives/ref-store.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs)!: refuse to write a ref whose name has no path on the files backend`

## Part 9 — Readers that keep raw bytes: the text probe, HEAD, ref globs

### Context

Edits `src/application/primitives/internal/fs-probes.ts`, `test/unit/application/primitives/internal/fs-probes.test.ts`,
`src/application/primitives/internal/head-file.ts`, `test/unit/application/primitives/internal/head-file.test.ts`,
`src/domain/refs/ref-glob.ts` and `test/unit/domain/refs/ref-glob.test.ts`.

A text read as UTF-8 loses a raw byte only where it shows U+FFFD, so the bytes are read again only then. This keeps
`readUtf8` as the first call of every reader, and with it every test stub and every read count that exists:

```ts
// fs-probes.ts, below readUtf8IfPresent; internal
/** `text` with each byte outside UTF-8 as its escape. The bytes are read again only for a text that
 *  holds U+FFFD, the one character a lossy read leaves behind. */
const withEscapes = async (fs: FileSystem, path: string, text: string): Promise<string> =>
  text.includes(REPLACEMENT_CHARACTER) ? decodeEscapingInvalid(await fs.read(path)) : text;

/** `readUtf8`, keeping a byte outside UTF-8 as its escape. */
export const readEscapedUtf8 = async (fs: FileSystem, path: string): Promise<string> =>
  withEscapes(fs, path, await fs.readUtf8(path));

/** {@link readUtf8IfPresent}, keeping a byte outside UTF-8 as its escape. */
export const readEscapedUtf8IfPresent = async (fs: FileSystem, path: string): Promise<string | undefined> => {
  const text = await readUtf8IfPresent(fs, path);
  return text === undefined ? undefined : withEscapes(fs, path, text);
};
```

`readEscapedUtf8IfPresent` has its first caller in part 19: add it there, not here.

- head-file.ts: `readViaHandle` `:58` `TEXT_DECODER.decode(…)` → `decodeEscapingInvalid(…)`, the constant goes;
  `readRegularContent` `:84` `await ctx.fs.readUtf8(path)` → `await readEscapedUtf8(ctx.fs, path)`.
- ref-glob.ts `:16`, `:22`, `:29`: `encode` → `encodeEscaped`, for the pattern and the text.

head-file.test.ts drives the two readers by `ino`: the memory adapter reports `ino === 0` and reads whole; a stub with a
real `ino` takes the handle (rows at `:124`, `:167`, `:190`). They stay as they are.

### TDD steps

1. RED fs-probes.test.ts: a file with the bytes `61 e9` reads as `'a\uDCE9'`. Fails: no such export. GREEN: the helper.
   GUARD rows in the same describe: a valid text makes one `readUtf8` and no `read`; a text that really holds `ef bf bd`
   comes back as U+FFFD; a refusal of `readUtf8` propagates as the same object.
2. RED head-file.test.ts: `HEAD` holding `ref: refs/heads/caf\xe9` gives the escape on the handle route, then on the
   whole-file route. Fails: U+FFFD. GREEN: the two edits.
3. RED ref-glob.test.ts: `refs/heads/caf\uDCE9` matches itself and does not match `refs/heads/caf\uDCE8`;
   `caf[\uDCE8-\uDCE9]` matches both. Fails: both names encode to U+FFFD, so the first pattern matches the second name.
   GREEN.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/internal/fs-probes.test.ts test/unit/application/primitives/internal/head-file.test.ts test/unit/application/primitives/internal/repo-state.test.ts test/unit/domain/refs/ref-glob.test.ts test/unit/domain/refs/ref-glob.properties.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/internal/fs-probes.ts test/unit/application/primitives/internal/fs-probes.test.ts src/application/primitives/internal/head-file.ts test/unit/application/primitives/internal/head-file.test.ts src/domain/refs/ref-glob.ts test/unit/domain/refs/ref-glob.test.ts
npx cspell --no-progress src/application/primitives/internal/fs-probes.ts test/unit/application/primitives/internal/fs-probes.test.ts src/application/primitives/internal/head-file.ts test/unit/application/primitives/internal/head-file.test.ts src/domain/refs/ref-glob.ts test/unit/domain/refs/ref-glob.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): read the branch HEAD names with its bytes, as git does`

## Part 10 — packed-refs and symrefs keep the bytes of a name

### Context

Edits `src/application/primitives/ref-store.ts`, `src/application/primitives/reftable-ref-store.ts`,
`test/unit/application/primitives/ref-store.test.ts` and `test/integration/raw-ref-name-interop.test.ts`.

ref-store.ts, readers, `readEscapedUtf8` from ./internal/fs-probes.js:

| Line | Symbol | Edit |
|---|---|---|
| `:878` | `loadPackedRefs` | `await readEscapedUtf8(ctx.fs, path)` |
| `:891` | `readLooseContentAt` | `return await readEscapedUtf8(ctx.fs, path)` |
| `:950` | `resolveFollowed` | the same inside `fromFollowedContent(…)` |
| `:966` | `readRegularLeaf` | `decodeEscapingInvalid(buffer.subarray(0, length))` |
| `:1570` | `readLooseContentOrRefusal` | `raw: await readEscapedUtf8(ctx.fs, path)` |

Writers: `:1958` `applySet`, `:1966` `applySetSymbolic`, `:2238` `dropFromPackedRefs`: `TEXT_ENCODER.encode(…)` →
`encodeEscaped(…)`; `:2635` `packRefs`: `ctx.fs.writeUtf8(path, content)` → `ctx.fs.write(path, encodeEscaped(content))`.
`TEXT_ENCODER` and `TEXT_DECODER` (`:104-105`) go.

The store interface gains one member, which parts 11 and 15 call before the first of several writes:

```ts
/** Refuses the names this backend cannot store: on the files backend, those that have no path. */
readonly assertStorable: (names: ReadonlyArray<RefName>) => void;
```

Files store: `const assertStorable = assertLoosePaths;` (./internal/loose-ref-name.ts, part 8), used by `applyRefUpdates`
too, and added to the returned object. reftable-ref-store.ts: `assertStorable: () => undefined`. `withPseudoRefFiles`
spreads the store: check that the member passes through.

`resolveWithoutPath` (part 8) now finds raw names in `packed-refs`. All reads keep `readUtf8` as their first call, so no
stub in ref-store.test.ts changes.

Interop seed, files, written as bytes because macOS cannot create the refs:

```ts
const packed = `# pack-refs with: peeled fully-peeled sorted \n${one} refs/heads/caf\xe8\n${two} refs/heads/caf\xe9\n${two} refs/heads/other\n`;
writeFileSync(path.join(dir, '.git', 'packed-refs'), Buffer.from(packed, 'latin1'));
```

Pinned, `caf\xe9` in `packed-refs`:

| Command | git, macOS | tsgit after this part |
|---|---|---|
| `pack-refs --all`, delete of `other`, `reflog delete` on `main`, commit on `main` | both names kept | the same `packed-refs` bytes |
| `checkout caf\xe9`, `checkout -` | done, `HEAD` holds `e9` | the same |
| `symbolic-ref refs/heads/sym` to it | done | `updateRef` through it is refused |
| `commit` on it, `update-ref`, `branch`, `tag`, `branch -D` with a raw name | exit 128 or 1 | refused, same refs, index and tree |
| `merge` fast-forward, `reset --hard main` on it | exit 128, 1: tree and index moved, `ORIG_HEAD` written, ref not | the same state |
| a loose `caf\xef\xbf\xbd` at one beside the packed `caf\xe9` at two | two branches | two entries, both kept by `packRefs` |

### TDD steps

1. RED interop, files, `skipIf(!POSIX)`: rows 1, 2 and 6 of the table, compared on `refsOf`, `HEAD` and `packed-refs`
   bytes. Fails: one U+FFFD name twice.
2. RED interop, files, darwin only: rows 3 to 5. git's exit is not 0, tsgit's refusal data is the one above, and `refsOf`,
   `git status --porcelain`, `HEAD` and the presence of `ORIG_HEAD` match. Fails: tsgit does not find `caf\xe9` in
   `packed-refs`, so it answers `BRANCH_NOT_FOUND` or takes `HEAD` for an unborn branch. GUARD, since part 8: `branch` and
   `tag` with a new raw name.
3. RED ref-store.test.ts: `packed-refs` bytes with `caf\xe8` and `caf\xe9` list as two escaped names, each resolves to its
   own id, and `packRefs` writes them back byte for byte. Fails: both read as U+FFFD, two lines with one name. GREEN: the
   `packed-refs` reader and writer. GUARD beside it: a loose regular file at `refs/heads/d` hides the packed
   `refs/heads/d/caf\uDCE9` (`missing`), and `packRefs` neither reads nor removes a file at the escaped path.
4. RED: a delete of `refs/heads/other` drops its line and keeps the two raw ones; `setSymbolic` to a raw target writes
   `e9` and reads back. Fails: U+FFFD. GREEN: `:2238`, `:1966` and the content readers. One row per reader of the table
   above (a loose symref read through the handle, one read whole, one behind a symbolic link, one by the integrity walk).
5. RED: `assertStorable` refuses on the files store and answers nothing on the reftable store. Fails: no such member.
   GREEN.
6. Characterization, linux only, first run on CI Linux: git makes a loose `caf\xe9`; `branch.list` does not list it, and a
   commit with `HEAD` on it is refused with no ref written. The row names the limit ("a loose file whose name is not UTF-8
   is not seen yet"). To run it here, bundle src/index.node.ts with
   `./node_modules/.bin/esbuild … --bundle --platform=node --format=esm --outfile=<tmp>/bundle.mjs`, write the row as a
   plain script beside it in a `mktemp -d` directory, and
   `docker run --rm -v <tmp>:/probe:ro tsgit-linux-git:2.56.1 node /probe/row.mjs`: node_modules holds darwin binaries, so
   vitest cannot run there.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/ref-store-symlinked-refs.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/unit/application/primitives/update-ref.test.ts test/unit/application/primitives/list-worktrees.test.ts test/unit/application/commands/fsck-broken-ref-chain.test.ts test/unit/application/commands/fsck-worktree-heads.test.ts test/unit/application/commands/maintenance.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/packed-refs-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/ref-store.ts src/application/primitives/reftable-ref-store.ts test/unit/application/primitives/ref-store.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/primitives/ref-store.ts src/application/primitives/reftable-ref-store.ts test/unit/application/primitives/ref-store.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs)!: keep the bytes of the names packed-refs lists, as git does`

## Part 11 — Renames refuse before their first write

### Context

Edits `src/application/commands/branch.ts`, `test/unit/application/commands/branch.test.ts`,
`src/application/commands/remote.ts`, `test/unit/application/commands/remote.test.ts` and
`test/integration/raw-ref-name-interop.test.ts`.

`getRefStore(ctx).assertStorable(names)` (part 10) throws on the files backend when a name holds an escape.

- branch.ts `renameBranch` (`:411`): `store.assertStorable([from, to]);` right after `const store = getRefStore(ctx);`,
  before the nested arm. Today the destination is created first, so a refused rename leaves `plain` behind.
- remote.ts `renameTrackingRefs` (`:423`): after `await assertRenamedNamesFree(ctx, renamedNames);`

```ts
const oldNames = resolved.map((entry) => entry.name);   // moved up from below the creates
getRefStore(ctx).assertStorable([...oldNames, ...renamedNames]);
```

The section rename has been written by then (`renameSectionOperations`), as git leaves it: `[remote "up"]` with its old
refspec, `branch.main.remote` still `origin`, exit 128, no ref moved. The value half (`renameValueOperations`) is not
written.

### TDD steps

1. RED interop, files, darwin only: `branch -m caf\xe9 plain`, `branch -m main m\xe9`, `remote rename origin up` against
   git: same refs, same config bytes.
2. RED branch.test.ts, files: `branchRename({ from: 'caf\uDCE9', to: 'plain' })` over a packed raw branch is refused and
   `refs/heads/plain` does not exist. Fails: refused, but `plain` is there. GUARD beside it: `from: 'main', to: 'm\uDCE9'`
   leaves `main` and its log, since the refused create is the first write. And the same with `from: 'q'`,
   `to: 'q/caf\uDCE9'` (the nested arm): `q` and its log are kept. Fails: the nested arm deletes `q`, then the create is
   refused. GREEN: the assertion.
3. RED remote.test.ts, files: `remoteRename({ from: 'origin', to: 'up' })` with a loose `origin/main` and a packed
   `origin/caf\uDCE9`: refused, no ref and no log moved, `[remote "up"]` written with its old `fetch`,
   `branch.main.remote` still `origin`. Fails: the creates are one refused batch, but the log of `origin/main` has moved
   to `up/main` by then (`createDirectTrackingRefs`). GREEN.
4. GUARD interop, reftable: `remote.rename` moves a raw tracking ref as git does, since part 6.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/branch.test.ts test/unit/application/commands/branch-rename-log.test.ts test/unit/application/commands/branch-rename-nested.test.ts test/unit/application/commands/branch-rename-broken-destination.test.ts test/unit/application/commands/remote.test.ts test/integration/raw-ref-name-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/branch.ts test/unit/application/commands/branch.test.ts src/application/commands/remote.ts test/unit/application/commands/remote.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/commands/branch.ts test/unit/application/commands/branch.test.ts src/application/commands/remote.ts test/unit/application/commands/remote.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(branch): refuse a rename whole when a name has no path, as git does`

## Part 12 — Advertisements keep the bytes of a name

### Context

Edits `src/domain/protocol/upload-pack.ts`, `test/unit/domain/protocol/upload-pack.test.ts`,
`src/domain/protocol/v2/ls-refs.ts`, `test/unit/domain/protocol/v2/ls-refs.test.ts`, `src/domain/protocol/v2/fetch.ts` and
`test/unit/domain/protocol/v2/fetch.test.ts`.

| File | Lines | Edit |
|---|---|---|
| upload-pack.ts | `:166`, `:264`, `:423`, `:461` | `TEXT_DECODER.decode(x)` → `decodeEscapingInvalid(x)`; the constant `:23` goes; its encoder stays |
| ls-refs.ts | `:23` `refPrefixLine`, `:27`, `:28` | `TEXT_ENCODER.encode(…)` → `encodeEscaped(…)` |
| | `:109` | `decodeEscapingInvalid(pkt.value.payload)`; both constants `:7-8` go |
| fetch.ts (v2) | `:93`, `:117`, `:133` | `decodeEscapingInvalid(pkt.payload)`; the decoder `:19` goes; its encoder stays |

Imports come from src/domain/objects/encoding.ts. Any `Stryker disable` comment on a deleted constant goes with it. On
main two raw names a byte apart read as one, so v0 fails with `DUPLICATE_REF` and v2 lists one name twice. The interop
rows of a fetch are in part 14, once `FETCH_HEAD` keeps the bytes too.

### TDD steps

1. RED upload-pack.test.ts: a v0 advertisement with `refs/heads/caf\xe8` and `refs/heads/caf\xe9` parses to two escaped
   names. Fails: `DUPLICATE_REF`. Second row: the capability `symref=HEAD:refs/heads/caf\xe9` keeps its byte. GREEN:
   `:166`, `:264`. Rows for `:423` and `:461`: a `shallow`/ACK section line that holds a raw byte is refused with the data
   it has today, with the escape where U+FFFD stood; find the text each one puts in its error and assert it.
2. RED ls-refs.test.ts: a `ref-prefix refs/heads/caf\uDCE9` request line holds `e9`. Fails: `ef bf bd`. A response line
   with a raw name, a raw `symref-target`, parses to escapes. GREEN.
3. RED v2/fetch.test.ts: a `wanted-refs` line with a raw name parses to the escape. Fails: U+FFFD. GREEN.
4. GUARD: the properties beside each suite, unchanged.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/protocol
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/protocol/upload-pack.ts test/unit/domain/protocol/upload-pack.test.ts src/domain/protocol/v2/ls-refs.ts test/unit/domain/protocol/v2/ls-refs.test.ts src/domain/protocol/v2/fetch.ts test/unit/domain/protocol/v2/fetch.test.ts
npx cspell --no-progress src/domain/protocol/upload-pack.ts test/unit/domain/protocol/upload-pack.test.ts src/domain/protocol/v2/ls-refs.ts test/unit/domain/protocol/v2/ls-refs.test.ts src/domain/protocol/v2/fetch.ts test/unit/domain/protocol/v2/fetch.test.ts
npm run check:test-pyramid
```

### Commit
`fix(fetch): read the bytes of the ref names a remote advertises`

## Part 13 — Push and its hook send the bytes of a name

### Context

Edits `src/domain/protocol/receive-pack.ts`, `test/unit/domain/protocol/receive-pack.test.ts`,
`src/adapters/node/node-hook-runner.ts`, `test/unit/adapters/node/node-hook-runner.test.ts` and
`test/integration/raw-ref-name-interop.test.ts`.

- receive-pack.ts: `:49` `updateLine`, `:92-96` `certBodySegments`, `:120-122`: `TEXT_ENCODER.encode(…)` →
  `encodeEscaped(…)`; `:166` → `decodeEscapingInvalid(pkt.payload)`; both constants `:6-7` go.
- node-hook-runner.ts: the `pre-push` hook reads `<local-ref> <oid> <remote-ref> <oid>` lines on stdin, built in
  src/application/commands/push.ts `runPrePushHook`. `:177` `child.stdin.end(request.stdin)` →
  `child.stdin.end(encodeEscaped(request.stdin))`; `HookWritable.end(data: string)` (`:29`) → `end(data: Uint8Array)`. The
  port (`HookRequest.stdin: string`) does not change.

**Existing tests that flip:** receive-pack.test.ts, "Given an ok line whose payload is not valid UTF-8": the name is
`refs/heads/\uDCFF`-like, the escape of the byte the row sends, and the title says "the ref name keeps the byte".
node-hook-runner.test.ts `:15-28` `FakeChild` (`stdinData: Uint8Array | undefined`, `end: (data: Uint8Array)`) and `:233`:
compare with `encode('payload')`.

Interop peer: a bare reftable repository `peer.git` under a `peers` directory, `http.receivepack true`, filled by
`git push --all` and `--tags` from a work repository that holds `caf\xe8` (one), `caf\xe9` (two), `main` (two) and the tag
`v\xe9`; URL `https://example.com/peer.git`; `backendTransport(peers)` and `protocolV2BackendTransport(peers)` of
test/integration/http-backend-transport.ts, given as `{ ...repo.ctx, transport }` to `push` and `fetch` of
src/application/commands/.

### TDD steps

1. RED interop, reftable, `skipIf(!POSIX)`: push of `HEAD:refs/heads/n\uDCE9` and of `:refs/heads/caf\uDCE8`, each against
   git on a twin peer: `refsOf(peer)` equal. Fails before step 3: `PUSH_SRC_REFSPEC_UNMATCHED` or a name written as
   U+FFFD. The row of a plain push needs the config reader and is in part 19.
2. RED interop: a `pre-push` hook `cat > "$GIT_DIR/fed"` receives the same bytes from both tools.
3. RED receive-pack.test.ts: an update of `refs/heads/caf\uDCE9` writes `e9` in its command line, and in the push
   certificate body. Fails: `ef bf bd`. GREEN.
4. RED: the flipped report row, with a second row for `ng`. Fails: U+FFFD. GREEN.
5. RED node-hook-runner.test.ts: stdin `'refs/heads/caf\uDCE9 …\n'` reaches the child as bytes with `e9`. Fails: the
   string is passed on. GREEN.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/domain/protocol/receive-pack.test.ts test/unit/domain/protocol/receive-pack-integration.test.ts test/unit/adapters/node/node-hook-runner.test.ts test/unit/application/commands/push.test.ts test/integration/raw-ref-name-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/domain/protocol/receive-pack.ts test/unit/domain/protocol/receive-pack.test.ts src/adapters/node/node-hook-runner.ts test/unit/adapters/node/node-hook-runner.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/domain/protocol/receive-pack.ts test/unit/domain/protocol/receive-pack.test.ts src/adapters/node/node-hook-runner.ts test/unit/adapters/node/node-hook-runner.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(push): send the bytes of a ref name to the remote and the pre-push hook`

## Part 14 — FETCH_HEAD and bundles keep the bytes of a name

### Context

Edits `src/application/commands/internal/fetch-head.ts`, `test/unit/application/commands/internal/fetch-head.test.ts`,
`src/domain/bundle/parse-bundle-header.ts`, `test/unit/domain/bundle/parse-bundle-header.test.ts` and
`test/integration/raw-ref-name-interop.test.ts`.

- fetch-head.ts: `writeFetchHead` `:97` `ctx.fs.write(fetchHeadPath(ctx), encodeEscaped(content))`; `:112`
  `await readEscapedUtf8(ctx.fs, path)` (src/application/primitives/internal/fs-probes.ts, part 9).
- parse-bundle-header.ts: `:20-22` `const byteLength = (s: string): number => encodeEscaped(s).length;`, `HEADER_ENCODER`
  goes; `:162` and `:205` `new TextDecoder().decode(x)` → `decodeEscapingInvalid(x)`. `byteLength` finds where the pack
  starts, so the encoder and the decoder must be the inverse of each other: with the decoder alone, each raw byte moves
  the pack offset by two.

Pinned: `FETCH_HEAD` holds `branch 'caf\xe9' of https://example.com/peer`; a fetch from the peer of part 13 into reftable
stores `origin/caf\xe8`, `origin/caf\xe9`, `origin/main` and the tag `v\xe9`.

### TDD steps

1. RED interop, reftable, `skipIf(!POSIX)`, for v0 and v2: `fetch` leaves the refs and the `FETCH_HEAD` git leaves
   (`FETCH_HEAD` differs in the URL only: use the same URL through `url.<peer path>.insteadOf` for git); a second `fetch`
   with nothing new changes nothing. Fails before step 3: `FETCH_HEAD` holds U+FFFD.
2. RED interop: `bundle.listHeads` gives the escapes of a bundle git makes with `--all`. Fails: U+FFFD. GUARD beside it:
   git reads the heads of a bundle tsgit makes, since part 6.
3. RED fetch-head.test.ts: `writeFetchHead` then the bytes hold `e9`; read back, the note holds the escape. Fails:
   `ef bf bd`. GREEN.
4. RED parse-bundle-header.test.ts: a v2 header with two raw names and a raw prerequisite comment, followed by the bytes
   `PACK`: names, comment and `packOffset` are exact. Fails: U+FFFD, and the offset stands past the pack. GREEN: the three
   sites together. Second row for `:205`, the prefix reader, with a header cut inside a character.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/internal/fetch-head.test.ts test/unit/domain/bundle test/unit/application/commands/bundle-list-heads.test.ts test/unit/application/commands/bundle-verify.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/fetch-head-interop.test.ts test/integration/bundle-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/internal/fetch-head.ts test/unit/application/commands/internal/fetch-head.test.ts src/domain/bundle/parse-bundle-header.ts test/unit/domain/bundle/parse-bundle-header.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/commands/internal/fetch-head.ts test/unit/application/commands/internal/fetch-head.test.ts src/domain/bundle/parse-bundle-header.ts test/unit/domain/bundle/parse-bundle-header.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(fetch): keep the bytes of a ref name in FETCH_HEAD and in a bundle`

## Part 15 — A fetch the store cannot hold writes FETCH_HEAD and no ref

### Context

Edits `src/application/commands/fetch.ts`, `test/unit/application/commands/fetch.test.ts` and
`test/integration/raw-ref-name-interop.test.ts`.

```
now     prune -> store map -> backfill tags -> store them -> FETCH_HEAD -> remote HEAD
after   prune -> backfill tags -> FETCH_HEAD -> judge raw names -> store map -> store backfill -> remote HEAD -> throw a held prune refusal
```

`applyRefsAndBuildResult` (about `:437`):

```ts
const pruned = opts.prune === true ? await pruneByRequest(ctx, request, refMap) : NOTHING_PRUNED;
const backfill = fetched.followTags ? await backfillTags(ctx, fetched) : [];
const fetchHeadText = await fetchHeadContent(ctx, [refMap, backfill], fetchHeadUrl(url));
await writeFetchHead(ctx, fetchHeadText);
const raw = await rawNamesToWrite(ctx, remote, [...refMap, ...backfill]);
getRefStore(ctx).assertStorable(raw);
const updated = await applyRemoteRefs(ctx, remote, refMap);
const backfilled = backfill.length > 0 ? await applyRemoteRefs(ctx, remote, backfill) : [];
if (followsRemoteHead(request)) await setRemoteHead(ctx, remote.name, fetched.advertisement);
if (pruned.refusal !== undefined) throw pruned.refusal;
```

The result takes `prunedRefs: pruned.refs`. If the function passes 20 lines, move the first four statements into a helper
that returns `{ pruned, backfill }`.

**Trap.** `backfillTags` reads the local refs, and now runs before the map is stored: without a correction a tag of the
map is backfilled a second time (two `FETCH_HEAD` lines, two updates). It takes `fetched` instead of the advertisement and
counts the map's targets as held:

```ts
// Computed before the map is stored, so its own targets count as held.
const refs = new Set([...local.refs, ...refMap.flatMap(({ target }) => target ?? [])]);
const arrived = findNonLocalTags(advertisement.refs, [], { ...local, refs }).filter((entry) => local.objects.has(entry.source.id));
```

`applyRemoteRef` (`:707`) splits into a judgement without a write, and the write:

```ts
/** What a fetch does with one mapped ref: nothing more to write, or a store under `action`. */
type RefPlan =
  | { readonly kind: 'settled'; readonly update: FetchUpdate }
  | {
      readonly kind: 'store';
      readonly move: RefMove & { readonly oldId: ObjectId | undefined };
      readonly action: FetchReflogAction;
    };

const planRemoteRef = async (ctx: Context, remote: FetchRemote, entry: MappedRef, name: RefName): Promise<RefPlan> => {
  const newId = entry.source.id;
  const source = entry.source.name as RefName;
  const oldId = await readExistingRef(ctx, name);
  const move = { name, source, oldId, newId };
  if (oldId === undefined) return { kind: 'store', move, action: storingAction(source) };
  if (oldId === newId) return { kind: 'settled', update: { ...move, oldId, status: 'ok' } };
  const judgement = await judgeUpdate(ctx, entry, name, oldId, remote.forcedUpdates);
  if (judgement.kind === 'update') return { kind: 'store', move, action: judgement.action };
  const { rejection } = judgement;
  return { kind: 'settled', update: { ...move, oldId, status: 'rejected', rejection } };
};

const applyRemoteRef = async (/* unchanged signature */) => {
  const plan = await planRemoteRef(ctx, remote, entry, name);
  if (plan.kind === 'settled') return plan.update;
  return storeUpdate(ctx, remote.reflogAction, plan.move, plan.action);
};

/** The names holding a raw byte that this fetch would write: the ones a store may refuse. */
const rawNamesToWrite = async (
  ctx: Context,
  remote: FetchRemote,
  refMap: ReadonlyArray<MappedRef>,
): Promise<ReadonlyArray<RefName>> => {
  const names: RefName[] = [];
  for (const entry of refMap) {
    if (entry.target === undefined || !hasEscapedBytes(entry.target)) continue;
    const name = entry.target as RefName;
    if ((await planRemoteRef(ctx, remote, entry, name)).kind === 'store') names.push(name);
  }
  return names;
};
```

`prune` (`:784`) returns what it did, and holds the one refusal git reports and carries on after:

```ts
/** What a prune deleted, and the refusal of a name the store cannot delete, held until the
 *  fetched refs are stored: git reports it, stores them and exits 1. */
interface Pruned {
  readonly refs: ReadonlyArray<RefName>;
  readonly refusal?: unknown;
}
const NOTHING_PRUNED: Pruned = { refs: [] };

try {
  await deleteRefs(ctx, stale, { reflogMessage: FETCH_PRUNE_REFLOG });
} catch (refusal) {
  if (errorDataCode(refusal) !== 'UNSUPPORTED_OPERATION') throw refusal;
  return { refs: [], refusal };
}
return { refs: stale };
```

Pinned with git 2.56.1 on macOS, files backend, the peer of part 13:

| Fetch | git | tsgit |
|---|---|---|
| raw names new | no ref stored, `main` included; `FETCH_HEAD` lists all; exit 255 | refused, the same state |
| raw names up to date (after a clone) | done | done |
| `--prune`, `caf\xe8` gone, `main` moved | nothing pruned, `main` stored, `FETCH_HEAD` written, exit 1 | the same, then the refusal |

Unit fixture: fetch.test.ts, describe "fetch — FETCH_HEAD and command-line refspecs" (`:2985`), whose
`arrange(config, names)` advertises names over one commit, and `fetchHead(ctx)`. A raw ref already there is a
`packed-refs` line written as bytes with `ctx.fs.write`.

### TDD steps

1. RED interop: files, darwin only, the three rows of the table. Fails: `FETCH_HEAD` is not written on a refusal. GUARD
   beside it: reftable, `skipIf(!POSIX)`, `fetch --prune` prunes the raw name as git does.
2. RED: names `refs/heads/main` and `refs/heads/caf\uDCE9`, files: `fetch` is refused (whole data),
   `refs/remotes/origin/main` does not exist, `FETCH_HEAD` holds both lines with the byte `e9`. Fails: no `FETCH_HEAD`,
   and one of the refs may be stored. GREEN: the new order, `planRemoteRef`, `rawNamesToWrite`.
3. GUARD, written before the GREEN of step 2: a tag of the map is listed once in `FETCH_HEAD` and once in `updatedRefs`.
   The describe's rows on the words `tag v1` see it too. The correction of `backfillTags` is part of that GREEN and keeps
   them green.
4. GUARD: a raw ref already up to date does not stop the fetch; a raw ref whose update is rejected (not a fast-forward, no
   force) is reported in `updatedRefs`, and the others are stored.
5. RED: `prune: true` with a packed stale `origin/caf\uDCE8` and a loose stale `origin/old`: neither is deleted, `main` is
   stored, `FETCH_HEAD` is written, the refusal comes last. Fails: the refusal stops the fetch before the store. GREEN:
   `Pruned`. GUARD: any other failure of the delete (a held lock on `origin/old`) still stops the fetch at once, with its
   own data.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/fetch.test.ts test/unit/application/commands/fetch-missing.test.ts test/unit/application/commands/internal/fetch-head.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/fetch-head-interop.test.ts test/integration/pull-fetch-head-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/fetch.ts test/unit/application/commands/fetch.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/commands/fetch.ts test/unit/application/commands/fetch.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(fetch): store no ref when one of them has no path, after writing FETCH_HEAD`

## Part 16 — An update kind for the refs of a new repository

### Context

Edits `src/application/primitives/ref-store.ts`, `src/application/primitives/internal/transaction-names.ts`,
`src/application/primitives/reftable-ref-store.ts`, `src/application/primitives/reftable-transaction.ts`,
`test/unit/application/primitives/ref-store.test.ts` and `test/unit/application/primitives/reftable-ref-store.test.ts`.

git's clone writes the fetched refs straight to `packed-refs`, so a raw name needs no path. The new kind does that only
for the names that need it.

```ts
// ref-store.ts, union RefUpdate (:333 on)
| { readonly kind: 'import'; readonly name: RefName; readonly id: ObjectId; readonly reflog?: ReflogAppend }

/** Every update but an import, which only a new repository receives. */
export type OrdinaryUpdate = Exclude<RefUpdate, { kind: 'import' }>;

type ImportUpdate = Extract<RefUpdate, { kind: 'import' }>;
/** An import that only `packed-refs` can hold. */
const isPackedImport = (update: RefUpdate): update is ImportUpdate =>
  update.kind === 'import' && !hasLoosePath(update.name);

// internal/transaction-names.ts
/** `update` for a backend that has a place for its name: an import is then an ordinary write. */
export const asOrdinary = (update: RefUpdate): OrdinaryUpdate =>
  update.kind === 'import' ? { ...update, kind: 'set' } : update;
```

```ts
// applyRefUpdates, files store
const packedOnly = updates.filter(isPackedImport);
const others = updates.filter((update) => !isPackedImport(update)).map(asOrdinary);
assertStorable(others.map(({ name }) => name));
await assertTransactionPrepares(updates.map(asOrdinary));   // every name, so a clash between the two halves is refused
await importPacked(packedOnly);
for (const run of toUpdateRuns(others)) { … }

/** Merges `imports` into `packed-refs` in one rewrite, with no log: a clone's refs whose name
 *  has no path, as git's clone writes every ref it fetched. */
async function importPacked(imports: readonly ImportUpdate[]): Promise<void> {
  if (imports.length === 0) return;
  const added = await boundedMapFor(ctx, 'ioBound', imports, ({ name, id }) =>
    buildPackedEntry({ name, value: { kind: 'direct', id } }),
  );
  const names = new Set(imports.map(({ name }) => name));
  await withLockFile(ctx, packedRefsPath(commonGitDir(ctx)), packedRefsLocked, async (commit) => {
    const kept = (await loadPackedRefs()).entries.filter(({ name }) => !names.has(name));
    const entries = [...kept, ...added];
    await commit(encodeEscaped(serializePackedRefs({ entries, peeling: 'fully', sorted: true })));
  });
  packedCache = undefined;
}
```

`toUpdateRuns`, `assertNoRunRepeatsAName`, `assertTransactionPrepares`, `applyOne` and the `'one'` arm of `UpdateRun` take
`OrdinaryUpdate` where they took `RefUpdate`: the compiler lists them. `withLockFile` is used the same way by
`applyDeletes`. Reftable: `applyRefUpdates` calls `applyReftableUpdates(ctx, updates.map(asOrdinary))`, and
`ReftableInternalUpdate` (reftable-transaction.ts `:147`) becomes `OrdinaryUpdate | ReflogMergeUpdate | ReflogCopyUpdate`.

### TDD steps

1. RED ref-store.test.ts: an import of `refs/remotes/origin/main`, `refs/remotes/origin/caf\uDCE9` and `refs/tags/v\uDCE9`
   (an annotated tag) writes `main` loose with its log, and one `packed-refs` with the two others sorted by byte, the tag
   with its `^` line, header `# pack-refs with: peeled fully-peeled sorted `; no log for the two; each resolves. Fails: no
   such kind. And a `packed-refs` that holds `refs/heads/a` and `refs/tags/v\uDCE9` keeps the first and replaces the
   second; and imports of `refs/heads/a` and `refs/heads/a/\uDCE9` are refused with the name-conflict data and nothing is
   written. GREEN: the code above.
2. GUARD: a held `packed-refs.lock` refuses with `packedRefsLocked`'s data and no loose ref is written, since the packed
   half goes first.
3. RED reftable-ref-store.test.ts: an import of a raw name writes the ref and its log, as a `set` does. Fails: the
   transaction has no arm for the kind. GREEN: `asOrdinary`.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/ref-store-transaction-names.test.ts test/unit/application/primitives/ref-store-transaction-prepare.test.ts test/unit/application/primitives/reftable-ref-store.test.ts test/unit/application/primitives/reftable-transaction.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/ref-store.ts src/application/primitives/internal/transaction-names.ts src/application/primitives/reftable-ref-store.ts src/application/primitives/reftable-transaction.ts test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/reftable-ref-store.test.ts
npx cspell --no-progress src/application/primitives/ref-store.ts src/application/primitives/internal/transaction-names.ts src/application/primitives/reftable-ref-store.ts src/application/primitives/reftable-transaction.ts test/unit/application/primitives/ref-store.test.ts test/unit/application/primitives/reftable-ref-store.test.ts
npm run check:test-pyramid
```

### Commit
`refactor(refs): let a store take the refs of a new repository in one update`

## Part 17 — A clone packs the refs whose name has no path

### Context

Edits `src/application/commands/clone.ts`, `test/unit/application/commands/clone.test.ts` and
`test/integration/raw-ref-name-interop.test.ts`.

`writeFetchedRefs` (`:276`) writes each ref with `writeRef` (`:320`). The remote-tracking refs and the tags become one
batch of `import` updates (part 16), applied after the loop; the local branch of `HEAD` stays a `writeRef`.

```ts
/** A fetched ref on its way into the new repository, its target verified. */
const importOf = async (ctx: Context, name: RefName, id: ObjectId, reflogUrl: string): Promise<RefUpdate> => {
  await assertRefTargetValid(ctx, name, id);
  return { kind: 'import', name, id, reflog: clonedRefLog(ctx, id, reflogUrl) };
};

const clonedRefLog = (ctx: Context, id: ObjectId, reflogUrl: string): ReflogAppend => ({
  oldId: zeroOid(ctx.hashConfig),
  newId: id,
  message: cloneFrom(reflogUrl),
});
```

In the loop: `imports.push(await importOf(ctx, remoteRef, ref.id, reflogUrl))` and the same for `tagRef`; after it
`await getRefStore(ctx).applyRefUpdates(imports)`; `written` and the result keep their order. `writeRef` uses
`clonedRefLog` too. The function is past 20 lines today: extract the per-ref branch if you touch it more than this.

| Clone from the peer of part 13, files | git | tsgit |
|---|---|---|
| `HEAD` on `main` | works on both hosts, the raw names are in `packed-refs` | works; raw names packed, the others loose as today |
| `HEAD` on `caf\xe9` | macOS: exit 128, the directory is cleaned | refused, nothing left behind |

### TDD steps

1. RED interop, files, `skipIf(!POSIX)`: `clone` then `refsOf` equals git's, and a second `fetch` with nothing new
   succeeds. Fails: the clone is refused. GUARD beside it: the same on reftable; files, darwin only, a raw remote `HEAD`
   fails in both tools.
2. RED clone.test.ts, files: an advertisement of `refs/heads/main` (`HEAD`), `refs/heads/caf\uDCE9` and
   `refs/tags/v\uDCE9` clones; `fetchedRefs` holds the escapes; `packed-refs` lists the two raw names and
   `refs/remotes/origin/main` is loose. Fails: `UNSUPPORTED_OPERATION`. GREEN. The remote of the suite is
   `buildCloneRemote({ capabilities, refs })` with `buildPackFromSingleCommit`.
3. GUARD: the existing rows on logs and `fetchedRefs` order hold with one batch in place of one write per ref; the
   reftable form is the interop row.
4. GUARD: `symref=HEAD:refs/heads/caf\uDCE9` is refused with the refusal data, and the target directory is left as a
   failed clone leaves it today.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/clone.test.ts test/integration/raw-ref-name-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/clone.ts test/unit/application/commands/clone.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/commands/clone.ts test/unit/application/commands/clone.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(clone): pack the refs whose name is not UTF-8, as git does`

## Part 18 — Config writes keep the bytes of the file

### Context

Edits `test/integration/raw-ref-name-interop.test.ts`, `src/application/primitives/update-config.ts`,
`test/unit/application/primitives/update-config.test.ts`, `src/application/primitives/update-config-sections.ts`,
`test/unit/application/primitives/update-config-sections.test.ts` and
`test/unit/application/commands/sparse-checkout.test.ts`.

- update-config.ts, five writes: `:432`, `:578` (`updated`), `:641`, `:708`, `:738` (`after`): `ctx.fs.writeUtf8(path, x)`
  → `ctx.fs.write(path, encodeEscaped(x))`.
- update-config-sections.ts: the writes `:260`, `:291`, the same; `readConfigText` `:223` `await ctx.fs.readUtf8(path)` →
  `await readEscapedUtf8(ctx.fs, path)` (./internal/fs-probes.ts, part 9), inside the same `try`. Every rewrite reads its
  text through it.

**Existing test that changes its spy:** sparse-checkout.test.ts `:116-120` `spyConfigWrites` spies `writeUtf8`; it spies
`write` now (comment and `vi.spyOn(ctx.fs, 'write')`). Its row "the mode is recorded in the config" fails otherwise, and
its rows that expect 0 writes would pass for nothing.

### TDD steps

1. RED interop, `BACKENDS`, every host: `config.set` of `core.x` over a config holding `[branch "caf\xe9"]` and
   `name = J\xe9` leaves the file git's `config core.x 1` leaves. Fails: `ef bf bd`. GREEN with steps 2 and 3.
2. RED update-config.test.ts: a value given as `'J\uDCE9'` is written as `4a e9`, one row per exported write function that
   ends at one of the five sites and takes a value. Fails: `ef bf bd`. GREEN: the five writes.
3. RED update-config.test.ts: over the file of step 1, a write of another key keeps every other byte. Fails: the reader
   has turned them into U+FFFD. GREEN: `readConfigText`.
4. RED update-config-sections.test.ts: a rename and a removal of the section `caf\uDCE9` leave the other raw bytes of the
   file. Fails: the section is found since step 3, and the write turns the others into `ef bf bd`. GREEN: `:260`, `:291`.
5. GUARD: a file with a leading byte order mark, or a real U+FFFD, is rewritten with the same bytes.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/update-config.test.ts test/unit/application/primitives/update-config.properties.test.ts test/unit/application/primitives/update-config-sections.test.ts test/unit/application/commands/sparse-checkout.test.ts test/unit/application/commands/branch-tracking.test.ts test/unit/repository/repository.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/config-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check test/integration/raw-ref-name-interop.test.ts src/application/primitives/update-config.ts test/unit/application/primitives/update-config.test.ts src/application/primitives/update-config-sections.ts test/unit/application/primitives/update-config-sections.test.ts test/unit/application/commands/sparse-checkout.test.ts
npx cspell --no-progress test/integration/raw-ref-name-interop.test.ts src/application/primitives/update-config.ts test/unit/application/primitives/update-config.test.ts src/application/primitives/update-config-sections.ts test/unit/application/primitives/update-config-sections.test.ts test/unit/application/commands/sparse-checkout.test.ts
npm run check:test-pyramid
```

### Commit
`fix(config): keep the raw bytes of the config file a write leaves alone`

## Part 19 — Config reads give a raw byte as its escape

### Context

Edits `src/application/primitives/internal/fs-probes.ts`, `src/application/primitives/config-read.ts`,
`test/unit/application/primitives/config-read.test.ts`, `src/application/primitives/config-scoped-read.ts`,
`test/unit/application/primitives/config-scoped-read.test.ts` and `test/integration/raw-ref-name-interop.test.ts`.

- config-read.ts `:738` `readRawConfig`, `:833`, `:2701`: `await ctx.fs.readUtf8(path)` →
  `await readEscapedUtf8(ctx.fs, path)`.
- fs-probes.ts: add `readEscapedUtf8IfPresent` (its text is in part 9); config-scoped-read.ts `:19`, `:133`:
  `readUtf8IfPresent` → `readEscapedUtf8IfPresent`.

The first call stays `readUtf8` (or `tryReadUtf8`), so the stubs and spies of config-read.test.ts, pack-registry.test.ts,
read-index.test.ts, read-object.test.ts and repository.test.ts, which count reads, do not change.

Pinned: with `[user] name = J\xe9`, git writes the author as `J\xc3\xa9` in the commit and `J\xe9` in the log. The commit
writer converts already; only the config text was lossy. `git checkout caf\xe9` and `git branch --track` write
`[branch "caf\xe9"]`.

### TDD steps

1. RED interop, `BACKENDS`, every host: `commit --allow-empty` under `name = J\xe9` gives git's commit bytes and log line.
   Fails: `ef bf bd`.
2. RED interop, reftable, `skipIf(!POSIX)`: on the raw branch with its upstream configured by git, `push` with no refspec
   and `pull` act on `caf\xe9` of the peer of part 13; compared on the peer's refs. Fails before step 3: no upstream
   found.
3. RED config-read.test.ts: `readConfig` over the bytes `[branch "caf\xe9"]\n\tmerge = refs/heads/caf\xe9\n` gives a
   branch entry under `'caf\uDCE9'`. Fails: `caf` and U+FFFD. GREEN: `:738`. A row for each of the other two sites: find
   the caller of `:833` and `:2701` and assert what each one returns or refuses with.
4. RED config-scoped-read.test.ts: `user.name` reads `'J\uDCE9'` where the file system has `tryReadUtf8`, and where it has
   not. Fails: U+FFFD. GREEN. GUARD: a missing file is still no refusal, with one call.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/primitives/config-read.test.ts test/unit/application/primitives/config-scoped-read.test.ts test/unit/application/primitives/config-scoped-read-untrusted.test.ts test/unit/application/primitives/internal/fs-probes.test.ts test/unit/application/primitives/pack-registry.test.ts test/unit/application/primitives/read-index.test.ts test/unit/application/primitives/read-object.test.ts test/integration/raw-ref-name-interop.test.ts test/integration/config-interop.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/primitives/internal/fs-probes.ts src/application/primitives/config-read.ts test/unit/application/primitives/config-read.test.ts src/application/primitives/config-scoped-read.ts test/unit/application/primitives/config-scoped-read.test.ts test/integration/raw-ref-name-interop.test.ts
npx cspell --no-progress src/application/primitives/internal/fs-probes.ts src/application/primitives/config-read.ts test/unit/application/primitives/config-read.test.ts src/application/primitives/config-scoped-read.ts test/unit/application/primitives/config-scoped-read.test.ts test/integration/raw-ref-name-interop.test.ts
npm run check:test-pyramid
```

### Commit
`fix(config): give a config byte that is not UTF-8 as its escape`

## Part 20 — State files and a submodule's HEAD keep the bytes of a name

### Context

Edits `src/application/commands/internal/rebase-state.ts`, `test/unit/application/commands/internal/rebase-state.test.ts`,
`src/application/commands/internal/checked-out-branches.ts`,
`test/unit/application/commands/internal/checked-out-branches.test.ts`,
`src/application/primitives/internal/gitlink-head.ts` and
`test/unit/application/primitives/internal/gitlink-head.test.ts`.

- rebase-state.ts `readRebaseProgress` `:451`: `await readEscapedUtf8(ctx.fs, file(ctx, 'head-name'))`, then `.trimEnd()`.
  The writer keeps escapes already.
- checked-out-branches.ts `readOptionalText` `:30`: `return await readEscapedUtf8(ctx.fs, path);` inside the same `try`.
  It reads the head-name file of either rebase directory, and `BISECT_START`.
- gitlink-head.ts `fileOf` `:239`: `decodeEscapingInvalid(bytes)`. `TEXT_DECODER` stays for `:199` and `:201`.

`readEscapedUtf8` is in src/application/primitives/internal/fs-probes.ts. rebase-state.ts also imports `readEscapedText`,
which reads bytes first: do not use it here, tests stub `readUtf8`. `RebaseProgress.headName` feeds the ref a finished
rebase moves: with U+FFFD it moved another branch.

### TDD steps

1. RED rebase-state.test.ts: `head-name` with the bytes `refs/heads/caf\xe9\n` gives `'refs/heads/caf\uDCE9'`. Fails:
   U+FFFD. GREEN.
2. RED checked-out-branches.test.ts: a rebase and a bisect started on `caf\xe9` hold `refs/heads/caf\uDCE9` (one row per
   file). Fails: U+FFFD, so `branch.delete` of it is allowed. GREEN.
3. RED gitlink-head.test.ts: a submodule `HEAD` naming `refs/heads/caf\xe9`, whose ref is in the submodule's
   `packed-refs`, resolves to its commit. Fails: no commit. GREEN.
4. GUARD: the row "Given a state file that cannot be read for a reason other than absence" still sees its own refusal.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/internal/rebase-state.test.ts test/unit/application/commands/internal/checked-out-branches.test.ts test/unit/application/primitives/internal/gitlink-head.test.ts test/unit/application/primitives/internal/gitlink-ref-storage.test.ts
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/internal/rebase-state.ts test/unit/application/commands/internal/rebase-state.test.ts src/application/commands/internal/checked-out-branches.ts test/unit/application/commands/internal/checked-out-branches.test.ts src/application/primitives/internal/gitlink-head.ts test/unit/application/primitives/internal/gitlink-head.test.ts
npx cspell --no-progress src/application/commands/internal/rebase-state.ts test/unit/application/commands/internal/rebase-state.test.ts src/application/commands/internal/checked-out-branches.ts test/unit/application/commands/internal/checked-out-branches.test.ts src/application/primitives/internal/gitlink-head.ts test/unit/application/primitives/internal/gitlink-head.test.ts
npm run check:test-pyramid
```

### Commit
`fix(rebase): move the branch a rebase started on, whatever bytes its name holds`

## Part 21 — The first branch, and names in substituted text

### Context

Edits `src/application/commands/internal/bootstrap.ts`, `test/unit/application/commands/internal/bootstrap.test.ts`,
`src/domain/pretty/decorations.ts`, `test/unit/domain/pretty/decorations.test.ts`, `src/domain/pretty/user-format.ts` and
`test/unit/domain/pretty/user-format.test.ts`.

Three writers of a name still encode with `TextEncoder`, so an escape becomes `ef bf bd`:

- bootstrap.ts `:78`: `ctx.fs.writeUtf8(…/HEAD, …)` → `writeEscapedText(ctx, …/HEAD, …)` of
  src/application/primitives/internal/escaped-text-file.ts. It serves `init` and `clone`.
- decorations.ts `nameBytes` `:38`: `encoder.encode(shortName(name))` → `encodeEscaped(shortName(name))`; `encoder` stays
  for the constants.
- user-format.ts `evalDescribe` `:428`: `encodeUtf8(env.describe ?? '')` → `encodeEscaped(…)`; `encodeUtf8` (`:430`) has
  no other use and goes.

Probed with git 2.56.1, a tag and a branch `caf\xe9` on `HEAD`:

```
git archive HEAD of  $Format:%D|%(describe:tags)$   HEAD -> main, tag: caf\xe9, caf\xe9|caf\xe9
git init -b caf\xe9, both backends                  exit 0; files: HEAD is  ref: refs/heads/caf\xe9
```

### TDD steps

1. RED bootstrap.test.ts: `bootstrapRepository(ctx, { initialBranch: 'caf\uDCE9', bare: false })` writes
   `ref: refs/heads/caf\xe9\n` as bytes. Fails: `ef bf bd`. GREEN.
2. RED decorations.test.ts: a branch and a tag with an escape render with `e9`. Fails: `ef bf bd`. GREEN.
3. RED user-format.test.ts, beside the `DESCRIBED` rows (`:1148`): `describe: 'caf\uDCE9-2-g38096f7'` renders with `e9`.
   Fails: `ef bf bd`. GREEN.
4. GUARD: the existing rows of the three suites.

### Gate
```bash
set -eo pipefail
npx vitest run test/unit/application/commands/internal/bootstrap.test.ts test/unit/application/commands/init.test.ts test/unit/domain/pretty
npx tsc --noEmit -p tsconfig.json
./node_modules/.bin/biome check src/application/commands/internal/bootstrap.ts test/unit/application/commands/internal/bootstrap.test.ts src/domain/pretty/decorations.ts test/unit/domain/pretty/decorations.test.ts src/domain/pretty/user-format.ts test/unit/domain/pretty/user-format.test.ts
npx cspell --no-progress src/application/commands/internal/bootstrap.ts test/unit/application/commands/internal/bootstrap.test.ts src/domain/pretty/decorations.ts test/unit/domain/pretty/decorations.test.ts src/domain/pretty/user-format.ts test/unit/domain/pretty/user-format.test.ts
npm run check:test-pyramid
```

### Commit
`fix(refs): write the bytes of a ref name in a new HEAD and in archived text`
