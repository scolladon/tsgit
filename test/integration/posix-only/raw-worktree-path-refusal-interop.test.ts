/**
 * Cross-tool interop — a linked worktree at a path the host cannot name.
 *
 * APFS refuses a name that is not UTF-8, so the rows run on macOS alone.
 *
 * @proves
 *   surface:        worktree
 *   bucket:         cross-tool-interop
 *   unique:         a host that cannot name a raw directory refuses the worktree and is left as git leaves it
 *   interopSurface: worktree
 */
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE } from '../interop-helpers.js';
import {
  ESCAPED,
  gitExitOf,
  RAW_WORD,
  type Refusal,
  refusalOf,
  root,
  seeded,
  stateOf,
} from '../raw-worktree-path-fixtures.js';
import { git } from '../rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

const REFUSALS: ReadonlyArray<Refusal> = [
  {
    label: 'worktree.add detached',
    seed: () => {},
    theirs: `git worktree add -q --detach ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED), detach: true }),
  },
  {
    label: 'worktree.add with a new branch',
    seed: () => {},
    theirs: `git worktree add -q -b nb ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED), branch: 'nb' }),
  },
  {
    label: 'worktree.add below the directory',
    seed: () => {},
    theirs: `git worktree add -q --detach ../${RAW_WORD}/x`,
    ours: (repo, site) => repo.worktree.add({ path: path.join(site, ESCAPED, 'x'), detach: true }),
  },
  {
    label: 'worktree.move',
    seed: (repo) => void git(repo, 'worktree', 'add', '-q', '--detach', '../linked'),
    theirs: `git worktree move ../linked ../${RAW_WORD}`,
    ours: (repo, site) => repo.worktree.move(path.join(site, 'linked'), path.join(site, ESCAPED)),
  },
];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'darwin')(
  'raw worktree path interop',
  () => {
    describe('Given a host that cannot name the directory', () => {
      describe('When a worktree goes to it', () => {
        it.each(REFUSALS)(
          'Then $label is refused, as git refuses it',
          async (row) => {
            // Arrange
            const theirs = seeded(row);
            const ours = seeded(row);

            // Act
            const result = await refusalOf(row, ours);

            // Assert
            expect(gitExitOf(theirs, row.theirs)).toBe(128);
            expect(result).toStrictEqual({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'filesystem',
              reason: 'the path holds a byte that is not UTF-8',
            });
          },
          ROW_TIMEOUT,
        );

        it.each(REFUSALS)(
          'Then $label leaves what git leaves',
          async (row) => {
            // Arrange
            const theirs = seeded(row);
            const ours = seeded(row);
            gitExitOf(theirs, row.theirs);

            // Act
            await refusalOf(row, ours);

            // Assert
            expect(stateOf(ours)).toStrictEqual(stateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
