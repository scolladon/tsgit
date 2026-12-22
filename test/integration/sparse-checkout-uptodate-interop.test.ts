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
  type MarkerState,
  onThisPlatform,
  rowsOn,
  rowsWith,
  type SeedCache,
  type StateName,
  sparseReport,
  sparseState,
  type TwinCommand,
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

const CASE_TWIN_ROWS = rowsWith(
  LEAVING,
  (['caseFolded', 'caseExact'] as const).flatMap((twin) =>
    [...MATCHING_STATES, 'directoryAtOther' as const].map((state) => [twin, state]),
  ),
  'settled',
).filter(onThisPlatform);

const HELD_ASSUME_UNCHANGED_ROWS = rowsOn(LEAVING, ['assumeUnchangedFresh'], 'settled').filter(
  onThisPlatform,
);

const ABSENT_LEAVING_ROWS = rowsOn(LEAVING, ['deleted'], 'settled').filter(onThisPlatform);

const SKIP_WORKTREE_NON_CONE_ROWS = rowsOn(
  [
    [COMMANDS.setNonCone, 'full'],
    [COMMANDS.reapplyNonCone, 'nonConeWide'],
  ],
  ['skipWorktreeAbsent'],
  'settled',
).filter(onThisPlatform);

const SKIP_WORKTREE_CONE_ROWS = rowsOn(
  [
    [COMMANDS.setCone, 'full'],
    [COMMANDS.reapplyCone, 'wide'],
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

const posixOnlyOn = (rows: ReadonlyArray<TwinRow>, state: StateName): ReadonlyArray<TwinRow> =>
  rows.map((row) => ({ ...row, posixOnly: row.posixOnly || row.states.includes(state) }));

const DRIFTED_LEAVING_ROWS = posixOnlyOn(
  rowsOn(
    LEAVING,
    ['touched', 'rewritten', 'madeExecutable', 'stagedTouched', 'assumeUnchangedTouched'],
    'settled',
  ),
  'madeExecutable',
).filter(onThisPlatform);

const FORGED_ROWS = posixOnlyOn(
  rowsOn(LEAVING, ['forgedDefault', 'forgedMinimal'], 'settled'),
  'forgedDefault',
).filter(onThisPlatform);

const MARKER_STATES: ReadonlyArray<MarkerState> = [
  'none',
  'stashApplied',
  'cherryPicked',
  'reverted',
  'merged',
  'rebased',
  'sequence',
  'applyRebased',
  'mailbox',
  'autostashMerged',
  'mergedResolved',
  'cherryPickedResolved',
];

const heldRow = (marker: MarkerState, chosen: TwinCommand): TwinRow => ({
  label: `marker ${marker}, drifted, ${chosen.label}`,
  seed: `marker:${marker}`,
  baseline: 'drifted',
  states: [],
  command: chosen,
  posixOnly: false,
});

const HELD_ROWS: ReadonlyArray<TwinRow> = [
  ...MARKER_STATES.map((marker) => heldRow(marker, COMMANDS.setCone)),
  heldRow('narrowedStashApplied', COMMANDS.setOther),
];

const SPARSE_ROWS: ReadonlyArray<TwinRow> = [
  ...MATCHING_LEAVING_ROWS,
  ...CASE_TWIN_ROWS,
  ...DRIFTED_LEAVING_ROWS,
  ...FORGED_ROWS,
  ...HELD_ROWS,
  ...SKIP_WORKTREE_NON_CONE_ROWS,
  ...SKIP_WORKTREE_CONE_ROWS,
  ...ENTERING_ROWS,
  ...HELD_ASSUME_UNCHANGED_ROWS,
  ...ABSENT_LEAVING_ROWS,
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
