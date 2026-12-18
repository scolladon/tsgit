/**
 * Properties of moving renamed paths before the three-way merge: the move is
 * symmetric in its two sides, a vacated source leaves every tree, and the base
 * only relocates the versions it held.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FlatTree, FlatTreeEntry } from '../../../../src/domain/diff/flat-tree.js';
import {
  applyMergeRenames,
  type MergeRename,
  type MergeRenames,
  type RenamedMergeInput,
  type SplitRename,
} from '../../../../src/domain/merge/merge-renames.js';
import type { MergeConflict } from '../../../../src/domain/merge/merge-types.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';

const SOURCES = ['f', 'g', 'h'] as const;
const DESTINATIONS = ['r', 's', 't'] as const;

const entry = fc
  .record({
    id: fc.constantFrom('a', 'b', 'c').map((id) => id.padEnd(40, '0') as ObjectId),
    mode: fc.constantFrom('100644', '100755', '120000').map((mode) => mode as FileMode),
  })
  .map((generated): FlatTreeEntry => ({ ...generated }));

const flatTree = (paths: ReadonlyArray<string>) =>
  fc.dictionary(fc.constantFrom(...paths), entry, { maxKeys: paths.length }).map(
    (entries): FlatTree => ({
      entries: new Map(Object.entries(entries) as Array<[FilePath, FlatTreeEntry]>),
    }),
  );

const sideRenames = fc
  .tuple(fc.shuffledSubarray([...SOURCES]), fc.shuffledSubarray([...DESTINATIONS]))
  .map(
    ([olds, news]): ReadonlyArray<MergeRename> =>
      olds.slice(0, news.length).map((old, index) => ({
        oldPath: old as FilePath,
        newPath: news[index] as FilePath,
      })),
  );

/** A renaming side deleted each rename's source and added its destination, as a diff from the base pairs them. */
const renamedSide = (side: FlatTree, renames: ReadonlyArray<MergeRename>, added: FlatTreeEntry) => {
  const entries = new Map(side.entries);
  for (const { oldPath, newPath } of renames) {
    entries.delete(oldPath);
    entries.set(newPath, added);
  }
  return { entries };
};

/** The caller hands a split's one merged source back on both of its renames. */
const withMergedSource = (
  mine: ReadonlyArray<MergeRename>,
  other: ReadonlyArray<MergeRename>,
  mergedSource: FlatTreeEntry | undefined,
): ReadonlyArray<MergeRename> => {
  if (mergedSource === undefined) return mine;
  const splits = ({ oldPath, newPath }: MergeRename): boolean =>
    other.some((one) => one.oldPath === oldPath && one.newPath !== newPath);
  return mine.map((rename) => (splits(rename) ? { ...rename, mergedSource } : rename));
};

const scenario = fc
  .record({
    base: flatTree(SOURCES),
    ours: flatTree([...SOURCES, ...DESTINATIONS]),
    theirs: flatTree([...SOURCES, ...DESTINATIONS]),
    renames: fc.record({ ours: sideRenames, theirs: sideRenames }),
    added: entry,
    mergedSource: fc.option(entry, { nil: undefined }),
  })
  .map(({ base, ours, theirs, renames, added, mergedSource }) => ({
    base,
    ours: renamedSide(ours, renames.ours, added),
    theirs: renamedSide(theirs, renames.theirs, added),
    renames: {
      ours: withMergedSource(renames.ours, renames.theirs, mergedSource),
      theirs: withMergedSource(renames.theirs, renames.ours, mergedSource),
    },
  }));

const versions = (tree: FlatTree | undefined): ReadonlyArray<string> =>
  [...(tree?.entries.values() ?? [])].map((e) => `${e.mode}:${e.id}`).sort();

const swapped = (renames: MergeRenames): MergeRenames => ({
  ours: renames.theirs,
  theirs: renames.ours,
});

const mirroredConflict = (conflict: MergeConflict): MergeConflict => {
  const { ourId, ourMode, theirId, theirMode, ...rest } = conflict;
  return {
    ...rest,
    ...(theirId === undefined ? {} : { ourId: theirId, ourMode: theirMode }),
    ...(ourId === undefined ? {} : { theirId: ourId, theirMode: ourMode }),
  };
};

const mirroredSplit = (split: SplitRename): SplitRename => ({
  base: split.base,
  paths: { base: split.paths.base, ours: split.paths.theirs, theirs: split.paths.ours },
  ours: split.theirs,
  theirs: split.ours,
});

// Each side's pass meets the splits in its own rename order; the set is what mirrors.
const bySource = (splits: ReadonlyArray<SplitRename>): ReadonlyArray<SplitRename> =>
  [...splits].sort((a, b) => a.paths.base.localeCompare(b.paths.base));

const mirrored = (input: RenamedMergeInput) => ({
  splitRenames: bySource(input.splitRenames.map(mirroredSplit)),
  forced: new Map([...input.forced].map(([path, conflict]) => [path, mirroredConflict(conflict)])),
  base: input.base,
  ours: input.theirs,
  theirs: input.ours,
  vacated: input.vacated,
  pathConflicts: input.pathConflicts,
  sidePaths: new Map(
    [...input.sidePaths].map(([path, sides]) => [
      path,
      { base: sides.base, ours: sides.theirs, theirs: sides.ours },
    ]),
  ),
});

describe('applyMergeRenames properties', () => {
  describe('Given any base, two sides and their renames', () => {
    describe('When the sides and their renames are swapped', () => {
      it('Then the moved trees swap too', () => {
        // Arrange
        const sut = applyMergeRenames;

        // Act + Assert
        fc.assert(
          fc.property(scenario, ({ base, ours, theirs, renames }) => {
            const result = sut(base, ours, theirs, renames);
            const swappedResult = sut(base, theirs, ours, swapped(renames));
            expect({
              ...swappedResult,
              splitRenames: bySource(swappedResult.splitRenames),
            }).toEqual(mirrored(result));
          }),
        );
      });
    });

    describe('When the renames are applied', () => {
      it('Then every vacated source is gone and the base only relocates its versions', () => {
        // Arrange
        const sut = applyMergeRenames;

        // Act + Assert
        fc.assert(
          fc.property(scenario, ({ base, ours, theirs, renames }) => {
            const result = sut(base, ours, theirs, renames);
            for (const path of result.vacated) {
              expect(result.base?.entries.has(path)).toBe(false);
              expect(result.ours?.entries.has(path)).toBe(false);
              expect(result.theirs?.entries.has(path)).toBe(false);
            }
            const remaining = [...versions(base)];
            for (const version of versions(result.base)) {
              expect(remaining).toContain(version);
              remaining.splice(remaining.indexOf(version), 1);
            }
          }),
        );
      });
    });
  });
});
