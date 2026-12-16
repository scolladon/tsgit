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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
import type { Files } from './virtual-base-fixtures.js';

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
  {
    title: 'a source split in two, a file the other side adds where its directory was',
    base: { 'a/b': FILE },
    renaming: { n: FILE },
    other: { m: FILE, a: X },
    exitCode: 1,
    stages: { a: '0', 'a/b': '1', m: '3', n: '2' },
  },
  {
    title: 'a source split in two, a file the renaming side adds where its directory was',
    base: { 'a/b': FILE },
    renaming: { n: FILE, a: X },
    other: { m: FILE },
    exitCode: 1,
    stages: { a: '0', 'a/b': '1', m: '3', n: '2' },
  },
];

const row = (edits: Readonly<Record<number, string>> = {}): string => lines(edits, 'row');
const BINARY = (text: string): string => `\0${text}`;
const NEXT_LINK = link('next target');
const NOT_A_FILE = { 'n~HEAD~HEAD': '12', 'n~HEAD~side': '3', 'n/x': '0' };

const aside = (
  title: string,
  base: Files[string],
  renaming: Files[string],
  other: Files[string],
  stage: string,
): RenameCase => ({
  title: `${title}, beside a new directory`,
  base: { a: base },
  renaming: { n: renaming },
  other: { a: other, 'n/x': X },
  exitCode: 1,
  stages: { 'n~HEAD': stage, 'n/x': '0' },
});

const LIVE_APART = aside('two edits apart', FILE, EDIT, APART, '2');
const LIVE_CLASH = aside('two edits of one line', FILE, EDIT, CLASH, '123');
const LIVE_PURE = aside('a pure rename of a file edited there', FILE, FILE, APART, '2');
const LIVE_GITLINK = aside(
  'a renamed gitlink moved to another commit there',
  gitlink('1'),
  gitlink('1'),
  gitlink('2'),
  '2',
);
const LIVE_TURNED: RenameCase = {
  ...aside('a renamed symlink turned into a gitlink there', LINK, LINK, gitlink('1'), ''),
  stages: NOT_A_FILE,
};

const MOVED_ASIDE_TRACKED = { 'n~HEAD': X, 'n~side': X };

