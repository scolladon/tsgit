/**
 * Cross-tool interop — a rename on one side against a type change on the other: a file that
 * became a symlink or a gitlink, or the other way round. git leaves the changed entry where
 * the rename left it and stops on the renamed one. tsgit must leave the same index stages,
 * files, message and stop state.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         a type-changed entry stays at the path a rename left like git, whichever side renames
 *   interopSurface: merge
 */
import { symlinkSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, makePeerPair, type PeerPair } from './interop-helpers.js';
import {
  bothWays,
  type Consumer,
  exec,
  gitlink,
  type Local,
  lines,
  link,
  MERGE,
  OVER_A_VIRTUAL_BASE,
  PULLS,
  pullState,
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

const FILE = lines();
const EDIT = lines({ 7: 'seven' });
const APART = lines({ 2: 'two' });
const CLASH = lines({ 7: 'SEVEN' });
const LINK = link('target-of-the-link');
const LINK2 = link('other target');
const X = 'x\n';
const row = (edits: Readonly<Record<number, string>> = {}): string => lines(edits, 'row');

const MOVED = { 'd/1': 'one one one\n', 'd/2': 'two two two\n' };
const MOVED_TO = { 'e/1': MOVED['d/1'], 'e/2': MOVED['d/2'] };
const directoryRenames = (mode: string) => [['merge.directoryRenames', mode]] as const;
const RENORMALIZE = [['merge.renormalize', 'true']] as const;

type Entry = Files[string];
type Stages = RenameCase['stages'];

const FLAT = { n: '12', a: '0' };
const BOTH_ASIDE = { a: '', 'n~HEAD': '12', 'n~side': '3' };
const turned = (
  title: string,
  base: Entry,
  renamed: Entry,
  other: Entry,
  stages: Stages = FLAT,
): RenameCase => ({
  title,
  base: { a: base },
  renaming: { n: renamed },
  other: { a: other },
  exitCode: 1,
  stages,
});

const PURE_TO_LINK = turned('a renamed file turned into a symlink', FILE, FILE, LINK);
const EDIT_TO_LINK = turned('an edited rename of a file turned into a symlink', FILE, EDIT, LINK);
const EDIT_TO_GITLINK = turned(
  'an edited rename of a file turned into a gitlink',
  FILE,
  EDIT,
  gitlink('1'),
);

const TURNED: ReadonlyArray<RenameCase> = [
  PURE_TO_LINK,
  EDIT_TO_LINK,
  turned('a renamed file turned into a gitlink', FILE, FILE, gitlink('1')),
  EDIT_TO_GITLINK,
  turned('a renamed symlink turned into a file', LINK, LINK, FILE),
  turned('an executable rename of a file turned into a symlink', FILE, exec(FILE), LINK),
  turned('a renamed executable turned into a symlink', exec(FILE), exec(FILE), LINK),
  turned('a renamed gitlink turned into a file', gitlink('1'), gitlink('1'), FILE),
  turned('a renamed symlink turned into a gitlink', LINK, LINK, gitlink('1'), BOTH_ASIDE),
  turned('a renamed gitlink turned into a symlink', gitlink('1'), gitlink('1'), LINK, BOTH_ASIDE),
];

const taken = (
  title: string,
  renamed: Entry,
  at: Entry,
  stages: Stages,
  [base, other]: readonly [Entry, Entry] = [FILE, LINK],
): RenameCase => ({
  title,
  base: { a: base },
  renaming: { n: renamed },
  other: { a: other, n: at },
  exitCode: stages.n === '0' ? 0 : 1,
  stages,
});

const CLEAN = { a: '0', n: '0' };
const ALL_THREE = { a: '0', n: '123' };
const SEPARATED = { a: '0', n: '3', 'n~HEAD': '12' };

const ONTO_APART = taken('an edited rename onto a copy edited apart', EDIT, APART, CLEAN);
const ONTO_CLASH = taken(
  'an edited rename onto a copy edited on the same line',
  EDIT,
  CLASH,
  ALL_THREE,
);

const TAKEN: ReadonlyArray<RenameCase> = [
  taken('a pure rename onto the same bytes', FILE, FILE, CLEAN),
  taken('a pure rename onto an edited copy', FILE, APART, CLEAN),
  taken('a pure rename onto an unrelated file', FILE, 'other\n', CLEAN),
  taken('a pure rename onto an executable copy', FILE, exec(FILE), CLEAN),
  ONTO_APART,
  ONTO_CLASH,
  taken('an edited rename onto an unrelated file', EDIT, 'other\n', ALL_THREE),
  taken('a pure rename onto a symlink', FILE, LINK2, SEPARATED),
  taken('an edited rename onto a symlink', EDIT, LINK2, SEPARATED),
  taken('an edited rename onto a gitlink', EDIT, gitlink('2'), SEPARATED),
  taken('an edited rename onto a copy edited apart, the source a gitlink', EDIT, APART, CLEAN, [
    FILE,
    gitlink('1'),
  ]),
  taken('a renamed symlink onto another, the source a file', LINK, LINK2, CLEAN, [LINK, FILE]),
  taken(
    'a renamed symlink onto a file, the source a file',
    LINK,
    'other\n',
    { a: '0', n: '12', 'n~side': '3' },
    [LINK, FILE],
  ),
];

const intoMovedDirectory = (how: string, renamed: string): ReadonlyArray<RenameCase> =>
  ['conflict', 'true', 'false'].map((mode) => ({
    title: `${how} rename into a directory that moved, merge.directoryRenames=${mode}`,
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': renamed },
    other: { ...MOVED_TO, a: LINK },
    exitCode: 1,
    stages: { a: '0', [mode === 'false' ? 'd/n' : 'e/n']: '12' },
    config: directoryRenames(mode),
  }));

const IN_DIRECTORIES: ReadonlyArray<RenameCase> = [
  {
    title: 'a pure rename beside a new directory',
    base: { a: FILE },
    renaming: { n: FILE },
    other: { a: LINK, 'n/x': X },
    exitCode: 1,
    stages: { a: '0', 'n~HEAD': '12', 'n/x': '0' },
  },
  {
    title: 'an edited rename beside a new directory',
    base: { a: FILE },
    renaming: { n: EDIT },
    other: { a: LINK, 'n/x': X },
    exitCode: 1,
    stages: { a: '0', 'n~HEAD': '12', 'n/x': '0' },
  },
  {
    title: 'a pure rename under the source',
    base: { a: FILE },
    renaming: { 'a/n': FILE },
    other: { a: LINK },
    exitCode: 1,
    stages: { 'a/n': '12', 'a~side': '3' },
  },
  {
    title: 'an edited rename under the source',
    base: { a: FILE },
    renaming: { 'a/n': EDIT },
    other: { a: LINK },
    exitCode: 1,
    stages: { 'a/n': '12', 'a~side': '3' },
  },
  {
    title: 'a renamed directory holding the file',
    base: { ...MOVED, 'd/a': FILE },
    renaming: { ...MOVED_TO, 'e/a': FILE },
    other: { ...MOVED, 'd/a': LINK },
    exitCode: 1,
    stages: { 'd/a': '0', 'e/a': '12' },
  },
  ...intoMovedDirectory('a pure', FILE),
  ...intoMovedDirectory('an edited', EDIT),
  {
    title: 'a renamed symlink turned into a gitlink, into a directory that moved',
    base: { ...MOVED, a: LINK },
    renaming: { ...MOVED, 'd/n': LINK },
    other: { ...MOVED_TO, a: gitlink('1') },
    exitCode: 1,
    stages: { a: '', 'e/n~HEAD': '12', 'e/n~side': '3' },
    config: directoryRenames('conflict'),
  },
  {
    title: 'a rename whose side puts a new file where the source would move back',
    base: { ...MOVED, 'e/a': FILE },
    renaming: { ...MOVED, 'e/n': FILE, 'd/a': 'new\n' },
    other: { ...MOVED_TO, 'e/a': LINK },
    exitCode: 1,
    stages: { 'd/a': '0', 'e/a': '0', 'e/n': '12' },
    config: directoryRenames('true'),
  },
];

const ONE_DELETED: RenameCase = {
  title: 'two renames into n, one source turned and one deleted',
  base: { a: FILE, b: row() },
  renaming: { n: FILE },
  other: { a: LINK, n: row({ 5: 'y' }) },
  exitCode: 1,
  stages: ALL_THREE,
};

const ONE_SPLIT: RenameCase = {
  title: 'two renames into n, one source turned and one split',
  base: { a: FILE, b: row() },
  renaming: { n: FILE, m: row() },
  other: { a: LINK, n: row() },
  exitCode: 1,
  stages: { a: '0', b: '1', m: '2', n: '123' },
};

const TWO_INTO_ONE: ReadonlyArray<RenameCase> = [
  {
    title: 'two renames into n, both sources turned into symlinks',
    base: { a: FILE, b: row() },
    renaming: { n: FILE, b: LINK },
    other: { a: LINK, n: row() },
    exitCode: 0,
    stages: { a: '0', b: '0', n: '0' },
  },
  {
    title: 'two renames into n, one source turned and one edited in place',
    base: { a: FILE, b: row() },
    renaming: { n: FILE, b: row({ 3: 'three' }) },
    other: { a: LINK, n: row() },
    exitCode: 0,
    stages: { a: '0', b: '', n: '0' },
  },
  ONE_DELETED,
  ONE_SPLIT,
];

const withCarriageReturns = (text: string): string => text.replaceAll('\n', '\r\n');
const AUTO = { '.gitattributes': '* text=auto\n' };

const favouring = (option: 'ours' | 'theirs'): ReadonlyArray<RenameCase> =>
  [
    PURE_TO_LINK,
    EDIT_TO_LINK,
    { ...ONTO_CLASH, exitCode: 0 as const, stages: CLEAN },
    taken('an edited rename onto a symlink', EDIT, LINK2, SEPARATED),
  ].map((one) => ({ ...one, title: `${one.title} under -X ${option}`, options: [option] }));

const OPTIONS: ReadonlyArray<RenameCase> = [
  ...favouring('ours'),
  ...favouring('theirs'),
  {
    ...PURE_TO_LINK,
    title: 'a pure rename under merge.renormalize=true',
    exitCode: 0,
    stages: { a: '0', n: '' },
    config: RENORMALIZE,
  },
  {
    ...EDIT_TO_LINK,
    title: 'an edited rename under merge.renormalize=true',
    config: RENORMALIZE,
  },
  {
    ...turned('an executable rename under merge.renormalize=true', FILE, exec(FILE), LINK),
    config: RENORMALIZE,
  },
  {
    title: 'an end-of-line edit of a rename under merge.renormalize=true',
    base: { ...AUTO, a: withCarriageReturns(FILE) },
    renaming: { ...AUTO, n: withCarriageReturns(FILE).replace('\r\n', '\n') },
    other: { ...AUTO, a: LINK },
    exitCode: 0,
    stages: { a: '0', n: '' },
    config: RENORMALIZE,
  },
  {
    title: 'a pure rename into a directory that moved under merge.renormalize=true',
    base: { ...MOVED, a: FILE },
    renaming: { ...MOVED, 'd/n': FILE },
    other: { ...MOVED_TO, a: LINK },
    exitCode: 1,
    stages: { a: '0', 'e/n': '12' },
    config: [...directoryRenames('conflict'), ...RENORMALIZE],
  },
  {
    title:
      'an end-of-line edit of a rename into a directory that moved under merge.renormalize=true',
    base: { ...AUTO, ...MOVED, a: withCarriageReturns(FILE) },
    renaming: { ...AUTO, ...MOVED, 'd/n': withCarriageReturns(FILE).replace('\r\n', '\n') },
    other: { ...AUTO, ...MOVED_TO, a: LINK },
    exitCode: 1,
    stages: { a: '0', 'e/n': '12' },
    config: [...directoryRenames('conflict'), ...RENORMALIZE],
  },
];

const TURNED_AGREED: ReadonlyArray<RenameCase> = [
  {
    ...turned(
      'a renamed gitlink moved to another commit',
      gitlink('1'),
      gitlink('1'),
      gitlink('2'),
      { a: '', n: '0' },
    ),
    exitCode: 0,
  },
  {
    ...PURE_TO_LINK,
    title: 'a renamed file turned into a symlink under -X no-renames',
    options: ['no-renames'],
    stages: { a: '13', n: '0' },
  },
];

const removed =
  (name: string) =>
  (dir: string): void =>
    unlinkSync(path.join(dir, name));

const pointedElsewhere = (dir: string): void => {
  removed('a')(dir);
  symlinkSync('mine', path.join(dir, 'a'));
};

const aroundTheRename = (given: RenameCase, renamed: string): ReadonlyArray<Local> => [
  {
    state: 'an untracked file a',
    given,
    who: 'we rename',
    change: put('a'),
    refuses: untracked('a'),
  },
  { state: 'n edited', given, who: 'we rename', change: put('n') },
  { state: 'n deleted', given, who: 'we rename', change: removed('n') },
  { state: 'the link a pointed elsewhere', given, who: 'they rename', change: pointedElsewhere },
  { state: 'the link a deleted', given, who: 'they rename', change: removed('a') },
  {
    state: 'an untracked file n',
    given,
    who: 'they rename',
    change: put('n'),
    refuses: untracked('n'),
  },
  {
    state: 'an untracked file n with the same bytes',
    given,
    who: 'they rename',
    change: put('n', renamed),
    refuses: untracked('n'),
  },
];

const LOCAL: ReadonlyArray<Local> = [
  ...aroundTheRename(PURE_TO_LINK, FILE),
  ...aroundTheRename(EDIT_TO_LINK, EDIT),
  {
    state: 'a file inside the gitlink a',
    given: EDIT_TO_GITLINK,
    who: 'they rename',
    change: put('a/inner'),
  },
];

const localRows = LOCAL.flatMap((local) =>
  bothWays([local.given])
    .filter(({ who }) => who === local.who)
    .map((given) => [given.title, local.state, given.who, local, given] as const),
);

const OTHER_COMMANDS: ReadonlyArray<RenameCase> = [
  PURE_TO_LINK,
  EDIT_TO_LINK,
  ONTO_APART,
  ONE_DELETED,
];

const through = (consumers: ReadonlyArray<Consumer>, cases: ReadonlyArray<RenameCase>) =>
  consumers.flatMap((consumer) =>
    titled(cases).map(
      ([title, who, given]) => [consumer.command, title, who, consumer, given] as const,
    ),
  );

describe.skipIf(!GIT_AVAILABLE)(
  'merge of a rename against a type change interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (consumer: Consumer, given: RenameRow, prepare?: (dir: string) => void) => {
      const pair = await makePeerPair('rename-type-change');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, given, prepare)) };
    };

    describe.each(
      titled([
        ...TURNED,
        ...TAKEN,
        ...IN_DIRECTORIES,
        ...TWO_INTO_ONE,
        ...OPTIONS,
        ...TURNED_AGREED,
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

    describe.each(localRows)(
      'Given %s, with %s, where %s',
      (_title, _state, _who, { change, refuses }, given) => {
        describe('When both tools merge the side', () => {
          it('Then both refuse or both stop on the conflict, and leave the same state', async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(MERGE, given, change);

            // Assert
            const expected =
              refuses === undefined
                ? [1, 'conflict']
                : [2, { code: 'WORKING_TREE_DIRTY', ...refuses }];
            expect([result.exitCode, result.outcome]).toEqual(expected);
            expect(stopState(result.ours)).toEqual(stopState(result.peer));
          });
        });
      },
    );

    describe.each(through(REPLAYS, OTHER_COMMANDS))(
      'Given %s, with %s, where %s',
      (_command, _title, _who, consumer, given) => {
        describe('When both tools run the command', () => {
          it("Then the verdict and the state match git's", async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(consumer, given);

            // Assert
            expect(result.outcome === 'conflict').toBe(result.exitCode !== 0);
            expect(stopState(result.ours)).toEqual(stopState(result.peer));
          });
        });
      },
    );

    describe.each(through(PULLS, [PURE_TO_LINK, EDIT_TO_LINK]))(
      'Given %s, with %s, where %s',
      (_command, _title, _who, consumer, given) => {
        describe('When both tools pull the other branch', () => {
          it("Then both stop, and the stages, files, message and state files match git's", async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(consumer, given);

            // Assert
            expect([result.exitCode, result.outcome]).toEqual([1, 'conflict']);
            expect(stagesAt(result.peer, Object.keys(given.stages))).toEqual(given.stages);
            expect(pullState(result.ours)).toEqual(pullState(result.peer));
          });
        });
      },
    );

    describe.each(titled([...OTHER_COMMANDS, ONTO_CLASH, ONE_SPLIT]))(
      'Given a virtual base, with %s, where %s',
      (_title, _who, given) => {
        describe('When both tools merge the side', () => {
          it("Then the verdict, the state and the written objects match git's", async () => {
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
      },
    );
  },
);
