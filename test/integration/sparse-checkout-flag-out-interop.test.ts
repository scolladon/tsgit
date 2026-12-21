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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import {
  COMMANDS,
  createSeedCache,
  flagOutState,
  gitReport,
  LEAVING,
  LEAVING_DEEP,
  onThisPlatform,
  rowsOn,
  rowsWith,
  type SeedCache,
  type StateName,
  sparseReport,
  type TwinRow,
} from './sparse-checkout-twin-fixtures.js';

const ENTERING_DISABLE_ROWS = rowsOn(
  [
    [COMMANDS.disable, 'deepNarrowAssumeUnchanged'],
    [COMMANDS.disable, 'deepNonConeNarrowAssumeUnchanged'],
  ],
  ['untrackedSameBytes', 'fresh', 'untrackedOtherBytes', 'blockedByFile'],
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
  ['untrackedSameBytes', 'fresh', 'untrackedOtherBytes', 'blockedByFile'],
  'settled',
).filter(onThisPlatform);

const LEAVING_OTHER_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['skipWorktreeAbsent'],
  ['fresh', 'untrackedOther'],
  ['fresh', 'ignoredFile'],
  ['fresh', 'ignoredDirectory'],
  ['fresh', 'emptySubdirectory'],
  ['fresh', 'nestedRepository'],
  ['fresh', 'ignoredNestedRepository'],
  ['deleted', 'ignoredFile'],
  ['skipWorktreeAbsent', 'ignoredFile'],
  ['skipWorktreeAbsent', 'ignoredDirectory'],
  ['skipWorktreeAbsent', 'untrackedOther'],
  ['skipWorktreeAbsent', 'emptySubdirectory'],
  ['skipWorktreeAbsent', 'nestedRepository'],
  ['skipWorktreeAbsent', 'ignoredNestedRepository'],
  ['rootEmpty'],
  ['skipWorktreeAbsent', 'ignoredFile', 'unmerged'],
];

const LEAVING_DEEP_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['deepSkipWorktreeAbsent'],
  ['fresh', 'deepIgnored'],
  ['deepSkipWorktreeAbsent', 'deepIgnored'],
];

const NARROW_VERBS = [
  COMMANDS.addCone,
  COMMANDS.setCone,
  COMMANDS.reapplyCone,
  COMMANDS.setWide,
].map((command) => [command, 'deepNarrow'] as const);

const DEEP_NARROW_STATES: ReadonlyArray<ReadonlyArray<StateName>> = [
  ['deepEmpty'],
  ['deepIgnored'],
  ['deepIgnoredDirectory'],
  ['deepIgnoredNested'],
  ['deepUntracked'],
];

const NON_CONE_VERBS = [
  [COMMANDS.setNonCone, 'full'],
  [COMMANDS.reapplyNonCone, 'nonConeWide'],
] as const;

const CLEANUP_ROWS = [
  ...rowsWith(LEAVING, LEAVING_OTHER_STATES, 'settled'),
  ...rowsWith(LEAVING_DEEP, LEAVING_DEEP_STATES, 'settled'),
  ...rowsWith(NARROW_VERBS, DEEP_NARROW_STATES, 'settled'),
  ...rowsWith(NON_CONE_VERBS, [['trackedIgnore']], 'settled'),
  ...rowsWith(LEAVING, [['fresh', 'untrackedLink']], 'settled', true),
].filter(onThisPlatform);

// git also removes the directory a linked top-level candidate points at where the system's rmdir
// follows a trailing slash through a link (macOS), so the rows that pin it run on Linux only.
const LINKED_TOP_ROWS =
  process.platform === 'linux' ? rowsWith(LEAVING, [['linkedOther']], 'settled', true) : [];

const LINKED_ROWS = [
  ...LINKED_TOP_ROWS,
  ...rowsWith([[COMMANDS.setUnderLink, 'deepFull']], [['linkedParent']], 'settled', true),
  ...rowsWith([[COMMANDS.setCone, 'full']], [['linkedDangling']], 'settled', true),
  ...rowsWith([[COMMANDS.setCone, 'full']], [['linkedFile']], 'settled', true),
].filter(onThisPlatform);

const EXPECTED_LEAVING_STATES: ReadonlyArray<StateName> = [
  'expectClean',
  'expectDrifted',
  'expectModified',
  'expectUntracked',
];

const EXPECTED_FLAGGED_ROWS = [
  ...rowsOn(LEAVING, EXPECTED_LEAVING_STATES, 'settled'),
  ...rowsOn(
    [
      [COMMANDS.addCone, 'narrow'],
      [COMMANDS.disable, 'narrow'],
      [COMMANDS.setWide, 'narrow'],
      [COMMANDS.reapplyCone, 'narrow'],
      [COMMANDS.addNonCone, 'nonConeNarrow'],
      [COMMANDS.disable, 'nonConeNarrow'],
      [COMMANDS.setWideNonCone, 'nonConeNarrow'],
      [COMMANDS.reapplyNonCone, 'nonConeNarrow'],
    ],
    ['expectNarrowedClean', 'expectNarrowedModified'],
    'settled',
  ),
].filter(onThisPlatform);

const LOST_BYTES_ROWS = [
  ...rowsOn([[COMMANDS.setCone, 'full']], ['expectModified'], 'settled'),
  ...rowsOn([[COMMANDS.reapplyCone, 'wide']], ['expectModified'], 'settled'),
  ...rowsOn([[COMMANDS.reapplyCone, 'narrow']], ['expectNarrowedModified'], 'settled'),
].filter(onThisPlatform);

const KEPT_DIRECTORY_ROWS = rowsOn(
  [
    [COMMANDS.setCone, 'full'],
    [COMMANDS.reapplyCone, 'wide'],
  ],
  ['expectUntracked'],
  'settled',
).filter(onThisPlatform);

const MODIFIED_BYTES = 'mod\n';

const holdsObject = (repo: string, id: string): boolean =>
  tryRunGitWithExit(['-C', repo, 'cat-file', '-e', id]).exitCode === 0;

const idOfBytes = (repo: string): string =>
  tryRunGitWithExit(['-C', repo, 'hash-object', '--stdin'], {
    input: MODIFIED_BYTES,
  }).stdout.trim();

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
    ...CLEANUP_ROWS,
    ...LINKED_ROWS,
    ...EXPECTED_FLAGGED_ROWS,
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

  describe.each(LOST_BYTES_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both remove the directory and no object holds the modified bytes', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(result.git.exitCode).toBe(0);
        expect(result.tsgit.kind).toBe('resolved');
        expect(existsSync(join(result.gitRepo, 'other'))).toBe(false);
        expect(existsSync(join(result.tsgitRepo, 'other'))).toBe(false);
        const id = idOfBytes(result.gitRepo);
        expect(holdsObject(result.gitRepo, id)).toBe(false);
        expect(holdsObject(result.tsgitRepo, id)).toBe(false);
      });
    });
  });

  describe.each(KEPT_DIRECTORY_ROWS)('Given $label', (row) => {
    describe('When both tools run it', () => {
      it('Then both keep the directory and report it', async () => {
        // Arrange
        const sut = cache;

        // Act
        const result = await sut.run(row);

        // Assert
        expect(existsSync(join(result.gitRepo, 'other', 'u'))).toBe(true);
        expect(existsSync(join(result.tsgitRepo, 'other', 'u'))).toBe(true);
        expect(sparseReport(result.tsgit).untrackedDirectories).toEqual(['other']);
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