const LIVE: ReadonlyArray<RenameCase> = [
  LIVE_APART,
  LIVE_CLASH,
  LIVE_PURE,
  aside('the same edit on both sides', FILE, EDIT, EDIT, '2'),
  aside('a pure rename of a file made executable there', FILE, FILE, exec(FILE), '2'),
  aside('an executable rename of a file edited there', FILE, exec(FILE), APART, '2'),
  aside('two edits apart, one with a mode change', FILE, EDIT, exec(APART), '2'),
  aside('two edits of one line, one with a mode change', FILE, EDIT, exec(CLASH), '123'),
  aside('two edits of a binary file', BINARY(FILE), BINARY(EDIT), BINARY(APART), '123'),
  aside('one edit of a binary file', BINARY(FILE), BINARY(FILE), BINARY(APART), '2'),
  aside('a renamed symlink retargeted there', LINK, LINK, NEXT_LINK, '2'),
  LIVE_GITLINK,
  LIVE_TURNED,
  {
    ...aside('a renamed gitlink turned into a symlink there', gitlink('1'), gitlink('1'), LINK, ''),
    stages: NOT_A_FILE,
  },
  {
    title: 'two edits apart, the old directory removed there and edited here',
    base: { a: FILE, 'n/x': X },
    renaming: { n: EDIT },
    other: { a: APART, 'n/x': 'x2\n' },
    exitCode: 1,
    stages: { 'n~HEAD': '2', 'n/x': '13' },
  },
  {
    title: 'two edits apart, the moved-aside names tracked',
    base: { a: FILE },
    renaming: { n: EDIT, ...MOVED_ASIDE_TRACKED },
    other: { a: APART, 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '0', 'n~HEAD_0': '2' },
  },
  {
    title: 'two edits of one line, the moved-aside names tracked',
    base: { a: FILE },
    renaming: { n: EDIT, ...MOVED_ASIDE_TRACKED },
    other: { a: CLASH, 'n/x': X },
    exitCode: 1,
    stages: { 'n~HEAD': '0', 'n~HEAD_0': '123' },
  },
  {
    title: 'two edits apart, the directory made by a rename of its own',
    base: { a: FILE, q: row() },
    renaming: { n: EDIT, q: row({ 3: 'q' }) },
    other: { a: APART, 'n/y': row() },
    exitCode: 1,
    stages: { 'n~HEAD': '2', 'n/y': '0' },
  },
  ...(['conflict', 'true'] as const).flatMap((mode) =>
    (
      [
        [EDIT, 'edited'],
        [FILE, 'pure'],
      ] as const
    ).map(
      ([renamed, how]): RenameCase => ({
        title: `a ${how} rename into a directory that moved, a directory at its new place, merge.directoryRenames=${mode}`,
        base: { ...MOVED, a: FILE },
        renaming: { ...MOVED, 'd/n': renamed },
        other: { ...MOVED_TO, a: APART, 'e/n/x': X },
        exitCode: 1,
        stages: { 'e/n~HEAD': '2', 'e/n/x': '0' },
        config: directoryRenames(mode),
      }),
    ),
  ),
  {
    title:
      'two edits of one line renamed into a directory that moved, a directory at its new place, merge.directoryRenames=conflict',
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': EDIT },
    other: { ...MOVED_TO, a: CLASH, 'e/n/x': X },
    exitCode: 1,
    stages: { 'e/n~HEAD': '123', 'e/n/x': '0' },
    config: directoryRenames('conflict'),
  },
  ...(
    [
      ['conflict', '3'],
      ['true', '0'],
    ] as const
  ).map(
    ([mode, added]): RenameCase => ({
      title: `a file that moved with its directory, kept as it was, a directory at its new place, merge.directoryRenames=${mode}`,
      base: { ...MOVED, 'd/a': FILE },
      renaming: { ...MOVED_TO, 'e/a': FILE },
      other: { ...MOVED, 'd/a': FILE, 'd/new': 'new\n', 'e/a/x': X },
      exitCode: 1,
      stages: { 'e/a~HEAD': '2', 'e/a/x': '0', 'e/new': added },
      config: directoryRenames(mode),
    }),
  ),
  ...['ours', 'theirs'].flatMap((option): RenameCase[] => [
    {
      ...aside(`two edits of one line under -X ${option}`, FILE, EDIT, CLASH, '2'),
      options: [option],
    },
    {
      ...aside(
        `two edits of a binary file under -X ${option}`,
        BINARY(FILE),
        BINARY(EDIT),
        BINARY(APART),
        '2',
      ),
      options: [option],
    },
    {
      ...aside(
        `a renamed symlink turned into a gitlink there under -X ${option}`,
        LINK,
        LINK,
        gitlink('1'),
        '',
      ),
      stages: { 'n~HEAD~HEAD': '12', 'n~HEAD~side': '3' },
      options: [option],
    },
  ]),
  {
    ...aside('two edits apart under merge.renormalize=true', FILE, EDIT, APART, '2'),
    config: [['merge.renormalize', 'true']],
  },
  {
    ...aside('two edits of one line under merge.conflictStyle=diff3', FILE, EDIT, CLASH, '123'),
    config: [['merge.conflictStyle', 'diff3']],
  },
  ...(
    [
      ['/n merge=union', '123'],
      ['/n~* merge=union', '2'],
    ] as const
  ).map(([line, stage]): RenameCase => {
    const attributes = { '.gitattributes': `${line}\n` };
    const plain = aside(
      `two edits of one line and the attribute "${line}"`,
      FILE,
      EDIT,
      CLASH,
      stage,
    );
    return {
      ...plain,
      base: { ...plain.base, ...attributes },
      renaming: { ...plain.renaming, ...attributes },
      other: { ...plain.other, ...attributes },
    };
  }),
];

const HOLDS = { ...MOVED, 'e/n/x': X };
const HOLDS_MOVED = { ...MOVED_TO, 'e/n/x': X };

const ADDED_IN_THE_WAY: RenameCase = {
  title: 'a file added to a directory that moved, where its own side holds a directory',
  base: HOLDS,
  renaming: { ...HOLDS, 'd/n': 'new\n' },
  other: HOLDS_MOVED,
  exitCode: 1,
  stages: { 'd/n': '0', 'e/n': '', 'e/n/x': '0' },
};

