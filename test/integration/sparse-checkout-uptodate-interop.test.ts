/**
 * Cross-tool interop — what a sparse-checkout verb does with a tracked file leaving the patterns.
 * git judges it by its cached stat data and reads the content only for a racy entry: a file whose
 * stat data drifted is left in place and warned, one whose stat data still match is removed.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a sparse-checkout verb removes a file leaving the patterns only when git's up-to-date check passes on its stat data
 *   interopSurface: sparseCheckout
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE } from './interop-helpers.js';
import {
  COMMANDS,
  createSeedCache,
  ENTERING,
  gitReport,
  LEAVING,
  onThisPlatform,
  rowsOn,
  type SeedCache,
  sparseReport,
  sparseState,
  type TwinRow,
} from './sparse-checkout-twin-fixtures.js';

const MATCHING_STATES = [
  'fresh',
  'racy',
  'modified',
  'staged',
  'assumeUnchangedModified',
  'touchedThenStatus',
] as const;
const ENTERING_STATES = [
  'fresh',
  'untrackedOtherBytes',
  'untrackedSameBytes',
  'untrackedSameBytesTouched',
] as const;

const MATCHING_LEAVING_ROWS = rowsOn(LEAVING, MATCHING_STATES, 'settled').filter(onThisPlatform);

const SKIP_WORKTREE_NON_CONE_ROWS = rowsOn(
  [
    [COMMANDS.setNonCone, 'full'],
    [COMMANDS.reapplyNonCone, 'nonConeWide'],
  ],
  ['skipWorktreeAbsent'],
  'settled',
).filter(onThisPlatform);

const ENTERING_ROWS = rowsOn(
  ENTERING.map((command) => [command, 'narrow'] as const),
  ENTERING_STATES,
  'settled',
).filter(onThisPlatform);

const GUARD_ROWS = rowsOn(
  [
    COMMANDS.checkoutBranch,
    COMMANDS.mergeBranch,
    COMMANDS.resetHard,
    COMMANDS.cherryPickBranch,
  ].map((command) => [command, 'wideBranch'] as const),
  ['fresh', 'touched'],
  'settled',
).filter(onThisPlatform);

const SPARSE_ROWS: ReadonlyArray<TwinRow> = [
  ...MATCHING_LEAVING_ROWS,
  ...SKIP_WORKTREE_NON_CONE_ROWS,
  ...ENTERING_ROWS,
];

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout up-to-date interop', { timeout: 60_000 }, () => {
  let cache: SeedCache;

  beforeAll(async () => {
    cache = await createSeedCache('tsgit-sparse-uptodate-');
  });

  afterAll(async () => {
    await cache.dispose();
  });

  describe.each(SPARSE_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the work tree, the index, the refs, the state files, the sparse files and the report match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(sparseReport(result.tsgit)).toEqual(gitReport(result.git.stderr));
        expect(await sparseState(result.tsgitRepo)).toEqual(await sparseState(result.gitRepo));
      });
    });
  });

  describe.each(GUARD_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the work tree, the index, the refs, the state files and the sparse files match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(await sparseState(result.tsgitRepo)).toEqual(await sparseState(result.gitRepo));
      });
    });
  });
});
