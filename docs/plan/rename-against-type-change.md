<!-- cspell:ignore gitlink gitlinks typechange unmerged renormalize mergeable unblocks worktrees relinked nonexistent -->
# Plan — rename-against-type-change

> Source: design doc `docs/design/rename-against-type-change.md` · Rulings `R-1390, R-1391, R-1392, R-1393, R-1394`
> The plan is the implementation script AND the knowledge handoff. Part agents start
> with zero context: whatever a part block omits is paid later as agent rediscovery.
> `plan-lint.sh` enforces the schema below — the plan phase cannot close without it.

## Order, and the design part each part delivers

```
Part 1  twin harness + rows both tools agree on     no src delta
Part 2  readers of a conflict that carries bytes    design P1 and P2, what reads their conflicts
Part 3  forced conflicts meet the directory check   design P1 (change 5)
Part 4  a path conflict outlives a clean result     design P2 (change 3)
Part 5  type change                                 design P3 (changes 1, 2, rest of 3)
Part 6  split rename, destination taken             design P4 (change 4)
Part 7  live rename beside a directory              design P5 (change 6)
```

The design's order is kept. Two parts come before it, for one reason: design P1 and P2 each edit nine
files or more, and the ceiling is six.

- Part 2 lands first what Parts 3 and 4 produce. Alone it changes no merge. The other way round, a
  split rename would be staged with the side's own blob instead of the merged one between two commits.
- `three-way-tree.ts` and `merge-renames.ts` are edited by several parts, as in the design. Each part is
  one behaviour. Merging parts would pass the ceiling.

**Every row and every expected value below was run.** `<scratch>` is the run's scratch directory, named by
the brief. `<scratch>/plan-stages/s<k>/src` is the prototype source after design part k (s0 is the code
today, s1 is after Part 3, s2 after Part 4, s3 after Part 5, s4 after Part 6, s5 after Part 7). The
interop tables ran on all six: 475 tests, all green at s5, each row red or green exactly where the part
says. If `<scratch>` is gone, nothing is lost: the code is in this plan.

**Public surface.** No part adds a public symbol. No error code, no command, no barrel entry. The one
documented surface that moves is the comments on `MergeConflict` (Part 2), which `reports/api.json` copies.

**For the documentation phase, not for a part.** docs/use/commands/merge.md, lines 185-191 (rename
conflicts) and 236-240 (file vs directory), describe what these parts change.

## Part 1 — twin harness for a rename met by another change

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

Test infrastructure and one docs row. No `src/` delta.

- Edit `test/integration/merge-twin-fixtures.ts`.
- Create `test/integration/rename-twin-fixtures.ts`. No new public symbol: a test helper.
- Edit `test/integration/merge-file-directory-rename-interop.test.ts` (134 lines, one describe).
- Edit `docs/known-divergences.md`.

**What exists.** virtual-base-fixtures.ts (same directory, read only) already builds a history by
plumbing, with gitlinks, modes, config and a pinned date: `buildHistory(pair, spec, checkout)`, `Files`,
`SpecialEntry`, `HistorySpec`, `CommitSpec`, `EPOCH`, `MERGE_ENV`, `looseObjects(dir)`,
`newObjects(dir, before)`. interop-helpers.ts has `GIT_AVAILABLE`, `git(dir, ...args)`,
`makePeerPair(slug)`, `PeerPair`, `tryRunGitWithExit(args, { env })`, all with `GIT_*` scrubbed.
merge-twin-fixtures.ts has `twinState(dir)` (HEAD, stages, files, MERGE_HEAD, MERGE_MSG, AUTO_MERGE),
`onDisk`, `stashTheSide`, `IDENTITY_CONFIG`, `POSIX`.

**The gap.** `twinState` (line 142) lists only top-level names, and `onDisk` (line 155) throws `EISDIR` on a
directory. The change:

```diff
@@ -139,2 +139,12 @@
   );
+
+/** Every file and link under `dir`, and every directory that holds nothing. */
+const namesUnder = (dir: string, from = ''): string[] =>
+  readdirSync(path.join(dir, from), { withFileTypes: true })
+    .filter(({ name }) => name !== '.git')
+    .flatMap((entry) => {
+      const name = path.posix.join(from, entry.name);
+      const held = entry.isDirectory() ? namesUnder(dir, name) : [];
+      return held.length === 0 ? [name] : held;
+    });

@@ -145,4 +155,3 @@
   files: Object.fromEntries(
-    readdirSync(dir)
-      .filter((name) => name !== '.git')
+    namesUnder(dir)
       .sort()
@@ -155,3 +164,3 @@

-/** The file's kind and bytes as one line, `undefined` when nothing stands there. */
+/** The kind and bytes of what stands at `name` as one line, `undefined` when nothing does. */
 export const onDisk = (dir: string, name: string): string | undefined => {
@@ -161,2 +170,3 @@
   if (stat.isSymbolicLink()) return `link ${readlinkSync(at)}`;
+  if (stat.isDirectory()) return 'empty directory';
   return `${(stat.mode & 0o100) === 0 ? 'plain' : 'exec'} ${readFileSync(at, 'latin1')}`;
```

No existing caller has a directory in its tree, or it would throw today. So their output cannot change.

**The new fixture**, ready to paste (type-checked and lint-clean):

```ts
/**
 * A rename on one side met by a change of the same paths on the other, as canonical git builds it,
 * in two directories: git runs a command that merges in the first, tsgit in the second. Each case
 * runs both ways round, so neither tool can favour the side that renames.
 */
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { git, type PeerPair, tryRunGitWithExit } from './interop-helpers.js';
import { IDENTITY_CONFIG, POSIX, stashTheSide, twinState } from './merge-twin-fixtures.js';
import {
  buildHistory,
  type CommitSpec,
  EPOCH,
  type Files,
  type HistorySpec,
  looseObjects,
  MERGE_ENV,
  newObjects,
  type SpecialEntry,
} from './virtual-base-fixtures.js';

/** Eight lines of one file, some of them edited, so a rename stays similar enough to detect. */
export const lines = (edits: Readonly<Record<number, string>> = {}, word = 'line'): string =>
  Array.from({ length: 8 }, (_, i) => `${edits[i + 1] ?? `${word} ${i + 1}`}\n`).join('');

export const link = (target: string): SpecialEntry => ({ mode: '120000', content: target });
export const exec = (content: string): SpecialEntry => ({ mode: '100755', content });
export const gitlink = (digit: string): SpecialEntry => ({
  mode: '160000',
  content: digit.repeat(40),
});

/** What the base holds, what the side that renames holds, and what the other side holds. */
export interface RenameCase {
  readonly title: string;
  readonly base: Files;
  readonly renaming: Files;
  readonly other: Files;
  readonly exitCode: 0 | 1;
  /** Stages `git merge` leaves per path when ours renames, as `stagesAt` reads them. */
  readonly stages: Readonly<Record<string, string>>;
  readonly config?: HistorySpec['config'];
  /** `-X` values. */
  readonly options?: ReadonlyArray<string>;
}

export interface RenameRow extends Omit<RenameCase, 'renaming' | 'other'> {
  readonly who: 'we rename' | 'they rename';
  readonly ours: Files;
  readonly theirs: Files;
}

const isPosixOnly = ({ base, renaming, other }: RenameCase): boolean =>
  [base, renaming, other]
    .flatMap((files) => Object.values(files))
    .some((entry) => typeof entry === 'object' && 'mode' in entry && entry.mode !== '160000');

const OTHER_SIDE: Readonly<Record<string, string>> = { HEAD: 'side', side: 'HEAD', 2: '3', 3: '2' };

const otherSide = (token: string): string => OTHER_SIDE[token] ?? token;

/** The stages once theirs renames: the labels and stages 2 and 3 trade places. */
const mirrored = (stages: RenameCase['stages']): RenameCase['stages'] =>
  Object.fromEntries(
    Object.entries(stages).map(([name, held]) => [
      name.replace(/(?<=~)(HEAD|side)/g, otherSide),
      [...held].map(otherSide).sort().join(''),
    ]),
  );

/** Each case twice, once per side that renames; links and modes need a POSIX disk. */
export const bothWays = (cases: ReadonlyArray<RenameCase>): ReadonlyArray<RenameRow> =>
  cases
    .filter((row) => POSIX || !isPosixOnly(row))
    .flatMap(({ renaming, other, ...shared }) => [
      { ...shared, who: 'we rename', ours: renaming, theirs: other },
      {
        ...shared,
        who: 'they rename',
        ours: other,
        theirs: renaming,
        stages: mirrored(shared.stages),
      },
    ]);

/** The rows as `describe.each` titles them; `%s` prints a title whole where `$title` cuts it. */
export const titled = (cases: ReadonlyArray<RenameCase>) =>
  bothWays(cases).map((row) => [row.title, row.who, row] as const);

const REST: Files = { keep: 'keep\n', 'z/keep': 'z keep\n' };

const commit = (name: string, parents: ReadonlyArray<string>, files: Files): CommitSpec => ({
  name,
  parents,
  at: EPOCH + 1,
  files: { ...REST, ...files },
});

type Build = (row: RenameRow) => HistorySpec;

const forked: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('main', ['base'], ours),
    commit('side', ['base'], theirs),
  ],
  branches: { main: 'main', side: 'side' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** The commit to revert holds the base; its parent holds their side. */
const reverted: Build = (row) => ({
  ...forked(row),
  commits: [
    commit('side', [], row.theirs),
    commit('base', ['side'], row.base),
    commit('main', ['base'], row.ours),
  ],
});

const stashed: Build = (row) => ({ ...forked(row), prepare: stashTheSide });

/** `topic` merges `main`'s files with `side`'s; rebased over `onto`, the merge runs again. */
const recreated: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('onto', ['base'], { ...base, onto: 'onto\n' }),
    commit('one', ['base'], ours),
    commit('two', ['base'], theirs),
    commit('topic', ['one', 'two'], { resolved: 'resolved\n' }),
  ],
  branches: { main: 'topic', onto: 'onto' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** `main` and `side` merge each other's parent, so git first merges the two into a virtual base. */
const crossed: Build = ({ base, ours, theirs, config = [] }) => ({
  commits: [
    commit('base', [], base),
    commit('one', ['base'], ours),
    commit('two', ['base'], theirs),
    { name: 'main', parents: ['one', 'two'], at: EPOCH + 2, files: { sameTreeAs: 'one' } },
    { name: 'side', parents: ['two', 'one'], at: EPOCH + 2, files: { sameTreeAs: 'two' } },
  ],
  branches: { main: 'main', side: 'side' },
  config: [...IDENTITY_CONFIG, ...config],
});

/** A command whose merge takes `main` as ours and `side` as theirs. */
export interface Consumer {
  readonly command: string;
  readonly build: Build;
  readonly checkout: 'main' | 'side';
  readonly git: ReadonlyArray<string>;
  readonly run: (repo: Repository, row: RenameRow) => Promise<{ readonly kind: string }>;
}

export const MERGE: Consumer = {
  command: 'merge',
  build: forked,
  checkout: 'main',
  git: ['merge', '--no-edit', 'side'],
  run: (repo, { options = [] }) => repo.merge.run({ rev: 'side', strategyOptions: options }),
};

/** The inner merge meets the case; its tree is one of the objects the run writes. */
export const OVER_A_VIRTUAL_BASE: Consumer = {
  ...MERGE,
  command: 'merge, over a virtual base',
  build: crossed,
};

/** Every other command that merges trees. */
export const REPLAYS: ReadonlyArray<Consumer> = [
  {
    command: 'cherry-pick',
    build: forked,
    checkout: 'main',
    git: ['cherry-pick', 'side'],
    run: (repo) => repo.cherryPick.run({ commits: ['side'] }),
  },
  {
    command: 'revert',
    build: reverted,
    checkout: 'main',
    git: ['revert', '--no-edit', 'main~1'],
    run: (repo) => repo.revert.run({ commits: ['main~1'] }),
  },
  {
    command: 'rebase',
    build: forked,
    checkout: 'side',
    git: ['rebase', 'main'],
    run: (repo) => repo.rebase.run({ upstream: 'main' }),
  },
  {
    command: 'rebase -r, at a pick',
    build: forked,
    checkout: 'side',
    git: ['rebase', '-r', 'main'],
    run: (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true }),
  },
  {
    command: 'rebase -r, at a merge',
    build: recreated,
    checkout: 'main',
    git: ['rebase', '-r', 'onto'],
    run: (repo) => repo.rebase.run({ upstream: 'onto', rebaseMerges: true }),
  },
  {
    command: 'stash apply',
    build: stashed,
    checkout: 'main',
    git: ['stash', 'apply'],
    run: (repo) => repo.stash.apply({}),
  },
  {
    command: 'stash pop',
    build: stashed,
    checkout: 'main',
    git: ['stash', 'pop'],
    run: (repo) => repo.stash.pop({}),
  },
];

/** The stages the index holds for exactly these names, `''` for one it lacks. */
export const stagesAt = (
  dir: string,
  names: ReadonlyArray<string>,
): Readonly<Record<string, string>> => {
  const held = git(dir, 'ls-files', '--format=%(stage) %(path)').split('\n');
  const stagesOfOne = (name: string): string =>
    held.flatMap((line) => (line.slice(2) === name ? [line.slice(0, 1)] : [])).join('');
  return Object.fromEntries(names.map((name) => [name, stagesOfOne(name)]));
};

const STOP_FILES = [
  'MERGE_HEAD',
  'MERGE_MODE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'sequencer/todo',
  'rebase-merge/done',
  'rebase-merge/git-rebase-todo',
  'rebase-merge/message',
  'rebase-merge/stopped-sha',
];

const gitFile = (dir: string, name: string): string | undefined => {
  const at = path.join(dir, '.git', name);
  return existsSync(at) ? readFileSync(at, 'utf8') : undefined;
};

/** What the command left: HEAD, stages, files, message, `AUTO_MERGE`, stash list and state files. */
export const stopState = (dir: string) => ({
  ...twinState(dir),
  stash: git(dir, 'stash', 'list'),
  state: Object.fromEntries(STOP_FILES.map((name) => [name, gitFile(dir, name)])),
});

export interface ConsumerRuns {
  readonly exitCode: number;
  readonly stderr: string;
  /** tsgit's result kind, or the data of its refusal. */
  readonly outcome: string | TsgitError['data'];
  /** The objects each run wrote. */
  readonly written: { readonly peer: ReadonlyArray<string>; readonly ours: ReadonlyArray<string> };
}

const refusalOf = (error: unknown): TsgitError['data'] => {
  if (error instanceof TsgitError) return error.data;
  throw error;
};

/** tsgit under the clock git's environment pins, so the commits both write carry one date. */
const runTsgit = async (
  dir: string,
  consumer: Consumer,
  row: RenameRow,
): Promise<ConsumerRuns['outcome']> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  const repo = await openRepository({ cwd: dir });
  try {
    return await consumer.run(repo, row).then(({ kind }) => kind, refusalOf);
  } finally {
    await repo.dispose();
    vi.useRealTimers();
  }
};

/** Builds the row in both directories, changes each work tree with `prepare`, and runs the command. */
export const runBoth = async (
  pair: PeerPair,
  consumer: Consumer,
  row: RenameRow,
  prepare: (dir: string) => void = () => undefined,
): Promise<ConsumerRuns> => {
  await buildHistory(pair, consumer.build(row), consumer.checkout);
  const { peer, ours } = pair;
  for (const dir of [peer, ours]) prepare(dir);
  const before = looseObjects(peer);
  const options = (row.options ?? []).flatMap((option) => ['-X', option]);
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, ...consumer.git, ...options], {
    env: MERGE_ENV,
  });
  const outcome = await runTsgit(ours, consumer, row);
  const written = { peer: newObjects(peer, before), ours: newObjects(ours, before) };
  return { exitCode, stderr, outcome, written };
};
```