const IN_THE_WAY: ReadonlyArray<RenameCase> = [
  ADDED_IN_THE_WAY,
  {
    ...ADDED_IN_THE_WAY,
    title: `${ADDED_IN_THE_WAY.title}, merge.directoryRenames=true`,
    config: directoryRenames('true'),
  },
  {
    title: 'a source split in two, one half in a directory that moved onto a directory',
    base: { ...HOLDS, a: FILE },
    renaming: { ...HOLDS, 'd/n': FILE },
    other: { ...HOLDS_MOVED, m: APART },
    exitCode: 1,
    stages: { a: '1', 'd/n': '2', 'e/n/x': '0', m: '3' },
  },
  {
    title: 'a file added to a directory that moved, where its own side removed a directory',
    base: HOLDS,
    renaming: { ...MOVED, 'd/n': 'new\n' },
    other: HOLDS_MOVED,
    exitCode: 1,
    stages: { 'd/n': '', 'e/n': '2', 'e/n/x': '' },
  },
];

const HOME = { 'd/c': 'c\n', 'e/n': lines({}, 'n') };
const HOME_MOVED = { 'd/c': 'c\n', 'd/n': HOME['e/n'] };

/** The renaming side moves d/b into e, which the other side moved into d. */
const sentBack = (
  title: string,
  renamed: Files[string],
  other: Files,
  stages: RenameCase['stages'],
  mode = 'conflict',
): RenameCase => ({
  title: `${title}, sent back to its source by a directory rename, merge.directoryRenames=${mode}`,
  base: { ...HOME, 'd/b': FILE },
  renaming: { ...HOME, 'e/b': renamed },
  other: { ...HOME_MOVED, ...other },
  exitCode: Object.values(stages).every((held) => held === '0' || held === '') ? 0 : 1,
  stages,
  config: directoryRenames(mode),
});

const BACK_APART = sentBack('a file edited apart', EDIT, { 'd/b': APART }, { 'd/b': '123' });
const BACK_CLASH = sentBack(
  'a file edited on one line',
  EDIT,
  { 'd/b': CLASH },
  { 'd/b': '123', 'e/b': '' },
);

const BACK_HOME: ReadonlyArray<RenameCase> = [
  BACK_APART,
  sentBack('a file edited apart', EDIT, { 'd/b': APART }, { 'd/b': '0', 'e/b': '' }, 'true'),
  sentBack('a file edited apart', EDIT, { 'd/b': APART }, { 'd/b': '', 'e/b': '0' }, 'false'),
  BACK_CLASH,
  sentBack('a file deleted there', FILE, {}, { 'd/b': '12' }),
  sentBack('a file deleted there', FILE, {}, { 'd/b': '12' }, 'true'),
  sentBack('a file turned into a symlink', FILE, { 'd/b': LINK }, { 'd/b': '3', 'd/b~HEAD': '12' }),
  {
    title: 'a file sent back to its source beside another the sides rename apart',
    base: { 'e/n': HOME['e/n'], 'd/b': FILE },
    renaming: { 'd/a': HOME['e/n'], 'e/b': FILE },
    other: { 'd/n': HOME['e/n'], 'd/b': FILE },
    exitCode: 1,
    stages: { 'd/a': '2', 'd/b': '123', 'd/n': '3', 'e/n': '1' },
  },
  {
    title: 'a file the other side left alone, renamed into a directory that moved',
    base: { ...HOME, 'q/b': FILE, a: APART },
    renaming: { ...HOME, 'e/b': FILE, n: APART },
    other: { ...HOME_MOVED, 'q/b': FILE, a: EDIT },
    exitCode: 1,
    stages: { 'd/b': '123', 'q/b': '', n: '0' },
  },
];

/** ort reads our renames first: ours sent back leaves a plain rename of theirs, theirs sent back a split. */
const BACK_SPLIT: ReadonlyArray<RenameCase> = [
  sentBack('a file renamed apart', FILE, { m: FILE }, { m: '0', 'd/b': '' }),
  sentBack('a file renamed and edited apart', EDIT, { m: APART }, { m: '0', 'd/b': '' }),
  sentBack('a file renamed apart and edited on one line', EDIT, { m: CLASH }, { m: '123' }),
];

const through = (consumers: ReadonlyArray<Consumer>, cases: ReadonlyArray<RenameCase>) =>
  consumers.flatMap((consumer) =>
    titled(cases).map(
      ([title, who, given]) => [consumer.command, title, who, consumer, given] as const,
    ),
  );

const CHERRY_PICK = REPLAYS.filter(({ command }) => command === 'cherry-pick');

const ASIDE_DIRECTORIES = { 'n~HEAD/q': X, 'n~side/q': X };

