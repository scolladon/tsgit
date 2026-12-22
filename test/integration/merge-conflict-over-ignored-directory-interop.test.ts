/**
 * Cross-tool interop — a conflict stop that writes a file where a directory holds only
 * ignored files, for merge, a merge over a virtual base and pull. git removes the ignored
 * files and stops on the conflict; an untracked file still refuses before any write.
 *
 * @proves
 *   surface:        merge, pull
 *   bucket:         cross-tool-interop
 *   unique:         a merge or pull conflict stop clears an ignored-only directory at a path it writes, as git does
 *   interopSurface: merge
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Cell,
  cellsFor,
  ignoredKept,
  titleOf,
  verdictOf,
} from './ignored-directory-fixtures.js';
import { GIT_AVAILABLE, makePeerPair, type PeerPair } from './interop-helpers.js';
import { runBoth, stateFor } from './rename-twin-fixtures.js';

const CELLS = cellsFor(['merge', 'merge, over a virtual base', 'pull']);

describe.skipIf(!GIT_AVAILABLE)(
  'merge conflict over an ignored directory interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async ({ consumer, row, occupant }: Cell) => {
      const pair = await makePeerPair('ignored-directory');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, row, occupant.change)) };
    };

    describe.each(CELLS.map((cell) => [...titleOf(cell), cell] as const))(
      'Given %s, with %s, where %s',
      (_command, _shape, _occupant, _who, cell) => {
        describe('When both tools run the command', () => {
          it("Then the verdict, the ignored file and the state match git's", async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(cell);

            // Assert
            expect([result.exitCode, result.outcome]).toMatchObject(verdictOf(cell));
            if (cell.occupant.ignored !== undefined) {
              expect(existsSync(path.join(result.peer, cell.occupant.ignored))).toBe(
                ignoredKept(cell),
              );
            }
            const state = stateFor(cell.consumer);
            expect(state(result.ours)).toEqual(state(result.peer));
          });
        });
      },
    );
  },
);