Add the helpers for a local change made before the merge, which Parts 3, 5 and 7 use (`mkdirSync` and `writeFileSync` join
the imports):

```ts
/** A change made in both work trees before the merge. */
export interface Local {
  readonly state: string;
  readonly given: RenameCase;
  readonly who: RenameRow['who'];
  readonly change: (dir: string) => void;
  /** git's refusal; absent when git stops on the conflict and leaves the change alone. */
  readonly refuses?: {
    readonly localChanges: ReadonlyArray<string>;
    readonly untracked: ReadonlyArray<string>;
  };
}

export const put = (name: string, text = 'mine\n') => (dir: string): void => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
};
export const untracked = (...names: ReadonlyArray<string>) => ({ localChanges: [], untracked: names });
export const edited = (...names: ReadonlyArray<string>) => ({ localChanges: names, untracked: [] });
```

`rebase` checks out `side` and replays it over `main`, so `main` is ours there too. `rebase -r, at a merge`
replays `one`, `two`, then the merge of both. `rebase-merge/patch` is left out of `STOP_FILES` on purpose:
it differs from git beside any directory conflict, with no rename at all (design, Out of scope).

**The shared shape of a row test**, used by every interop part:

```ts
const pairs: PeerPair[] = [];

afterEach(async () => {
  await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
});

const run = async (consumer: Consumer, row: RenameRow, prepare?: (dir: string) => void) => {
  const pair = await makePeerPair('rename-rows');
  pairs.push(pair);
  return { ...pair, ...(await runBoth(pair, consumer, row, prepare)) };
};

describe.each(titled(AGREED))('Given %s, where %s', (_title, _who, given) => {
  describe('When both tools merge the side', () => {
    it("Then the verdict, stages, files, message and AUTO_MERGE match git's", async () => {
      // Arrange
      const sut = run;

      // Act
      const result = await sut(MERGE, given);

      // Assert
      expect(result.exitCode).toBe(given.exitCode);
      expect(result.outcome).toBe(given.exitCode === 0 ? 'merge' : 'conflict');
      expect(stagesAt(result.peer, Object.keys(given.stages))).toEqual(given.stages);
      expect(stopState(result.ours)).toEqual(stopState(result.peer));
    });
  });
});
```

`stages` pins what git does, so a row that builds the wrong history cannot pass by agreement. Write each row
as "ours renames"; `bothWays` mirrors it. Keep `%s`: vitest cuts `$title` at 40 characters.

**Shared content constants** (put them at the top of each interop file that uses them):

```ts
const FILE = lines();
const EDIT = lines({ 7: 'seven' });
const APART = lines({ 2: 'two' });
const CLASH = lines({ 7: 'SEVEN' });
const LINK = link('target');
const LINK2 = link('other target');
const X = 'x\n';
const row = (edits: Readonly<Record<number, string>> = {}): string => lines(edits, 'row');
```

**The rows of this part**, all eight green today in both directions:

```ts
const MOVED = { 'd/1': 'one one one\n', 'd/2': 'two two two\n' };
const MOVED_TO = { 'e/1': MOVED['d/1'], 'e/2': MOVED['d/2'] };
const directoryRenames = (mode: string): RenameCase['config'] => [['merge.directoryRenames', mode]];

const AGREED: ReadonlyArray<RenameCase> = [
  { title: 'an edited rename into d/n, the source deleted beside a new file d', base: { a: FILE }, renaming: { 'd/n': EDIT }, other: { d: X }, exitCode: 1, stages: { 'd/n': '12', 'd~side': '3' } },
  { title: 'a rename under its own old name, the source turned into a directory', base: { a: FILE }, renaming: { 'a/n': FILE }, other: { 'a/x': X }, exitCode: 1, stages: { 'a/n': '12', 'a/x': '0' } },
  { title: 'a rename, the source deleted beside an old directory the rename side removed', base: { a: FILE, 'n/x': X }, renaming: { n: EDIT }, other: { 'n/x': X }, exitCode: 1, stages: { n: '12', 'n/x': '' } },
  { title: 'a source split in two, one half under a file the other side added', base: { a: FILE }, renaming: { 'd/n': FILE }, other: { m: FILE, d: X }, exitCode: 1, stages: { a: '1', 'd/n': '2', m: '3', 'd~side': '3' } },
  { title: 'an edited rename, the source unchanged beside a new directory', base: { a: FILE }, renaming: { n: EDIT }, other: { a: FILE, 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '2', 'n/x': '0' } },
  { title: 'two edits apart, beside an old directory the rename side removed', base: { a: FILE, 'n/x': X }, renaming: { n: EDIT }, other: { a: APART, 'n/x': X }, exitCode: 0, stages: { n: '0', 'n/x': '' } },
  { title: 'two edits apart, renamed under a file the other side added', base: { a: FILE }, renaming: { 'd/n': EDIT }, other: { a: APART, d: X }, exitCode: 1, stages: { 'd/n': '0', 'd~side': '3' } },
  { title: 'a rename into a directory that moved, the source deleted, merge.directoryRenames=false', base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': FILE }, other: { ...MOVED_TO, 'e/n/x': X }, exitCode: 1, stages: { 'd/n': '12', 'e/n/x': '0' }, config: directoryRenames('false') },
];
```

**The docs row.** Append to the section "Rare configuration and edge input" of the divergences file, in the
style of its neighbours (one bullet, the proof in a fence):

```
- **(merge)** A symlink renamed on one side, turned into a gitlink on the other, which also adds a symlink
  at the new path, stops on a distinct-types conflict where git aborts — pinned against git 2.56.1.
  Deliberate (R-1392): git dies on an assertion in `handle_content_merge`, so there is no outcome to copy.
  base: a -> target    ours: n -> target    theirs: a = gitlink, n -> other target
  git merge side: killed by a signal, index and work tree as they were, no MERGE_HEAD
  tsgit:          conflict distinct-types at n; stages 2 n~HEAD, 3 n~side
```

Do not write an interop row for it: `tryRunGitWithExit` throws when a signal kills git, and a git built
without assertions would not die. Part 5 covers it with a unit test.

**Reference read** (both tools, one line per row):
`bash <scratch>/plan-stages/run.sh <worktree> <scratch>/plan-stages/m11.mjs | grep '^SAME'`.

### TDD steps

1. Add `namesUnder` and the directory line of `onDisk` to the twin fixtures. Run the suites that use
   `twinState`: cherry-pick, merge, merge-driver, merge-virtual-base, merge-virtual-base-settle, rebase,
   revert, stash and stash-apply-index interop tests. All stay green.
2. Create the rename fixtures.
3. GUARD — a second `describe.skipIf(!GIT_AVAILABLE)` in the file/directory suite, "merge of a rename beside
   a directory interop", with the eight `AGREED` rows. They pass because today's code already reaches git's
   result there. They hold the line while Parts 3 to 7 move the code under them.
4. REFACTOR — the header comment of the file describes one case ("one side renames `q` to `p/x`"). Widen it
   to "a file and a directory that meet at a rename's path". Keep the `@proves` block, reword `unique`.

### Gate

```bash
npx vitest run test/integration/merge-file-directory-rename-interop.test.ts test/integration/merge-interop.test.ts test/integration/merge-driver-interop.test.ts test/integration/merge-virtual-base-interop.test.ts test/integration/merge-virtual-base-settle-interop.test.ts test/integration/cherry-pick-interop.test.ts test/integration/revert-interop.test.ts test/integration/rebase-interop.test.ts test/integration/stash-interop.test.ts test/integration/stash-apply-index-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check test/integration/merge-twin-fixtures.ts test/integration/rename-twin-fixtures.ts test/integration/merge-file-directory-rename-interop.test.ts && npm run check:spelling
```

### Commit

`test(merge): run every command that merges over a rename in both tools, both ways`

