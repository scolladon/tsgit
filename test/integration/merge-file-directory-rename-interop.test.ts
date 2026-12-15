/**
 * Cross-tool interop — a file and a directory that meet at a rename's path.
 * One side renames a file while the other changes the same paths, and one of
 * the two needs a directory where the other has a file. git moves the file to
 * `<path>~<label>` as a file/directory conflict and keeps the directory. tsgit
 * must leave the same index stages, files and stop state.
 *
 * @proves
 *   surface:        merge
 *   bucket:         cross-tool-interop
 *   unique:         a file and a directory that meet at a rename's path settle like git, whichever side renames
 *   interopSurface: merge
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  initBothRepos,
  lsStage,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGit,
} from './interop-helpers.js';
import {
  bothWays,
  type Consumer,
  edited,
  exec,
  gitlink,
  type Local,
  lines,
  link,
  MERGE,
  OVER_A_VIRTUAL_BASE,
  put,
  REPLAYS,
  type RenameCase,
  type RenameRow,
  runBoth,
  stagesAt,
  stopState,
  titled,
  untracked,
} from './rename-twin-fixtures.js';

const COMMIT_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z',
  GIT_AUTHOR_NAME: 'Ada',
  GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Ada',
  GIT_COMMITTER_EMAIL: 'ada@example.com',
};

const BASE_LINES = ['one', 'two', 'three', 'four', 'five', 'six'];

const content = (lines: ReadonlyArray<string>): string => `${lines.join('\n')}\n`;

const gitAt = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: COMMIT_ENV });

type Branch = 'main' | 'side';

interface Scenario {
  readonly renamingBranch: Branch;
  readonly renameEdits: boolean;
}

const renameQ = (dir: string, renameEdits: boolean): void => {
  mkdirSync(join(dir, 'p'));
  gitAt(dir, 'mv', 'q', 'p/x');
  if (renameEdits) writeFileSync(join(dir, 'p', 'x'), content([...BASE_LINES.slice(0, 5), 'SIX']));
  gitAt(dir, 'commit', '-q', '-am', 'rename');
};

const editQAndAddP = (dir: string): void => {
  writeFileSync(join(dir, 'q'), content(['ONE', ...BASE_LINES.slice(1)]));
  writeFileSync(join(dir, 'p'), 'file\n');
  gitAt(dir, 'add', 'q', 'p');
  gitAt(dir, 'commit', '-q', '-m', 'edit and add');
};

/** Builds `scenario` on main and side, leaving main checked out. */
const seed = (dir: string, { renamingBranch, renameEdits }: Scenario): void => {
  gitAt(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'q'), content(BASE_LINES));
  gitAt(dir, 'add', 'q');
  gitAt(dir, 'commit', '-q', '-m', 'base');
  gitAt(dir, 'branch', 'side');
  const order: ReadonlyArray<Branch> = ['side', 'main'];
  for (const branch of order) {
    gitAt(dir, 'checkout', '-q', branch);
    if (branch === renamingBranch) renameQ(dir, renameEdits);
    else editQAndAddP(dir);
  }
};

describe.skipIf(!GIT_AVAILABLE)('merge file/directory rename interop', { timeout: 60_000 }, () => {
  let pair: PeerPair;
  let repo: Repository | undefined;

  beforeEach(async () => {
    pair = await makePeerPair('merge-fd-rename');
    initBothRepos(pair.peer, pair.ours);
  });

  afterEach(async () => {
    await repo?.dispose();
    repo = undefined;
    await pair.dispose();
  });

  describe.each([
    { renamingBranch: 'side', renameEdits: false, moved: 'p~HEAD', stage: 2 },
    { renamingBranch: 'side', renameEdits: true, moved: 'p~HEAD', stage: 2 },
    { renamingBranch: 'main', renameEdits: false, moved: 'p~side', stage: 3 },
    { renamingBranch: 'main', renameEdits: true, moved: 'p~side', stage: 3 },
  ] as const)(
    'Given $renamingBranch renames q to p/x (edited: $renameEdits) and the other branch edits q and adds a file p',
    (scenario) => {
      describe('When merging side into main', () => {
        it('Then tsgit moves p aside and records the same index stages as git', async () => {
          // Arrange
          seed(pair.peer, scenario);
          seed(pair.ours, scenario);
          const gitRun = tryRunGit(['-C', pair.peer, 'merge', 'side'], { env: COMMIT_ENV });
          repo = await openRepository({ cwd: pair.ours });
          const sut = repo.merge;

          // Act
          const result = await sut.run({ rev: 'side' });

          // Assert
          expect(gitRun.ok).toBe(false);
          expect(result).toMatchObject({
            kind: 'conflict',
            conflicts: [{ path: 'p', type: 'file-directory' }],
          });
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          expect(lsStage(pair.ours)).toMatch(
            new RegExp(
              `^100644 [0-9a-f]{40} 0\\tp/x\\n100644 [0-9a-f]{40} ${scenario.stage}\\t${scenario.moved}\\n$`,
            ),
          );
        });
      });
    },
  );
});

