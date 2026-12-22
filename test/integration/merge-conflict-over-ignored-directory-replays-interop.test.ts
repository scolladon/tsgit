/**
 * Cross-tool interop — a conflict stop that writes a file where a directory holds only
 * ignored files, for cherry-pick, revert, stash apply and stash pop. git removes the ignored
 * files and stops on the conflict; an untracked file still refuses before any write. A
 * skip-worktree path under a directory refuses too.
 *
 * @proves
 *   surface:        cherryPick, revert, stash
 *   bucket:         cross-tool-interop
 *   unique:         a cherry-pick, revert or stash conflict stop clears an ignored-only directory at a path it writes, and a skip-worktree path under a directory refuses, as git does
 *   interopSurface: merge
 */
import { existsSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Cell,
  cellsFor,
  ignoredKept,
  titleOf,
  verdictOf,
} from './ignored-directory-fixtures.js';
import { GIT_AVAILABLE, git, makePeerPair, type PeerPair } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import {
  type Consumer,
  link,
  type Occupant,
  occupantsAt,
  REPLAYS,
  type RenameRow,
  runBoth,
  stateFor,
  stopState,
} from './rename-twin-fixtures.js';

const CELLS = cellsFor(['cherry-pick', 'revert', 'stash apply', 'stash pop']);

const STASHES = REPLAYS.filter(({ command }) => command.startsWith('stash'));
const ON_P = occupantsAt('p').filter(({ label }) =>
  [
    'an ignored file',
    'an untracked file',
    'an untracked and an ignored file',
    'an empty directory',
  ].includes(label),
);

interface SkippedArm {
  readonly label: string;
  readonly before: RenameRow['base'][string];
  readonly after: RenameRow['base'][string];
  readonly config?: RenameRow['config'];
  readonly attributes?: string;
  readonly posixOnly: boolean;
}

const ARMS: ReadonlyArray<SkippedArm> = [
  { label: 'a symlink', before: link('a'), after: link('b'), posixOnly: true },
  {
    label: 'core.autocrlf',
    before: 'p\n',
    after: 'p changed\n',
    config: [['core.autocrlf', 'true']],
    posixOnly: false,
  },
  {
    label: 'a smudge filter',
    before: 'p\n',
    after: 'p changed\n',
    config: [
      ['filter.x.smudge', 'cat'],
      ['filter.x.clean', 'cat'],
    ],
    attributes: 'p filter=x\n',
    posixOnly: true,
  },
  { label: 'no conversion', before: 'p\n', after: 'p changed\n', posixOnly: false },
];

const seedOf = ({ label, before, after, config, attributes }: SkippedArm): RenameRow => {
  const rules = attributes === undefined ? {} : { '.gitattributes': attributes };
  return {
    title: `a skip-worktree path under ${label}`,
    base: { p: before, ...rules },
    ours: { p: before, ...rules },
    theirs: { p: after, ...rules },
    who: 'we rename',
    exitCode: 1,
    stages: {},
    ...(config === undefined ? {} : { config }),
  };
};

const skipped = (occupant: Occupant) => (dir: string) => {
  git(dir, 'update-index', '--skip-worktree', 'p');
  rmSync(path.join(dir, 'p'), { force: true });
  occupant.change(dir);
};

interface SkippedCell {
  readonly consumer: Consumer;
  readonly arm: SkippedArm;
  readonly occupant: Occupant;
}

const SKIPPED: ReadonlyArray<SkippedCell> = STASHES.flatMap((consumer) =>
  ARMS.filter(({ posixOnly }) => POSIX || !posixOnly).flatMap((arm) =>
    ON_P.map((occupant) => ({ consumer, arm, occupant })),
  ),
);

describe.skipIf(!GIT_AVAILABLE)(
  'merge conflict over an ignored directory replays interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (consumer: Consumer, row: RenameRow, prepare: (dir: string) => void) => {
      const pair = await makePeerPair('ignored-directory');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, row, prepare)) };
    };

    describe.each(CELLS.map((cell) => [...titleOf(cell), cell] as const))(
      'Given %s, with %s, where %s',
      (_command, _shape, _occupant, _who, cell: Cell) => {
        describe('When both tools run the command', () => {
          it("Then the verdict, the ignored file and the state match git's", async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(cell.consumer, cell.row, cell.occupant.change);

            // Assert
            expect([result.exitCode, result.outcome]).toMatchObject(verdictOf(cell));
            if (cell.occupant.ignored !== undefined) {
              expect(existsSync(path.join(result.peer, cell.occupant.ignored))).toBe(
                ignoredKept(cell),
              );
            }
            expect(stopState(result.ours)).toEqual(stopState(result.peer));
          });
        });
      },
    );

    describe.each(
      SKIPPED.map(
        ({ consumer, arm, occupant }) =>
          [
            consumer.command,
            `a skip-worktree path under ${arm.label}`,
            occupant.label,
            { consumer, arm, occupant },
          ] as const,
      ),
    )('Given %s, with %s, where %s', (_command, _arm, _occupant, { consumer, arm, occupant }) => {
      describe('When both tools run the command', () => {
        it("Then both refuse over the path and leave git's state", async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(consumer, seedOf(arm), skipped(occupant));

          // Assert
          expect([result.exitCode, result.outcome]).toMatchObject([
            128,
            {
              code: 'STASH_APPLY_WOULD_OVERWRITE',
              paths: ['p'],
              localChanges: ['p'],
              untracked: [],
            },
          ]);
          expect(stateFor(consumer)(result.ours)).toEqual(stateFor(consumer)(result.peer));
        });
      });
    });
  },
);
