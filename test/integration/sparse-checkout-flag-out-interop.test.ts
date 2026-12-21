/**
 * Cross-tool interop — the index entry a sparse-checkout verb flags out and the directories it
 * leaves. git sets the skip-worktree bit on the entry it holds, so every other bit and the stat
 * data stay; the rows read the raw flags and the stat columns through git on both results.
 *
 * @proves
 *   surface:        sparseCheckout
 *   bucket:         cross-tool-interop
 *   unique:         a sparse-checkout verb keeps the other bits and the stat data of an entry it flags out, as git does
 *   interopSurface: sparseCheckout
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE } from './interop-helpers.js';
import {
  COMMANDS,
  createSeedCache,
  flagOutState,
  gitReport,
  LEAVING,
  LEAVING_DEEP,
  onThisPlatform,
  rowsOn,
  type SeedCache,
  sparseReport,
  type TwinRow,
} from './sparse-checkout-twin-fixtures.js';

const ENTERING_DISABLE_ROWS = rowsOn(
  [
    [COMMANDS.disable, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.disable, 'deepNonConeNarrowAssumeUnchanged'],
  ],
  ['untrackedSameBytes'],
  'settled',
).filter(onThisPlatform);

const LEAVING_FLAG_ROWS = rowsOn(
  LEAVING_DEEP,
  [
    'assumeUnchangedFresh',
    'assumeUnchangedTouched',
    'assumeUnchangedModified',
    'assumeUnchangedForged',
    'intentToAdd',
    'intentToAddDeleted',
    'assumeUnchangedStaying',
    'assumeUnchangedStayingModified',
    'intentToAddStaying',
  ],
  'settled',
).filter(onThisPlatform);

const ABSENT_FLAG_ROWS = [
  ...rowsOn(LEAVING, ['deleted', 'assumeUnchangedDeleted'], 'settled'),
  ...rowsOn(LEAVING_DEEP, ['deepDeleted'], 'settled'),
].filter(onThisPlatform);

const ENTERING_FLAG_ROWS = rowsOn(
  [
    [COMMANDS.addCone, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.setWide, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.reapplyWide, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.addNonCone, 'deepNonConeNarrowAssumeUnchanged'],
    [COMMANDS.setWideNonCone, 'deepNonConeNarrowAssumeUnchanged'],
    [COMMANDS.reapplyWideNonCone, 'deepNonConeNarrowAssumeUnchanged'],
  ],
  ['untrackedSameBytes'],
  'settled',
).filter(onThisPlatform);

const WRITER_ROW: TwinRow = {
  label: 'writers, assume-unchanged and edited, reset --mixed',
  seed: 'writers',
  baseline: 'settled',
  states: ['assumeUnchangedFresh', 'keepEdited'],
  command: COMMANDS.resetMixed,
  posixOnly: false,
};

const WRITER_GUARD_ROWS: ReadonlyArray<TwinRow> = [WRITER_ROW].filter(onThisPlatform);

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout flag-out interop', { timeout: 60_000 }, () => {
  let cache: SeedCache;

  beforeAll(async () => {
    cache = await createSeedCache('tsgit-sparse-flag-out-');
  });

  afterAll(async () => {
    await cache.dispose();
  });

  describe.each([
    ...LEAVING_FLAG_ROWS,
    ...ABSENT_FLAG_ROWS,
    ...ENTERING_FLAG_ROWS,
    ...ENTERING_DISABLE_ROWS,
  ])('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the report, the raw flags and the stat columns match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(sparseReport(result.tsgit)).toEqual(gitReport(result.git.stderr));
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
      });
    });
  });

  describe.each(WRITER_GUARD_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then the raw flags and the stat columns match git', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(await flagOutState(result.tsgitRepo)).toEqual(await flagOutState(result.gitRepo));
      });
    });
  });
});
