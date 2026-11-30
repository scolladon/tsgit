<!-- cspell:ignore copiesx ignoresubmodules nosuchrev pgrep unstored -->
# Plan — diff-driver-config-lazy-read

> Source: design doc docs/design/diff-driver-config-lazy-read.md · Rulings ADR-1288 … ADR-1295,
> DOCTRINE D-5 … D-8.
> 18 parts. Parts 1–12 are Half A (D16: the diff config classes). Parts 13–17 are Half B
> (status rename pairing). Part 18 is docs. The design's outline (PA1–PA5, PB1–PB4, PD1) was
> re-cut to the 6-file / 5-cycle ceiling. PA5's interop suite has no part of its own: each
> wiring part adds its own rows to it. PB4's interop and bench go to the parts whose
> behaviour they pin.

## Shared facts (every part reads this first)

**Conventions (binding).** Tests split Given/When/Then across describe/it
(`describe('Given …')` > `describe('When …')` > `it('Then …')`, or the 2-level
`describe('Given …, When …')` > `it('Then …')` when one expectation sits under the When).
AAA bodies with `// Arrange` / `// Act` / `// Assert` comments. The system under test is bound
to `sut`. Assert errors with try/catch and check `.data` fields (`code`, `key`, `source`,
`value` / `line` / `reason`), never `toThrow(Class)` alone. One test per guard, so each arm of
an `||` gets its own test. No call-count spies (repo lesson 011): prove "memo untouched" or
"not called" through an observable result. No `@ts-ignore`, `biome-ignore`, `v8 ignore`,
`stryker-disable` or any other suppression comment. No phase, ADR, backlog or part ids in
source or test code. No swallowed errors. Small functions (<20 lines), early returns, no
nesting deeper than 2, named constants.

**Tools.** Part implementers have no MCP tools (no serena, no graft). Use the paths, symbols and
line hints below. Line numbers are as of the plan's base (main a9c5bcd5 plus the design and ADR
commits); re-anchor them with `grep -n` when an earlier part has moved them.

**Gate hazards.**
- Never read a gate through a pipe. Run it, then check `$?` on its own line.
- wireit caches `check:types` and `check:spelling`. If a result looks stale, `rm -rf .wireit`, or
  run `npx tsc --noEmit -p tsconfig.json` and `npx cspell --no-progress <files>` directly.
- Never re-sort `cspell.json`. Add a new word to its `words` list at the end, or to the file's
  `cspell:ignore` header.
- The rtk hook rewrites some commands (`npx vitest --version` runs the whole suite). Use
  `./node_modules/.bin/<tool>` for one-off tool calls.
- Integration tests run only where git is available: each `describe` uses
  `describe.skipIf(!GIT_AVAILABLE)` (or the file's existing pattern). Probes of git go through
  `test/integration/interop-helpers.ts`: `GIT_AVAILABLE`, `git(dir, …args)`,
  `runGit(args, { env })`, `runGitEnv()` (the scrubbed `SAFE_ENV`), and
  `tryRunGitWithExit(args, { env })` → `{ stdout, stderr, exitCode }`.
- A probe that writes config or repository state runs in a `mktemp -d` throwaway, never in the
  worktree.

**Pin protocol.** Some parts start with a pin step for a row the design derived from source
and did not pin (§A5 bullet "Derived from source"). Run the probe against git 2.56.1 in a
throwaway, with scrubbed `GIT_*`, `GIT_CONFIG_NOSYSTEM=1`, an isolated `HOME`, `LANG=C` and
signing off, then commit the pin as an interop row. If git disagrees with the design's
expectation, do NOT wire that row. Stop, commit what is green, and hand back a blocker
`{ unit: '<part>/<row>', reason: '<git exit + stderr vs expected>', options: ≤3 }`. A row that
disagrees reopens §A4, which is the session's call.

**Config fragments** (design §Context): `DRV` = `[diff "foo"]\n\tbinary = maybe`;
`REN` = `[diff]\n\trenames = maybe`; `IC` = `[core]\n\tignorecase = maybe`.
Each class also has a key that main's eager gate does not refuse. That key gives a true RED
before its wiring:

| Class | RED key (main passes it) | Expected refusal |
|---|---|---|
| userdiff | `[diff "foo"]\n\talgorithm` (valueless, K1) | `CONFIG_MISSING_VALUE { key: 'diff.foo.algorithm', source, line }` |
| blame | `[diff]\n\talgorithm = bogus` (K11) | `CONFIG_UNKNOWN_VALUE { key: 'diff.algorithm', value: 'bogus', source, line }` |
| basic | `[diff]\n\trenamelimit = abc` (K4) | `CONFIG_BAD_NUMERIC_VALUE { key: 'diff.renamelimit', value: 'abc', reason: 'invalid unit', source }` |
| ui | `REN` | `CONFIG_BAD_BOOLEAN_VALUE { key: 'diff.renames', value: 'maybe', source }` |
| status | `[status]\n\trenames = maybe` (O23) and `REN` | `CONFIG_BAD_BOOLEAN_VALUE { key: 'status.renames' / 'diff.renames', … }` |

Until Part 12, `DRV` is still refused by every verb through the eager gate. So in Parts 5–11 a
`DRV` row is a GUARD, and a RED row uses the class's RED key.

**Shared test files (created once, extended by later parts).**
- Unit, per command: test/unit/application/commands/diff-config-classes.test.ts (created in
  Part 5). Its helpers, defined once at the top:
  - `seededRepo()`: `createMemoryContext()` (src/adapters/memory/memory-adapter.ts), `init`,
    write `a` = `1\n2\n3\n`, `add`, `commit` with a fixed author/committer
    (`{ name: 'A', email: 'a@example.com', timestamp: 1_700_000_000, timezoneOffset: '+0000' }`).
  - `appendConfig(ctx, fragment)`: read `${ctx.layout.gitDir}/config`, write it back with the
    fragment appended, then `invalidateConfigCache(ctx)` (src/application/primitives/config-read.ts).
  - `catchTsgitError(thunk)`: copy it from test/unit/application/primitives/internal/repo-state.test.ts
    (lines 52–60).
  - `withoutWorkTree(ctx)`: copy it from the same file (lines 46–50).
  Add one `describe('Given <fragment>')` block per class and an `it.each` over the class's
  commands.
- Interop: test/integration/diff-config-lazy-read-interop.test.ts (created in Part 5).
  - A fixture builder `buildFixture(slug)` follows design §Context "fixture": `main` holds `a`
    (`1\n2\n3\n`) and then `c`, `side` branches from the first commit and adds `b`, `v1` is an
    annotated tag, and `origin` is a bare clone that `main` tracks.
  - Use the dated env pattern of test/integration/status-interop.test.ts (`datedEnv`, lines 40–52).
  - `twin(slug)` builds the fixture once and copies it with
    fs.cp(dir, dir + '-ours', { recursive: true }). git runs in one copy and tsgit in the other,
    so a mutating verb never sees the other tool's writes.
  - The bad fragment is appended to `.git/config` in both copies **after** setup.
  - tsgit runs through `openRepository({ cwd })` from src/index.node.ts, disposed in `finally`.
  - A row asserts git's `exitCode` (128 or 0) and the stderr message (design §Context
    "Messages"). It asserts tsgit's refusal `.data` through try/catch, or that tsgit resolved.

**Phase boundary (for the session, not a part).** After Part 17, the phase gate is
`npm run validate`. If `check:size` is red, `rm -rf dist .wireit` and re-run. If it is still
red, raise the caps in a `chore(size)` commit. `reports/api.json` is a prepush gate
(`check:doc-typedoc`): Part 13 regenerates it, and so does any later part that edits a doc
comment on an exported type.

## Requirements map

| Req | Parts |
|---|---|
| R1 | 12 (eager gate drops driver keys; none-class rows) |
| R2 | 4 (userdiff/blame classes), 7 (grep, catFile, blame) |
| R3 | 2 (renamelimit finder), 4 (basic class), 10, 11 |
| R4 | 1 (G5 grammar), 2 (renames finder), 3 (algorithm, ignoreSubmodules), 4 (ui class), 5, 6, 9 |
| R5 | 2 (G4 walk), 4 (status class), 8 |
| R6 | 4 (race / after-eager / work tree first), 5–11 (per-command order rows, O37–O45, W1–W3) |
| R7 | 4 (memo untouched on a hit), 17 (`bench:ab` clean rows) |
| R8 | 13 (default renames), 14 (mode, copies, limit) |
| R9 | 13 |
| R10 | 15 (intent-to-add hidden from the staged column), 16 (work-tree pairing) |
| R11 | 8 (`describe` runs no diff gate), 17 (pairing off on every dirty check) |
| R12 | 13, 14, 15, 16 (v1 and v2 rebuilt from the fields in interop) |

## Part 1 — G5 rename-detection grammar in the domain

### Context

Design §A2. Commit type `fix(config):`. Requirement R4 (grammar).

Files created or edited:
- `src/domain/config/rename-detection.ts` (new, internal: src/domain/index.ts does not barrel
  domain/config, so this file adds no public surface):
  ```ts
  export type RenameDetection = 'off' | 'renames' | 'copies';
  /** git's `git_config_rename`: valueless detects renames, `copies`/`copy` (any case) copies, else the boolean grammar; `undefined` = git dies. */
  export const parseRenameDetection = (value: string | null): RenameDetection | undefined;
  ```
  Body: `null` → `'renames'`. A lowercased value in `COPY_WORDS = new Set(['copies', 'copy'])`
  → `'copies'`. Otherwise `parseGitBoolean(value)` from src/domain/config/config-ini.ts: not ok
  → `undefined`, true → `'renames'`, false → `'off'`. Note that `parseGitBoolean` maps `''` to
  false and an integer to its truth value (K5).
- `src/application/primitives/internal/merge-rename-config.ts`: `parseRenames(entry)` (private,
  lines 50–57) keeps `requireValue(entry)` first. G6 reads through `repo_config_get_string`,
  which dies on a valueless entry, so merge's valueless refusal is unchanged. It then delegates
  to `parseRenameDetection(value)`: `undefined` → `configBadBooleanValue(key, source, value)`,
  `'off'` → false, `'renames'` or `'copies'` → true. Delete the local `COPY_WORDS` (line 23).
- `test/unit/domain/config/rename-detection.test.ts` (new): example rows.
- `test/unit/domain/config/rename-detection.properties.test.ts` (new). Use fast-check, as
  test/unit/domain/config/bool-or-int.properties.test.ts does. Reuse arbitraries from
  test/unit/domain/config/arbitraries.ts where they fit. Read .claude/workflow/property-testing.md
  for the `numRuns` budget.

Read-only: test/unit/application/primitives/internal/merge-rename-config.test.ts (it must stay
green, and it already pins the valueless refusal, `copies` → detect, and the bad boolean).

### TDD steps

1. RED: rename-detection.test.ts `Given a valueless entry, When parsed, Then it is 'renames'`,
   plus rows `copies`, `COPY`, `Copy` → `'copies'`; `true`, `yes`, `1`, `2` → `'renames'`;
   `false`, `''`, `0` → `'off'`; `maybe`, `copiesx` → `undefined`. Fails because the module
   does not exist (import error).
2. GREEN: write `parseRenameDetection`.
3. RED: rename-detection.properties.test.ts:
   - every case-fold of `copies`/`copy` (`fc.mixedCase`) maps to `'copies'`;
   - for any string `s` that is not a case-fold of those words, with `parseGitBoolean(s).ok`,
     the result is `'renames'`/`'off'` and matches `parseGitBoolean(s).value`;
   - any other string maps to `undefined`.

   This is a GUARD if step 2 already satisfies it. Record it as a GUARD with the reason
   "step 2's three arms are the whole grammar".
