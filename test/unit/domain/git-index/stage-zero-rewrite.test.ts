import { describe, expect, it } from 'vitest';
import type { IndexEntry } from '../../../../src/domain/git-index/index-entry.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../../../src/domain/git-index/stage-zero-rewrite.js';
import { FILE_MODE, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';

const ID = ObjectId.from('a'.repeat(40));

const entryAt = (path: string, stage: 0 | 1 | 2 | 3, pathBytes?: Uint8Array): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id: ID,
  flags: { assumeValid: false, stage, skipWorktree: false, intentToAdd: false },
  path: FilePath.from(path),
  ...(pathBytes === undefined ? {} : { pathBytes }),
});

const mergedOf = (path: string, pathBytes?: Uint8Array): StageZeroEntry => {
  const entry = entryAt(path, 0, pathBytes);
  if (!isStageZero(entry)) throw new Error('unreachable');
  return entry;
};

const unmergedC = [entryAt('c', 1), entryAt('c', 2), entryAt('c', 3)];

describe('rewriteStageZero', () => {
  describe('Given an index with c at stages 1, 2, 3 and keep at stage 0', () => {
    const read = [unmergedC[0], entryAt('keep', 0), unmergedC[1], unmergedC[2]] as IndexEntry[];

    describe('When the rewrite returns the merged entries unchanged', () => {
      it('Then keep is followed by the three stages of c as read', () => {
        // Arrange
        const sut = rewriteStageZero;

        // Act
        const result = sut(read, (merged) => merged);

        // Assert
        expect(result).toEqual([entryAt('keep', 0), ...unmergedC]);
      });
    });

    describe('When the rewrite returns a stage-0 c beside keep', () => {
      it('Then no stage of c remains', () => {
        // Arrange
        const sut = rewriteStageZero;

        // Act
        const result = sut(read, (merged) => [...merged, mergedOf('c')]);

        // Assert
        expect(result).toEqual([entryAt('keep', 0), entryAt('c', 0)]);
      });
    });
  });

  describe('Given a, b at stage 0 and c unmerged', () => {
    describe('When the rewrite drops a', () => {
      it('Then b and the three stages of c remain', () => {
        // Arrange
        const sut = rewriteStageZero;
        const read = [entryAt('a', 0), entryAt('b', 0), ...unmergedC];

        // Act
        const result = sut(read, (merged) => merged.filter((entry) => entry.path !== 'a'));

        // Assert
        expect(result).toEqual([entryAt('b', 0), ...unmergedC]);
      });
    });
  });

  describe('Given an index with no unmerged entry', () => {
    describe('When the rewrite returns its own output', () => {
      it('Then the result equals that output', () => {
        // Arrange
        const sut = rewriteStageZero;
        const output = [mergedOf('x'), mergedOf('y')];

        // Act
        const result = sut([entryAt('a', 0)], () => output);

        // Assert
        expect(result).toEqual(output);
      });
    });
  });

  describe('Given a lossy unmerged path and a stage-0 entry with the same view but other bytes', () => {
    describe('When the rewrite returns that stage-0 entry', () => {
      it('Then the unmerged stages stay, keyed by bytes', () => {
        // Arrange
        const sut = rewriteStageZero;
        const lossy = entryAt('a\ufffd', 1, new Uint8Array([0x61, 0xff]));

        // Act
        const result = sut([lossy], () => [mergedOf('a\ufffd', new Uint8Array([0x61, 0xfe]))]);

        // Assert
        expect(result).toEqual([mergedOf('a\ufffd', new Uint8Array([0x61, 0xfe])), lossy]);
      });
    });
  });
});

describe('isStageZero', () => {
  describe.each([
    [0, true],
    [1, false],
    [2, false],
    [3, false],
  ] as const)('Given an entry at stage %i', (stage, expected) => {
    describe('When asked', () => {
      it(`Then it is ${expected}`, () => {
        // Arrange
        const sut = isStageZero;

        // Act
        const result = sut(entryAt('p', stage));

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