## Part 2 — a moved-aside or path conflict can carry the merged content

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/application/primitives/internal/split-rename-blobs.ts`.
- Edit `src/domain/merge/virtual-ancestor.ts`.
- Edit `src/domain/merge/merge-types.ts` (comments only).
- Edit `test/unit/domain/merge/virtual-ancestor.test.ts`.
- Create `test/unit/application/primitives/internal/split-rename-blobs.test.ts`.
- Regenerate `reports/api.json`.

No new public symbol. The comments of `MergeConflict` are public documentation, so the api report moves:
run `npm run docs:json` and commit the file. `check:doc-typedoc` only runs at prepush, so `validate` would
not tell you.

**Why.** Parts 3, 4 and 7 make two shapes that no code produces today:

```
file-directory   with conflictContent, no base       a split rename, or a clean merge, moved aside
rename-delete,   with mergedId/mergedMode,           a path that settled clean but carries a
rename-rename    or conflictContent/mergedMode       path conflict
```

Their readers must handle them first. There are two readers: the writer of the merged blob, and the
virtual base.

**Current code.**

- `stageSplitRenameBlobs(ctx, conflicts)`, line 10: writes `conflictContent` as a blob and puts its id in
  `ourId`, or `theirId` when `ourId` is undefined. It skips every type but `rename-rename` (line 16).
  `stagingSplitRenames(ctx, result)`, line 28, is its exported caller, used by apply-merge-to-worktree.ts
  line 430 and merge.ts line 1540.
- `settleFileDirectory`, line 37: base entry at the moved path, else the file side's id. `settleRenameRename`,
  line 45: bytes, else the staged id. `SETTLERS['rename-delete']`, line 63: `settleBase`.
- Local helpers there: `idLeaf(path, mode, id)` and `bytesLeaf(path, mode, bytes)`, undefined when a piece
  is missing.

**Prototype:**

```diff
--- src/application/primitives/internal/split-rename-blobs.ts
+++ src/application/primitives/internal/split-rename-blobs.ts
@@ -14,5 +14,9 @@
   const staged = new Map<MergeConflict, MergeConflict>();
   for (const conflict of conflicts) {
-    if (conflict.type !== 'rename-rename' || conflict.conflictContent === undefined) continue;
+    if (
+      (conflict.type !== 'rename-rename' && conflict.type !== 'file-directory') ||
+      conflict.conflictContent === undefined
+    )
+      continue;
     const blob = { type: 'blob', content: conflict.conflictContent, id: '' as ObjectId } as const;
     const id = await writeObject(ctx, blob);
--- src/domain/merge/virtual-ancestor.ts
+++ src/domain/merge/virtual-ancestor.ts
@@ -38,4 +38,10 @@
   const movedPath = conflict.theirPath ?? conflict.ourPath ?? conflict.path;
   if (conflict.baseId !== undefined) return idLeaf(movedPath, conflict.baseMode, conflict.baseId);
+  const held = bytesLeaf(
+    movedPath,
+    conflict.ourPath === undefined ? conflict.theirMode : conflict.ourMode,
+    conflict.conflictContent,
+  );
+  if (held !== undefined) return held;
   return conflict.theirPath === undefined
     ? idLeaf(movedPath, conflict.ourMode, conflict.ourId)
--- src/domain/merge/virtual-ancestor.ts
+++ src/domain/merge/virtual-ancestor.ts
@@ -52,4 +52,5 @@
   const staged = conflict.ourId === undefined ? conflict.theirMode : conflict.ourMode;
   return (
+    idLeaf(conflict.path, conflict.mergedMode, conflict.mergedId) ??
     bytesLeaf(conflict.path, staged, conflict.conflictContent) ??
     idLeaf(conflict.path, staged, conflict.ourId ?? conflict.theirId)
@@ -67,5 +68,5 @@
   binary: settleBase,
   'file-directory': settleFileDirectory,
-  'rename-delete': settleBase,
+  'rename-delete': (c) => idLeaf(c.path, c.mergedMode, c.mergedId) ?? settleBase(c),
   'rename-rename': settleRenameRename,
 };
```

Name the two types once, for example `const CARRIES_MERGED_BLOB: ReadonlySet<ConflictType>`, instead of the
double comparison. A rename/delete that settled as bytes is `conflictContent` with `mergedMode`: let its
settler be `settleMarked`-like for `mergedId` and bytes, then `settleBase`. A forced rename/delete has
neither field, so it still gives its base.

**Comments to correct** in merge-types.ts: `ourPath`, `theirPath`, `basePath` (lines 39-44) say "populated
only on `distinct-types` conflicts"; `file-directory` fills them too. `mergedMode` (line 29) names `content`
and `file-location`; add `rename-delete` and `rename-rename`. `mergedId` (line 35) says "when only the modes
clash or a directory rename moved the file"; add "or a rename recorded a conflict on the path".

**Test helpers.** In the virtual-ancestor test: `conflictOf(type, partial)` line 28, `BYTES`, `ID_A`..`ID_D`,
`P`, `OTHER`, `REG`, `EXE`. Describes to extend: "Given a file-directory conflict" (line 182), "Given a
rename-delete conflict" (243), "Given a rename-rename conflict" (286). For the new test, copy the setup of
merge-colliding-rename-sources.test.ts: `createMemoryContext()` from src/adapters/memory/memory-adapter.js,
`readBlob(ctx, id)` from src/application/primitives/read-blob.js. The virtual-ancestor property test draws
every field for every type and needs no change.

### TDD steps

1. RED — "Given a file-directory conflict / When our side's file holds merged bytes and has no base / Then
   the leaf is those bytes at our recorded path, with our mode", and the same from their side. Today the leaf
   is `{ path, mode, id: ourId }`: `conflictContent` is not read.
   GUARD — with a base and bytes, the leaf is still the base entry: the base test comes first today.
   GREEN — the bytes leaf, after the base test.
2. RED — rename-rename and rename-delete with `mergedId` and `mergedMode`: today the leaf is `ourId` and the
   base entry. Then rename-delete with `conflictContent` and `mergedMode`: today the base entry.
   GREEN — the merged blob first in both settlers.
3. RED — `stagingSplitRenames` given a file-directory conflict with `conflictContent`: today the conflict
   comes back unchanged, with the side's own id, and no blob is written. Assert, from each side, that the id
   names a stored blob with those bytes, that the other side's id stays absent, and that `outcomes` and
   `conflicts` hold the same conflict.
   GUARD — a rename-rename with bytes is written; a file-directory without bytes comes back as it was; a
   `content` conflict with bytes is left alone; a clean outcome is returned as it is.
   GREEN — the type set.
4. Comments, then `npm run docs:json`.

### Gate

```bash
npx vitest run test/unit/domain/merge/virtual-ancestor.test.ts test/unit/domain/merge/virtual-ancestor.properties.test.ts test/unit/application/primitives/internal/split-rename-blobs.test.ts test/integration/merge-virtual-base-settle-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/primitives/internal/split-rename-blobs.ts src/domain/merge/virtual-ancestor.ts src/domain/merge/merge-types.ts test/unit/domain/merge/virtual-ancestor.test.ts test/unit/application/primitives/internal/split-rename-blobs.test.ts && npm run check:spelling
```

### Commit

`fix(merge): store and settle the merged content a moved-aside file can carry`

## Part 3 — forced conflicts meet the directory check

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/domain/merge/three-way-tree.ts`.
- Edit `src/domain/merge/file-directory.ts`.
- Edit `test/unit/domain/merge/three-way-tree.test.ts`.
- Edit `test/unit/domain/merge/file-directory.test.ts`.
- Edit `test/integration/merge-file-directory-rename-interop.test.ts`.

No new public symbol: every function stays inside its module, `directoryBlockers` is not in the barrel.

**What is wrong.** `resolvePaths` (line 857) turns a forced conflict (rename/delete, rename/rename to two
paths) straight into an outcome, so it never asks `scope.blockers`. The write then fails on `n` against
`n/x`: `merge.run` throws `NOT_A_DIRECTORY` or `WORKING_TREE_DIRTY`.

```
forced conflict at p                     no directory at p     directory at p
holds one side (rename/delete, split)    as today              file-directory, moved to p~<label>
holds the base alone (split's source)    as today              dropped, no stage 1
```

**Current code.** `uniquePath(reserved, base, label)` 333; `PathScope` 578; `fileDirectoryConflict(path, base,
present, which, scope): MergeOutcome` 587; `mergeTrees` 795, `blockers:` at 814; `resolvePaths(plan,
forcedConflicts, merger, scope)` 857, the `forced !== undefined` arm at 867. In the other module,
`isKept([base, our, their])` 29 and `directoryBlockers(rows)` 40. Both sides' blocker sets are equal.

A pure rename/delete at `d/n` equals its base, so `isKept` says it leaves no directory, and a file `d` would
not step aside. The predicate keeps it.

**Prototype:**

```diff
--- src/domain/merge/file-directory.ts
+++ src/domain/merge/file-directory.ts
@@ -40,8 +40,9 @@
 export function directoryBlockers(
   rows: ReadonlyArray<readonly [FilePath, PathEntries]>,
+  keeps: (p: FilePath) => boolean = () => false,
 ): DirectoryBlockers {
   const blockers = { our: new Set<string>(), their: new Set<string>() };
   for (const [path, entries] of rows) {
-    if (!isKept(entries)) continue;
+    if (!isKept(entries) && !keeps(path)) continue;
     addAncestors(blockers.our, path);
     addAncestors(blockers.their, path);
--- src/domain/merge/three-way-tree.ts
+++ src/domain/merge/three-way-tree.ts
@@ -812,5 +812,8 @@
     variant,
     blobUnchanged,
-    blockers: directoryBlockers(plan.sortedPaths.map((p) => [p, entriesAt(plan.renamed, p)])),
+    blockers: directoryBlockers(
+      plan.sortedPaths.map((p) => [p, entriesAt(plan.renamed, p)]),
+      (p) => plan.renamed.forced.get(p)?.type === 'rename-delete',
+    ),
   };
   const merger = withSidePaths(contentMerger, plan.sidePaths);
@@ -852,4 +855,27 @@
     renamed.theirs?.entries.get(path),
   ];
+}
+
+/** ort sends a forced conflict through the same directory check as any other path. */
+function besideDirectory(conflict: MergeConflict, scope: PathScope): MergeOutcome {
+  const { path, ourId, theirId, baseId } = conflict;
+  if (ourId === undefined && theirId === undefined) {
+    return scope.blockers.our.has(path)
+      ? { status: 'resolved-deleted', path }
+      : conflictOutcome(conflict);
+  }
+  const which = ourId === undefined ? 'their' : 'our';
+  if (!scope.blockers[which].has(path)) return conflictOutcome(conflict);
+  const moved = uniquePath(
+    scope.reserved,
+    path,
+    which === 'our' ? scope.labels.ours : scope.labels.theirs,
+  );
+  return conflictOutcome({
+    ...conflict,
+    type: 'file-directory',
+    ...(baseId === undefined ? {} : { basePath: moved }),
+    [`${which}Path`]: moved,
+  });
 }

@@ -866,5 +892,5 @@
     const forced = forcedConflicts.get(path);
     if (forced !== undefined) {
-      outcomes.push(conflictOutcome(forced));
+      outcomes.push(besideDirectory(forced, scope));
       continue;
     }
```

Rather than a second spelling of "label of this side, then a unique path", extract one helper and use it in
`fileDirectoryConflict` too. Part 7 is its third user. The spread of `conflict` must stay: it carries
`conflictContent` (Part 2 stores it). The default value of `keeps` is there for the existing unit calls; make
it required instead if you update `blockersOf` in the test.

**Expected values** (from `mergeTrees` with labels `{ ours: 'HEAD', theirs: 'side', base: '' }`, ids as one
letter):

| Input | Conflict at `n` today | After |
|---|---|---|
| base `a`=A; ours `n`=A; theirs `n/x`=C; ours renames | `rename-delete`, base A, our A | `file-directory`, base A, our A, `basePath` and `ourPath` `n~HEAD` |
| base `a`=A; ours `n/x`=C; theirs `n`=B; theirs renames | `rename-delete`, base A, their B | `file-directory`, base A, their B, `basePath` and `theirPath` `n~side` |
| base `a`=A; ours `n`=A; theirs `m`=A, `n/x`=C; split | `rename-rename`, our A | `file-directory`, our A, `ourPath` `n~HEAD`, no `basePath` |
| same, ours `n`=B, theirs `m`=D, the merger gives bytes | `rename-rename`, our B, `conflictContent` | `file-directory`, our B, `ourPath`, the same `conflictContent` |
| base `a`=A; ours `n`=A, `a/x`=C; theirs `m`=A; split | at `a`: `rename-rename` with the base | at `a`: `resolved-deleted` |
| base `a`=A; ours `d/n`=A; theirs `d`=C | at `d`: resolved, their C | at `d`: `file-directory`, `theirPath` `d~side`; `d/n` stays `rename-delete` |
| first row, ours also holds `n~HEAD` | `rename-delete` at `n` | moved to `n~HEAD_0` |

**Interop rows.** They fill the describe Part 1 added. `MOVED`, `MOVED_TO` and `directoryRenames` are there.

```ts
const DELETED: ReadonlyArray<RenameCase> = [
  { title: 'a rename, the source deleted beside a new directory', base: { a: FILE }, renaming: { n: FILE }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'an edited rename, the source deleted beside a new directory', base: { a: FILE }, renaming: { n: EDIT }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'an executable rename, the source deleted beside a new directory', base: { a: FILE }, renaming: { n: exec(FILE) }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'a renamed symlink, the source deleted beside a new directory', base: { a: LINK }, renaming: { n: LINK }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'a renamed gitlink, the source deleted beside a new directory', base: { a: gitlink('1') }, renaming: { n: gitlink('1') }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'a rename into d/n, the source deleted beside a new file d', base: { a: FILE }, renaming: { 'd/n': FILE }, other: { d: X }, exitCode: 1, stages: { 'd/n': '12', 'd~side': '3' } },
  { title: 'an edited rename whose moved-aside names are tracked', base: { a: FILE }, renaming: { n: EDIT, 'n~HEAD': X, 'n~side': X }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '0', 'n~HEAD_0': '12', 'n/x': '0' } },
  { title: 'an edited rename, the old directory removed there and edited here', base: { a: FILE, 'n/x': X }, renaming: { n: EDIT }, other: { 'n/x': 'x2\n' }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '13' } },
  { title: 'a rename into a directory that moved, a directory at its new place, merge.directoryRenames=conflict', base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': FILE }, other: { ...MOVED_TO, 'e/n/x': X }, exitCode: 1, stages: { 'e/n~HEAD': '12', 'e/n/x': '0' }, config: directoryRenames('conflict') },
  { title: 'an edited rename into a directory that moved, a directory at its new place, merge.directoryRenames=true', base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': EDIT }, other: { ...MOVED_TO, 'e/n/x': X }, exitCode: 1, stages: { 'e/n~HEAD': '12', 'e/n/x': '0' }, config: directoryRenames('true') },
  { title: 'a rename beside a new directory, merge.renormalize=true', base: { a: FILE }, renaming: { n: FILE }, other: { 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '12', 'n/x': '0' }, config: [['merge.renormalize', 'true']] },
];

const SPLIT: ReadonlyArray<RenameCase> = [
  { title: 'a source split in two, a directory at one new path', base: { a: FILE }, renaming: { n: FILE }, other: { m: FILE, 'n/x': X }, exitCode: 1, stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' } },
  { title: 'a source split in two and edited apart, a directory at one new path', base: { a: FILE }, renaming: { n: EDIT }, other: { m: APART, 'n/x': X }, exitCode: 1, stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' } },
  { title: 'a source split in two and edited on one line, a directory at one new path', base: { a: FILE }, renaming: { n: EDIT }, other: { m: CLASH, 'n/x': X }, exitCode: 1, stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' } },
  { title: 'a source split in two, a directory at both new paths', base: { a: FILE }, renaming: { n: EDIT, 'm/x': X }, other: { m: APART, 'n/x': X }, exitCode: 1, stages: { a: '1', 'm~side': '3', 'n~HEAD': '2' } },
  { title: 'a source split in two, a directory at the source', base: { a: FILE }, renaming: { n: EDIT, 'a/x': X }, other: { m: APART }, exitCode: 1, stages: { a: '', 'a/x': '0', m: '3', n: '2' } },
  { title: 'a source split in two, one half under the source', base: { a: FILE }, renaming: { 'a/n': FILE }, other: { m: FILE }, exitCode: 1, stages: { a: '', 'a/n': '2', m: '3' } },
  { title: 'a source split in two and edited apart, one half under the source', base: { a: FILE }, renaming: { 'a/n': EDIT }, other: { m: APART }, exitCode: 1, stages: { a: '', 'a/n': '2', m: '3' } },
];
```

Local changes before the merge. Lift the two rows named here to constants: `PURE_DELETED` ("a rename, the
source deleted beside a new directory") and `EDITED_DELETED` ("an edited rename, …"). `Local`, `put`, `untracked` and
`edited` come from the rename fixtures of Part 1:

```ts
const beside = (given: RenameCase): ReadonlyArray<Local> => [
  { state: 'n edited', given, who: 'we rename', change: put('n'), refuses: edited('n') },
  { state: 'an untracked file n~HEAD', given, who: 'we rename', change: put('n~HEAD'), refuses: untracked('n~HEAD') },
  { state: 'an untracked directory n~HEAD', given, who: 'we rename', change: put('n~HEAD/q'), refuses: untracked('n~HEAD') },
  { state: 'an untracked file n~side', given, who: 'they rename', change: put('n~side'), refuses: untracked('n~side') },
  { state: 'n/x edited', given, who: 'they rename', change: put('n/x') },
  { state: 'an untracked file n/y', given, who: 'they rename', change: put('n/y') },
];
```

Assert `[exitCode, outcome]` is `[2, { code: 'WORKING_TREE_DIRTY', ...refuses }]`, or `[1, 'conflict']` without
`refuses`, then equal `stopState`. Select the row with `bothWays([given]).filter((one) => one.who === who)`, so
that a POSIX-only row vanishes on Windows instead of failing.

**Other commands.** Rows `PURE_DELETED`, "a rename into d/n, the source deleted beside a new file d", "a source
split in two and edited apart, a directory at one new path", "a source split in two and edited apart, one half
under the source", over every `REPLAYS` entry: 56 tests. Over `OVER_A_VIRTUAL_BASE`, the same four plus "a source
split in two and edited on one line, a directory at one new path"; there also compare `written.ours` with
`written.peer`, which holds the virtual tree. Title them with `consumer.command`; `exitCode` and `stages` of a
row are for a plain merge, so compare `(outcome === 'conflict')` with `(exitCode !== 0)`.

**Reference read:** `bash <scratch>/plan-stages/run.sh <scratch>/plan-stages/s1 <scratch>/plan-stages/m11.mjs`
(72 rows, all SAME) and `m12.mjs` (the other commands; its DIFF lines named `st` on rebase are the patch file).

### TDD steps

1. RED — interop: write every row above and run them. Today they throw, or leave a stage 1 at `a`. They turn green as the
   steps below land.
   GUARD — "a source split in two and edited apart, one half under the source" over a virtual base: the inner merge
   already settles it as git does.
2. RED — unit in three-way-tree.test.ts, every table row but the two that name `a` and `d`: each side alone, the split with
   an id and with bytes, the taken name. Today `rename-delete` or `rename-rename` at `n`.
   GREEN — the arm for a forced conflict that holds a side.
3. RED — unit, the base-only path beside a directory. Today the stage-1 conflict stays at `a`.
   GUARD — the same path with no directory keeps its conflict (existing describe "rename/rename to two paths").
   GREEN — drop it.
4. RED — unit in file-directory.test.ts: a nested path only ours holds, unchanged from its base, with a predicate that keeps
   it, blocks its ancestors. Today no directory blocks. Then the `d` against `d/n` row in three-way-tree.test.ts: today `d`
   resolves as their file.
   GUARD — with a predicate that answers false the sets stay empty.
   GREEN — the predicate, and `mergeTrees` passes "this path is a forced rename/delete".
5. REFACTOR — the shared "move aside" helper; `resolvePaths` stays under 20 lines. Every interop row is green.

### Gate

```bash
npx vitest run test/unit/domain/merge test/integration/merge-file-directory-rename-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/merge-virtual-base-settle-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/three-way-tree.ts src/domain/merge/file-directory.ts test/unit/domain/merge/three-way-tree.test.ts test/unit/domain/merge/file-directory.test.ts test/integration/merge-file-directory-rename-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge): move a renamed file aside when a directory takes its new path, as git does`

## Part 4 — a conflict recorded on a path outlives a clean result

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/domain/merge/merge-renames.ts`.
- Edit `src/domain/merge/three-way-tree.ts`.
- Edit `test/unit/domain/merge/merge-renames.test.ts`.
- Edit `test/unit/domain/merge/merge-renames.properties.test.ts`.
- Edit `test/unit/domain/merge/three-way-tree.test.ts`.
- Create `test/integration/merge-rename-taken-path-interop.test.ts`.

No new public symbol. `RenamedMergeInput` and `applyMergeRenames` are not in the barrel and gain a field.

**What is wrong.** git marks a path `path_conflict` when a rename meets a deleted source, or when one half of a
split source lands on a path the opposite side holds. Such a path never settles clean. tsgit only knows the
mark for a directory rename (`fileLocations`).

**Current code.** merge-renames.ts: `RenamedMergeInput` 44, `Moving` 62, `renameAdd(moving, rename, original)`
142 (its `kept === undefined` return), `renameRename` 162 with the local `forceUnlessAdded`, `type Shared` 232,
`applyMergeRenames` 247 (two return shapes), `sharedMoving` 272. three-way-tree.ts: `asFileLocation(outcome, path,
entries)` 655, `TreeMergePlan` 825, `planTreeMerge` 833, `resolvePaths` 857 (the `located.fileLocations.has(path)`
line). Part 3 moved the last ones down by about 25 lines.

**Prototype:**

```diff
--- src/domain/merge/merge-renames.ts
+++ src/domain/merge/merge-renames.ts
@@ -54,4 +54,5 @@
   readonly forced: ReadonlyMap<FilePath, MergeConflict>;
   readonly splitRenames: ReadonlyArray<SplitRename>;
+  readonly pathConflicts: ReadonlyMap<FilePath, 'rename-delete' | 'rename-rename'>;
 }

@@ -70,4 +71,5 @@
   readonly forced: Map<FilePath, MergeConflict>;
   readonly splitRenames: SplitRename[];
+  readonly pathConflicts: Map<FilePath, 'rename-delete' | 'rename-rename'>;
 }