4. GUARD: merge-rename-config.test.ts as it stands (valueless still refuses
   `CONFIG_MISSING_VALUE`, `copies` still detects). It passes because the delegation keeps
   `requireValue` first. Then REFACTOR `parseRenames` to delegate and re-run it.
5. REFACTOR: none beyond step 4.

### Gate

npx vitest run test/unit/domain/config/rename-detection.test.ts test/unit/domain/config/rename-detection.properties.test.ts test/unit/application/primitives/internal/merge-rename-config.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/config/rename-detection.ts src/application/primitives/internal/merge-rename-config.ts test/unit/domain/config/rename-detection.test.ts test/unit/domain/config/rename-detection.properties.test.ts && npm run check:spelling

### Commit

fix(config): parse diff.renames with git's rename grammar in the domain

## Part 2 — rename-key finders: diff.renames, diff.renameLimit and status's G4 walk

### Context

Design §A1 (`basic`, `ui`, `status` rows), §A5 "O19–O33", rows K4, K5, O19–O33, O46. Commit
type `fix(config):`. Requirements R3, R4, R5 (finders only, nothing wired yet).

Files:
- `src/application/primitives/config-read.ts` (2983 lines). Add, next to the boolean walk
  (`InvalidBooleanEntry` at line ~2525, `BooleanWalkTarget` ~2540, `findFirstRejectedBoolean`
  ~2588, `firstRejectedInTokens`, `findFirstInvalidDiffBinary` ~2974):
  ```ts
  /** An int-typed entry git's `git_config_int` refuses; a valueless entry is `value: ''`, `reason: 'invalid unit'`. */
  export interface InvalidIntEntry {
    readonly key: string; readonly source: string; readonly line: number;
    readonly value: string; readonly reason: 'invalid unit' | 'out of range';
  }
  /** The first refusal a diff config callback meets, by kind; every entry carries its 1-based line. */
  export type DiffKeyRefusal =
    | { readonly kind: 'boolean'; readonly entry: InvalidBooleanEntry }
    | { readonly kind: 'numeric'; readonly entry: InvalidIntEntry }
    | { readonly kind: 'valueless'; readonly entry: ValuelessEntry }
    | { readonly kind: 'unknown'; readonly entry: InvalidBooleanEntry }
    | { readonly kind: 'enum'; readonly entry: InvalidBooleanEntry };
  export const findFirstInvalidRenames = (ctx: Context): Promise<DiffKeyRefusal | undefined>;
  export const findFirstInvalidRenameLimit = (ctx: Context): Promise<DiffKeyRefusal | undefined>;
  export const findFirstStatusRenameRefusal = (ctx: Context): Promise<DiffKeyRefusal | undefined>;
  ```
  All three are internal: they are not added to src/application/primitives/index.ts, so they
  add no public surface.
  - `findFirstInvalidRenames`: `findFirstRejectedBoolean(ctx, { section: 'diff', keys: ['renames'],
    accepts: (v) => parseRenameDetection(v) !== undefined, fixedKey: 'diff.renames' })`, wrapped
    as `{ kind: 'boolean', entry }`. The walk already skips valueless entries, which is right
    under G5. The subsectionless match comes from `exactSection('diff')` (subsection `undefined`).
  - `findFirstInvalidRenameLimit`: a new private walk, `firstRejectedIntInTokens(tokens, source,
    section, key, fixedKey)`, over `sectionEntries(tokens, exactSection(section))`. It refuses
    the FIRST entry whose `cIntRefusal(token.value)` (private, line ~1268, takes
    `string | null`) is defined, with `value: token.value ?? ''`. G3 parses every entry, so
    the first malformed one dies. Line = `token.startLine + 1`.
  - `findFirstStatusRenameRefusal`: one walk in file order over the subsectionless `[status]`
    and `[diff]` entries. Use `sectionEntries(tokens, (h) => h.subsection === undefined &&
    STATUS_WALK_SECTIONS.has(h.section.toLowerCase()))` with
    `STATUS_WALK_SECTIONS = new Set(['status', 'diff'])`. It keeps two slots, both unset at the
    start (git's `-1`):
    - `status.renames`: parse with `parseRenameDetection`. `undefined` → refuse `boolean`;
      otherwise mark the renames slot set.
    - `diff.renames`: only while the renames slot is unset, same parse and refusal; then mark it
      set.
    - `status.renamelimit`: `cIntRefusal`. Defined → refuse `numeric`. Otherwise the limit slot
      is set **unless the parsed value is -1**: git's slot test is `rename_limit == -1`, so an
      explicit `-1` leaves it unset (pin first, step 1).
    - `diff.renamelimit`: only while the limit slot is unset, same as `status.renamelimit`.

    Keys: `status.renames`, `diff.renames`, `status.renamelimit`, `diff.renamelimit`
    (lowercase, as the `fixedKey` finders spell them). Keep each helper under 20 lines: one
    `slotStep` per key class, folded with a small immutable state record
    `{ renamesSet, limitSet }`.
  - Import `parseRenameDetection` from src/domain/config/rename-detection.ts (Part 1).
    `parseGitInt` and `GIT_C_INT_*` are already imported where `cIntRefusal` lives.
- `test/unit/application/primitives/config-read-diff.test.ts` (new). Seed the config as
  test/unit/application/primitives/config-read.test.ts does (memory context plus a written
  `.git/config`; copy that file's `seedConfig` helper pattern). Assert the full refusal object
  (`toEqual({ kind, entry: { key, source, line, value[, reason] } })`).

### TDD steps

1. Pin (probe in a throwaway, not committed): `git status` with
   `[status]\n\trenamelimit = -1\n[diff]\n\trenamelimit = abc`. Expected: exit 128,
   `bad numeric config value 'abc' for 'diff.renamelimit'`. If git exits 0, drop the `-1`
   special case and note it in the commit's test titles. This is not a blocker: the pin settles
   the grammar.
2. RED: `Given diff.renames = maybe on line N, When findFirstInvalidRenames, Then it returns the
   boolean refusal at line N`. Add rows for valueless, `''`, `COPY`, `2` → `undefined` (K5), and
   for two entries `true` then `maybe` → the second (every entry parsed). Fails: the export does
   not exist.
3. GREEN: `findFirstInvalidRenames`.
4. RED: `findFirstInvalidRenameLimit`. `abc` → numeric `invalid unit` (K4); valueless →
   `value: ''`, `reason: 'invalid unit'` (O46); `99999999999` → `out of range`; `5` then `abc` →
   the second entry (O32 `log` side); a `[diff "x"] renamelimit = abc` subsection entry →
   `undefined`. Fails: no export.
5. GREEN: `firstRejectedIntInTokens` plus `findFirstInvalidRenameLimit`.
6. RED: `findFirstStatusRenameRefusal`, one test per O-row's config shape:
   - O19: `status.renames=false`, `REN` → `undefined`
   - O20: `REN`, `status.renames=true` → `diff.renames`
   - O23: `status.renames = maybe` → `status.renames`
   - O26: `status.renamelimit = abc` → `status.renamelimit`
   - O27: `status.renamelimit=5`, `diff.renamelimit=abc` → `undefined`
   - O28: reversed → `diff.renamelimit`
   - O29: `T,REN` → `undefined`
   - O30: `[diff] renames = false`, `REN` → `undefined`
   - O32: `diff.renamelimit=5`, `diff.renamelimit=abc` → `undefined`
   - O33: `status.renames=maybe`, `status.renames=true` → `status.renames`
   - O46: valueless `diff.renamelimit` → numeric `''`
   - the step-1 `-1` row
   - a `[status "x"] renames = maybe` subsection entry → `undefined`

   Fails: no export.
7. GREEN: the walk.
8. REFACTOR: share the int refusal shape between `findFirstInvalidRenameLimit` and the walk's
   limit arm (one `intRefusalOf(token, source, key)` helper).

### Gate

npx vitest run test/unit/application/primitives/config-read-diff.test.ts test/unit/application/primitives/config-read.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/config-read.ts test/unit/application/primitives/config-read-diff.test.ts && npm run check:spelling

### Commit

fix(config): find malformed rename keys in git's diff and status parse order

## Part 3 — diff.algorithm and diff.ignoreSubmodules finders

### Context

ADR-1295, design §A1 `ui` row, rows K11, K12. Commit type `fix(config):`. Requirement R4.

Files:
- `src/domain/submodule/ignore-mode.ts` (new, internal: src/domain/index.ts does not barrel
  domain/submodule):
  ```ts
  export type SubmoduleIgnore = 'none' | 'untracked' | 'dirty' | 'all';
  /** One of git's four ignore modes, compared exactly; `undefined` when git refuses the value. */
  export const parseSubmoduleIgnore = (value: string): SubmoduleIgnore | undefined;
  ```
  Move `IGNORE_MODES` and `ignoreModeOf` (lines 110–116) here from the next file. The grammar
  moves to the domain because config-read.ts (primitives) cannot import from commands.
- `src/application/commands/internal/submodule-state.ts`: delete the moved lines. Import
  `parseSubmoduleIgnore` and re-export the type
  (`export type { SubmoduleIgnore } from '../../../domain/submodule/ignore-mode.js';`), so its
  importers (status.ts, internal/clean-work-tree.ts) stay untouched. `configuredMode` (line ~119)
  calls `parseSubmoduleIgnore`.
- `test/unit/domain/submodule/ignore-mode.test.ts` (new): the four literals, `NONE` and `bogus`
  → `undefined`. No property sibling: the input space is four exact literals, so the generator
  lens fails (.claude/workflow/property-testing.md); say so in the test file's top doc comment.
- `src/application/primitives/config-read.ts`: add (internal, not barrelled)
  ```ts
  export const findFirstInvalidDiffAlgorithm = (ctx: Context): Promise<DiffKeyRefusal | undefined>;
  export const findFirstInvalidIgnoreSubmodules = (ctx: Context): Promise<DiffKeyRefusal | undefined>;
  ```
  Each is ONE walk over `sectionEntries(tokens, exactSection('diff'))`. It returns the first
  entry of its key (`algorithm` / `ignoresubmodules`, case-insensitive) that is valueless →
  `{ kind: 'valueless', entry: { key, source, line } }`, or malformed → `{ kind: 'unknown' }`
  for the algorithm (grammar `diffAlgorithmValue(value) === undefined`, from
  src/domain/merge/strategy-options.ts) or `{ kind: 'enum' }` for ignoreSubmodules (grammar
  `parseSubmoduleIgnore(value) === undefined`), with `{ key, source, line, value }`. Keys:
  `diff.algorithm`, `diff.ignoresubmodules`. A `[diff "foo"] algorithm` entry is a driver key
  (userdiff), never this finder's, because `exactSection('diff')` excludes subsections.
- `test/unit/application/primitives/config-read-diff.test.ts`: extend it (created in Part 2).

Read-only: src/application/primitives/internal/merge-rename-config.ts `readUiDiffAlgorithm`
(the reader stays, as a backstop) and test/unit/application/commands/internal/submodule-state.test.ts
(it must stay green).

### TDD steps

1. RED: ignore-mode.test.ts. Fails: the module does not exist.
2. GREEN: create ignore-mode.ts. REFACTOR submodule-state.ts onto it. GUARD: submodule-state.test.ts
   stays green, because the grammar is unchanged.
3. RED: config-read-diff.test.ts `findFirstInvalidDiffAlgorithm`. `bogus` → `unknown` at line N
   (K11); valueless → `valueless`; `Histogram` → `undefined`; `patience` then `bogus` → the
   second; `[diff "foo"] algorithm = bogus` → `undefined`. Fails: no export.
4. GREEN: the finder.
5. RED: `findFirstInvalidIgnoreSubmodules`. `bogus` → `enum`, valueless → `valueless` (K12),
   `all` → `undefined`, `ALL` → `enum` (exact compare). Fails: no export.
6. GREEN: the finder. REFACTOR: the two finders share one
   `firstValuelessOrRejected(tokens, source, key, accepts, kind)` walk.

### Gate

npx vitest run test/unit/domain/submodule/ignore-mode.test.ts test/unit/application/primitives/config-read-diff.test.ts test/unit/application/commands/internal/submodule-state.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/submodule/ignore-mode.ts src/application/commands/internal/submodule-state.ts src/application/primitives/config-read.ts test/unit/domain/submodule/ignore-mode.test.ts test/unit/application/primitives/config-read-diff.test.ts && npm run check:spelling

### Commit

fix(config): find malformed diff.algorithm and diff.ignoreSubmodules entries

## Part 4 — the diff config gate and the shared finder-list skeleton

### Context

Design §A1, §A3, ADR-1290, DC-P1/DC-P2/DC-P3 below. Commit type `fix(config):`. Requirements
R2–R7 (gate only, no command wired).

Files:
- `src/application/primitives/internal/repo-state.ts` (664 lines):
  - Export `EagerCandidate` (line 202) and add two kinds:
    `{ kind: 'numeric'; line; entry: InvalidIntEntry }` →
    `configBadNumericValue(entry.key, entry.source, entry.value, entry.reason)`, and
    `{ kind: 'unknown'; line; entry: InvalidBooleanEntry }` →
    `configUnknownValue(entry.key, entry.value, entry.source, entry.line)`. Note that
    argument order. Both constructors come from src/domain/commands/error.ts. Export
    `throwEagerCandidate` (line 208) with the new arms.
  - New, exported, internal (it is not in the commands-side shim
    src/application/commands/internal/repo-state.ts, so no command can bypass the gate):
    ```ts
    export type RefusalFinder = (ctx: Context) => Promise<EagerCandidate | undefined>;
    export interface FinderGate {
      readonly finders: ReadonlyArray<RefusalFinder>;
      readonly workTree?: string;          // requireWorkTree(ctx, workTree) before any config pass
      readonly settingsFirst?: true;       // assertRepoSettingsValid, after the work-tree check
      readonly order?: 'race' | 'after-eager'; // default 'race'
    }
    export const assertOperationalRepositoryWithFinders = (ctx: Context, gate: FinderGate): Promise<FilePath>;
    export const firstRefusal = (ctx: Context, finders: ReadonlyArray<RefusalFinder>): Promise<EagerCandidate | undefined>;
    ```
    Steps, in order (design §A3):
    1. `assertUsableHeadAndOpenEpoch`
    2. `assertTrustedAndFormat(ctx, await assertDiscoveryAndRoot(ctx))`
    3. `workTree` → `requireWorkTree(ctx, workTree)`
    4. `settingsFirst` → `assertRepoSettingsValid(ctx)`
    5. `'race'`: hit = `firstRefusal`; a hit throws `earlierOf(hit, await selectEagerCandidate(ctx))`
       through `throwEagerCandidate`.
    6. `memoizeGateVerdict(ctx, computeGateVerdict)`
    7. `'after-eager'`: the memo step runs before the finders, and a hit throws as is.
    8. `assertWorktreeCoreBooleansValid(ctx)`
    9. return the root.

    `firstRefusal` runs the finders through `Promise.all` and reduces with `pickLowerLine`.
  - Re-express `assertOperationalRepositoryWithCommandKeys` (lines 490–502) as
    `assertOperationalRepositoryWithFinders(ctx, { finders: [commandKeyFinder(command)],
    workTree: command.operation })`, where `commandKeyFinder` wraps
    `findFirstInvalidBoolean(ctx, command.section, undefined, command.keys)` as a
    `'boolean'` candidate. `refuseCommandKey` (line 504) dissolves into step 5. Keep `earlierOf`
    (line 509) and its existing equivalent-mutant comment untouched.
  - Make `diffDriverCandidates` (line 341) reusable: export
    `diffDriverCandidates(ctx, stringKeys: ReadonlyArray<string>)`. The eager
    `selectEagerCandidate` keeps calling it with the unchanged `DIFF_STRING_KEYS` (line 194),
    and the gate passes `USERDIFF_STRING_KEYS` (below). The eager call is removed in Part 12
    (DC-P3).
- `src/application/primitives/internal/diff-config-gate.ts` (new, internal):
  ```ts
  export type DiffConfigClass = 'none' | 'userdiff' | 'blame' | 'basic' | 'ui' | 'status';
  export interface DiffConfigGate {
    readonly diff: DiffConfigClass;
    readonly workTree?: string;
    readonly settingsFirst?: true;
    readonly order?: 'race' | 'after-eager';
  }
  export const assertOperationalRepositoryWithDiffConfig = (ctx: Context, gate: DiffConfigGate): Promise<FilePath>;
  /** A second diff pass after the gate (design §A4 conditional classes): the class finders alone, no eager race. */
  export const assertDiffConfigValid = (ctx: Context, cls: Exclude<DiffConfigClass, 'none'>): Promise<void>;
  ```
  - `USERDIFF_STRING_KEYS = ['textconv', 'command', 'funcname', 'xfuncname', 'wordregex', 'algorithm']` (G1, K1).
  - `CLASS_FINDERS: Readonly<Record<DiffConfigClass, ReadonlyArray<RefusalFinder>>>`:
    - `none`: `[]`
    - `userdiff`: `[userdiff]` (flattens `diffDriverCandidates(ctx, USERDIFF_STRING_KEYS)` with
      `pickLowerLine`)
    - `blame`: `userdiff` + `algorithm`
    - `basic`: `userdiff` + `renameLimit`
    - `ui`: `basic` + `renames` + `algorithm` + `ignoreSubmodules`
    - `status`: `userdiff` + `algorithm` + `ignoreSubmodules` + `statusRenames`. It drops
      `renames` and `renameLimit` (design §A1: G4 intercepts them).
  - Each config-read finder (Parts 2–3) adapts to a `RefusalFinder` with
    `toCandidate(r: DiffKeyRefusal): EagerCandidate = { ...r, line: r.entry.line }`. If the
    compiler cannot see that the kinds line up, map the five kinds explicitly.
- `test/unit/application/primitives/internal/diff-config-gate.test.ts` (new). Copy `seededCtx`
  (line ~42), `withoutWorkTree` (~46) and `catchTsgitError` (~52) from
  test/unit/application/primitives/internal/repo-state.test.ts.

Read-only:
- test/unit/application/primitives/internal/repo-state.test.ts: its
  `describe('assertOperationalRepositoryWithCommandKeys')` block (line 728 on) must stay green.
- src/application/primitives/config-read.ts: `memoizeGateVerdict`, `invalidateConfigCache`.

### TDD steps

0. Settled by the session's pin (git 2.56.1): a bare repo with `[core]\n\tpackedGitLimit = abc`
   (or `core.ignorecase = maybe`) makes `git status` and `git commit --allow-empty -m x` print
   `fatal: this operation must be run in a work tree` (exit 128): `run_builtin` runs
   `setup_work_tree` before `prepare_repo_settings`. So the work-tree check (step 3) precedes the
   settings tier (step 4) whenever `workTree` is set (ADR-1290). Add a RED row: a bare repo with a
   bad `core.packedGitLimit` → `status` throws `WORK_TREE_REQUIRED` (main names the setting).
1. RED: diff-config-gate.test.ts, `describe.each` over the classes with their RED keys (Shared
   facts table). Rows:
   - `userdiff` refuses K1, and resolves on `REN` and on `diff.renamelimit = abc`;
   - `blame` refuses K11;
   - `basic` refuses `diff.renamelimit = abc`, and resolves on `REN`;
   - `ui` refuses `REN`, K11, and K12 (`diff.ignoreSubmodules = bogus` → `CONFIG_INVALID_ENUM_VALUE`);
   - `status` refuses `status.renames = maybe`, and resolves on O19 (`status.renames=false`,
     then `REN`) and on `diff.renamelimit = abc` after `status.renamelimit = 5` (O27);
   - `none` resolves on K1;
   - `userdiff` also gets one row per case that
     test/unit/application/commands/internal/repo-state.test.ts pins on the eager gate today
     (lines ~1250 and ~1340–1430). Those cases are `[diff "MyDriver"] cachetextconv = maybe`
     (subsection kept verbatim in the key), each of the five string keys valueless,
     `trustExitCode = maybe`, and subsectionless `[diff] cachetextconv = maybe` /
     `[diff] textconv` resolving. Part 12 can then flip the eager rows without losing a pin.

   Fails: the module does not exist.
2. GREEN: the skeleton in repo-state.ts, the `numeric`/`unknown` kinds, and diff-config-gate.ts
   with `CLASS_FINDERS`.
3. RED: line race. `IC` then `K1` → `core.ignorecase`; `K1` then `IC` → `diff.foo.algorithm`
   (O1/O2 shape, on the `userdiff` class with `order: 'race'`). With `order: 'after-eager'`,
   `K1` then `IC` → `core.ignorecase` (O40). Also `REN` then `K1` on `ui` → `diff.renames`
   (O15 shape). The after-eager row fails until the `order` branch exists.
4. GREEN: the `order` branch.
5. RED: W order. `withoutWorkTree` plus `IC` with `{ diff: 'status', workTree: 'status',
   settingsFirst: true }` → `{ code: 'WORK_TREE_REQUIRED', operation: 'status' }` (W1). Also
   `withoutWorkTree` plus `[core]\n\tbare = bogus` → `core.bare` (setup still first). The
   first row fails if step 2 put `requireWorkTree` after the finders; if it is already green,
   it is a GUARD (reason: step 2 followed §A3's order).
6. RED: `assertDiffConfigValid(ctx, 'ui')` with `IC` and `REN` refuses `diff.renames` with no
   race, so a lower `IC` line does not win. Fails: no export yet, if step 2 left it out.
7. GREEN: `assertDiffConfigValid`.
8. GUARD: memo untouched. After the `ui` gate refuses `REN` on a ctx,
   `assertOperationalRepository(ctx)` on the same ctx resolves. It passes because a hit throws
   before `memoizeGateVerdict`. Also GUARD the existing CommandKeys suite (it passes because
   the re-expression keeps its order).
9. REFACTOR: `refuseCommandKey` removed, and each helper under 20 lines.

### Gate

npx vitest run test/unit/application/primitives/internal/diff-config-gate.test.ts test/unit/application/primitives/internal/repo-state.test.ts test/unit/application/commands/internal/repo-state.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/repo-state.ts src/application/primitives/internal/diff-config-gate.ts test/unit/application/primitives/internal/diff-config-gate.test.ts && npm run check:spelling

### Commit

fix(config): add a diff config gate that races its class keys with the eager config by line

## Part 5 — wire log, show, whatchanged and rangeDiff (ui)

### Context

Design §A4 `ui` row, V2, O3/O4, O37, O38 (log unborn). Commit type `fix(config):`.
Requirements R4, R6.

Files:
- `src/application/commands/log.ts`: `log` (line ~70) replaces `await assertOperationalRepository(ctx)`
  with `await assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'ui' })` (import it from
  ../primitives/internal/diff-config-gate.js). Drop the old import if it is no longer used.
- `src/application/commands/show.ts`: `show` (line ~114), the same change.
- `src/application/commands/whatchanged.ts`: `whatchanged` (line ~87), the same change.
- `src/application/commands/range-diff.ts`: `rangeDiff` (line ~175), the same change.
- `test/unit/application/commands/diff-config-classes.test.ts` (new; helpers in Shared facts).
- `test/integration/diff-config-lazy-read-interop.test.ts` (new; builder in Shared facts). Rows:
  V2 for `log`/`show`/`whatchanged`/`range-diff` on `DRV` and on `REN` (git 128, tsgit refuses
  with the key). O3/O4 `log` with `IC,DRV` and `DRV,IC` (lowest line). O37 `log nosuchrev` and
  `show nosuchrev` on `REN` (git names the config). O38 `log` on an unborn branch with `REN`.
  For `range-diff`, git takes `main...side`, and tsgit takes the equivalent `rangeDiff` input
  (read src/application/commands/range-diff.ts's input type).

### TDD steps

1. RED: unit `Given REN, When log | show | whatchanged | rangeDiff, Then CONFIG_BAD_BOOLEAN_VALUE
   diff.renames`. Fails: each command resolves (main ignores `diff.renames` outside merge).
2. RED: unit O37. `log` with a missing revision plus `REN` → the config refusal, not the
   revision error. Fails: main reports the revision error.
3. GREEN: the four gate swaps.
4. GUARD: unit `DRV` rows (main's eager gate already refuses `diff.foo.binary`).
5. RED, then GREEN: the interop rows above. The `REN` rows are red until step 3, so add them
   with step 1 if the session runs integration in the inner loop; otherwise add them after
   step 3 as GUARDs.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/log.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/log.ts src/application/commands/show.ts src/application/commands/whatchanged.ts src/application/commands/range-diff.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse a malformed diff.renames in log, show, whatchanged and range-diff

## Part 6 — wire diff, reflog (list) and notes.read

### Context

Design §A4 `ui` row, V2 (`diff`), V5, V6, O42, O45, W4. Commit type `fix(config):`.

Files:
- `src/application/commands/diff.ts`: `diff` (line ~59) has `assertOperationalRepositorySettingsFirst(ctx)`.
  It becomes `assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'ui', settingsFirst: true })`.
  This keeps the existing settings-first order. `diff` is not a G8 verb (no `workTree`).
- `src/application/commands/reflog.ts`: `reflog(ctx, opts)` (line ~95) gates before the action
  dispatch. The class depends on the action: list (`opts.action` undefined or the list arm) →
  `{ diff: 'ui' }` with `'race'` (O45); `exists`/`expire`/`delete` → `{ diff: 'none' }`. Compute
  the class with a small `reflogDiffClass(opts)` helper, then make ONE gate call.
- `src/application/commands/notes.ts`: `notesRead` (line ~130) →
  `{ diff: 'ui', order: 'after-eager' }` (O42: the `notes` pass, then `git show`). Leave
  `notesAdd`, `notesList` and `notesRemove` on `assertOperationalRepository` (class none).
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V2 `diff` and V5 `notes show` on `DRV` and `REN` (128).
  - V6 `reflog` (list) on `DRV` and `REN` (128).
  - `reflog expire --all` and `reflog delete` on `REN` (0).
  - `notes add`/`list` on `REN` (0).
  - O42 `notes show` with `DRV,IC` → `core.ignorecase`.
  - O45 `reflog` with `DRV,IC` → `diff.foo.binary`.
  - W4: a bare clone, `REN`, `log -1`, `reflog` → the config. This needs no change for `log`;
    the bare clone is the fixture's `origin`.

### TDD steps

1. RED: unit `REN` refuses `diff`, `reflog()` and `notes.read`. Fails: they resolve.
2. RED: unit `REN` with `reflog({ action: 'exists', ref })` resolves → GUARD (main passes,
   and the `none` arm keeps it). Record it as a GUARD.
3. RED: unit order rows. `notesRead` with `REN` above `IC` → `core.ignorecase` (after-eager).
   `reflog()` with `REN` above `IC` → `diff.renames` (race). They fail until wired, because main
   names `core.ignorecase` or nothing.
4. GREEN: the three gate changes.
5. GUARD: the interop rows after GREEN.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/diff.ts src/application/commands/reflog.ts src/application/commands/notes.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse a malformed diff.renames in diff, reflog and notes show

## Part 7 — wire grep, catFile and blame (userdiff, blame)

### Context

Design §A4 `userdiff` row, V15, K1, K11 (blame), O5/O6, O11–O14. Commit type `fix(config):`.
Requirement R2.

Files:
- `src/application/commands/grep.ts`: `grep` (line ~294) → `{ diff: 'userdiff' }`.
- `src/application/commands/cat-file.ts`: `catFile` (line ~39) → `{ diff: 'userdiff' }`.
- `src/application/commands/blame.ts`: `blame` (line ~182) → `{ diff: 'blame' }`.
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V15 on `DRV` (128) and `REN` (0) for `grep 1`, `blame a`, `cat-file -p HEAD` and
    `cat-file blob HEAD:a`.
  - K1 (`[diff "foo"] algorithm` valueless): `grep` 128.
  - K11 (`diff.algorithm = bogus`): `blame` 128, `grep` 0.
  - O5/O6 and O11–O14 (`IC,DRV` / `DRV,IC`, lowest line).

### TDD steps

1. RED: unit K1 refuses `grep`, `catFile` and `blame` with `CONFIG_MISSING_VALUE
   { key: 'diff.foo.algorithm', line }`. Fails: main's eager list lacks `algorithm`.
2. RED: unit K11 refuses `blame` with `CONFIG_UNKNOWN_VALUE { key: 'diff.algorithm', value: 'bogus' }`.
   Fails: blame resolves.
3. GREEN: the three gate swaps.
4. GUARD: K11 with `grep` resolves (userdiff has no algorithm finder). `REN` with all three
   resolves.
5. GUARD: the interop rows.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/grep.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/grep.ts src/application/commands/cat-file.ts src/application/commands/blame.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse diff driver keys in grep, cat-file and blame as userdiff does

## Part 8 — wire status and commit (status class, work tree first); describe runs no diff gate

### Context

Design §A4 `status` row, V1, O1/O2, O15–O33, O38, W1–W3, internal-consumers table (describe),
ADR-1290. Commit type `fix(config):`. Requirements R5, R6, R11 (describe half).

Files:
- `src/application/commands/status.ts`:
  - `DirtyCheckStatusOptions` (line ~181) gains
    `readonly diffConfigGate?: false;`, documented as "the dirty check `describe --dirty` runs
    in-process: no diff config pass". This is internal: `DirtyCheckStatusOptions` is not in
    src/application/commands/index.ts.
  - `statusInScope` (line ~257): today it runs `assertOperationalRepositorySettingsFirst(ctx)`,
    then `requireWorkTree(ctx, 'status')`. It becomes a `gateStatus(ctx, opts): Promise<string>`
    helper:
    - `opts.diffConfigGate === false` keeps today's two calls;
    - otherwise it calls `assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'status',
      workTree: 'status', settingsFirst: true })` and then `requireWorkTree(ctx, 'status')`,
      for the `workDir` value (cheap, no I/O).
- `src/application/commands/commit.ts`: `commit` (lines ~104–105) has
  `assertOperationalRepositorySettingsFirst(ctx)` and then `requireWorkTree(ctx, 'commit')`. It
  becomes the same gate with `workTree: 'commit'`, keeping the `requireWorkTree` that returns
  the value if the code uses it. `mergeContinue` calls `commit`; it is double-gated, which is
  harmless.
- `src/application/commands/describe.ts`: `computeDirty` (line ~194) changes `status(ctx)` to
  `statusForDirtyCheck(ctx, { diffConfigGate: false })`. Its gitlinks' children keep their gate,
  because `submoduleStatesOf` calls `statusForDirtyCheck(child, …)` without the flag (V18).
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V1 `status` and `commit --allow-empty` / nothing to commit, on `DRV` and `REN` (128).
  - O1/O2, O15–O18 (pairs), O19–O21, O23/O24, O26–O30, O33 (status / commit).
  - O38 `status` on unborn with `REN`.
  - W1–W3: a bare repo with `IC` / `DRV` / `REN` → git `this operation must be run in a work
    tree`, tsgit `WORK_TREE_REQUIRED { operation: 'status' | 'commit' }`.
  - `describe --dirty` with `status.renames = maybe` → git 0, tsgit resolves (V-none).

### TDD steps

1. (The settings-versus-work-tree pin ran in Part 4, step 0. Follow its outcome.)
2. GUARD: unit `describe({ dirty: true })` with `status.renames = maybe` resolves. Main ignores
   `status.*`. Then add `diffConfigGate` and switch `computeDirty`. The test stays green: that
   is the point, it must not go red when step 4 lands.
3. RED: unit `status`/`commit` with `status.renames = maybe` → `CONFIG_BAD_BOOLEAN_VALUE
   status.renames`; with `REN` → `diff.renames`; with O20 (`REN`, `status.renames=true`) →
   `diff.renames`. Fails: both resolve.
4. GREEN: `gateStatus` and the commit gate.
5. RED: unit W1. `withoutWorkTree` plus `IC`: `status` → `WORK_TREE_REQUIRED { operation:
   'status' }`, `commit` → `{ operation: 'commit' }`. Fails on main
   (`CONFIG_BAD_BOOLEAN_VALUE core.ignorecase`). If step 4 already made it green, record it
   as a GUARD with that reason.
6. GUARD: O19 (`status.renames=false`, `REN`) resolves; O29 (`T,REN`) resolves.
7. GUARD: the interop rows.
8. REFACTOR: `gateStatus` stays under 20 lines, with no boolean branch beyond the option check.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/status.test.ts test/unit/application/commands/commit.test.ts test/unit/application/commands/describe.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/status.ts src/application/commands/commit.ts src/application/commands/describe.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): validate status and commit's rename keys in git's G4 order after the work tree

## Part 9 — wire merge run, continue and abort (ui, work tree first); pull rides on them

### Context

Design §A4 `ui` row, V3, V4, O34 (G-h), O37, O39, O41, W1/W2 (`merge`), ADR-1290. Commit type
`fix(config):`.

Files:
- `src/application/commands/merge.ts`: `computeMerge` (line ~564) runs
  `assertOperationalRepositorySettingsFirst(ctx)`, `assertStrategyConfig`,
  `assertMergeMessageConfig`, `readUiDiffAlgorithm`, and later `requireWorkTree(ctx, 'merge')`
  (line ~573). It becomes `assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'ui',
  workTree: 'merge', settingsFirst: true })`. Keep `readUiDiffAlgorithm(ctx)` as the reader:
  it returns the algorithm, and its refusal is now unreachable first (the gate refuses K11).
  Remove the later `requireWorkTree(ctx, 'merge')` at ~573 only if its return value is unused.
  The `requireWorkTree` calls at ~815, ~936 and ~2130 return values, so they stay.
- `src/application/commands/continue-merge.ts`: `mergeContinue` (lines ~37–38) →
  `{ diff: 'ui', workTree: 'merge --continue', settingsFirst: true }`.
- `src/application/commands/abort-merge.ts`: `mergeAbort` (lines ~39–40) →
  `{ diff: 'ui', workTree: MERGE_ABORT, settingsFirst: true }` (`MERGE_ABORT` is the constant
  the file already uses).
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V3 `merge side`, `merge --abort`, `merge --continue` on `DRV` and `REN` (128).
  - V4 `pull --no-rebase` on `REN` (128). tsgit `pull` delegates to `mergeRun`
    (src/application/commands/pull.ts line ~521), so `pull` needs no source change.
  - O34 (`REN,T`) on `merge side` → `diff.renames`.
  - O37 `merge nosuchrev` with `REN` → the config.
  - O39 `DRV` (and `REN`) plus a planted `MERGE_HEAD` on `merge side` → the config.
  - O41 `pull --no-rebase` with `DRV,IC` → `core.ignorecase`.
  - W1/W2 `merge` in a bare repo → work-tree refusal.
  - The pin row from step 1.

### TDD steps

1. Pin (§A5): `merge side` with `DRV,IC` (DRV on the lower line). Expected: git names
   `diff.foo.binary` (one `git_merge_config` pass, so the race). Commit it as an interop row.
   If git names `core.ignorecase`, use the blocker protocol: `order` would have to be
   `'after-eager'`.
2. RED: unit O34. `REN` then `[diff]\n\trenames = true`, `mergeRun` → `diff.renames`. Fails:
   main's `readMergeRenameConfig` reads the last value.
3. RED: unit `mergeAbort` and `mergeContinue` with `REN` → `diff.renames`. Fails: they resolve
   or refuse "no merge in progress".
4. RED: unit W2. `withoutWorkTree` plus `DRV`, `mergeRun` → `WORK_TREE_REQUIRED { operation: 'merge' }`.
   Fails: main names the config.
5. GREEN: the three gate changes.
6. GUARD: unit `pull` with `REN` after a fetch from a local remote refuses `diff.renames`. It
   passes via `mergeRun`'s gate. If a memory-context pull is impractical, keep this row in
   interop only.
7. GUARD: the interop rows.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/merge.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/merge.ts src/application/commands/continue-merge.ts src/application/commands/abort-merge.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse merge's diff config in one pass after the work tree, as git_merge_config does

## Part 10 — wire cherry-pick, revert and rebase (basic, conditional for rebase.run)

### Context

Design §A4 `basic` row, V10–V14, O9/O10, O35/O36, O37 (cherry-pick), O40, W2, the §A5 derived
rows. Commit type `fix(config):`. Requirement R3.

Files:
- `src/application/commands/cherry-pick.ts`: `cherryPickRun` (~289), `cherryPickContinue` (~363),
  `cherryPickSkip` (~404) and `cherryPickAbort` (~431) each call `assertOperationalRepository(ctx)`.
  Their work-tree check runs later, in src/application/commands/internal/replay-sequence.ts
  (`requireWorkTree(ctx, command.operation)` ~130, `requireWorkTree(ctx, label)` ~333 and ~456).
  Each call becomes `{ diff: 'basic', workTree: <the same operation string replay-sequence
  uses for that action> }`. Read the strings there: `CHERRY_PICK_COMMAND.operation` and the
  `label` values.
- `src/application/commands/revert.ts`: `revertRun` (~274), `revertContinue` (~313),
  `revertSkip` (~345) and `revertAbort` (~364), the same change with revert's operation strings.
- `src/application/commands/rebase.ts`:
  - `rebaseRun` (~873–874): `assertOperationalRepositorySettingsFirst(ctx)`, then
    `requireWorkTree(ctx, 'rebase')`. It becomes `{ diff: 'none', workTree: 'rebase',
    settingsFirst: true }`. Then call `assertDiffConfigValid(ctx, 'basic')` where git's
    sequencer pass runs:
    - as the first statement of the `input.interactive !== undefined` branch (V12: a leading
      `break` still dies on `DRV`);
    - in `replayUnlessUpToDate` (~901), after `canFastForward` returns false and before
      `writeAutostash`.

    `rebaseContinue` (~995), `rebaseSkip` (~1174) → `{ diff: 'basic', workTree: 'rebase
    --continue' | 'rebase --skip', settingsFirst: true, order: 'after-eager' }` (O40).
    `rebaseAbort` (~1199) → `{ diff: 'none', workTree: 'rebase --abort', settingsFirst: true }` (V14).
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V10 `cherry-pick side` and `rebase side` on `DRV` and `REN` (128).
  - V11 `cherry-pick --abort`/`--skip`/`--continue` in progress and `revert --abort` on `DRV`
    (128) and `REN` (0).
  - V12–V14 with `rebase -i side` and a leading `break`. tsgit's interactive input carries the
    todo; read `RebaseRunInput.interactive`.
  - O9/O10 and O35/O36.
  - O37 `cherry-pick nosuchrev` with `diff.renamelimit = abc` → the config.
  - O40 `rebase side` with `DRV,IC` → `core.ignorecase`.
  - `rebase` up to date with `DRV` (0).
  - W2 `cherry-pick` in a bare repo.
  - The pin rows from step 1.

### TDD steps

1. Pins (§A5), each committed as an interop row:
   - `rebase --skip` mid-rebase on `DRV` → 128 (G2);
   - `revert --continue` and `revert --skip` mid-revert on `DRV` → 128 (G2) and on `REN` → 0;
   - extra: `rebase side` when `main` is an ancestor of `side` (a fast-forward, not up to
     date) on `DRV`. Expected 0: git's fast-forward path returns before `run_specific_rebase`.
     If git exits 128, put the `assertDiffConfigValid` call before `canFastForward`.

   A pin that disagrees in any other way follows the blocker protocol.
2. RED: unit, basic RED key `diff.renamelimit = abc`.
   - `cherryPickRun` with a missing revision → `CONFIG_BAD_NUMERIC_VALUE` (O37 shape). Fails:
     main reports the revision.
   - `cherryPickAbort` and `revertAbort` with no sequence in progress → the config. Fails: main
     reports "no operation in progress".
3. GREEN: the cherry-pick and revert gates.
4. RED: unit `rebaseRun` not up to date with `diff.renamelimit = abc` → the config, before any
   pick. Fails: main refuses only when a pick merges, or resolves, depending on the shape: use
   a history whose pick does not reach `readMergeRenameConfig`, such as `interactive` with a
   leading `break`. Also: up to date with `diff.renamelimit = abc` → `{ kind: 'up-to-date' }`
   (GUARD, main already resolves).
5. RED: unit `rebaseContinue` with `diff.renamelimit = abc` above `IC` → `core.ignorecase`
   (after-eager); with `diff.renamelimit = abc` alone → the config. Fails: main has no diff pass.
6. GREEN: the rebase gates and the two `assertDiffConfigValid` calls.
7. RED: unit W2. `withoutWorkTree` plus `DRV`, `cherryPickRun` → `WORK_TREE_REQUIRED`. Fails:
   main names the config.
8. GUARD: the interop rows.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/cherry-pick.test.ts test/unit/application/commands/revert.test.ts test/unit/application/commands/rebase.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/cherry-pick.ts src/application/commands/revert.ts src/application/commands/rebase.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse the sequencer's diff config in cherry-pick, revert and rebase where git reads it

## Part 11 — wire stash and submodule.list (basic, conditional ui and basic)

### Context

Design §A4 `basic` row, V7–V9, V16, O7/O8, O43, O44, W1 (`stash list`), ADR-1290. Commit type
`fix(config):`.

Files:
- `src/application/commands/stash.ts`: `gateStash(ctx, operation)` (~718) runs
  `assertOperationalRepository(ctx)`, then `requireWorkTree(ctx, operation)`, then
  `assertRepoSettingsValid(ctx)`. It becomes
  `assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'basic', workTree: operation })`, then
  `requireWorkTree(ctx, operation)` for the return value, then `assertRepoSettingsValid(ctx)`.
  The settings class keeps its place after the config pass. Update the doc comment above it
  (the order changed: work tree first).
  `stashList` (~925): after `gateStash`, if the stash ref (refs/stash) exists, call
  `assertDiffConfigValid(ctx, 'ui')` (O44: the G2 pass at `cmd_stash` entry finishes before
  `log -g`'s G3 pass). Use the stash code's existing existence check: `readStashStack`, or the
  ref read it uses. Read it once and reuse its result for `entries`.
- `src/application/commands/submodule.ts`: `submoduleList` (~505) keeps its gate (class none at
  entry). Inside the `walkSubmodules` loop, at the FIRST populated entry, call
  `assertDiffConfigValid(ctx, 'basic')`. "Populated" is the same predicate `submoduleList`
  already uses to report a checked-out submodule; read the loop body. The order is
  after-eager by construction (O43). Call it once: track a flag in a local `let` or
  restructure with a helper. Prefer the helper: no mutable shared state.
- `test/unit/application/commands/diff-config-classes.test.ts`: extend it.
- `test/integration/diff-config-lazy-read-interop.test.ts`: extend it.
  - V7 (`stash push`/`apply`/`pop`/`drop`; `DRV` 128, `REN` 0) and V8 (`stash list`, no stash;
    `REN` 0).
  - V9 (`stash list` with one stash; `REN` 128).
  - O7/O8, O44 (`REN,DRV` with one stash → `diff.foo.binary`).
  - V16 `submodule status` with one populated submodule (`DRV` 128, `REN` 0).
  - O43 `DRV,IC` → `core.ignorecase`.
  - `submodule status` with no submodule (`DRV`: 0 after Part 12; until then assert the git
    side only and tsgit's current refusal, so the row flips in Part 12).
  - W1 `stash list` in a bare repo with `IC`.
  - The pin row from step 1.

### TDD steps

1. Pin (§A5): `submodule status` with a registered but unpopulated submodule (in `.gitmodules`
   and the index, not checked out) on `diff.renamelimit = abc`. Expected 0 (no G2 pass). Commit
   it as an interop row. If git exits 128, use the blocker protocol.
2. RED: unit `stashPush` and `stashList` (no stash) with `diff.renamelimit = abc` →
   `CONFIG_BAD_NUMERIC_VALUE`. Fails: both resolve or refuse later.
3. RED: unit `stashList` with one stash and `REN` → `diff.renames`; with no stash and `REN` →
   resolves (GUARD). Fails: main resolves.
4. RED: unit W1. `withoutWorkTree` plus `IC`, `stashList` → `WORK_TREE_REQUIRED { operation:
   'stash list' }`. Fails: main names `core.ignorecase`.
5. GREEN: `gateStash` and `stashList`.
6. RED: unit `submoduleList` with one populated gitlink and `diff.renamelimit = abc` → the
   config; with no gitlink → resolves (GUARD). Fails: main resolves. Build the populated
   submodule in a memory ctx the way test/unit/application/commands/submodule*.test.ts does
   (read the nearest existing list test for its helper).
7. GREEN: the `submoduleList` conditional check.
8. GUARD: the interop rows.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/unit/application/commands/stash.test.ts test/unit/application/commands/submodule.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/stash.ts src/application/commands/submodule.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): refuse stash and submodule status diff config where their diff passes run

## Part 12 — the eager gate stops refusing diff driver keys (none class)

### Context

Design §A4 `none` row, R1, V-none, V14, K2, K3. Commit type `fix(config):`. Requirement R1.
This is the last Half A source part.

Files:
- `src/application/primitives/internal/repo-state.ts`: `selectEagerCandidate` (line ~271) drops
  `...(await diffDriverCandidates(ctx))`. Move `diffDriverCandidates`, `DIFF_BOOLEAN_KEYS` and
  `DIFF_STRING_KEYS` into diff-config-gate.ts; only the gate uses them now. Drop the now-unused
  `findFirstInvalidDiffBinary`, `findFirstInvalidBooleanInSection` and
  `findFirstValuelessInSection` imports from repo-state.ts if nothing else there uses them.
  Rewrite the `assertEagerConfigValid` doc comment (lines ~228–264): it lists the `[diff
  "<driver>"]` keys, which no longer belong there.
- `src/application/primitives/internal/diff-config-gate.ts`: receives the moved helper.
  `USERDIFF_STRING_KEYS` replaces `DIFF_STRING_KEYS`; one list, with `algorithm`.
- `test/unit/application/commands/internal/repo-state.test.ts`: the driver-key rows that assert
  `assertEagerConfigValid` refuses must flip to "resolves". They are the `it.each` row
  `[diff "MyDriver"] cachetextconv = maybe` (~1250), `Given a diff driver string key is valueless`
  (~1355), and `Given a diff driver trustExitCode holds a value git refuses` (~1405). Also
  check `Given several malformed entries across the valueless, compression and boolean classes`
  (~1430) for a driver row. The refusal itself has been pinned since Part 4 by
  the `userdiff` rows of test/unit/application/primitives/internal/diff-config-gate.test.ts, so
  no assertion is lost.
- `test/unit/application/commands/diff-config-classes.test.ts`: the `none` block. It is an
  `it.each` over cheap memory-ctx calls with `DRV` (and K2 `[diff "foo"] wordregex`
  valueless), each resolving:
  - `add`, `reset`, `checkout` (a branch switch), `branchCreate`, `tagCreate` (or the tag
    command's create entry);
  - `revParse`, `describe({ dirty: true })`, `fsck`, `notesAdd`/`notesList`, `readFileAt`,
    `mv`, `rm`, `revList`, `nameRev`, `shortlog`, `sparseCheckout` list;
  - `rebaseAbort` mid-rebase (V14), `reflog({ action: 'exists', ref })`, and
    `submoduleList` with no gitlink.

  Read src/application/commands/index.ts for each command's exported name and input.
- `test/integration/diff-config-lazy-read-interop.test.ts`: the V-none rows for the same verbs
  on `DRV` (git 0, tsgit resolves). Flip the Part 11 `submodule status` (no submodule) row.
- `docs/use/errors.md`: the `CONFIG_BAD_BOOLEAN_VALUE` row (line ~263) says
  `diff.<d>.cachetextconv` / `diff.<d>.binary` "refuse the operational surface". Change it to
  name the diff config verbs: grep, cat-file, blame, log, show, whatchanged, diff, range-diff,
  merge, notes show, reflog, stash, cherry-pick, revert, rebase, submodule status (populated),
  status and commit. The `CONFIG_MISSING_VALUE` row (~254) gains the `diff.<d>.<string-key>`
  driver keys with the same verb list, and the `CONFIG_BAD_NUMERIC_VALUE` row (~255) gains
  `diff.renameLimit` / `status.renameLimit`. Keep each edit to the sentence it changes.

### TDD steps

1. RED: unit `none` block with `DRV`: every listed command resolves. Fails: the eager gate
   refuses `diff.foo.binary`.
2. RED: commands/internal/repo-state.test.ts driver rows flipped to "resolves". Fails for the
   same reason.
3. GREEN: drop the eager call, and move the helper and constants.
4. GUARD: diff-config-gate.test.ts's `userdiff` rows (Part 4). They pass, because the class
   finders have owned those keys since Part 4.
5. GUARD: the whole Half A suites (Parts 4–11 unit and interop). They pass, because every
   diffed verb has its own class.
6. GUARD: test/integration/config-boolean-interop.test.ts X19 (`diff` and `status` still
   refuse `diff.rt.binary`) and test/integration/missing-value-refusal-interop.test.ts
   (valueless textconv, `diff` still refuses).
7. REFACTOR: dead imports removed.

### Gate

npx vitest run test/unit/application/commands/diff-config-classes.test.ts test/unit/application/commands/internal/repo-state.test.ts test/unit/application/primitives/internal/diff-config-gate.test.ts test/unit/application/primitives/internal/repo-state.test.ts test/integration/diff-config-lazy-read-interop.test.ts test/integration/config-boolean-interop.test.ts test/integration/missing-value-refusal-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/repo-state.ts src/application/primitives/internal/diff-config-gate.ts test/unit/application/commands/internal/repo-state.test.ts test/unit/application/commands/diff-config-classes.test.ts test/integration/diff-config-lazy-read-interop.test.ts && npm run check:spelling

### Commit

fix(config): read diff driver keys only in the verbs that load diff config

## Part 13 — status pairs staged renames (ChangeKind gains renamed and copied)

### Context

Design §B2, §B4, ADR-1289, ADR-1294, rows S1, S9–S13, S19–S22. Commit type `feat(status)!:`.
Requirements R8 (default mode), R9, R12. The new kinds are **public**: `ChangeKind` and
`ChangedPath` are re-exported from src/application/commands/index.ts (line ~366). Surface gates
to pre-pay in this part:
- `reports/api.json`: regenerate with
  `npx typedoc --json reports/api.json --disableSources --out reports/api-tmp && rm -rf reports/api-tmp`
  (the `docs:json` script) and commit it. A huge id-renumbering diff is normal.
- There is no exhaustiveness switch over `ChangeKind` in src. Confirm with
  `grep -rn "ChangeKind" src`. `npm run check:types` reports any switch that needs the two arms.
- The barrel already carries the types; nothing to add there.
- docs/use/commands/status.md is updated in Part 18 (not a gate).

Files:
- `src/application/commands/status.ts`:
  - `ChangeKind` (line 65) gains `| 'renamed' | 'copied'`.
  - `ChangedPath` (line ~95) gains the member below. Update the interface's doc comment: the
    `head` side of a renamed/copied record is the source's HEAD blob.
    ```ts
    /** The source of a rename or copy, in either column: git's `<origPath>`, and its `<X|Y><score>` as an integer percentage. */
    readonly origin?: { readonly path: FilePath; readonly score: number };
    ```
  - `reportStatus` (line ~428) computes `staged = diffIndexAgainstTreeKeyed(index, headTree)`.
    It drops conflicted paths first (`unmerged.has(primaryPath(change))`; move that filter out
    of `collectStagedKinds`), then `await pairStagedRenames(ctx, staged, DEFAULT_PAIRING)`, then
    `collectStagedKinds`.
  - `collectStagedKinds` returns `Map<FilePath, StagedChange>`, with
    `interface StagedChange { readonly kind: ChangeKind; readonly origin?: ChangedPath['origin']; readonly source?: BlobSide }`
    keyed by `primaryPath(change)` (for a rename or copy, that is `newPath`; check
    src/domain/diff/change-path.ts). `source` is the old side (`oldId`/`oldMode`).
  - `buildChanges` and `buildChangedPath` take `StagedChange`. `head` comes from
    `staged.source ?? headTree?.entries.get(path)`, and `origin` is spread when present.
    `submoduleOf(head, indexEntry)` then sees the gitlink source (S21: `S...`).
  - `toStagedKind` (line ~600) gains `rename` → `'renamed'`, `copy` → `'copied'`. Delete the
    "never emits renames" sentence in its doc comment.
- `src/application/commands/internal/status-rename-pairing.ts` (new, internal):
  ```ts
  export interface StagedPairing { readonly mode: RenameDetection; readonly limit: number | undefined }
  export const DEFAULT_PAIRING: StagedPairing = { mode: 'renames', limit: undefined };
  /** git's status rename pass over the staged column; a diff with nothing to pair is returned as is, with no detector call. */
  export const pairStagedRenames = (ctx: Context, staged: TreeDiff, pairing: StagedPairing): Promise<TreeDiff>;
  export const similarityPercent = (similarity: SimilarityScore): number; // Math.floor(score * 100 / maxScore)
  ```
  - Pre-check (one pass over `staged.changes`): `mode === 'off'` → return. `'renames'` needs a
    `delete` and an `add`. `'copies'` needs an `add` and a `delete` or `modify`. Otherwise
    return `staged` as is.
  - Else `detectSimilarityRenames(ctx, staged, { copies: mode === 'copies' ? 'on' : 'off',
    ...(limit !== undefined && { limit }) })`, from
    src/application/primitives/detect-similarity-renames.ts (line ~1937, default limit 1000,
    threshold 50%, no warning on the limit skip). Pass no `preimage` (no harder copy search).
  - `RenameDetection` comes from src/domain/config/rename-detection.ts (Part 1). Part 14 wires
    the config; this part always passes `DEFAULT_PAIRING`.
- `test/unit/application/commands/status-renames.test.ts` (new): memory ctx (copy
  `seededRepo` from diff-config-classes.test.ts), `mv`/`add`/`rm`, then `status`, asserting
  whole records with `toEqual`.
- `test/integration/status-renames-interop.test.ts` (new). Copy `datedEnv`, `baseRepo`, `code`,
  `CONFLICT_XY`, `ZERO_OID`, `byPath` and `unmergedV2Line` from
  test/integration/status-interop.test.ts (lines 40–190), and extend them:
  - `code(kind)` adds `renamed` → `R`, `copied` → `C`.
  - v1 `reconstruct` prints a record with `origin` as `XY orig -> path`.
  - v2 `reconstructV2` prints a record with `origin` as `2 XY <sub> mH mI mW hH hI <R|C><score>
    path\torig`. The `<sub>` field is `N...`, or the `S…` form from `submodule` (see
    status.md "Gitlinks" for the rebuild). `<R|C>` takes the letter of the column that holds
    the rename (X if `staged` is renamed/copied, else Y).
  - Compare against git's DEFAULT `git status --porcelain` and `--porcelain=v2`: no
    `--no-renames` here. test/integration/status-interop.test.ts keeps `--no-renames`
    untouched.
  - Rows: S1, S9, S10, S11, S12, S13, S19, S20, S21, S22. Use the design's fixture: `c` and
    `f` are two different 10-line files and `g` is `x\n`.

Read-only: src/domain/diff/diff-change.ts (`RenameChange`/`CopyChange`, `similarity`),
src/domain/diff/rename-detect.ts (`RenameDetectOptions`), src/domain/diff/similarity.ts
(`SimilarityScore`).

Caution: status paths are escaped index keys (`viewOfEscaped` runs at the end of `buildChanges`).
The detector receives escaped `FilePath`s; its attribute lookups see the escaped form for lossy
paths only. Add no handling for that, but do not unescape before pairing.

### TDD steps

1. RED: unit S1. `mv c d` → one record
   `{ path: 'd', staged: 'renamed', origin: { path: 'c', score: 100 }, head: <c's HEAD blob>,
   index, worktree }`, and no record for `c`. Fails: main reports `deleted c` plus `added d`.
2. GREEN: the type widening, the pairing module, and the `collectStagedKinds`/`buildChangedPath`
   changes. Regenerate api.json.
3. RED: unit S9 (`R59`, `index` = the new blob) and S10 (below 50% → `deleted` plus `added`).
   S9 fails if the score is not floored as `similarityPercent` does. If step 2 already
   produced both, they are GUARDs (reason: the detector's threshold and score).
4. RED: unit S11 (`renamed` plus `unstaged: 'modified'`) and S12 (`unstaged: 'deleted'`, no
   `worktree`). GUARD if green after step 2.
5. GUARD: unit S19 (two exact renames with the limit forced low through a direct
   `pairStagedRenames(ctx, staged, { mode: 'renames', limit: 1 })` call: both pair, because
   exact pairs are never limited) and S20 (one source, two copies, copies off → `renamed` plus
   `added`).
6. RED: unit `pairStagedRenames` pre-check. With only adds, the returned diff is the same
   object (`toBe(staged)`): this proves "no detector call" without a spy. Fails until the
   pre-check exists (the detector returns a new object).
7. GUARD: the interop rows S1–S22 listed above.
8. Run `npx vitest run test/unit/application/commands test/integration/status-interop.test.ts
   test/parity`. Any existing test that staged a similar delete and add now sees a rename:
   update its expectation to git's (S1), and check the file against real git if in doubt.
   Expected: none (test/integration/status-interop.test.ts's v2 row stages `e.txt` deleted and
   `c.txt` added with 2-byte different contents, which do not pair).

### Gate

npx vitest run test/unit/application/commands/status-renames.test.ts test/unit/application/commands/status.test.ts test/integration/status-renames-interop.test.ts test/integration/status-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/status.ts src/application/commands/internal/status-rename-pairing.ts test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts && npm run check:spelling

### Commit

feat(status)!: pair staged renames and report them as renamed records with their origin

## Part 14 — status reads its rename mode and limit as G4 keeps them; the D-7 bench pair

### Context

Design §B1, §B5, ADR-1293, DOCTRINE D-7, rows S2–S8, S18, O19/O29 value side. Commit type
`feat(status):`. Requirement R8.

Files:
- `src/application/commands/internal/status-rename-config.ts` (new, internal):
  ```ts
  /** git's `git_status_config` rename slots: the last `status.*` entry, else the first `diff.*` entry, else the default. */
  export const readStatusRenameConfig = (ctx: Context): Promise<StagedPairing>;
  ```
  - It reads over `findEntries(ctx, 'status', 'renames')`, `findEntries(ctx, 'diff', 'renames')`,
    `findEntries(ctx, 'status', 'renameLimit')` and `findEntries(ctx, 'diff', 'renameLimit')`,
    from src/application/primitives/config-read.ts (line ~966; each returns entries in file
    order). Two slots, as the gate walk keeps them (Part 2):
    - mode = the last `status.renames` entry, else the first `diff.renames` entry, else
      `'renames'`;
    - limit = the last `status.renamelimit` whose value ≠ −1, else the first
      `diff.renamelimit`, else `undefined`.
  - Mind ordering across sections: a `diff.renames` above a `status.renames` is overridden by
    the latter. A `diff.renames` below a `status.renames` is never read.
  - Parse with `parseRenameDetection` and `parseGitInt`. The gate has already refused anything
    malformed, so a refused parse here is unreachable. Do not add a dead branch: narrow with
    a single assertion helper that throws `configBadBooleanValue` / `configBadNumericValue`.
    That keeps it total without a silent fallback. Cover
    the throw arm by calling `readStatusRenameConfig` directly in the unit suite, with no gate.
  - Non-positive limit: pin first (step 1).
- `src/application/commands/internal/status-rename-pairing.ts`: no change expected. Touch it
  only if step 1 needs a limit mapping.
- `src/application/commands/status.ts`: `reportStatus` passes `await readStatusRenameConfig(ctx)`
  instead of `DEFAULT_PAIRING`. The gate ran first (Part 8), so the reader cannot meet a bad entry.
- `test/unit/application/commands/status-renames.test.ts`: extend it.
- `test/integration/status-renames-interop.test.ts`: extend it with rows S2–S8 and S18, plus
  the step-1 pin row.
- `test/bench/status.bench.ts` (93 lines): the D-7 pair (design §B5).
  - `buildRenameScenario(fixture, renames: 'true' | 'false')` is a tsgit-only sibling of
    `buildTierScenario` (lines 42–65), with no `baseline`.
    - `copyFixtureToScratch(fixture.cwd)` (test/bench/support/fixture-scratch.ts).
    - A setup handle `openRepository({ cwd })`:
      `repo.config.set({ key: 'status.renames', value: renames, scope: 'local' })`. Check the
      exact `config.set` input in src/application/commands/config.ts.
    - Rename the first `RENAME_COUNT` files of shard `d0` (listed with
      `fs.readdirSync(path.join(cwd, 'd0'))`, sorted) with one repo.mv call per file, from d0/NAME to d0/renamed-NAME.
    - `await sleep(SETTLE_DELAY_MS)`, one `repo.status()`, then `dispose()` the setup handle.
    - Open the measured handle, `assertIndexUntouched(cwd, scenario, () => repo.status())`,
      and return `{ sut: () => repo.status(), teardown }`.
  - Start with `const RENAME_COUNT = 100`.
  - Register two `tieredScenario(MULTI_TIERS, …)` calls (test/bench/support/tiered-bench.ts).
    Their titles end in a form whose keys end in `> tsgit`, as the file's other rows do:
    - `'When status() reports staged exact renames with status.renames = true, Then compare
      tsgit against its floor twin'`
    - `'… with status.renames = false (the floor twin), …'`
  - Measure before setting the gate. Machine quiet first: `uptime`, and
    `pgrep -fl "vitest|stryker"` shows no foreign process. Then run
    `npx vitest bench --run --config vitest.bench.config.ts test/bench/status.bench.ts` three
    times; ratio = pair mean / twin mean, per tier.
  - Defect ratio: a throwaway, uncommitted variant of the pair row where each destination's
    first byte is overwritten before `repo.add`, so every pair goes inexact. Measure it once.
    If the measured and defect ratios sit within noise (overlapping across the three runs),
    raise `RENAME_COUNT` until they separate.
  - Gate = a value between the measured ratio and the defect ratio. Record it in the bench
    file's top doc comment with the three measured ratios, the defect ratio, the load average,
    `node --version` and `git --version`, as test/bench/status-racy-window.bench.ts's header
    and ADR-1267 record theirs. Enforcement is by hand from the bench output: no tooling
    reads a ratio between two rows. Part 18 copies these numbers into design §B5.

### TDD steps

1. Pin (throwaway): `git status --porcelain` with `status.renamelimit = 0` and two inexact
   renames. If git pairs them, a non-positive limit means "no limit" (diffcore-rename caps it
   at 32767): map `limit <= 0` to `undefined` in the reader. If git does not pair, pass the
   value through. Commit the pin as an interop row either way.
2. RED: unit S2 (`diff.renames=false`) → `deleted` plus `added`; S3 (`diff.renames=true`,
   `status.renames=false`) → `deleted` plus `added`; S4 (`diff.renames=false`,
   `status.renames=true`) → `renamed`. Fails: Part 13 always pairs.
3. GREEN: `readStatusRenameConfig` and its use in `reportStatus`.
4. RED: unit S6 (`diff.renames=copies`, `cp c e`, `echo >> c`, `add c e`) → `modified c` plus
   `{ path: 'e', staged: 'copied', origin: { path: 'c', score: 100 } }`. S7 has the same shape
   via `status.renames=copies`. S8 → `copied d` plus `renamed e`. S5 (source unmodified) →
   `added e`. Fails if step 3's pre-check left out the copies arm; otherwise GUARD.
5. RED: unit S18. `status.renamelimit=1` with two inexact renames → four records
   (`deleted`/`added`), and `ctx.logger.warn` never receives a call (assert through a
   recording logger's collected messages, not a spy count). Also O29 value side: `T,REN` →
   `renamed` (the first value settles it). Fails until the limit is read.
6. GREEN: the limit slot.
7. GUARD: the interop rows.
8. Bench: land the pair rows, measure, and record (Context above). Not a TDD cycle. The gate
   check is by hand.

### Gate

npx vitest run test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/status-rename-config.ts src/application/commands/internal/status-rename-pairing.ts src/application/commands/status.ts test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts test/bench/status.bench.ts && npm run check:spelling

### Commit

feat(status): steer status rename pairing with status.renames, diff.renames and their limits

## Part 15 — status hides intent-to-add entries from the staged column

### Context

ADR-1291, design §B3 (first half), gap G-f, rows S15, S16, S17. Commit type `fix(status):`.
Requirement R10 (visibility half).

Files:
- `src/application/commands/status.ts`:
  - The staged diff runs over an index view without intent-to-add entries
    (`entry.flags.intentToAdd`, src/domain/git-index/index-entry.ts). Build the view only when
    one exists: `index.entries.some(isIntentToAdd)` → `{ ...index, entries:
    index.entries.filter(not ita) }`, else `index` itself. Then call
    `diffIndexAgainstTreeKeyed(view, headTree)`. A path in HEAD whose index entry is ita
    becomes a staged `deleted` (S17 `DA`).
  - The work-tree column: an ita entry whose file is present reports `unstaged: 'added'`.
    `toUnstagedKind` cannot see the flag, so decide in `buildChangedPath` / `unstagedKindOf`
    from the stage-0 entry. The record omits `index` for an ita entry (git's v2 prints `mI
    000000`, `hI` zeros: S15 `1 .A N... 000000 000000 100644 0… 0… d`).
  - An ita entry whose file is absent: pin first (step 1).
- `test/unit/application/commands/status-renames.test.ts`: extend it. Create an ita entry with
  `add` and its intent-to-add option; read src/application/commands/add.ts for the option name.
- `test/integration/status-renames-interop.test.ts`: S15 (` D c` / ` A d`, dissimilar, so no
  pairing even after Part 16), S16 (`D  c` / ` A d`), S17 (`DA c`), plus the step-1 pin row.
  tsgit main reports `AM` / `added/modified` for these rows.

Read-only: src/application/primitives/compare-working-tree-entry.ts (`shouldRefresh` already
skips ita entries, line ~325), src/domain/git-index/index-entry.ts.

### TDD steps

1. Pin (throwaway): `git add -N d; rm d; git status --porcelain` and `--porcelain=v2`. Record
   what git prints for the ita path; S-matrix does not cover it. Fold that shape. This is not
   a blocker unless git crashes.
2. RED: unit S15 shape. `rm c; cp f d; add -N d` → `c` is `unstaged: 'deleted'`, and `d` is
   `{ path: 'd', unstaged: 'added', worktree: { mode: '100644' } }` with no `staged`, no
   `index` and no `head`. Fails: main reports `staged: 'added', unstaged: 'modified'`.
3. GREEN: the ita view and the work-tree kind.
4. RED: unit S17. `git rm --cached c; add -N c` → `{ staged: 'deleted', unstaged: 'added',
   head, worktree }` with no `index`. GUARD if step 3 covers it.
5. RED: unit for the step-1 row. GUARD if already covered.
6. GUARD: unit S16 and the interop rows.
7. REFACTOR: the ita view in one named helper (`stagedView(index)`).

### Gate

npx vitest run test/unit/application/commands/status-renames.test.ts test/unit/application/commands/status.test.ts test/integration/status-renames-interop.test.ts test/integration/status-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/status.ts test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts && npm run check:spelling

### Commit

fix(status): hide intent-to-add entries from the staged column as git's status does

## Part 16 — status pairs an intent-to-add entry with a deleted tracked path

### Context

ADR-1291, design §B3 (second half), rows S14, S15 (no pair). Commit type `feat(status):`.
Requirement R10 (pairing half). DC-P5 is resolved as option B (ADR-1296). Add the inexact pin as a
RED interop row: `seq 1 10 > c`, commit, `mv c d`, rewrite lines 8–10 of `d` to `X`/`Y`/`Z`,
`git add -N d` ⇒ v1 ` R c -> d`, v2 score `R66`, `hH` = `hI` = the source's index blob.

Files:
- `src/application/commands/internal/status-rename-pairing.ts`: add
  ```ts
  /** git's work-tree rename pass: deleted tracked paths (`absent`) against intent-to-add entries, the work-tree content hashed for those entries only. */
  export const pairWorktreeRenames = (ctx: Context, input: WorktreePairingInput, pairing: StagedPairing): Promise<ReadonlyArray<WorktreePair>>;
  ```
  - Run only when both sets are non-empty and `pairing.mode !== 'off'`.
  - The synthetic diff: `delete` = tracked stage-0, non-ita entries whose delta is `absent`
    (`oldId` = the index blob). `add` = ita entries whose file is present (`newId` = the
    work-tree blob, hashed under the check-in conversion without writing:
    `hashBlob(ctx, bytes, { write: false })` from src/application/primitives/hash-blob.ts).
  - For the cleaned bytes, reuse the conversion compare-working-tree-entry.ts applies before
    hashing. Find the helper it calls for the content compare: stash.ts's `cleanedContent`
    (~275) is private, so check whether a shared primitive backs both, and import that one.
  - Returns the pairs: destination path, source path, score.
- `src/application/primitives/detect-similarity-renames.ts` (option B only):
  `detectSimilarityRenames(ctx, diff, options, preimage, extraBlobs?:
  ReadonlyMap<ObjectId, Uint8Array>)`. It is consulted in `hydrateOneId` (~line 663, the one
  `readBlob(ctx, id)` of the matrix path) before the object store. The break pass's
  `readBlob` calls (~1070–1071) are not reached, because `breakRewrites` is off. Thread the
  parameter only to `hydrateOneId`'s callers (`hydrateFingerprints` ~687 and its two call
  sites ~876, ~1774). It stays internal: detect-similarity-renames.ts is not in
  src/application/primitives/index.ts. Check with
  `grep -n detect-similarity src/application/primitives/index.ts`.
- `src/application/commands/status.ts`: `reportStatus` runs `pairWorktreeRenames` after the
  staged pass, with the scanned `workingMap` and `stage0Map`. It merges each pair into the
  destination's record: `unstaged: 'renamed'`, `origin`, `index` = **the source's** index blob,
  and `head` copied from that index side (S14 v2: `2 .R N... 100644 100644 100644 e225… e225…
  R100 d\tc`). It drops the source's ` D` record.
- `test/unit/application/commands/status-renames.test.ts`: extend it.
- `test/integration/status-renames-interop.test.ts`: S14, an inexact pin row (step 1), and S15
  still unpaired.

### TDD steps

1. Pin (throwaway): `mv c d; echo extra >> d; git add -N d; git status --porcelain=v2`. If git
   prints ` R` with a score below 100 (expected), option B is needed for faithfulness. Under
   option A, commit this row as the documented divergence (tsgit ` D` / ` A`) instead.
2. RED: unit S14. `mv c d` on disk, `add -N d` → `{ path: 'd', unstaged: 'renamed', origin: {
   path: 'c', score: 100 }, index: <c's index blob>, head: <same>, worktree }`, and no `c`
   record. Fails: Part 15 reports ` D c` and ` A d`.
3. GREEN: `pairWorktreeRenames` and its merge into `reportStatus`.
4. RED (option B): unit for the step-1 inexact row → `renamed` with `score` < 100. Fails with
   an object-not-found from the detector, which reads the unstored work-tree blob from the
   store.
5. GREEN (option B): `extraBlobs`.
6. GUARD: unit S15 (dissimilar, no pair). It passes because the score is under the threshold.
7. GUARD: the interop rows, and the detector's own suite
   (test/unit/application/primitives/detect-similarity-renames.test.ts) is unchanged.

### Gate

npx vitest run test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts test/unit/application/primitives/detect-similarity-renames.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/internal/status-rename-pairing.ts src/application/primitives/detect-similarity-renames.ts src/application/commands/status.ts test/unit/application/commands/status-renames.test.ts test/integration/status-renames-interop.test.ts && npm run check:spelling

### Commit

feat(status): pair an intent-to-add entry with a deleted path in the work-tree column

## Part 17 — dirty checks skip rename pairing; clean rows unmoved

### Context

Design §B5 "Pairing runs only…", internal-consumers table, R11, R7. Commit type
`perf(status):` (DC-P8). This is the last src part: the phase-boundary size note in Shared
facts applies after it.

Files:
- `src/application/commands/status.ts`: `DirtyCheckStatusOptions` gains
  `readonly pairRenames?: false;` (internal). With it set, `reportStatus` skips
  `readStatusRenameConfig`, `pairStagedRenames` and `pairWorktreeRenames`, so it pays none of
  them. Thread it through `scanAndReport` → `reportUnderLock` → `reportStatus` (the `LockedScan`
  record, line ~212). `submoduleStatesOf` (~360) passes `pairRenames: false` to its children.
- `src/application/commands/describe.ts`: `computeDirty` →
  `statusForDirtyCheck(ctx, { diffConfigGate: false, pairRenames: false })`.
- `src/application/commands/rm.ts`: line ~412 →
  `statusForDirtyCheck(child, { submoduleIgnore: 'none', pairRenames: false })`.
- `src/application/commands/submodule.ts`: `assertSubmoduleClean` (~428) `status(child)` →
  `statusForDirtyCheck(child, { pairRenames: false })`.
- `src/application/commands/worktree.ts`: line ~382 `status(child)` →
  `statusForDirtyCheck(child, { pairRenames: false })`.
- `test/unit/application/commands/status-renames.test.ts`: extend it.

### TDD steps

1. GUARD: unit, a submodule or worktree child with a staged `mv`. `describe({ dirty: true })`
   → dirty, `rm` of the submodule → refuses as modified, `worktreeRemove` → refuses dirty.
   Each passes before and after, because pairing never changes `clean` or `changes.length > 0`
   (design §internal consumers). Add these first. They are the behaviour lock for the switch.
2. RED: unit `statusForDirtyCheck(ctx, { pairRenames: false })` after `mv c d` → `deleted c`
   plus `added d` (no pairing). Fails: the option does not exist, so the call pairs.
3. GREEN: the option and the four caller changes.
4. Bench, after the commit (memory: run `bench:ab` after the commit). On a quiet machine, run
   `npm run bench:ab -- main HEAD 3 status.bench.ts status-dirty.bench.ts`. The settled and
   stat-invalid rows and status-dirty.bench.ts must stay within `bench-check`'s threshold
   (`DEFAULT_THRESHOLD_PCT = 10`, tooling/bench-check.ts). The Part 14 pair rows show as `new`.
   If a clean row moves beyond the threshold, stop and hand back a blocker with the
   `bench:ab` output.

### Gate

npx vitest run test/unit/application/commands/status-renames.test.ts test/unit/application/commands/describe.test.ts test/unit/application/commands/rm.test.ts test/unit/application/commands/worktree.test.ts test/unit/application/commands/submodule.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/status.ts src/application/commands/describe.ts src/application/commands/rm.ts src/application/commands/submodule.ts src/application/commands/worktree.ts test/unit/application/commands/status-renames.test.ts && npm run check:spelling

### Commit

perf(status): skip rename pairing in every dirty check

## Part 18 — docs: status records, the ledger row and the measured bench ratio

### Context

Design PD1, §B4, §B5, ADR-1288, D-8. Docs only, no src delta. Commit type `docs:`
(DC-P7).

Files:
- `docs/use/commands/status.md`:
  - `type ChangeKind = string;` (line ~25) lists the seven kinds.
  - The `ChangedPath` block (~38) gains `origin?: { path; score }`.
  - A new bullet "Renames and copies" covers: staged pairing by default; `status.renames` over
    `diff.renames`, with G4's first-value rule; `copies`; the 50% threshold; the limit chain
    `status.renameLimit` → `diff.renameLimit` → 1000, with exact pairs never limited and no
    warning; `origin.score` as git's integer percentage; and how to rebuild v1
    `R  c -> d` and v2 `2 R. … R100 d\tc` from the fields.
  - A bullet "Intent-to-add" covers ` A`, ` R` and `DA`, with the `index` side omitted.
  - The refusal list names the status-class keys and the work-tree-first order.
- `docs/known-divergences.md`, section "Rare configuration and edge input" (line ~159): append
  design PD1's ready-to-copy row, verbatim, as a `- **(diff config)** …` bullet. Under DC-P5
  option A, add a second bullet: "(status intent-to-add inexact rename)", with Part 16's
  step-1 pin.
- `docs/design/diff-driver-config-lazy-read.md` §B5: record the three measured ratios, the
  defect ratio, load, the Node and git versions and the gate, copied from
  test/bench/status.bench.ts's top doc comment (Part 14).
- If a cspell word is new, add it to the edited file's `cspell:ignore` header.

### TDD steps

1. GUARD: `npm run check:spelling` and `npm run check:doc-links` on the edited files. They
   pass when the prose is clean. There is no code, so there are no RED entries.

### Gate

npm run check:spelling && npm run check:doc-links

### Commit

docs: document status rename records and the display-only diff key divergence

## Decision candidates

Load-bearing choices the design and rulings do not settle. Each has a recommendation; the
session or the user decides.

| # | Choice | Alternatives (≤3) | Recommendation | Why |
|---|---|---|---|---|
| DC-P1 | Where the shared gate skeleton lives | A: a generic `assertOperationalRepositoryWithFinders(ctx, { finders, workTree?, settingsFirst?, order? })` in repo-state.ts, with diff-config-gate.ts mapping classes to finder lists and CommandKeys re-expressed on it. B: diff-config-gate.ts owns its own skeleton and CommandKeys stays as is. C: a single module that holds both variants. | A | §A3 asks the two variants to share one skeleton. A keeps `EagerCandidate`/`selectEagerCandidate`/`computeGateVerdict` private to the module that owns the memo, and avoids an import cycle (diff-config-gate imports repo-state, never the reverse). |
| DC-P2 | Encoding `blame`'s extra finder and the class-less G8 gates | A: `DiffConfigClass` gains `'blame'` and `'none'`. B: an `extras` finder list on the gate, and `diff` optional. C: separate entry points per case. | A | A closed union keeps `CLASS_FINDERS` a total `Record` that the compiler checks. `'none'` serves `rebase.run`/`rebase.abort`/`reflog exists`, which need the work-tree-first order with no diff pass. |
| DC-P3 | When driver keys leave the eager race | A: Part 12, after every diffed verb is wired (Parts 4–11 overlap with the eager race, which is harmless because a key is refused either way). B: first, with intermediate commits in which unwired verbs stop refusing `DRV`. | A | Every commit stays green and no verb regresses between parts. The overlap is two calls into one exported helper, not duplicated code (no jscpd hit). |
| DC-P4 | Where `diff.ignoreSubmodules`'s grammar lives | A: move it to src/domain/submodule/ignore-mode.ts and re-export the type from submodule-state.ts. B: duplicate the four literals in config-read.ts. | A | The dependency rule forbids primitives importing commands. B duplicates a grammar. |
| DC-P5 | Inexact intent-to-add work-tree pairing — **resolved B (ADR-1296)**: pinned, git 2.56.1 pairs `seq 1 10 > c; commit; mv c d; rewrite lines 8–10; add -N d` as ` R c -> d`, v2 `2 .R N... 100644 100644 100644 <c-index-oid> <c-index-oid> R66 d\tc` | A: pair by blob-id equality only, and ledger the inexact case. B: give `detectSimilarityRenames` an internal `extraBlobs` map consulted by `hydrateOneId`, so the unstored work-tree blob can be scored. C: write the work-tree blobs to the object store first. | B | The prime directive, and D-5 (the seam is edited here). C writes objects that git's status never writes. A is cheaper but keeps a proven divergence. If A is chosen, Part 16 drops its detector change and Part 18 adds the ledger row. |
| DC-P6 | R7's "one scan of the cached token stream" | A: each class runs its finders as separate walks over the cached tokens (up to 7 for `ui`, no re-read). B: one fused walk per class. | A | It reuses Parts 2–3's finders unchanged. Each walk is a scan of a small in-memory token array, the checkout precedent. Part 17's `bench:ab` on the settled status row is the check. If it moves, B becomes the fold. |
| DC-P7 | Where PD1 (the ledger row) lands | A: a standalone `docs:` part at the end, with status.md and the bench ratio. B: riding with Part 12, the last Half A part. | A | One docs part also records Part 14's measured ratio in the design and documents the new record shape. Part 12 is at its file ceiling. |
| DC-P8 | Commit type of the dirty-check part | A: `perf(status):`. B: `feat(status):`. | A | It changes cost only, not output. ADR-1294 types the parts that change behaviour, and commitlint allows `perf`. |

## Self-review notes (resolved in the parts above)

- An Exact-only RED cannot exist for `DRV` before Part 12, because eager still refuses it. Each
  class therefore has a RED key that main does not refuse (Shared facts table).
- Merge's `parseRenames` keeps its valueless refusal. G6 reads through `repo_config_get_string`,
  so Part 1 delegates after `requireValue`, not before.
- G4's limit slot stays unset on an explicit −1 (`rename_limit == -1`). Part 2 pins it first,
  and Part 14's reader follows the same rule.
- `describe --dirty` switches to `diffConfigGate: false` BEFORE status gains its gate (Part 8,
  step 2), so no GREEN breaks its test.
- Stash keeps `assertRepoSettingsValid` after the config pass, as on main. Only the work tree
  moves first (ADR-1290).
- Part 4, step 0 pins design §A3's settings-before-work-tree order before the skeleton fixes it.
  That order came from the design, not from a pin. git.c's source suggests the opposite.
- Cross-part file overlaps flagged by plan-lint are intentional:
  - status.ts (Parts 8, 13–17) is the one record builder every Half B step extends.
  - repo-state.ts: Part 4 adds the skeleton, and Part 12 removes the eager driver call only
    once every verb is wired (DC-P3).
  - describe.ts and submodule.ts: Parts 8 and 11 change their config gates (Half A), and
    Part 17 changes their dirty-check cost (Half B). These are different behaviours and
    different commits (ADR-1294 types them apart).
- `pull` needs no source change: it delegates to `mergeRun`/`rebaseRun`, and its own eager gate
  gives O41.
