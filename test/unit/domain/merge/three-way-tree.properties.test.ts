import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FlatTree } from '../../../../src/domain/diff/flat-tree.js';
import type { MergeOutcome } from '../../../../src/domain/merge/merge-types.js';
import {
  type ContentMerger,
  mergeTrees,
  uniquePath,
} from '../../../../src/domain/merge/three-way-tree.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { arbMergeSides, arbUniquePathInput, type MergeSides } from './arbitraries.js';

const PATH = 'p' as FilePath;

const throwingMerger: ContentMerger = () => {
  throw new Error('a path the blob ids settle must not reach the content merger');
};

const treeOf = (entry: MergeSides['ours'] | undefined): FlatTree | undefined =>
  entry === undefined ? undefined : { entries: new Map([[PATH, entry]]) };

const mergeSides = ({ base, ours, theirs }: MergeSides) =>
  mergeTrees(treeOf(base), treeOf(ours), treeOf(theirs), throwingMerger);

const settledIdOf = (outcome: MergeOutcome | undefined): ObjectId | undefined => {
  if (outcome === undefined) return undefined;
  if (outcome.status === 'conflict') return outcome.conflict.mergedId;
  return 'id' in outcome ? outcome.id : undefined;
};

// Of three ids of which two agree, the settled one is the odd one out, else the shared one.
const expectedId = ({ base, ours, theirs }: MergeSides): ObjectId => {
  if (base === undefined || ours.id === theirs.id) return ours.id;
  return ours.id === base.id ? theirs.id : ours.id;
};

describe('Given an arbitrary base, label, and reserved set', () => {
  describe('When uniquePath is called', () => {
    it('Then the result is not in the pre-call reserved set and is added to it', () => {
      fc.assert(
        fc.property(arbUniquePathInput(), ({ base, label, reserved }) => {
          // Arrange
          const typedReserved = reserved as Set<FilePath>;
          const preSizeBefore = typedReserved.size;
          const snapshot = new Set(typedReserved);

          // Act
          const result = uniquePath(typedReserved, base as FilePath, label);

          // Assert — result was not in the pre-call set
          expect(snapshot.has(result)).toBe(false);
          // Reserved grows by exactly one entry (the result)
          expect(typedReserved.size).toBe(preSizeBefore + 1);
          expect(typedReserved.has(result)).toBe(true);
        }),
        { numRuns: 100 },
      );
    });

    it('Then the result is the stem when free, else stem_k for the minimal free k', () => {
      fc.assert(
        fc.property(arbUniquePathInput(), ({ base, label, stem, reserved }) => {
          // Arrange
          const typedReserved = reserved as Set<FilePath>;
          const snapshot = new Set(typedReserved);

          // Act
          const result = uniquePath(typedReserved, base as FilePath, label);

          // Assert — oracle: the stem when free, else the smallest k ≥ 0 such
          // that `${stem}_${k}` is not in the pre-call set.
          let expected: FilePath;
          if (!snapshot.has(stem as FilePath)) {
            expected = stem as FilePath;
          } else {
            let k = 0;
            while (snapshot.has(`${stem}_${k}` as FilePath)) {
              k += 1;
            }
            expected = `${stem}_${k}` as FilePath;
          }
          expect(result).toBe(expected);
        }),
        { numRuns: 100 },
      );
    });
  });
});

describe('Given sides of one kind of which two blob ids agree', () => {
  describe('When mergeTrees is called with a merger that throws', () => {
    it('Then it resolves, whichever side holds which mode', async () => {
      await fc.assert(
        fc.asyncProperty(arbMergeSides(), async (sides) => {
          // Arrange
          const sut = mergeSides;

          // Act
          const result = await sut(sides);

          // Assert
          expect(result.outcomes).toHaveLength(1);
        }),
        { numRuns: 100 },
      );
    });

    it('Then the settled blob is the id that differs from the base, if any does', async () => {
      await fc.assert(
        fc.asyncProperty(arbMergeSides(), async (sides) => {
          // Arrange
          const sut = mergeSides;

          // Act
          const result = await sut(sides);

          // Assert
          expect(settledIdOf(result.outcomes[0])).toBe(expectedId(sides));
        }),
        { numRuns: 100 },
      );
    });

    it('Then swapping the sides leaves the outcome clean or conflicted alike', async () => {
      await fc.assert(
        fc.asyncProperty(arbMergeSides(), async (sides) => {
          // Arrange
          const sut = mergeSides;

          // Act
          const result = await sut(sides);
          const swapped = await sut({ ...sides, ours: sides.theirs, theirs: sides.ours });

          // Assert
          expect(swapped.cleanMerge).toBe(result.cleanMerge);
          expect(settledIdOf(swapped.outcomes[0])).toBe(settledIdOf(result.outcomes[0]));
        }),
        { numRuns: 100 },
      );
    });
  });
});
