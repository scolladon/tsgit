/**
 * Cross-tool interop — a rename whose destination is held by an unrelated file, or by an
 * addition made alike. git marks that path as a conflict whatever the contents merge to, so
 * it stays unmerged and `MERGE_MSG` lists it. tsgit must leave the same index stages, files
 * and message.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         a rename onto a taken path stays a conflict at that path like git, whichever side renames
 *   interopSurface: merge
 */
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, makePeerPair, type PeerPair } from './interop-helpers.js';
import {
  type Consumer,
  exec,
  lines,
  link,
  MERGE,
  OVER_A_VIRTUAL_BASE,
  REPLAYS,
  type RenameCase,
  type RenameRow,
  lines as row,
  runBoth,
  stagesAt,
  stopState,
  titled,
} from './rename-twin-fixtures.js';

const TAKEN_AGREED: ReadonlyArray<RenameCase> = [
  {
    title: 'a rename onto an unrelated file, the source deleted',
    base: { b: row() },
    renaming: { n: row() },
    other: { n: 'other\n' },
    exitCode: 1,
    stages: { n: '23' },
  },
  {
    title: 'an edited rename onto an unrelated file, the source deleted',
    base: { b: row() },
    renaming: { n: row({ 5: 'y' }) },
    other: { n: 'other\n' },
    exitCode: 1,
    stages: { n: '23' },
  },
  {
    title: 'a binary source split and edited twice, n taken by an unrelated file',
    base: { b: `\0${row()}` },
    renaming: { m: `\0${row({ 2: 'x' })}`, n: 'other\n' },
    other: { n: `\0${row({ 5: 'y' })}` },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
];

const FILE = lines({}, 'file');
const EDIT = lines({ 7: 'seven' }, 'file');
const LINK = link('target-of-the-link');

const SPLIT_TAKEN: ReadonlyArray<RenameCase> = [
  {
    title: 'a source split into m and n, n added alike by the side with m',
    base: { b: row() },
    renaming: { m: row(), n: row({ 5: 'y' }) },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
  {
    title: 'a source split and edited apart, n taken by an unrelated file',
    base: { b: row() },
    renaming: { m: row({ 2: 'x' }), n: 'other\n' },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
  {
    title: 'a source split and edited on one line, n taken by an unrelated file',
    base: { b: row() },
    renaming: { m: row({ 5: 'x' }), n: 'other\n' },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
  {
    title: 'a source split and edited apart, both new paths taken',
    base: { b: row() },
    renaming: { m: row({ 2: 'x' }), n: 'one\n' },
    other: { n: row({ 5: 'y' }), m: 'two\n' },
    exitCode: 1,
    stages: { b: '1', m: '23', n: '23' },
  },
  {
    title: 'a source split, one half executable and one edited, n taken',
    base: { b: row() },
    renaming: { m: exec(row()), n: 'other\n' },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
];

const TWO_INTO_N: RenameCase = {
  title: 'two renames into n, one source turned and one split, all edited',
  base: { a: FILE, b: row() },
  renaming: { n: EDIT, m: row({ 2: 'x' }) },
  other: { a: LINK, n: row({ 5: 'y' }) },
  exitCode: 1,
  stages: { a: '0', b: '1', m: '2', n: '123' },
};

/** The content merge at n settles clean, so the split alone keeps n in conflict. */
const CLEAN_AT_TAKEN: RenameCase = {
  title: 'two renames into n, one source turned and one split, their edits apart',
  base: { a: row(), b: row({ 8: 'b eight' }) },
  renaming: { n: row({ 2: 'two' }), m: row({ 8: 'b eight' }) },
  other: { a: LINK, n: row({ 5: 'five', 8: 'b eight' }) },
  exitCode: 1,
  stages: { a: '0', b: '1', m: '2', n: '123' },
};

const UNION_AT_N = { '.gitattributes': 'n merge=union\n' };

const SETTLED_AT_TAKEN: ReadonlyArray<RenameCase> = [
  CLEAN_AT_TAKEN,
  {
    title: 'two renames into n, one source turned and one split untouched',
    base: { a: row(), b: row({ 4: 'four' }) },
    renaming: { n: row({ 2: 'two' }), m: row({ 4: 'four' }) },
    other: { a: LINK, n: row({ 4: 'four' }) },
    exitCode: 1,
    stages: { a: '0', b: '1', m: '2', n: '123' },
  },
  {
    title: 'a source split and edited apart, n taken, under -X theirs',
    base: { b: row() },
    renaming: { m: row({ 2: 'x' }), n: 'other\n' },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
    options: ['theirs'],
  },
  {
    title: 'a source split and edited apart, n taken, the attribute "n merge=union"',
    base: { ...UNION_AT_N, b: row() },
    renaming: { ...UNION_AT_N, m: row({ 2: 'x' }), n: 'other\n' },
    other: { ...UNION_AT_N, n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '1', m: '2', n: '23' },
  },
];

const MOVED = { 'd/1': 'one one one\n', 'd/2': 'two two two\n' };
const MOVED_TO = { 'e/1': MOVED['d/1'], 'e/2': MOVED['d/2'] };

const SPLIT_BESIDE_DIRECTORY: RenameCase = {
  title: 'a source split, n taken, beside a directory that moved',
  base: { ...MOVED, b: row() },
  renaming: { ...MOVED_TO, m: row(), n: 'other\n' },
  other: { ...MOVED, 'd/new': 'new\n', n: row() },
  exitCode: 1,
  stages: { b: '1', m: '2', n: '23', 'd/new': '', 'e/new': '3' },
};

const collisionBesideDirectory = (mode: string, stage: string): RenameCase => ({
  title: `a rename onto a taken path beside a directory that moved, merge.directoryRenames=${mode}`,
  base: { ...MOVED, a: FILE },
  renaming: { ...MOVED_TO, n: EDIT },
  other: { ...MOVED, 'd/new': 'new\n', a: lines({ 2: 'two' }, 'file'), n: 'other\n' },
  exitCode: 1,
  stages: { a: '', n: '23', 'd/new': '', 'e/new': stage },
  config: [['merge.directoryRenames', mode]],
});

const BESIDE_DIRECTORY: ReadonlyArray<RenameCase> = [
  SPLIT_BESIDE_DIRECTORY,
  collisionBesideDirectory('conflict', '3'),
  collisionBesideDirectory('true', '0'),
];

const IN_CONFLICT = { 'e/n': '123' };
const APPLIED = [['merge.directoryRenames', 'true']] as const;

const ALIKE: ReadonlyArray<RenameCase> = [
  {
    title: 'a source both sides rename to n, edited on one line, under merge.conflictStyle=diff3',
    base: { b: row() },
    renaming: { n: row({ 5: 'x' }) },
    other: { n: row({ 5: 'y' }) },
    exitCode: 1,
    stages: { b: '', n: '123' },
    config: [['merge.conflictStyle', 'diff3']],
  },
  {
    title: 'a source both sides rename alike once its directory moved, edited on one line',
    base: { ...MOVED, b: row() },
    renaming: { ...MOVED, 'd/n': row({ 5: 'x' }) },
    other: { ...MOVED_TO, 'e/n': row({ 5: 'y' }) },
    exitCode: 1,
    stages: IN_CONFLICT,
    config: APPLIED,
  },
  {
    title: 'a source renamed into a directory that moved, edited on one line',
    base: { ...MOVED, b: row() },
    renaming: { ...MOVED, 'd/n': row({ 5: 'x' }) },
    other: { ...MOVED_TO, b: row({ 5: 'y' }) },
    exitCode: 1,
    stages: IN_CONFLICT,
    config: APPLIED,
  },
];

const SAME_AT_N = { n: row({ 2: 'x' }) };

const COLLISION_HELD_ALIKE: RenameCase = {
  title: 'a rename onto the same bytes, the source edited apart there',
  base: { b: row() },
  renaming: SAME_AT_N,
  other: { ...SAME_AT_N, b: row({ 7: 'y' }) },
  exitCode: 0,
  stages: { b: '', n: '0' },
};

const SPLIT_HELD_ALIKE: RenameCase = {
  title: 'a source split and edited apart, n held alike by both sides',
  base: { b: row() },
  renaming: { m: row({ 2: 'x' }), n: row({ 7: 'y' }) },
  other: { n: row({ 7: 'y' }) },
  exitCode: 1,
  stages: { b: '1', m: '2', n: '23' },
};

const HELD_ALIKE: ReadonlyArray<RenameCase> = [
  COLLISION_HELD_ALIKE,
  SPLIT_HELD_ALIKE,
  {
    ...COLLISION_HELD_ALIKE,
    title: 'a rename onto the same bytes, the source edited on the same line there',
    other: { ...SAME_AT_N, b: row({ 2: 'y' }) },
  },
  {
    ...COLLISION_HELD_ALIKE,
    title: 'a rename onto the same bytes, the source deleted there and another file renamed to n',
    base: { b: row(), c: row({ 2: 'x' }) },
    renaming: { ...SAME_AT_N, c: row({ 2: 'x' }) },
    other: SAME_AT_N,
    exitCode: 1,
    stages: { b: '', c: '', n: '23' },
  },
  {
    ...COLLISION_HELD_ALIKE,
    title: 'a rename onto the same bytes at another mode, the source edited apart there',
    other: { n: exec(row({ 2: 'x' })), b: row({ 7: 'y' }) },
    exitCode: 1,
    stages: { b: '', n: '23' },
  },
];

/** n is taken only once the other side's n follows its directory. */
const splitTakenByMove = (mode: string): RenameCase => ({
  title: `a source split and edited apart, its half moved onto a taken path, merge.directoryRenames=${mode}`,
  base: { ...MOVED, b: row() },
  renaming: { ...MOVED_TO, m: row({ 2: 'x' }), 'e/n': 'other\n' },
  other: { ...MOVED, 'd/n': row({ 7: 'y' }) },
  exitCode: 1,
  stages: { b: '1', m: '2', 'e/n': '23' },
  config: [['merge.directoryRenames', mode]],
});

const renameTakenByMove = (mode: string): RenameCase => ({
  title: `a rename moved onto a taken path, the source edited apart, merge.directoryRenames=${mode}`,
  base: { ...MOVED, b: row() },
  renaming: { ...MOVED_TO, b: row({ 2: 'x' }), 'e/n': 'other\n' },
  other: { ...MOVED, 'd/n': row({ 7: 'y' }) },
  exitCode: 1,
  stages: { b: '', 'd/n': '', 'e/n': '23' },
  config: [['merge.directoryRenames', mode]],
});

/** Both sides hold the same bytes at e/n, but the other side's only once its directory moves. */
const ALIKE_BY_MOVE: RenameCase = {
  title: 'a rename onto the same bytes moved there with their directory, the source edited apart',
  base: { ...MOVED, b: row() },
  renaming: { ...MOVED_TO, 'e/n': row({ 2: 'x' }) },
  other: { ...MOVED, b: row({ 7: 'y' }), 'd/n': row({ 2: 'x' }) },
  exitCode: 1,
  stages: { b: '', 'd/n': '', 'e/n': '23' },
  config: APPLIED,
};

const TAKEN_BY_MOVE: ReadonlyArray<RenameCase> = [
  ...['conflict', 'true'].flatMap((mode) => [splitTakenByMove(mode), renameTakenByMove(mode)]),
  ALIKE_BY_MOVE,
];

const through = (consumers: ReadonlyArray<Consumer>, cases: ReadonlyArray<RenameCase>) =>
  consumers.flatMap((consumer) =>
    titled(cases).map(
      ([title, who, given]) => [consumer.command, title, who, consumer, given] as const,
    ),
  );

const CHERRY_PICK = REPLAYS.filter(({ command }) => command === 'cherry-pick');

describe.skipIf(!GIT_AVAILABLE)(
  'merge of a rename onto a taken path interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (consumer: Consumer, given: RenameRow) => {
      const pair = await makePeerPair('rename-taken');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, given)) };
    };

    describe.each(titled(TAKEN_AGREED))('Given %s, where %s', (_title, _who, given) => {
      describe('When both tools merge the side', () => {
        it("Then the verdict, stages, files, message and AUTO_MERGE match git's", async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(MERGE, given);

          // Assert
          expect(result.exitCode).toBe(given.exitCode);
          expect(result.outcome).toBe('conflict');
          expect(stagesAt(result.peer, Object.keys(given.stages))).toEqual(given.stages);
          expect(stopState(result.ours)).toEqual(stopState(result.peer));
        });
      });
    });

    describe.each(
      titled([
        ...SPLIT_TAKEN,
        TWO_INTO_N,
        ...SETTLED_AT_TAKEN,
        ...BESIDE_DIRECTORY,
        ...ALIKE,
        ...HELD_ALIKE,
        ...TAKEN_BY_MOVE,
      ]),
    )('Given %s, where %s', (_title, _who, given) => {
      describe('When both tools merge the side', () => {
        it("Then the stages, files, message and state match git's", async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(MERGE, given);

          // Assert
          expect(result.exitCode).toBe(given.exitCode);
          expect(stagesAt(result.peer, Object.keys(given.stages))).toEqual(given.stages);
          expect(stopState(result.ours)).toEqual(stopState(result.peer));
        });
      });
    });

    describe.each(titled([...SPLIT_TAKEN, TWO_INTO_N, COLLISION_HELD_ALIKE, SPLIT_HELD_ALIKE]))(
      'Given a virtual base, with %s, where %s',
      (_title, _who, given) => {
        describe('When both tools merge the side', () => {
          it("Then the state and the written objects match git's", async () => {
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

    describe.each([
      ...through(REPLAYS, [TWO_INTO_N]),
      ...through(CHERRY_PICK, [
        CLEAN_AT_TAKEN,
        SPLIT_BESIDE_DIRECTORY,
        COLLISION_HELD_ALIKE,
        SPLIT_HELD_ALIKE,
        renameTakenByMove('conflict'),
      ]),
    ])('Given %s, with %s, where %s', (_command, _title, _who, consumer, given) => {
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
    });
  },
);