@@ -142,5 +144,8 @@
 const renameAdd = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
   const kept = moving.other.get(rename.oldPath);
-  if (kept === undefined) return;
+  if (kept === undefined) {
+    moving.pathConflicts.set(rename.newPath, 'rename-delete');
+    return;
+  }
   const renamed = moving.renamingSide.get(rename.newPath) as FlatTreeEntry;
   const result = sourceResult(rename, original, kept, renamed);
@@ -169,5 +174,8 @@
   };
   const forceUnlessAdded = (side: Side, destination: Destination, opposite: Entries): void => {
-    if (opposite.has(destination.path)) return;
+    if (opposite.has(destination.path)) {
+      moving.pathConflicts.set(destination.path, 'rename-rename');
+      return;
+    }
     at(destination.path, sideIds(side, destination.entries.get(destination.path) as FlatTreeEntry));
   };
@@ -230,5 +238,8 @@
   original === undefined ? undefined : { entries };

-type Shared = Pick<Moving, 'base' | 'vacated' | 'sidePaths' | 'forced' | 'splitRenames'>;
+type Shared = Pick<
+  Moving,
+  'base' | 'vacated' | 'sidePaths' | 'forced' | 'splitRenames' | 'pathConflicts'
+>;

 const movingFor = (
@@ -252,5 +263,10 @@
 ): RenamedMergeInput {
   if (base === undefined || !hasRenames(renames)) {
-    const none = { vacated: new Set<FilePath>(), sidePaths: new Map(), forced: new Map() };
+    const none = {
+      vacated: new Set<FilePath>(),
+      sidePaths: new Map(),
+      forced: new Map(),
+      pathConflicts: new Map(),
+    };
     return { base, ours, theirs, ...none, splitRenames: [] };
   }
@@ -264,7 +280,15 @@
   for (const rename of renames.ours) applyRename(oursMoving, rename);
   for (const rename of renames.theirs) applyRename(theirsMoving, rename);
-  const { vacated, sidePaths, forced, splitRenames } = shared;
+  const { vacated, sidePaths, forced, splitRenames, pathConflicts } = shared;
   const moved = { ours: asTree(ourEntries, ours), theirs: asTree(theirEntries, theirs) };
-  return { base: { entries: shared.base }, ...moved, vacated, sidePaths, forced, splitRenames };
+  return {
+    base: { entries: shared.base },
+    ...moved,
+    vacated,
+    sidePaths,
+    forced,
+    splitRenames,
+    pathConflicts,
+  };
 }

@@ -276,4 +300,5 @@
   forced: new Map(),
   splitRenames: [],
+  pathConflicts: new Map(),
 });

--- src/domain/merge/three-way-tree.ts
+++ src/domain/merge/three-way-tree.ts
@@ -653,5 +653,6 @@

 /** ort's `path_conflict` from a suggested directory rename: the moved path never merges clean. */
-function asFileLocation(
+function asPathConflict(
+  type: MergeConflict['type'],
   outcome: MergeOutcome,
   path: FilePath,
@@ -661,5 +662,5 @@
   const [base, our, their] = entries;
   return conflictOutcome({
-    type: 'file-location',
+    type,
     path,
     ...sideIdsAt('base', base),
@@ -832,4 +833,5 @@
   readonly sortedPaths: ReadonlyArray<FilePath>;
   readonly sidePaths: RenamedMergeInput['sidePaths'];
+  readonly pathConflicts: ReadonlyMap<FilePath, MergeConflict['type']>;
 }

@@ -845,5 +847,17 @@
   const paths = buildUnionPaths(renamed.base, renamed.ours, renamed.theirs, vacated);
   const sidePaths = new Map([...located.sidePaths, ...renamed.sidePaths]);
-  return { located, renamed, paths, sortedPaths: sortByPath([...paths], (p) => p), sidePaths };
+  const fileLocations = [...located.fileLocations].map((p) => [p, 'file-location'] as const);
+  const pathConflicts = new Map<FilePath, MergeConflict['type']>([
+    ...renamed.pathConflicts,
+    ...fileLocations,
+  ]);
+  return {
+    pathConflicts,
+    located,
+    renamed,
+    paths,
+    sortedPaths: sortByPath([...paths], (p) => p),
+    sidePaths,
+  };
 }

@@ -887,5 +901,5 @@
   scope: PathScope,
 ): Promise<MergeOutcome[]> {
-  const { renamed, located } = plan;
+  const { renamed } = plan;
   const outcomes: MergeOutcome[] = [];
   for (const path of plan.sortedPaths) {
@@ -896,8 +910,9 @@
     }
     const entries = entriesAt(renamed, path);
+    const pathConflict = plan.pathConflicts.get(path);
     const result = resolvePath(path, ...entries, merger, scope);
     const outcome = result instanceof Promise ? await result : result;
     outcomes.push(
-      located.fileLocations.has(path) ? asFileLocation(outcome, path, entries) : outcome,
+      pathConflict === undefined ? outcome : asPathConflict(pathConflict, outcome, path, entries),
     );
   }
```

Give the union a name (`PathConflictType`) and use it in both maps. `asPathConflict` keeps its two early returns:
a conflict stays the conflict it is, a deleted path stays deleted. `clean: plan.located.clean` is untouched.

**Expected values:**

| Input to `mergeTrees` | At `n` today | After |
|---|---|---|
| base `a`=A; ours `n`=A (renames); theirs `n`=A, no `a` | resolved, clean merge | `rename-delete`, our A, their A, `mergedId` A, `mergedMode` 100644, not clean |
| base `a`=A, `b`=D; ours `n`=B (renames `a`); theirs `n`=C; the merger gives bytes | `resolved-merged` | `rename-delete`, our B, their C, `conflictContent`, `mergedMode` |
| base `b`=A; ours `m`=A, `n`=B; theirs `n`=B; ours renames `b`→`m`, theirs `b`→`n` | resolved at B | `rename-rename`, our B, their B, `mergedId` B, `mergedMode` |

No row of the first two shapes can be shown by the twins at this part: with the first trees git pairs no rename
and both tools stay clean. Part 5 shows it ("two renames into n, one source turned and one deleted").

**No existing unit test flips.** The property test fails for one reason: its `mirrored` helper lists every field.
Add `pathConflicts: input.pathConflicts` to it (line 104). Also add `'120000'` to its mode generator (line 25):
it passes on today's code, and Part 5 needs it.

**Interop.** The new file takes the header shape of merge-renames-interop.test.ts (`@proves`: surface
`repo.merge.run`, bucket `cross-tool-interop`, a `unique` line of its own, interopSurface `merge`) and the helpers
and constants of Part 1. Rows both tools agree on today:

```ts
const TAKEN_AGREED: ReadonlyArray<RenameCase> = [
  { title: 'a rename onto an unrelated file, the source deleted', base: { b: row() }, renaming: { n: row() }, other: { n: 'other\n' }, exitCode: 1, stages: { n: '23' } },
  { title: 'an edited rename onto an unrelated file, the source deleted', base: { b: row() }, renaming: { n: row({ 5: 'y' }) }, other: { n: 'other\n' }, exitCode: 1, stages: { n: '23' } },
  { title: 'a binary source split and edited twice, n taken by an unrelated file', base: { b: `\0${row()}` }, renaming: { m: `\0${row({ 2: 'x' })}`, n: 'other\n' }, other: { n: `\0${row({ 5: 'y' })}` }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
];
```

And one row that this part turns halfway:

```ts
{ title: 'a source split into m and n, n added alike by the side with m', base: { b: row() }, renaming: { m: row(), n: row({ 5: 'y' }) }, other: { n: row({ 5: 'y' }) }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
```

git leaves `n` unmerged and `MERGE_MSG` lists `b`, `m` and `n`. Today `n` resolves at stage 0 and the message
omits it. After this part `n` and the message match, but `m` still holds our own content: git puts the merged
content there, which is Part 6. So the test of this part compares `stagesAt(dir, ['b', 'm', 'n'])` and
`twinState(dir).message` only. Title the `it` "Then n stays unmerged and the message lists it, as git's does".

**Reference read:** `bash <scratch>/plan-stages/run.sh <scratch>/plan-stages/s2 <scratch>/plan-stages/m5.mjs`.

### TDD steps

1. RED — interop, the halfway row, both ways. Today `n` has stage 0 and the message omits it.
   GUARD — the three rows both tools agree on.
2. RED — unit in merge-renames.test.ts: the describe "rename onto an addition over a deleted source" (line 427) gains a test:
   `result.pathConflicts` maps the new path to `rename-delete`. Today the field does not exist (undefined). Then, in "Given
   both sides rename one source apart and ours also adds at their destination" (line 318), a test that it maps `other` to
   `rename-rename`; mirror it for theirs adding at ours.
   GREEN — the map, its two writers, the two return shapes, the property helper.
   GUARD — no renames, and a split with both new paths free, give an empty map. Write them after the GREEN: the field must
   exist.
3. RED — unit in three-way-tree.test.ts, next to "forced rename conflicts" (line 2536): the three rows of the table. Today
   `n` resolves.
   GUARD — the same trees where the merger conflicts stay `add-add`: a conflict is returned as it is.
   GREEN — `asPathConflict`, `planTreeMerge` joins the two maps, `resolvePaths` reads them. The interop row is green.
4. REFACTOR — `renameRename` is over 20 lines already; take `forceUnlessAdded` out as a module function.

### Gate

```bash
npx vitest run test/unit/domain/merge test/integration/merge-rename-taken-path-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/merge-file-directory-rename-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/merge-renames.ts src/domain/merge/three-way-tree.ts test/unit/domain/merge/merge-renames.test.ts test/unit/domain/merge/merge-renames.properties.test.ts test/unit/domain/merge/three-way-tree.test.ts test/integration/merge-rename-taken-path-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge): keep a rename's conflict at a path that settles clean, as git does`

## Part 5 — a rename against a type change

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/domain/merge/merge-renames.ts`.
- Edit `src/domain/merge/three-way-tree.ts`.
- Edit `test/unit/domain/merge/merge-renames.test.ts`.
- Edit `test/unit/domain/merge/three-way-tree.test.ts`.
- Create `test/integration/merge-rename-type-change-interop.test.ts`.

No new public symbol: the new helpers stay in their modules.

**What is wrong.** Ours renames `a` to `n`; theirs turns `a` into a symlink. tsgit carries the symlink to `n`, and
the file's bytes are gone. git leaves the symlink at `a` and stops on a modify/delete at `n`.

**Rules to write.**

```
changesType(kept, renamed)    exactly one of the two entries is a regular file   (git: S_ISREG differs)
                              symlink against gitlink is NOT a type change
  true  -> only the base moves to the new path; the other side's entry is not touched
at a path whose base came from a rename (renamed.sidePaths has it):
  both sides, different kinds      -> distinct types, before the "one side unchanged" shortcuts
  one side, equal to the base      -> modify/delete, not a clean delete
  same, with renormalize on        -> clean delete, unless the path carries a path conflict
  that modify/delete, path carries file-location, side id equals the base id -> stays file-location
renames run in old-path order, both sides mixed
```

**Current code** (lines before Parts 3 and 4). merge-renames.ts: `handlerFor(moving, rename): RenameHandler` 201,
`bothRenamedAlike(moving, rename, original): void` 217, `applyMergeRenames` 247 with one loop per side,
`sideCollisions(trees, renames)` 325. three-way-tree.ts: `resolveOneSideAbsent(path, base, present, which,
blobUnchanged)` 155, `resolveBothPresent(path, base, our, their, contentMerger, scope)` 297, `PathScope` 578,
`resolveSoleSide` 619, `asPathConflict` 655, `mergeTrees` 795. Helpers: `kindOf`, `isSameKind` from
src/domain/diff/mode-kind.ts; `sortByPath(items, pathOf)` from src/domain/diff/path-compare.ts, stable.

**Prototype:**

```diff
--- src/domain/merge/merge-renames.ts
+++ src/domain/merge/merge-renames.ts
@@ -1,4 +1,5 @@
 import type { FlatTree, FlatTreeEntry } from '../diff/flat-tree.js';
-import { isSameKind } from '../diff/mode-kind.js';
+import { isSameKind, kindOf } from '../diff/mode-kind.js';
+import { sortByPath } from '../diff/path-compare.js';
 import type { FileMode, FilePath } from '../objects/index.js';
 import type { DirectoryRenameMode } from './directory-renames.js';
@@ -204,4 +205,12 @@
 };

+const changesType = (
+  kept: FlatTreeEntry | undefined,
+  renamed: FlatTreeEntry | undefined,
+): boolean =>
+  kept !== undefined &&
+  renamed !== undefined &&
+  (kindOf(kept.mode) === 'file') !== (kindOf(renamed.mode) === 'file');
+
 type RenameHandler = (moving: Moving, rename: MergeRename, original: FlatTreeEntry) => void;

@@ -211,4 +220,6 @@
   if (otherTarget === rename.newPath) return bothRenamedAlike;
   if (otherTarget !== undefined) return renameRename;
+  if (changesType(moving.other.get(rename.oldPath), moving.renamingSide.get(rename.newPath)))
+    return moveBase;
   if (moving.other.has(rename.newPath)) return renameAdd;
   if (!moving.other.has(rename.oldPath)) return renameDelete;
@@ -222,8 +233,11 @@
 };