/** The other side tracks a directory under the very name the file would move to. */
const onDirectories = (
  title: string,
  given: Pick<RenameCase, 'base' | 'renaming' | 'other'>,
  stages: RenameCase['stages'],
): RenameCase => ({
  title: `${title}, the moved-aside names tracked as directories`,
  ...given,
  other: { ...given.other, ...ASIDE_DIRECTORIES },
  exitCode: 1,
  stages: { 'n~HEAD/q': '0', 'n~side/q': '0', ...stages },
});

const LIVE_ON_DIRECTORIES = onDirectories(
  'two edits apart',
  { base: { a: FILE }, renaming: { n: EDIT }, other: { a: APART, 'n/x': X } },
  { 'n~HEAD_0': '2' },
);

const ON_DIRECTORIES: ReadonlyArray<RenameCase> = [
  LIVE_ON_DIRECTORIES,
  onDirectories(
    'an edited rename, the source deleted beside a new directory',
    { base: { a: FILE }, renaming: { n: EDIT }, other: { 'n/x': X } },
    { 'n~HEAD_0': '12' },
  ),
  onDirectories(
    'a source split in two and edited apart, a directory at one new path',
    { base: { a: FILE }, renaming: { n: EDIT }, other: { m: APART, 'n/x': X } },
    { a: '1', m: '3', 'n~HEAD_0': '2' },
  ),
  onDirectories(
    'an edited rename, the source turned into a symlink and another added',
    { base: { a: FILE }, renaming: { n: EDIT }, other: { a: LINK, n: link('next target') } },
    { a: '0', n: '3', 'n~HEAD_0': '12' },
  ),
  onDirectories(
    'a new file beside a new directory',
    { base: {}, renaming: { n: FILE }, other: { 'n/x': X } },
    { 'n~HEAD_0': '2' },
  ),
  onDirectories(
    'a new file against a new symlink',
    { base: {}, renaming: { n: FILE }, other: { n: LINK } },
    { n: '3', 'n~HEAD_0': '2' },
  ),
  {
    title: 'two edits apart, the moved-aside names directories the rename side emptied',
    base: { a: FILE, 'n~HEAD/q': lines({}, 'head'), 'n~side/q': lines({}, 'side') },
    renaming: { n: EDIT, w: lines({}, 'head'), y: lines({}, 'side') },
    other: {
      a: APART,
      'n/x': X,
      'n~HEAD/q': lines({}, 'head'),
      'n~side/q': lines({}, 'side'),
    },
    exitCode: 1,
    stages: { 'n~HEAD_0': '2', w: '0', y: '0' },
  },
];

/** An ignored file where the moved-aside name would land: git leaves it alone. */
const ignoredInside =
  (name: string) =>
  (dir: string): void => {
    put(join(name, 'secret'))(dir);
    put('.git/info/exclude', 'secret\n')(dir);
  };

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

/** The file goes to `n~HEAD~HEAD`, so an untracked `n~HEAD` is not in the way. */
const besideTurned = (given: RenameCase): ReadonlyArray<Local> =>
  beside(given)
    .filter((one) => one.state !== 'n edited')
    .map(({ refuses: _refuses, ...one }) => one);

const removed =
  (name: string) =>
  (dir: string): void =>
    rmSync(join(dir, name));

const LIVE_LOCAL: ReadonlyArray<Local> = [
  ...beside(LIVE_APART),
  ...beside(LIVE_CLASH),
  ...besideTurned(LIVE_TURNED),
  ...[LIVE_APART, LIVE_CLASH].map(
    (given): Local => ({
      state: 'a edited',
      given,
      who: 'they rename',
      change: put('a'),
      refuses: edited('a'),
    }),
  ),
  ...[LIVE_APART, LIVE_CLASH, LIVE_TURNED].map(
    (given): Local => ({ state: 'n deleted', given, who: 'we rename', change: removed('n') }),
  ),
  {
    state: 'an ignored file in n~HEAD',
    given: LIVE_ON_DIRECTORIES,
    who: 'we rename',
    change: ignoredInside('n~HEAD'),
  },
  ...beside(LIVE_GITLINK).filter((one) =>
    ['an untracked file n~HEAD', 'an untracked file n~side'].includes(one.state),
  ),
];

const LOCAL: ReadonlyArray<Local> = [
  ...beside(PURE_DELETED),
  ...beside(EDITED_DELETED),
  ...LIVE_LOCAL,
];

