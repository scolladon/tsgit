import { describe, expect, it } from 'vitest';
import type {
  ConflictType,
  MergeConflict,
  MergeOutcome,
  TreeMergeResult,
} from '../../../../src/domain/merge/merge-types.js';
import { settleVirtualAncestor } from '../../../../src/domain/merge/virtual-ancestor.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const ID_A = 'a'.repeat(40) as ObjectId;
const ID_B = 'b'.repeat(40) as ObjectId;
const ID_C = 'c'.repeat(40) as ObjectId;
const ID_D = 'd'.repeat(40) as ObjectId;
const P = 'p' as FilePath;
const OTHER = 'q' as FilePath;
const REG: FileMode = FILE_MODE.REGULAR;
const EXE: FileMode = FILE_MODE.EXECUTABLE;
const BYTES = new TextEncoder().encode('<<<<<<< marked');

const resultOf = (outcomes: ReadonlyArray<MergeOutcome>): TreeMergeResult => ({
  outcomes,
  conflicts: [],
  cleanMerge: false,
});

const conflictOf = (type: ConflictType, rest: Partial<MergeConflict>): TreeMergeResult =>
  resultOf([{ status: 'conflict', conflict: { type, path: P, ...rest } }]);

describe('settleVirtualAncestor', () => {
  describe('Given clean outcomes', () => {
    it.each<readonly [string, MergeOutcome, unknown]>([
      [
        'unchanged',
        { status: 'unchanged', path: P, id: ID_A, mode: REG },
        [{ path: P, mode: REG, id: ID_A }],
      ],
      [
        'resolved-known',
        { status: 'resolved-known', path: P, id: ID_B, mode: EXE },
        [{ path: P, mode: EXE, id: ID_B }],
      ],
      [
        'resolved-merged',
        { status: 'resolved-merged', path: P, bytes: BYTES, mode: REG },
        [{ path: P, mode: REG, bytes: BYTES }],
      ],
      ['resolved-deleted', { status: 'resolved-deleted', path: P }, []],
    ])('When %s Then the leaf list is exact', (_title, outcome, expected) => {
      // Arrange
      const sut = settleVirtualAncestor;

      // Act
      const result = sut(resultOf([outcome]));

      // Assert
      expect(result).toEqual(expected);
    });
  });

  describe.each([
    'content',
    'add-add',
    'file-location',
  ] as const satisfies ReadonlyArray<ConflictType>)('Given a %s conflict', (type) => {
    describe('When it has conflictContent', () => {
      it('Then the bytes leaf carries the merged mode', () => {
        // Arrange
        const conflict = { conflictContent: BYTES, mergedMode: EXE, ourMode: REG, ourId: ID_A };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, bytes: BYTES }]);
      });
    });

    describe('When it has a mergedId', () => {
      it('Then the id leaf is the merged blob', () => {
        // Arrange
        const conflict = { mergedId: ID_B, mergedMode: EXE, ourMode: REG, ourId: ID_A };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_B }]);
      });
    });

    describe('When it has no mergedMode', () => {
      it('Then the leaf takes our mode', () => {
        // Arrange
        const conflict = { mergedId: ID_B, ourMode: REG, theirMode: EXE };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_B }]);
      });
    });

    describe('When it has neither content nor mergedId', () => {
      it('Then the leaf is our blob', () => {
        // Arrange
        const conflict = { ourId: ID_A, ourMode: REG, theirId: ID_C, theirMode: EXE };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
      });
    });

    describe('When it has no blob at all', () => {
      it('Then there is no leaf', () => {
        // Arrange
        const conflict = { ourMode: REG };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When it has no mode at all', () => {
      it('Then there is no leaf', () => {
        // Arrange
        const conflict = { ourId: ID_A, conflictContent: BYTES };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe.each([
    ['content', 'symlinks', FILE_MODE.SYMLINK],
    ['add-add', 'symlinks', FILE_MODE.SYMLINK],
    ['add-add', 'gitlinks', FILE_MODE.GITLINK],
  ] as const)('Given a %s conflict of two %s', (type, _what, mode) => {
    const sides = { ourId: ID_A, ourMode: mode, theirId: ID_B, theirMode: mode };

    describe('When the base has the path', () => {
      it('Then the leaf is the base entry', () => {
        // Arrange
        const conflict = { ...sides, baseId: ID_C, baseMode: EXE };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_C }]);
      });
    });

    describe('When there is no base', () => {
      it('Then there is no leaf', () => {
        // Arrange
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, sides));

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe.each([
    'modify-delete',
    'gitlink',
    'type-change',
    'distinct-types',
    'binary',
  ] as const satisfies ReadonlyArray<ConflictType>)('Given a %s conflict', (type) => {
    describe('When the base has the path', () => {
      it('Then the leaf is the base entry', () => {
        // Arrange
        const conflict = { baseId: ID_D, baseMode: EXE, ourId: ID_A, ourMode: REG };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_D }]);
      });
    });

    describe('When there is no base', () => {
      it('Then there is no leaf', () => {
        // Arrange
        const conflict = { ourId: ID_A, ourMode: REG, theirId: ID_B, theirMode: EXE };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf(type, conflict));

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a file-directory conflict', () => {
    describe('When their side is the file', () => {
      it('Then the leaf sits at their recorded path', () => {
        // Arrange
        const conflict = { theirPath: OTHER, theirId: ID_B, theirMode: EXE, ourId: ID_A };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: EXE, id: ID_B }]);
      });
    });

    describe('When our side is the file', () => {
      it('Then the leaf sits at our recorded path', () => {
        // Arrange
        const conflict = { ourPath: OTHER, ourId: ID_A, ourMode: REG };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: REG, id: ID_A }]);
      });
    });

    describe('When the file has a base', () => {
      it('Then the leaf is the base entry at the moved path', () => {
        // Arrange
        const conflict = {
          theirPath: OTHER,
          theirId: ID_B,
          theirMode: EXE,
          baseId: ID_C,
          baseMode: REG,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: REG, id: ID_C }]);
      });
    });

    describe('When our side is the file and holds merged bytes with no base', () => {
      it('Then the leaf is those bytes at our recorded path with our mode', () => {
        // Arrange
        const conflict = {
          ourPath: OTHER,
          ourId: ID_A,
          ourMode: EXE,
          conflictContent: BYTES,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: EXE, bytes: BYTES }]);
      });
    });

    describe('When their side is the file and holds merged bytes with no base', () => {
      it('Then the leaf is those bytes at their recorded path with their mode', () => {
        // Arrange
        const conflict = {
          theirPath: OTHER,
          theirId: ID_B,
          theirMode: EXE,
          ourMode: REG,
          conflictContent: BYTES,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: EXE, bytes: BYTES }]);
      });
    });

    describe('When the file has a base and holds merged bytes', () => {
      it('Then the leaf is still the base entry at the moved path', () => {
        // Arrange
        const conflict = {
          theirPath: OTHER,
          theirId: ID_B,
          theirMode: EXE,
          baseId: ID_C,
          baseMode: REG,
          conflictContent: BYTES,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: OTHER, mode: REG, id: ID_C }]);
      });
    });

    describe('When our side is the file with no recorded path', () => {
      it('Then the leaf sits at the conflict path', () => {
        // Arrange
        const conflict = { ourId: ID_A, ourMode: REG };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('file-directory', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
      });
    });
  });

  describe('Given a rename-delete conflict', () => {
    describe('When our side renamed', () => {
      it('Then the leaf is the base entry at the new path', () => {
        // Arrange
        const conflict = {
          ourId: ID_A,
          ourMode: REG,
          theirMode: EXE,
          baseId: ID_C,
          baseMode: FILE_MODE.REGULAR,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-delete', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_C }]);
      });
    });

    describe('When the path settled clean and carries a merged blob', () => {
      it('Then the leaf is the merged blob with the merged mode', () => {
        // Arrange
        const conflict = {
          ourId: ID_A,
          ourMode: REG,
          mergedId: ID_D,
          mergedMode: EXE,
          baseId: ID_C,
          baseMode: REG,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-delete', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_D }]);
      });
    });

    describe('When the path settled as merged bytes', () => {
      it('Then the leaf holds those bytes with the merged mode', () => {
        // Arrange
        const conflict = {
          ourId: ID_A,
          ourMode: REG,
          conflictContent: BYTES,
          mergedMode: EXE,
          baseId: ID_C,
          baseMode: REG,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-delete', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, bytes: BYTES }]);
      });
    });

    describe('When the merged bytes have no merged mode', () => {
      it('Then the leaf is the base entry', () => {
        // Arrange
        const conflict = {
          ourId: ID_A,
          ourMode: REG,
          conflictContent: BYTES,
          baseId: ID_C,
          baseMode: REG,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-delete', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_C }]);
      });
    });

    describe('When their side renamed', () => {
      it('Then the leaf is the base entry at the new path', () => {
        // Arrange
        const conflict = {
          theirId: ID_B,
          theirMode: EXE,
          ourMode: REG,
          baseId: ID_D,
          baseMode: REG,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-delete', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_D }]);
      });
    });
  });

  describe('Given a rename-rename conflict', () => {
    describe('When the split carries merged bytes', () => {
      it('Then the leaf holds them', () => {
        // Arrange
        const conflict = { conflictContent: BYTES, ourMode: REG, ourId: ID_A };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-rename', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, bytes: BYTES }]);
      });
    });

    describe('When the path settled clean and carries a merged blob', () => {
      it('Then the leaf is the merged blob with the merged mode', () => {
        // Arrange
        const conflict = {
          ourId: ID_A,
          ourMode: REG,
          mergedId: ID_D,
          mergedMode: EXE,
        };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-rename', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_D }]);
      });
    });

    describe('When the split staged our blob', () => {
      it('Then the leaf is our blob', () => {
        // Arrange
        const conflict = { ourId: ID_A, ourMode: REG, theirMode: EXE };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-rename', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
      });
    });

    describe('When the split staged their blob', () => {
      it('Then the leaf is their blob', () => {
        // Arrange
        const conflict = { theirId: ID_B, theirMode: EXE, ourMode: REG };
        const sut = settleVirtualAncestor;

        // Act
        const result = sut(conflictOf('rename-rename', conflict));

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_B }]);
      });
    });
  });
});