-/** Both sides renamed the source to the same path: only the base moves — once, as it leaves the source. */
 const bothRenamedAlike = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
-  moving.base.delete(rename.oldPath);
   moving.vacated.add(rename.oldPath);
+  moveBase(moving, rename, original);
+};
+
+const moveBase = (moving: Moving, rename: MergeRename, original: FlatTreeEntry): void => {
+  moving.base.delete(rename.oldPath);
   moving.base.set(rename.newPath, original);
   moving.sidePaths.set(rename.newPath, {
@@ -278,6 +292,10 @@
   const oursMoving = movingFor(shared, 'ours', intoOurs, renames.theirs);
   const theirsMoving = movingFor(shared, 'theirs', intoTheirs, renames.ours);
-  for (const rename of renames.ours) applyRename(oursMoving, rename);
-  for (const rename of renames.theirs) applyRename(theirsMoving, rename);
+  const queued = [
+    ...renames.ours.map((rename) => ({ moving: oursMoving, rename })),
+    ...renames.theirs.map((rename) => ({ moving: theirsMoving, rename })),
+  ];
+  for (const { moving, rename } of sortByPath(queued, ({ rename }) => rename.oldPath))
+    applyRename(moving, rename);
   const { vacated, sidePaths, forced, splitRenames, pathConflicts } = shared;
   const moved = { ours: asTree(ourEntries, ours), theirs: asTree(theirEntries, theirs) };
@@ -358,4 +376,5 @@
     if (!collidesWithAddition(trees, rename)) return [];
     const renamed = trees.renaming.entries.get(rename.newPath) as FlatTreeEntry;
+    if (changesType(kept, renamed)) return [];
     if (sourceResult(rename, original, kept, renamed) !== undefined) return [];
     return [sourceMerge(trees, rename, original, kept)];
--- src/domain/merge/three-way-tree.ts
+++ src/domain/merge/three-way-tree.ts
@@ -159,4 +159,5 @@
   which: MergeSide,
   blobUnchanged: BlobUnchanged | undefined,
+  baseMoved: boolean,
 ): MergeOutcome | Promise<MergeOutcome> {
   if (base === undefined) {
@@ -164,9 +165,11 @@
   }
   if (entriesEqual(base, present)) {
-    return { status: 'resolved-deleted', path };
+    return baseMoved
+      ? modifyDeleteOutcome(path, base, present, which)
+      : { status: 'resolved-deleted', path };
   }
   if (blobUnchanged !== undefined && base.mode === present.mode) {
     return blobUnchanged(path, base, present).then((unchanged) =>
-      unchanged
+      unchanged && !baseMoved
         ? { status: 'resolved-deleted', path }
         : modifyDeleteOutcome(path, base, present, which),
@@ -303,4 +306,7 @@
   scope: PathScope,
 ): Promise<MergeOutcome> {
+  if (scope.movedBases.has(path) && !isSameKind(our.mode, their.mode)) {
+    return distinctTypesConflict(path, base, our, their, scope);
+  }
   const ourUnchanged = entriesEqual(base, our);
   const theirUnchanged = entriesEqual(base, their);
@@ -582,4 +588,6 @@
   readonly blobUnchanged: BlobUnchanged | undefined;
   readonly blockers: DirectoryBlockers;
+  readonly movedBases: { has(p: FilePath): boolean };
+  readonly keepsUnchanged: (p: FilePath) => boolean;
 }

@@ -624,5 +632,12 @@
   scope: PathScope,
 ): MergeOutcome | Promise<MergeOutcome> {
-  const outcome = resolveOneSideAbsent(path, base, present, which, scope.blobUnchanged);
+  const outcome = resolveOneSideAbsent(
+    path,
+    base,
+    present,
+    which,
+    scope.blobUnchanged,
+    scope.keepsUnchanged(path),
+  );
   if (!scope.blockers[which].has(path)) return outcome;
   const settle = (o: MergeOutcome) => stepAside(o, path, base, present, which, scope);
@@ -659,6 +674,15 @@
   entries: ReadonlyArray<FlatTreeEntry | undefined>,
 ): MergeOutcome {
-  if (outcome.status === 'conflict' || outcome.status === 'resolved-deleted') return outcome;
   const [base, our, their] = entries;
+  if (
+    outcome.status === 'conflict' &&
+    outcome.conflict.type === 'modify-delete' &&
+    type === 'file-location' &&
+    (our ?? their)?.id === base?.id
+  ) {
+    const p = (our ?? their) as FlatTreeEntry;
+    return conflictOutcome({ ...outcome.conflict, type, mergedId: p.id, mergedMode: p.mode });
+  }
+  if (outcome.status === 'conflict' || outcome.status === 'resolved-deleted') return outcome;
   return conflictOutcome({
     type,
@@ -808,12 +832,16 @@
   enforcePerInputCap(theirs, 'theirs');
   const plan = planTreeMerge(base, ours, theirs, renames);
+  const keepsUnchanged = (p: FilePath): boolean =>
+    plan.renamed.sidePaths.has(p) && (blobUnchanged === undefined || plan.pathConflicts.has(p));
   const scope: PathScope = {
+    keepsUnchanged,
     labels,
     reserved: new Set<FilePath>(plan.paths),
     variant,
     blobUnchanged,
+    movedBases: plan.renamed.sidePaths,
     blockers: directoryBlockers(
       plan.sortedPaths.map((p) => [p, entriesAt(plan.renamed, p)]),
-      (p) => plan.renamed.forced.get(p)?.type === 'rename-delete',
+      (p) => keepsUnchanged(p) || plan.renamed.forced.get(p)?.type === 'rename-delete',
     ),
   };
```

Differences to make from it:

- `resolveOneSideAbsent` must not take a boolean. Pass it `scope`, and let it read `scope.blobUnchanged` and
  `scope.keepsUnchanged(path)`.
- `changesType(kept: FlatTreeEntry | undefined, renamed: FlatTreeEntry)`: the renaming side always holds the new
  path, as the sibling handlers already assume with a cast.
- Keep a why-comment on `bothRenamedAlike` and `moveBase`.
- `applyMergeRenames` and `mergeTrees` pass 20 lines: extract the old-path ordering, and the building of the scope.
- Type `movedBases` as `Pick<ReadonlySet<FilePath>, 'has'>`; Part 7 passes another one.
- `directoryBlockers` takes the predicate of Part 3 widened with `keepsUnchanged`, or a pure rename into `a/n`
  would not count as a directory at `a`.

The change to `handlerFor` and the two settling rules cannot ship apart: with the first alone a pure rename
deletes `n`.

**Two existing unit tests flip.** In merge-renames.test.ts, describe `collidingSourceMerges`:

| Test | Line | Expects today | Must expect |
|---|---|---|---|
| "Given the other side turned a source into a symlink while the rename edited it" | 697 | `[OLD]` | `[]` |
| "Given the other side turned a source into a symlink to the bytes the rename wrote" | 721 | `[OLD]` | `[]` |

Pin, git 2.56.1, run for both (base `a` file; ours `a` symlink and `n` "other"; theirs renames `a` to `n`, edited):
git merges no source. `a` stays the symlink at stage 0, `n` is a content conflict with stages 1, 2, 3, stage 3 being
the renamed file as it is. tsgit today: distinct types at `n`, `n~HEAD`. Change the assertion to `toEqual([])` and the
`it` title to "Then none is listed, as the symlink stays at the source". No other test flips; if another goes red,
escalate.

**Expected values** (`mergeTrees`, ours renames `a` to `n`, base `a`=A regular, theirs `a`=C symlink):

| Case | At `a` | At `n` | Today |
|---|---|---|---|
| ours `n`=A | resolved, C symlink | `modify-delete`, base A, our A | `n` = C, clean |
| theirs renames, `n`=A | resolved, C | `modify-delete`, base A, their A | same |
| ours `n`=B | resolved, C | `modify-delete`, base A, our B | `distinct-types` |
| ours `n`=A, `blobUnchanged` answers true | resolved, C | `resolved-deleted`, clean merge | `n` = C |
| ours `n`=B, `blobUnchanged` answers false | resolved, C | `modify-delete` | `distinct-types` |
| ours `a/n`=A | `file-directory`, `theirPath` `a~side` | at `a/n`: `modify-delete` | clean |
| theirs also `n`=D symlink, ours `n`=A | resolved, C | `distinct-types`, base A at `n~HEAD`, `theirPath` `n` | `add-add` |
| base `a`=A symlink, ours `n`=A, theirs `a`=C gitlink | deleted | `distinct-types`, `basePath` and `ourPath` `n~HEAD`, `theirPath` `n~side` | `n` = C, clean |
| same, theirs also `n`=D symlink | deleted | `distinct-types` without a base, `n~HEAD`, `n~side` | the same (GUARD) |
| base also `b`=B; theirs renames `b` to `n`=D; ours has no `b` | resolved, C | `rename-delete`, base A, our A, their D, `mergedId` D | `distinct-types` |
| ours `d/n`=A, theirs moved `d` to `e`, mode `conflict` | resolved, C | at `e/n`: `file-location`, base A, our A, `mergedId` A, `mergedMode` | `file-location` with their C |
| same, `blobUnchanged` answers true | same | same | same |
| same, ours `d/n`=B | resolved, C | at `e/n`: `modify-delete` | `distinct-types` |

The renormalize delete loses the file. It is git's outcome, so it is copied.

**Interop rows.** New file, header as in Part 4, helpers and constants as in Part 1, plus `MOVED`, `MOVED_TO` and
`directoryRenames` (three lines, copied from the file/directory suite). `Files` comes from virtual-base-fixtures.

```ts
const FLAT = { n: '12', a: '0' };
const turned = (title: string, base: Files[string], renamed: Files[string], other: Files[string], stages: RenameCase['stages'] = FLAT): RenameCase => ({ title, base: { a: base }, renaming: { n: renamed }, other: { a: other }, exitCode: 1, stages });
const TURNED: ReadonlyArray<RenameCase> = [
  turned('a renamed file turned into a symlink', FILE, FILE, LINK),
  turned('an edited rename of a file turned into a symlink', FILE, EDIT, LINK),
  turned('a renamed file turned into a gitlink', FILE, FILE, gitlink('1')),
  turned('an edited rename of a file turned into a gitlink', FILE, EDIT, gitlink('1')),
  turned('a renamed symlink turned into a file', LINK, LINK, FILE),
  turned('an executable rename of a file turned into a symlink', FILE, exec(FILE), LINK),
  turned('a renamed executable turned into a symlink', exec(FILE), exec(FILE), LINK),
  turned('a renamed gitlink turned into a file', gitlink('1'), gitlink('1'), FILE),
  turned('a renamed symlink turned into a gitlink', LINK, LINK, gitlink('1'), { a: '', 'n~HEAD': '12', 'n~side': '3' }),
  turned('a renamed gitlink turned into a symlink', gitlink('1'), gitlink('1'), LINK, { a: '', 'n~HEAD': '12', 'n~side': '3' }),
];
const taken = (title: string, renamed: Files[string], at: Files[string], stages: RenameCase['stages'], from: readonly [Files[string], Files[string]] = [FILE, LINK]): RenameCase => ({
  title, base: { a: from[0] }, renaming: { n: renamed }, other: { a: from[1], n: at }, exitCode: stages['n'] === '0' ? 0 : 1, stages });
const CLEAN = { a: '0', n: '0' };
const SEPARATED = { a: '0', n: '3', 'n~HEAD': '12' };
const TAKEN: ReadonlyArray<RenameCase> = [
  taken('a pure rename onto the same bytes', FILE, FILE, CLEAN),
  taken('a pure rename onto an edited copy', FILE, APART, CLEAN),
  taken('a pure rename onto an unrelated file', FILE, 'other\n', CLEAN),
  taken('a pure rename onto an executable copy', FILE, exec(FILE), CLEAN),
  taken('an edited rename onto a copy edited apart', EDIT, APART, CLEAN),
  taken('an edited rename onto a copy edited on the same line', EDIT, CLASH, { a: '0', n: '123' }),
  taken('an edited rename onto an unrelated file', EDIT, 'other\n', { a: '0', n: '123' }),
  taken('a pure rename onto a symlink', FILE, LINK2, SEPARATED),
  taken('an edited rename onto a symlink', EDIT, LINK2, SEPARATED),
  taken('an edited rename onto a gitlink', EDIT, gitlink('2'), SEPARATED),
  taken('an edited rename onto a copy edited apart, the source a gitlink', EDIT, APART, CLEAN, [FILE, gitlink('1')]),
  taken('a renamed symlink onto another, the source a file', LINK, LINK2, CLEAN, [LINK, FILE]),
  taken('a renamed symlink onto a file, the source a file', LINK, 'other\n', { a: '0', n: '12', 'n~side': '3' }, [LINK, FILE]),
];
const IN_DIRECTORIES: ReadonlyArray<RenameCase> = [
  { title: 'a pure rename beside a new directory', base: { a: FILE }, renaming: { n: FILE }, other: { a: LINK, 'n/x': X }, exitCode: 1, stages: { a: '0', 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'an edited rename beside a new directory', base: { a: FILE }, renaming: { n: EDIT }, other: { a: LINK, 'n/x': X }, exitCode: 1, stages: { a: '0', 'n~HEAD': '12', 'n/x': '0' } },
  { title: 'a pure rename under the source', base: { a: FILE }, renaming: { 'a/n': FILE }, other: { a: LINK }, exitCode: 1, stages: { 'a/n': '12', 'a~side': '3' } },
  { title: 'an edited rename under the source', base: { a: FILE }, renaming: { 'a/n': EDIT }, other: { a: LINK }, exitCode: 1, stages: { 'a/n': '12', 'a~side': '3' } },
  { title: 'a renamed directory holding the file', base: { ...MOVED, 'd/a': FILE }, renaming: { ...MOVED_TO, 'e/a': FILE }, other: { ...MOVED, 'd/a': LINK }, exitCode: 1, stages: { 'd/a': '0', 'e/a': '12' } },
  ...(['conflict', 'true', 'false'] as const).flatMap((mode) => [[FILE, 'a pure'], [EDIT, 'an edited']].map(([renamed, how]): RenameCase => ({
    title: `${how} rename into a directory that moved, merge.directoryRenames=${mode}`, base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': renamed as string }, other: { ...MOVED_TO, a: LINK }, exitCode: 1,
    stages: { a: '0', [mode === 'false' ? 'd/n' : 'e/n']: '12' }, config: directoryRenames(mode) }))),
  { title: 'a rename whose side puts a new file where the source would move back', base: { ...MOVED, 'e/a': FILE }, renaming: { ...MOVED, 'e/n': FILE, 'd/a': 'new\n' }, other: { ...MOVED_TO, 'e/a': LINK }, exitCode: 1, stages: { 'd/a': '0', 'e/a': '0', 'e/n': '12' }, config: directoryRenames('true') },
];
const TWO_INTO_ONE: ReadonlyArray<RenameCase> = [
  { title: 'two renames into n, both sources turned into symlinks', base: { a: FILE, b: row() }, renaming: { n: FILE, b: LINK }, other: { a: LINK, n: row() }, exitCode: 0, stages: { a: '0', b: '0', n: '0' } },
  { title: 'two renames into n, one source turned and one edited in place', base: { a: FILE, b: row() }, renaming: { n: FILE, b: row({ 3: 'three' }) }, other: { a: LINK, n: row() }, exitCode: 0, stages: { a: '0', b: '', n: '0' } },
  { title: 'two renames into n, one source turned and one deleted', base: { a: FILE, b: row() }, renaming: { n: FILE }, other: { a: LINK, n: row({ 5: 'y' }) }, exitCode: 1, stages: { a: '0', n: '123' } },
  { title: 'two renames into n, one source turned and one split', base: { a: FILE, b: row() }, renaming: { n: FILE, m: row() }, other: { a: LINK, n: row() }, exitCode: 1, stages: { a: '0', b: '1', m: '2', n: '123' } },
];
const PURE_TO_LINK = turned('a renamed file turned into a symlink', FILE, FILE, LINK), EDIT_TO_LINK = turned('an edited rename of a file turned into a symlink', FILE, EDIT, LINK);
const CRLF = (text: string): string => text.replaceAll('\n', '\r\n');
const AUTO = { '.gitattributes': '* text=auto\n' };
const OPTIONS: ReadonlyArray<RenameCase> = [
  ...['ours', 'theirs'].flatMap((option): RenameCase[] => [
    { ...PURE_TO_LINK, title: `${PURE_TO_LINK.title} under -X ${option}`, options: [option] },
    { ...EDIT_TO_LINK, title: `${EDIT_TO_LINK.title} under -X ${option}`, options: [option] },
    { ...taken(`an edited rename onto a copy edited on the same line under -X ${option}`, EDIT, CLASH, CLEAN), options: [option] },
    { ...taken(`an edited rename onto a symlink under -X ${option}`, EDIT, LINK2, SEPARATED), options: [option] },
  ]),
  { ...PURE_TO_LINK, title: 'a pure rename under merge.renormalize=true', exitCode: 0, stages: { a: '0', n: '' }, config: [['merge.renormalize', 'true']] },
  { ...EDIT_TO_LINK, title: 'an edited rename under merge.renormalize=true', config: [['merge.renormalize', 'true']] },
  { ...turned('an executable rename under merge.renormalize=true', FILE, exec(FILE), LINK), config: [['merge.renormalize', 'true']] },
  { title: 'an end-of-line edit of a rename under merge.renormalize=true', base: { ...AUTO, a: CRLF(FILE) }, renaming: { ...AUTO, n: CRLF(FILE).replace('\r\n', '\n') }, other: { ...AUTO, a: LINK }, exitCode: 0, stages: { a: '0', n: '' }, config: [['merge.renormalize', 'true']] },
  { title: 'a pure rename into a directory that moved under merge.renormalize=true', base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': FILE }, other: { ...MOVED_TO, a: LINK }, exitCode: 1, stages: { a: '0', 'e/n': '12' }, config: [['merge.directoryRenames', 'conflict'], ['merge.renormalize', 'true']] },
];
const TURNED_AGREED: ReadonlyArray<RenameCase> = [
  { ...turned('a renamed gitlink moved to another commit', gitlink('1'), gitlink('1'), gitlink('2'), { a: '', n: '0' }), exitCode: 0 },
  { ...PURE_TO_LINK, title: 'a renamed file turned into a symlink under -X no-renames', options: ['no-renames'], stages: { a: '13', n: '0' } },
];
```

Local changes, with `Local`, `put`, `untracked` and `edited` from the rename fixtures and the assertion of Part 3, for both `PURE_TO_LINK` and `EDIT_TO_LINK`:

| State | Who | git |
|---|---|---|
| an untracked file `a` | we rename | refuses, `untracked: ['a']` |
| `n` edited, not staged | we rename | conflict, the edit stays |
| `n` deleted | we rename | conflict, `n` stays deleted |
| the link `a` pointed elsewhere, or deleted | they rename | conflict, `a` left alone |
| an untracked file `n`, with other bytes or the same | they rename | refuses, `untracked: ['n']` (GUARD, agrees today) |
| a file inside the gitlink `a` ("an edited rename of a file turned into a gitlink") | they rename | conflict, left alone |

The first is the breaking one: `merge.run` returns a result today.

**Other commands.** `PURE_TO_LINK`, `EDIT_TO_LINK`, "an edited rename onto a copy edited apart", "two renames into n,
one source turned and one deleted", over every `REPLAYS` entry. Over `OVER_A_VIRTUAL_BASE`: those four, "an edited
rename onto a copy edited on the same line" and "two renames into n, one source turned and one split", with
`written` compared. Pull and pull --rebase run `merge.run` and `rebase.run` and were probed in the design; they get
no row of their own.

**Reference read:** `bash <scratch>/plan-stages/run.sh <scratch>/plan-stages/s3 <scratch>/plan-stages/m2.mjs`, then
`m1.mjs`, `m3.mjs` (its two T5 lines differ until Part 6).

### TDD steps

1. RED — interop: write every row above and run them. Today the other side's entry is carried to the new path, so they
   merge clean or stop on distinct types. They turn green as the steps below land.
   GUARD — the two rows of `TURNED_AGREED` and the untracked `n` rows.
2. RED — unit in merge-renames.test.ts, `applyMergeRenames`: file to link, link to file, file to gitlink; each with
   and without an entry at the new path; each from both sides. Expect the base at the new path, the other side's entry
   still at the old one, `vacated` empty, `sidePaths` `{ base: old, ours: new, theirs: new }`. Today the entry moves and
   `vacated` holds the source.
   GUARD — link against gitlink still moves; a deleted source is still a rename/delete; a source both sides renamed
   alike still goes through its own handler; an executable bit alone is no type change.
   RED — unit in three-way-tree.test.ts, rows 1 to 5, 7, 8 and 10 of the table, isolating each rule.
   GUARD — row 9: the two kinds already meet as distinct types, with no base.
   RED — the two flipped tests.
   GREEN — `changesType`, `moveBase`, the skip in `sideCollisions`, the two settling rules, together.
3. RED — unit in three-way-tree.test.ts, the `a/n` row (6). After step 2 the symlink stays at `a` beside `a/n`.
   GREEN — the widened predicate.
4. RED — unit in merge-renames.test.ts: ours renames `b` to `n`, theirs renames `a` to `n`, each source turned into a
   symlink by the opposite side. Expect `b`'s entry as the base at `n`: the last old path wins. After step 2 the base is
   `a`'s, as theirs run last.
   GUARD — with the two sides swapped it already holds.
   GREEN — old-path order.
5. RED — unit in three-way-tree.test.ts, file-location rows 11 and 12. After step 2 they are a `modify-delete`, as the mark
   only touches clean outcomes.
   GUARD — row 13: an edited side is a `modify-delete` since step 2, and stays one.
   GREEN — the arm in `asPathConflict`.
6. REFACTOR — function sizes. Every interop row is green.

### Gate

```bash
npx vitest run test/unit/domain/merge test/integration/merge-rename-type-change-interop.test.ts test/integration/merge-rename-taken-path-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/merge-file-directory-rename-interop.test.ts test/integration/distinct-types-with-base-interop.test.ts test/integration/stash-apply-type-change-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/merge-renames.ts src/domain/merge/three-way-tree.ts test/unit/domain/merge/merge-renames.test.ts test/unit/domain/merge/three-way-tree.test.ts test/integration/merge-rename-type-change-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge)!: leave a type-changed entry where a rename left it, as git does`

The message holds a `!`: write it to a file outside the working tree and commit with `git commit -F <file>`.

## Part 6 — a split rename whose new path is taken

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/domain/merge/merge-renames.ts`.
- Edit `src/application/primitives/merge-colliding-rename-sources.ts`.
- Edit `test/unit/domain/merge/merge-renames.test.ts`.
- Edit `test/unit/application/primitives/merge-colliding-rename-sources.test.ts`.
- Edit `test/integration/merge-rename-taken-path-interop.test.ts`.

**Public-surface decision: internal.** `collidingSourceMerges` and `CollidingSourceMerge` are in the domain barrel and in
the api report, so their shape must not move. The listing of taken splits is a new function, exported from
merge-renames.ts and imported from there by the primitive. Do not add it to src/domain/merge/index.ts. Deep imports
from `domain/merge/` are usual in primitives (shift-merge-side.ts, detect-merge-renames.ts). The design says
`collidingSourceMerges` "also lists these splits"; its own requirement that no public type changes decides against it.

**What is wrong.**

```
b -> m (ours), b -> n (theirs), ours also has n

today                          git
m = ours' b                    m = merge of b
n = add/add(ours n, theirs b)  n = merge at n of (ours n, merge of b), never clean   (Part 4 did "never clean")
```

**Current code** (lines before Parts 3 to 5). merge-renames.ts: `MergeRename.mergedSource` 17, `renameRename` 162,
`recordSplit` 182, `SOURCE_MERGE_EXTRA_MARKER_SIZE` 296, `collidingSourceMerges` 344. The primitive: `mergeSource(ctx,
{ merge, mode }, contentMerger)` 30, `mergeCollidingRenameSources(ctx, trees, renames, contentMerger)` 41, which returns
`renames` itself when nothing is listed. merge-tree-sides.ts line 98 calls it. A split with both new paths free keeps its own route
(`splitRenames`, `settleSplitRenames`, `isOursUntouched` at 727 of three-way-tree.ts): do not touch it.

**Prototype:**

```diff
--- src/domain/merge/merge-renames.ts
+++ src/domain/merge/merge-renames.ts
@@ -171,4 +171,9 @@
   const otherSide = { path: otherPath, entries: moving.other };
   const [ours, theirs] = moving.side === 'ours' ? [renaming, otherSide] : [otherSide, renaming];
+  const taken = theirs.entries.has(ours.path) || ours.entries.has(theirs.path);
+  if (taken && rename.mergedSource !== undefined) {
+    ours.entries.set(ours.path, rename.mergedSource);
+    theirs.entries.set(theirs.path, rename.mergedSource);
+  }
   const at = (path: FilePath, ids: object): void => {
     moving.forced.set(path, { type: 'rename-rename', path, ...ids });
@@ -366,4 +371,40 @@
   !trees.otherRenames.has(rename.oldPath) && trees.other.entries.has(rename.newPath);

+export const takenSplits = (
+  base: FlatTree,
+  ours: FlatTree,
+  theirs: FlatTree,
+  renames: MergeRenames,
+) => {
+  const byOld = new Map(renames.theirs.map((rename) => [rename.oldPath, rename]));
+  return renames.ours.flatMap((mine) => {
+    const other = byOld.get(mine.oldPath);
+    const original = base.entries.get(mine.oldPath);
+    if (other === undefined || original === undefined || other.newPath === mine.newPath) return [];
+    if (!theirs.entries.has(mine.newPath) && !ours.entries.has(other.newPath)) return [];
+    const our = ours.entries.get(mine.newPath) as FlatTreeEntry;
+    const their = theirs.entries.get(other.newPath) as FlatTreeEntry;
+    const merge: ContentMergeContext = {
+      path: mine.oldPath,
+      baseId: original.id,
+      ourId: our.id,
+      theirId: their.id,
+      baseMode: original.mode,
+      ourMode: our.mode,
+      theirMode: their.mode,
+      sidePaths: { base: mine.oldPath, ours: mine.newPath, theirs: other.newPath },
+      extraMarkerSize: SOURCE_MERGE_EXTRA_MARKER_SIZE,
+    };
+    return [
+      {
+        renames: [mine, other],
+        merge,
+        mode: settledMode(original.mode, our.mode, their.mode),
+        settled: settledId(original.id, our.id, their.id),
+      },
+    ];
+  });
+};
+
 const sideCollisions = (
   trees: SideTrees,
--- src/application/primitives/merge-colliding-rename-sources.ts
+++ src/application/primitives/merge-colliding-rename-sources.ts
@@ -17,4 +17,5 @@
 import type { ObjectId } from '../../domain/objects/index.js';
 import type { Context } from '../../ports/context.js';
+import { takenSplits } from '../../domain/merge/merge-renames.js';
 import { writeObject } from './write-object.js';

@@ -39,4 +40,24 @@
 };

+const splitEntry = async (
+  ctx: Context,
+  split: ReturnType<typeof takenSplits>[number],
+  contentMerger: ContentMerger,
+): Promise<FlatTreeEntry | undefined> => {
+  if (split.settled !== undefined) return { id: split.settled, mode: split.mode };
+  const result = await contentMerger(split.merge, UNREAD, UNREAD, UNREAD);
+  if (
+    result.status === 'conflict' &&
+    result.id === split.merge.ourId &&
+    split.mode === split.merge.ourMode
+  )
+    return undefined;
+  const content = result.status === 'clean' ? result.bytes : result.markedBytes;
+  return {
+    id: await writeObject(ctx, { type: 'blob', content, id: '' as ObjectId }),
+    mode: split.mode,
+  };
+};
+
 export const mergeCollidingRenameSources = async (
   ctx: Context,
@@ -46,8 +67,13 @@
 ): Promise<MergeRenames> => {
   const merges = collidingSourceMerges(base, ours, theirs, renames);
-  if (merges.length === 0) return renames;
+  const splits = base === undefined ? [] : takenSplits(base, ours, theirs, renames);
+  if (merges.length === 0 && splits.length === 0) return renames;
   const merged = new Map<MergeRename, FlatTreeEntry>();
   for (const merge of merges)
     merged.set(merge.rename, await mergeSource(ctx, merge, contentMerger));
+  for (const split of splits) {
+    const entry = await splitEntry(ctx, split, contentMerger);
+    if (entry !== undefined) for (const rename of split.renames) merged.set(rename, entry);
+  }
   const resolve = (rename: MergeRename): MergeRename => {
     const mergedSource = merged.get(rename);
```

Give the listing a named return type, `TakenSplit`: `{ renames, merge, mode, settled }`. Extract what `sourceMerge`
(line 298) and this build alike: a merge context from three entries and their side paths. `mergedSource`'s comment says
"and the other side added the destination (ort's rename/add)"; it now has a second use. Its type is public
documentation: if the comment changes, run `npm run docs:json` and commit the report with the part. Both passes of a
split reach `renameRename`; setting the same entry twice is harmless.

**Rules of the merge of `b`.** Two ids that settle (`settledId`) need no content merge. A conflict whose result is our
own blob at our own mode (a binary) leaves each side as it is: no `mergedSource`. Markers are one character longer, as
for a rename/add source, and the paths are the split's own.

**Expected value** (`mergeTrees`, base `b`=A; ours `m`=B, `n`=C; theirs `n`=D; both renames carry `mergedSource` E): `m`
is `rename-rename` with our E, and `n` is merged from our C and their E. Today, B and D.

**Interop rows.** The first replaces the halfway test of Part 4: compare the whole state now and drop the partial test.
That is planned here, it is no unlisted flip.

```ts
const SPLIT_TAKEN: ReadonlyArray<RenameCase> = [
  { title: 'a source split into m and n, n added alike by the side with m', base: { b: row() }, renaming: { m: row(), n: row({ 5: 'y' }) }, other: { n: row({ 5: 'y' }) }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
  { title: 'a source split and edited apart, n taken by an unrelated file', base: { b: row() }, renaming: { m: row({ 2: 'x' }), n: 'other\n' }, other: { n: row({ 5: 'y' }) }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
  { title: 'a source split and edited on one line, n taken by an unrelated file', base: { b: row() }, renaming: { m: row({ 5: 'x' }), n: 'other\n' }, other: { n: row({ 5: 'y' }) }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
  { title: 'a source split and edited apart, both new paths taken', base: { b: row() }, renaming: { m: row({ 2: 'x' }), n: 'one\n' }, other: { n: row({ 5: 'y' }), m: 'two\n' }, exitCode: 1, stages: { b: '1', m: '23', n: '23' } },
  { title: 'a source split, one half executable and one edited, n taken', base: { b: row() }, renaming: { m: exec(row()), n: 'other\n' }, other: { n: row({ 5: 'y' }) }, exitCode: 1, stages: { b: '1', m: '2', n: '23' } },
  { title: 'two renames into n, one source turned and one split, all edited', base: { a: FILE, b: row() }, renaming: { n: EDIT, m: row({ 2: 'x' }) }, other: { a: LINK, n: row({ 5: 'y' }) }, exitCode: 1, stages: { a: '0', b: '1', m: '2', n: '123' } },
];
```

Run the six over `MERGE` and over `OVER_A_VIRTUAL_BASE` (compare `written`). Run the last, "two renames into n, one
source turned and one split, all edited", over `REPLAYS` too.

**Test helpers.** The primitive's test: `blob(ctx, text)`, `flat(pairs)`, `merging(result)` (a merger that records its
contexts), `mergedText(ctx, renames)`.

**Reference read:** `bash <scratch>/plan-stages/run.sh <scratch>/plan-stages/s4 <scratch>/plan-stages/m6.mjs`, then `m5.mjs`.

### TDD steps

1. RED — interop, the six rows, over the commands named above. Today `m` holds our own content, not the merged one.
   GUARD — the binary row of Part 4: a binary that keeps ours leaves each side as it is.
2. RED — unit in merge-renames.test.ts, the listing: ours holds theirs' new path; theirs holds ours'; both. Expect the
   two renames, the merge context (`path` the source, `sidePaths`, `extraMarkerSize: 1`) and the three-way mode. It does
   not exist today. Then, in their own tests after the GREEN as GUARDs, the cases that list nothing: no path taken, both
   renamed alike, only one side renamed, a source the base lacks.
   GREEN — the listing.
3. RED — unit in the primitive's test: a taken split whose source merges clean hands one stored blob to both renames;
   with a conflict, the marked bytes; when only one side changed the content, that id and no call of the merger; with
   one half executable, mode 755. Today the renames come back as they were.
   GUARD, after the GREEN — a binary conflict that keeps ours at our mode hands nothing; the same at another mode hands
   the bytes; no base returns the renames as they were.
   GREEN — the loop over the listing.
4. RED — unit in merge-renames.test.ts, `applyMergeRenames` with `mergedSource` on both halves and the destination
   taken: both renaming entries are replaced, the forced conflict at the free path holds the merged id. Today each side
   keeps its own.
   GUARD — with no path taken `mergedSource` is ignored and the split is recorded as before.
   GREEN — the replacement in `renameRename`. The interop rows are green.
5. REFACTOR — one builder for the two merge contexts.

### Gate

```bash
npx vitest run test/unit/domain/merge test/unit/application/primitives/merge-colliding-rename-sources.test.ts test/integration/merge-rename-taken-path-interop.test.ts test/integration/merge-rename-type-change-interop.test.ts test/integration/merge-renames-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/merge-renames.ts src/application/primitives/merge-colliding-rename-sources.ts test/unit/domain/merge/merge-renames.test.ts test/unit/application/primitives/merge-colliding-rename-sources.test.ts test/integration/merge-rename-taken-path-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge): stage the merged source of a split rename when a new path is taken`

## Part 7 — a live rename beside a directory

### Context

**Rules for this part.**

- Watch a test go red by writing it first and running it. Never `git stash`, `checkout`, `reset` or `restore`.
- No phase, ruling, backlog or design-row id in a test title, a source line or a comment. Say the behaviour.
- A test whose expectation must flip is listed by this plan with its git pin. Any other existing test that goes red
  is never flipped: escalate with the test name, git's outcome and ours.
- Titles split over `describe('Given …')`, `describe('When …')`, `it('Then …')`. Arrange / Act / Assert comments.
  The system under test is named `sut`. Assert error data, not only the class. Each guard clause has its own test.
- No ignore directive of any kind. No `any`. No non-null `!` in tests (lint): name the row in a constant.
- Functions under 20 lines, nesting at most 2, no boolean parameter. Comments say why, and are rare.
- Interop rows run both ways round and compare stages, files, `AUTO_MERGE`, `MERGE_MSG` and state files through the twin
  helpers, with `GIT_*` scrubbed. Symlink and mode rows skip on Windows. `rebase -r` needs the pinned clock.
- Prefer one more row in a table to one more block: interop wall time counts (about 0.3 s a row).
- The repo is git-faithful. The pins are git 2.56.1. If git answers otherwise, stop and report it.

- Edit `src/domain/merge/three-way-tree.ts`.
- Edit `test/unit/domain/merge/three-way-tree.test.ts`.
- Edit `test/integration/merge-file-directory-rename-interop.test.ts`.

No new public symbol: the new function stays in the module.

**What is wrong.** Ours renames `a` to `n`; theirs keeps `a`, changed, and adds `n/x`. Both sides then hold an entry at
`n`, and no code asks `scope.blockers` there. The write throws, or a gitlink merges clean.

```
moved = unique path for n and the label of the renaming side         n~HEAD
settle the same three entries at `moved`
   settled clean -> file-directory at n: one side id = the merged blob, its mode, <side>Path = moved, no base
   conflict      -> that conflict, whose path is `moved`, and `resolved-deleted` at n
```

**Current code.** `resolvePath(path, base, our, their, contentMerger, scope)` 633, `uniquePath` 333, `sideIdsAt(side, entry)`
651, `withSidePaths` 705, `resolvePaths` 857 (numbers before Part 3). From earlier parts: the move-aside helper (Part 3),
`movedBases` on `PathScope` (Part 5). `SidePaths` is imported from merge-renames.js.

- The renaming side is the one whose `sidePaths` entry is the path itself.
- `withSidePaths` looks paths up by `ctx.path`. At the moved path it finds nothing, so this function adds the `sidePaths`
  of `n` itself. The markers then keep the paths the sides had.
- Attributes are looked up at the moved path, as git does. That comes free, the merger reads `ctx.path`.
- The type rule of Part 5 must hold at the moved path, hence the other `movedBases`.
- Bytes travel as `conflictContent`; Part 2 stores them and settles them in a virtual base.

**Prototype:**

```diff
--- src/domain/merge/three-way-tree.ts
+++ src/domain/merge/three-way-tree.ts
@@ -919,5 +919,43 @@
     ...(baseId === undefined ? {} : { basePath: moved }),
     [`${which}Path`]: moved,
+  });
+}
+
+/** ort settles a file a directory blocks at `<path>~<label>`; merged clean, only the file side's stage stands. */
+async function resolveBlockedPair(
+  path: FilePath,
+  entries: PathEntries,
+  sidePaths: SidePaths | undefined,
+  contentMerger: ContentMerger,
+  scope: PathScope,
+): Promise<ReadonlyArray<MergeOutcome>> {
+  const which = sidePaths?.theirs === path ? 'their' : 'our';
+  const moved = uniquePath(
+    scope.reserved,
+    path,
+    which === 'our' ? scope.labels.ours : scope.labels.theirs,
+  );
+  const merger: ContentMerger = (ctx, ...bytes) =>
+    contentMerger(sidePaths === undefined ? ctx : { ...ctx, sidePaths }, ...bytes);
+  const outcome = await resolvePath(moved, ...entries, merger, {
+    ...scope,
+    movedBases: { has: () => true },
   });
+  if (outcome.status === 'conflict' || outcome.status === 'resolved-deleted') {
+    return [{ status: 'resolved-deleted', path }, outcome];
+  }
+  const id =
+    outcome.status === 'resolved-merged'
+      ? (entries[which === 'our' ? 1 : 2] as FlatTreeEntry).id
+      : outcome.id;
+  return [
+    conflictOutcome({
+      type: 'file-directory',
+      path,
+      ...sideIdsAt(which, { id, mode: outcome.mode }),
+      [`${which}Path`]: moved,
+      ...(outcome.status === 'resolved-merged' ? { conflictContent: outcome.bytes } : {}),
+    }),
+  ];
 }

@@ -938,4 +976,10 @@
     }
     const entries = entriesAt(renamed, path);
+    if (entries[1] !== undefined && entries[2] !== undefined && scope.blockers.our.has(path)) {
+      outcomes.push(
+        ...(await resolveBlockedPair(path, entries, plan.sidePaths.get(path), merger, scope)),
+      );
+      continue;
+    }
     const pathConflict = plan.pathConflicts.get(path);
     const result = resolvePath(path, ...entries, merger, scope);
```

Two arms of it cannot be reached, and the repo wants 100 % branches with no dead guard:

- `sidePaths === undefined`: two sides can only meet a directory at one path through a rename, which records `sidePaths`.
  Let the lookup be part of the arm's condition, so the function takes a defined value.
- `outcome.status === 'resolved-deleted'`: two present sides never settle deleted. Calling `resolveBothPresent` directly,
  with the three entries narrowed, does not remove it from the type; order the test so that the clean statuses are the
  named ones.

**Expected values** (`mergeTrees`, base `a`=A, ours `n`, theirs `a` and `n/x`; ours renames; labels `HEAD` and `side`):

| Case | Today at `n` | After |
|---|---|---|
| B and C, the merger gives bytes | `resolved-merged`, clean | `file-directory` at `n`, our B, `ourPath` `n~HEAD`, `conflictContent`; not clean |
| A and C | resolved at C, clean | `file-directory`, our C, `ourPath` `n~HEAD`, no content, no base |
| A and A with mode 755 | resolved, 755 | `file-directory`, our A, mode 755 |
| B and C, the merger conflicts | `content` at `n` | `resolved-deleted` at `n`, `content` at `n~HEAD` with the three ids and `mergedMode` |
| base A symlink, B and B with mode 755 | `content` at `n`, `mergedId` B | the same at `n~HEAD`, and `resolved-deleted` at `n` |
| base A symlink, A symlink and C gitlink | `distinct-types` at `n` | `distinct-types` at `n~HEAD`; base and our at `n~HEAD~HEAD`, their at `n~HEAD~side` |
| first row, ours also holds `n~HEAD` | clean | moved to `n~HEAD_0` |
| first row, `n/x` in the base, unchanged there, gone here | clean | the same (GUARD) |

From the other side: theirs renames, `their` fields, `n~side`. The merger sees `{ path: 'n~HEAD', sidePaths: { base: 'a',
ours: 'n', theirs: 'a' } }` with the ids and modes of the three entries. For theirs renaming, `path: 'n~side'` and
`sidePaths: { base: 'a', ours: 'a', theirs: 'n' }`.

**Interop rows**, in the describe Parts 1 and 3 fill. `Files` comes from virtual-base-fixtures.

```ts
const aside = (title: string, base: Files[string], renaming: Files[string], other: Files[string], stage: string): RenameCase => ({
  title: `${title}, beside a new directory`, base: { a: base }, renaming: { n: renaming }, other: { a: other, 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': stage, 'n/x': '0' },
});
const BINARY = (text: string): string => `\0${text}`;
const NEXT_LINK = link('next target');
const LIVE: ReadonlyArray<RenameCase> = [
  aside('two edits apart', FILE, EDIT, APART, '2'),
  aside('two edits of one line', FILE, EDIT, CLASH, '123'),
  aside('a pure rename of a file edited there', FILE, FILE, APART, '2'),
  aside('the same edit on both sides', FILE, EDIT, EDIT, '2'),
  aside('a pure rename of a file made executable there', FILE, FILE, exec(FILE), '2'),
  aside('an executable rename of a file edited there', FILE, exec(FILE), APART, '2'),
  aside('two edits apart, one with a mode change', FILE, EDIT, exec(APART), '2'),
  aside('two edits of one line, one with a mode change', FILE, EDIT, exec(CLASH), '123'),
  aside('two edits of a binary file', BINARY(FILE), BINARY(EDIT), BINARY(APART), '123'),
  aside('one edit of a binary file', BINARY(FILE), BINARY(FILE), BINARY(APART), '2'),
  aside('a renamed symlink retargeted there', LINK, LINK, NEXT_LINK, '2'),
  aside('a renamed gitlink moved to another commit there', gitlink('1'), gitlink('1'), gitlink('2'), '2'),
  { ...aside('a renamed symlink turned into a gitlink there', LINK, LINK, gitlink('1'), ''), stages: { 'n~HEAD~HEAD': '12', 'n~HEAD~side': '3', 'n/x': '0' } },
  { ...aside('a renamed gitlink turned into a symlink there', gitlink('1'), gitlink('1'), LINK, ''), stages: { 'n~HEAD~HEAD': '12', 'n~HEAD~side': '3', 'n/x': '0' } },
  { title: 'two edits apart, the old directory removed there and edited here', base: { a: FILE, 'n/x': X }, renaming: { n: EDIT }, other: { a: APART, 'n/x': 'x2\n' }, exitCode: 1, stages: { 'n~HEAD': '2', 'n/x': '13' } },
  { title: 'two edits apart, the moved-aside names tracked', base: { a: FILE }, renaming: { n: EDIT, 'n~HEAD': X, 'n~side': X }, other: { a: APART, 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '0', 'n~HEAD_0': '2' } },
  { title: 'two edits of one line, the moved-aside names tracked', base: { a: FILE }, renaming: { n: EDIT, 'n~HEAD': X, 'n~side': X }, other: { a: CLASH, 'n/x': X }, exitCode: 1, stages: { 'n~HEAD': '0', 'n~HEAD_0': '123' } },
  { title: 'two edits apart, the directory made by a rename of its own', base: { a: FILE, q: row() }, renaming: { n: EDIT, q: row({ 3: 'q' }) }, other: { a: APART, 'n/y': row() }, exitCode: 1, stages: { 'n~HEAD': '2', 'n/y': '0' } },
  ...(['conflict', 'true'] as const).flatMap((mode) => [[EDIT, 'edited'], [FILE, 'pure']].map(([renamed, how]): RenameCase => ({
    title: `a ${how} rename into a directory that moved, a directory at its new place, merge.directoryRenames=${mode}`,
    base: { ...MOVED, a: FILE }, renaming: { ...MOVED, 'd/n': renamed as string }, other: { ...MOVED_TO, a: APART, 'e/n/x': X }, exitCode: 1, stages: { 'e/n~HEAD': '2', 'e/n/x': '0' }, config: directoryRenames(mode) }))),
  ...['ours', 'theirs'].flatMap((option): RenameCase[] => [
    { ...aside(`two edits of one line under -X ${option}`, FILE, EDIT, CLASH, '2'), options: [option] },
    { ...aside(`two edits of a binary file under -X ${option}`, BINARY(FILE), BINARY(EDIT), BINARY(APART), '2'), options: [option] },
    { ...aside(`a renamed symlink turned into a gitlink there under -X ${option}`, LINK, LINK, gitlink('1'), ''), stages: { 'n~HEAD~HEAD': '12', 'n~HEAD~side': '3' }, options: [option] },
  ]),
  { ...aside('two edits apart under merge.renormalize=true', FILE, EDIT, APART, '2'), config: [['merge.renormalize', 'true']] },
  { ...aside('two edits of one line under merge.conflictStyle=diff3', FILE, EDIT, CLASH, '123'), config: [['merge.conflictStyle', 'diff3']] },
  ...([['/n merge=union', '123'], ['/n~* merge=union', '2']] as const).map(([line, stage]): RenameCase => {
    const attributes = { '.gitattributes': `${line}\n` };
    const plain = aside(`two edits of one line and the attribute "${line}"`, FILE, EDIT, CLASH, stage);
    return { ...plain, base: { ...plain.base, ...attributes }, renaming: { ...plain.renaming, ...attributes }, other: { ...plain.other, ...attributes } };
  }),
];
```

No row for an edit on one line inside a directory that moved (`merge.directoryRenames` `conflict` or `true`): the stages
match, but our marker says `e/n` where git says `d/n`. It happens with no directory in the way and is already in the
divergences file.

Local changes, with `beside` from Part 3. Lift the rows to constants: `LIVE_APART` ("two edits apart"), `LIVE_CLASH` ("two
edits of one line"), `LIVE_TURNED` ("a renamed symlink turned into a gitlink there"), `LIVE_GITLINK` ("a renamed gitlink
moved to another commit there"):

- `beside(LIVE_APART)` and `beside(LIVE_CLASH)`, whole. "n edited" on `LIVE_CLASH` agrees today: GUARD.
- `beside(LIVE_TURNED)` without "n edited", and **none of them refuses**: the file goes to `n~HEAD~HEAD`, so an untracked
  `n~HEAD` is not in the way. git 2.56.1 stops on the conflict, rc=1, for all five. The design's table groups this
  row with the refusals; the run says otherwise.
- `a` edited, they rename, `LIVE_APART` and `LIVE_CLASH`: refuses, `localChanges: ['a']`.
- `n` deleted, we rename, `LIVE_APART`, `LIVE_CLASH`, `LIVE_TURNED`: conflict.
- `LIVE_GITLINK` with an untracked `n~HEAD` (we rename) or `n~side` (they rename): refuses, `untracked` lists it. This is the
  breaking one: today it merges.

**Other commands.** `LIVE_APART` and `LIVE_CLASH` over every `REPLAYS` entry. Over `OVER_A_VIRTUAL_BASE`: those two, "a pure
rename of a file edited there" and `LIVE_TURNED`, with `written` compared.

**Reference read:** `bash <scratch>/plan-stages/run.sh <scratch>/plan-stages/s5 <scratch>/plan-stages/m14.mjs`. Ten lines say DIFF:
four are the marker label above, six the rebase patch file.

### TDD steps

1. RED — interop: write every row above and run them. Today they throw, or a gitlink merges clean.
   GUARD — "n edited" on `LIVE_CLASH`: both tools refuse over it already.
2. RED — unit, the clean rows: by bytes, by id, by mode, one test per side each, with the context the merger sees, and the
   taken name. Today `n` resolves and the merge is clean.
   GUARD — the directory that merges away.
   GREEN — the arm in `resolvePaths` and the new function, for a clean result; a conflict is returned as it comes.
3. RED — unit, the conflict rows: content, mode clash, distinct types, one test per side each. After step 2 the conflict
   stands at the moved path, but nothing says that `n` itself is gone.
   GREEN — `resolved-deleted` at `n` beside the conflict. The interop rows are green.
4. REFACTOR — `resolvePaths` under 20 lines: the three arms (forced, blocked pair, plain) read best as one function that
   returns the outcomes of a path.

### Gate

```bash
npx vitest run test/unit/domain/merge test/integration/merge-file-directory-rename-interop.test.ts test/integration/merge-rename-type-change-interop.test.ts test/integration/merge-rename-taken-path-interop.test.ts test/integration/merge-renames-interop.test.ts test/integration/merge-virtual-base-settle-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/domain/merge/three-way-tree.ts test/unit/domain/merge/three-way-tree.test.ts test/integration/merge-file-directory-rename-interop.test.ts && npm run check:spelling
```

### Commit

`fix(merge)!: merge a renamed file beside the directory that takes its path, as git does`

The message holds a `!`: write it to a file outside the working tree and commit with `git commit -F <file>`.