const OTHER_COMMANDS: ReadonlyArray<RenameCase> = [
  PURE_DELETED,
  INTO_FILE,
  SPLIT_APART,
  SPLIT_UNDER_SOURCE,
  LIVE_APART,
  LIVE_CLASH,
];

interface PutBack {
  readonly title: string;
  readonly given: RenameRow;
  readonly at: string;
  readonly refuses: ReadonlyArray<string>;
}

/** Whether the scratch disk reads one file under two cases. */
const ignoresCase = (): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'tsgit-interop-case-'));
  try {
    writeFileSync(join(dir, 'probe'), '');
    return existsSync(join(dir, 'PROBE'));
  } finally {
    rmSync(dir, { recursive: true });
  }
};
const CASE_INSENSITIVE = ignoresCase();

const weHold = (base: Files, ours: Files, theirs: Files): RenameRow => ({
  title: '',
  base,
  ours,
  theirs,
  who: 'we rename',
  exitCode: 1,
  stages: {},
});

/** The user puts a file of their own back where our side renamed or deleted one. */
const PUT_BACK: ReadonlyArray<PutBack> = [
  {
    title: 'our rename left q/f, and theirs turned q into a file',
    given: weHold({ 'q/f': FILE }, { w: FILE }, { q: X }),
    at: 'q/f',
    refuses: ['q'],
  },
  {
    title: 'we deleted q/f, and theirs turned q into a file',
    given: weHold({ 'q/f': FILE }, {}, { q: X }),
    at: 'q/f',
    refuses: ['q'],
  },
  {
    title: 'our rename left m, and theirs turned m into a directory',
    given: weHold({ m: FILE }, { d: FILE }, { 'm/x': X }),
    at: 'm',
    refuses: ['m'],
  },
];

const MERGES_OF_THE_WORK_TREE = [
  MERGE,
  ...REPLAYS.filter(({ command }) => ['cherry-pick', 'stash apply'].includes(command)),
];

/** One file under two cases needs a disk that ignores case. */
const CASE_BLIND_MERGES = CASE_INSENSITIVE ? MERGES_OF_THE_WORK_TREE : [];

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

    describe.each(
      titled([
        ...AGREED,
        ...DELETED,
        ...SPLIT,
        ...LIVE,
        ...ON_DIRECTORIES,
        ...IN_THE_WAY,
        ...BACK_HOME,
      ]),
    )('Given %s, where %s', (_title, _who, given) => {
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

    describe.each(
      MERGES_OF_THE_WORK_TREE.flatMap((consumer) =>
        PUT_BACK.map((one) => [consumer.command, one.title, consumer, one] as const),
      ),
    )('Given %s, where %s, and an untracked file is back there', (_c, _t, consumer, one) => {
      describe('When both tools run the command', () => {
        it('Then both refuse and the file stays', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(consumer, one.given, put(one.at));

          // Assert
          expect(result.exitCode).not.toBe(0);
          expect(result.outcome).toMatchObject({ localChanges: [], untracked: one.refuses });
          expect(readFileSync(join(result.ours, one.at), 'utf8')).toBe('mine\n');
          expect(stopState(result.ours)).toEqual(stopState(result.peer));
        });
      });
    });

    describe.each(CASE_BLIND_MERGES.map((consumer) => [consumer.command, consumer] as const))(
      'Given %s, where we renamed Q/f to q/f and theirs turned Q into a file',
      (_c, consumer) => {
        describe('When both tools run the command on a disk that ignores case', () => {
          it('Then both stop on the conflict and leave the same state', async () => {
            // Arrange
            const given = weHold({ 'Q/f': FILE }, { 'q/f': FILE }, { Q: X });
            const sut = run;

            // Act
            const result = await sut(consumer, given);

            // Assert
            expect([result.exitCode, result.outcome]).toEqual([1, 'conflict']);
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

    describe.each([
      ...through(REPLAYS, OTHER_COMMANDS),
      ...through([MERGE], BACK_SPLIT),
      ...through(CHERRY_PICK, [BACK_CLASH, LIVE_ON_DIRECTORIES, ADDED_IN_THE_WAY]),
    ])('Given %s, with %s, where %s', (_command, _title, _who, consumer, given) => {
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
      titled([...OTHER_COMMANDS, SPLIT_CLASH, LIVE_PURE, LIVE_TURNED, BACK_APART]).map(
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
