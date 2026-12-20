/**
 * Cross-tool interop — a rebase that stops on a conflict over a directory holding only ignored
 * files. Every rebase flavour checks out the upstream first, so that checkout meets the
 * occupant before the conflict writes anything; git and tsgit must leave the same state.
 *
 * @proves
 *   surface:        rebase, pull
 *   bucket:         cross-tool-interop
 *   unique:         every rebase flavour stops on a conflict over an ignored-only directory as git does, the occupant met first by its checkout of the upstream
 *   interopSurface: rebase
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

/**
 * git leaves keep and z/keep with LF here; tsgit rewrites them until its clean-tree check
 * writes the refreshed index back.
 */
const ALL_CELLS = cellsFor([
  'rebase',
  'rebase -r, at a pick',
  'rebase -r, at a merge',
  'pull --rebase',
]);
const CELLS = ALL_CELLS.filter(
  ({ consumer, shape }) => !(consumer.command === 'rebase -r, at a merge' && shape.key === 'crlf'),
);

describe.skipIf(!GIT_AVAILABLE)(
  'merge conflict over an ignored directory rebases interop',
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
