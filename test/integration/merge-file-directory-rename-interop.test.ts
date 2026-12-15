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
  type Consumer,
  lines,
  MERGE,
  type RenameCase,
  type RenameRow,
  runBoth,
  stagesAt,
  stopState,
  titled,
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
  },
);