const FILE = lines();
const EDIT = lines({ 7: 'seven' });
const APART = lines({ 2: 'two' });
const X = 'x\n';
const LINK = link('target-of-the-link');
const CLASH = lines({ 7: 'SEVEN' });

const MOVED = { 'd/1': 'one one one\n', 'd/2': 'two two two\n' };
const MOVED_TO = { 'e/1': MOVED['d/1'], 'e/2': MOVED['d/2'] };
const directoryRenames = (mode: string): RenameCase['config'] => [['merge.directoryRenames', mode]];

const AGREED: ReadonlyArray<RenameCase> = [
  {
    title: 'an edited rename into d/n, the source deleted beside a new file d',
    base: { a: FILE },
    renaming: { 'd/n': EDIT },
    other: { d: X },
    exitCode: 1,
    stages: { 'd/n': '12', 'd~side': '3' },
  },
  {
    title: 'a rename under its own old name, the source turned into a directory',
    base: { a: FILE },
    renaming: { 'a/n': FILE },
    other: { 'a/x': X },
    exitCode: 1,
    stages: { 'a/n': '12', 'a/x': '0' },
  },
  {
    title: 'a rename, the source deleted beside an old directory the rename side removed',
    base: { a: FILE, 'n/x': X },
    renaming: { n: EDIT },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { n: '12', 'n/x': '' },
  },
  {
    title: 'a source split in two, one half under a file the other side added',
    base: { a: FILE },
    renaming: { 'd/n': FILE },
    other: { m: FILE, d: X },
    exitCode: 1,
    stages: { a: '1', 'd/n': '2', m: '3', 'd~side': '3' },
  },
  {
    title: 'an edited rename, the source unchanged beside a new directory',
    base: { a: FILE },
    renaming: { n: EDIT },
    other: { a: FILE, 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '2', 'n/x': '0' },
  },
  {
    title: 'two edits apart, beside an old directory the rename side removed',
    base: { a: FILE, 'n/x': X },
    renaming: { n: EDIT },
    other: { a: APART, 'n/x': X },
    exitCode: 0,
    stages: { n: '0', 'n/x': '' },
  },
  {
    title: 'two edits apart, renamed under a file the other side added',
    base: { a: FILE },
    renaming: { 'd/n': EDIT },
    other: { a: APART, d: X },
    exitCode: 1,
    stages: { 'd/n': '0', 'd~side': '3' },
  },
  {
    title: 'a rename into a directory that moved, the source deleted, merge.directoryRenames=false',
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': FILE },
    other: { ...MOVED_TO, 'e/n/x': X },
    exitCode: 1,
    stages: { 'd/n': '12', 'e/n/x': '0' },
    config: directoryRenames('false'),
  },
];

const PURE_DELETED: RenameCase = {
  title: 'a rename, the source deleted beside a new directory',
  base: { a: FILE },
  renaming: { n: FILE },
  other: { 'n/x': X },
  exitCode: 1,
  stages: { 'n~HEAD': '12', 'n/x': '0' },
};

const EDITED_DELETED: RenameCase = {
  title: 'an edited rename, the source deleted beside a new directory',
  base: { a: FILE },
  renaming: { n: EDIT },
  other: { 'n/x': X },
  exitCode: 1,
  stages: { 'n~HEAD': '12', 'n/x': '0' },
};

