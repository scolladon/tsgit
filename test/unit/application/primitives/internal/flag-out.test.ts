import { describe, expect, it } from 'vitest';
import { flagOutAgainst } from '../../../../../src/application/primitives/internal/flag-out.js';
import type { GitIndex, IndexEntry } from '../../../../../src/domain/git-index/index-entry.js';
import {
  STAGE0_FLAGS,
  skipWorktreeEntry,
} from '../../../../../src/domain/git-index/index-entry.js';
import type { ObjectId } from '../../../../../src/domain/objects/index.js';
import { FILE_MODE, FilePath } from '../../../../../src/domain/objects/index.js';

const ID = 'a'.repeat(40) as ObjectId;

const heldAt = (name: string, stage: 0 | 2, assumeValid: boolean): IndexEntry => ({
  ctimeSeconds: 11,
  ctimeNanoseconds: 12,
  mtimeSeconds: 13,
  mtimeNanoseconds: 14,
  dev: 15,
  ino: 16,
  mode: FILE_MODE.REGULAR,
  uid: 17,
  gid: 18,
  fileSize: 3,
  id: ID,
  flags: { ...STAGE0_FLAGS, assumeValid, stage },
  path: FilePath.from(name),
});

const targetAt = (name: string) => ({ path: FilePath.from(name), id: ID, mode: FILE_MODE.REGULAR });

describe('flagOutAgainst', () => {
  describe('Given an index with a stage-0 entry at a and a stage-2 entry at b', () => {
    describe('When the targets a and b are flagged out', () => {
      it('Then a keeps its stat data and bits and b is the zeroed entry', () => {
        // Arrange
        const entries = [heldAt('a', 0, true), heldAt('b', 2, false)];
        const index: GitIndex = {
          version: 2,
          entries,
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        const sut = flagOutAgainst;

        // Act
        const flagOut = sut(index);
        const result = [flagOut(targetAt('a')), flagOut(targetAt('b'))];

        // Assert
        expect(result).toEqual([
          { ...entries[0], flags: { ...STAGE0_FLAGS, assumeValid: true, skipWorktree: true } },
          skipWorktreeEntry(targetAt('b')),
        ]);
      });
    });
  });
});