const INTO_FILE: RenameCase = {
  title: 'a rename into d/n, the source deleted beside a new file d',
  base: { a: FILE },
  renaming: { 'd/n': FILE },
  other: { d: X },
  exitCode: 1,
  stages: { 'd/n': '12', 'd~side': '3' },
};

const SPLIT_APART: RenameCase = {
  title: 'a source split in two and edited apart, a directory at one new path',
  base: { a: FILE },
  renaming: { n: EDIT },
  other: { m: APART, 'n/x': X },
  exitCode: 1,
  stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' },
};

const SPLIT_UNDER_SOURCE: RenameCase = {
  title: 'a source split in two and edited apart, one half under the source',
  base: { a: FILE },
  renaming: { 'a/n': EDIT },
  other: { m: APART },
  exitCode: 1,
  stages: { a: '', 'a/n': '2', m: '3' },
};

const SPLIT_CLASH: RenameCase = {
  title: 'a source split in two and edited on one line, a directory at one new path',
  base: { a: FILE },
  renaming: { n: EDIT },
  other: { m: CLASH, 'n/x': X },
  exitCode: 1,
  stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' },
};

const DELETED: ReadonlyArray<RenameCase> = [
  PURE_DELETED,
  EDITED_DELETED,
  {
    title: 'an executable rename, the source deleted beside a new directory',
    base: { a: FILE },
    renaming: { n: exec(FILE) },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '12', 'n/x': '0' },
  },
  {
    title: 'a renamed symlink, the source deleted beside a new directory',
    base: { a: LINK },
    renaming: { n: LINK },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '12', 'n/x': '0' },
  },
  {
    title: 'a renamed gitlink, the source deleted beside a new directory',
    base: { a: gitlink('1') },
    renaming: { n: gitlink('1') },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '12', 'n/x': '0' },
  },
  INTO_FILE,
  {
    title: 'an edited rename whose moved-aside names are tracked',
    base: { a: FILE },
    renaming: { n: EDIT, 'n~HEAD': X, 'n~side': X },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '0', 'n~HEAD_0': '12', 'n/x': '0' },
  },
  {
    title: 'an edited rename, the old directory removed there and edited here',
    base: { a: FILE, 'n/x': X },
    renaming: { n: EDIT },
    other: { 'n/x': 'x2\n' },
    exitCode: 1,
    stages: { 'n~HEAD': '12', 'n/x': '13' },
  },
  {
    title:
      'a rename into a directory that moved, a directory at its new place, merge.directoryRenames=conflict',
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': FILE },
    other: { ...MOVED_TO, 'e/n/x': X },
    exitCode: 1,
    stages: { 'e/n~HEAD': '12', 'e/n/x': '0' },
    config: directoryRenames('conflict'),
  },
  {
    title:
      'an edited rename into a directory that moved, a directory at its new place, merge.directoryRenames=true',
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': EDIT },
    other: { ...MOVED_TO, 'e/n/x': X },
    exitCode: 1,
    stages: { 'e/n~HEAD': '12', 'e/n/x': '0' },
    config: directoryRenames('true'),
  },
  {
    title: 'a rename beside a new directory, merge.renormalize=true',
    base: { a: FILE },
    renaming: { n: FILE },
    other: { 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '12', 'n/x': '0' },
    config: [['merge.renormalize', 'true']],
  },
];

const SPLIT: ReadonlyArray<RenameCase> = [
  {
    title: 'a source split in two, a directory at one new path',
    base: { a: FILE },
    renaming: { n: FILE },
    other: { m: FILE, 'n/x': X },
    exitCode: 1,
    stages: { a: '1', m: '3', 'n~HEAD': '2', 'n/x': '0' },
  },
  SPLIT_APART,
  SPLIT_CLASH,
  {
    title: 'a source split in two, a directory at both new paths',
    base: { a: FILE },
    renaming: { n: EDIT, 'm/x': X },
    other: { m: APART, 'n/x': X },
    exitCode: 1,
    stages: { a: '1', 'm~side': '3', 'n~HEAD': '2' },
  },
  {
    title: 'a source split in two, a directory at the source',
    base: { a: FILE },
    renaming: { n: EDIT, 'a/x': X },
    other: { m: APART },
    exitCode: 1,
    stages: { a: '', 'a/x': '0', m: '3', n: '2' },
  },
  {
    title: 'a source split in two, one half under the source',
    base: { a: FILE },
    renaming: { 'a/n': FILE },
    other: { m: FILE },
    exitCode: 1,
    stages: { a: '', 'a/n': '2', m: '3' },
  },
  SPLIT_UNDER_SOURCE,
];

const beside = (given: RenameCase): ReadonlyArray<Local> => [
  { state: 'n edited', given, who: 'we rename', change: put('n'), refuses: edited('n') },
  {
    state: 'an untracked file n~HEAD',
    given,
    who: 'we rename',
    change: put('n~HEAD'),
    refuses: untracked('n~HEAD'),
  },
  {
    state: 'an untracked directory n~HEAD',
    given,
    who: 'we rename',
    change: put('n~HEAD/q'),
    refuses: untracked('n~HEAD'),
  },
  {
    state: 'an untracked file n~side',
    given,
    who: 'they rename',
    change: put('n~side'),
    refuses: untracked('n~side'),
  },
  { state: 'n/x edited', given, who: 'they rename', change: put('n/x') },
  { state: 'an untracked file n/y', given, who: 'they rename', change: put('n/y') },
];

const LOCAL: ReadonlyArray<Local> = [...beside(PURE_DELETED), ...beside(EDITED_DELETED)];

const OTHER_COMMANDS: ReadonlyArray<RenameCase> = [
  PURE_DELETED,
  INTO_FILE,
  SPLIT_APART,
  SPLIT_UNDER_SOURCE,
];

describe.skipIf(!GIT_AVAILABLE)(
  'merge of a rename beside a directory interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (consumer: Consumer, row: RenameRow, prepare?: (dir: string) => void) => {
      const pair = await makePeerPair('rename-rows');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, row, prepare)) };
    };

    describe.each(titled([...AGREED, ...DELETED, ...SPLIT]))(
      'Given %s, where %s',
      (_title, _who, given) => {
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
      },
    );

    describe.each(LOCAL.map((one) => [one.given.title, one.state, one.who, one] as const))(
      'Given %s, with %s, where %s',
      (_title, _state, _who, local) => {
        const [row] = bothWays([local.given]).filter((one) => one.who === local.who);

        describe('When both tools merge the side', () => {
          it('Then both refuse or both stop on the conflict, and leave the same state', async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(MERGE, row as RenameRow, local.change);

            // Assert
            const expected =
              local.refuses === undefined
                ? [1, 'conflict']
                : [2, { code: 'WORKING_TREE_DIRTY', ...local.refuses }];
            expect([result.exitCode, result.outcome]).toMatchObject(expected);
            expect(stopState(result.ours)).toEqual(stopState(result.peer));
          });
        });
      },
    );

    describe.each(
      REPLAYS.flatMap((consumer) =>
        titled(OTHER_COMMANDS).map(
          ([title, who, given]) => [consumer.command, title, who, consumer, given] as const,
        ),
      ),
    )('Given %s, with %s, where %s', (_command, _title, _who, consumer, given) => {
      describe('When both tools run the command', () => {
        it('Then the verdict and the state match git’s', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(consumer, given);

          // Assert
          expect(result.outcome === 'conflict').toBe(result.exitCode !== 0);
          expect(stopState(result.ours)).toEqual(stopState(result.peer));
        });
      });
    });

    describe.each(
      titled([...OTHER_COMMANDS, SPLIT_CLASH]).map(
        ([title, who, given]) => [title, who, given] as const,
      ),
    )('Given a virtual base, with %s, where %s', (_title, _who, given) => {
      describe('When both tools merge the side', () => {
        it('Then the verdict, the state and the written objects match git’s', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(OVER_A_VIRTUAL_BASE, given);

          // Assert
          expect(result.outcome === 'conflict').toBe(result.exitCode !== 0);
          expect(stopState(result.ours)).toEqual(stopState(result.peer));
          expect(result.written.ours).toEqual(result.written.peer);
        });
      });
    });
  },
);
