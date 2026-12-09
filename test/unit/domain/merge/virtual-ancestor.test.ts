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

const settle = (type: ConflictType, rest: Partial<MergeConflict>) =>
  settleVirtualAncestor(resultOf([{ status: 'conflict', conflict: { type, path: P, ...rest } }]));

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

  describe.each<ConflictType>(['content', 'add-add', 'file-location'])(
    'Given a %s conflict',
    (type) => {
      it('When it has conflictContent Then the bytes leaf carries the merged mode', () => {
        // Arrange
        const conflict = { conflictContent: BYTES, mergedMode: EXE, ourMode: REG, ourId: ID_A };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, bytes: BYTES }]);
      });

      it('When it has a mergedId Then the id leaf is the merged blob', () => {
        // Arrange
        const conflict = { mergedId: ID_B, mergedMode: EXE, ourMode: REG, ourId: ID_A };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([{ path: P, mode: EXE, id: ID_B }]);
      });

      it('When it has no mergedMode Then the leaf takes our mode', () => {
        // Arrange
        const conflict = { mergedId: ID_B, ourMode: REG, theirMode: EXE };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_B }]);
      });

      it('When it has neither content nor mergedId Then the leaf is our blob', () => {
        // Arrange
        const conflict = { ourId: ID_A, ourMode: REG, theirId: ID_C, theirMode: EXE };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
      });

      it('When it has no blob at all Then there is no leaf', () => {
        // Arrange
        const conflict = { ourMode: REG };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([]);
      });

      it('When it has no mode at all Then there is no leaf', () => {
        // Arrange
        const conflict = { ourId: ID_A, conflictContent: BYTES };

        // Act
        const result = settle(type, conflict);

        // Assert
        expect(result).toEqual([]);
      });
    },
  );

  describe.each<ConflictType>([
    'modify-delete',
    'gitlink',
    'type-change',
    'distinct-types',
    'binary',
  ])('Given a %s conflict', (type) => {
    it('When the base has the path Then the leaf is the base entry', () => {
      // Arrange
      const conflict = { baseId: ID_D, baseMode: EXE, ourId: ID_A, ourMode: REG };

      // Act
      const result = settle(type, conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: EXE, id: ID_D }]);
    });

    it('When there is no base Then there is no leaf', () => {
      // Arrange
      const conflict = { ourId: ID_A, ourMode: REG, theirId: ID_B, theirMode: EXE };

      // Act
      const result = settle(type, conflict);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given a file-directory conflict', () => {
    it('When their side is the file Then the leaf sits at their recorded path', () => {
      // Arrange
      const conflict = { theirPath: OTHER, theirId: ID_B, theirMode: EXE, ourId: ID_A };

      // Act
      const result = settle('file-directory', conflict);

      // Assert
      expect(result).toEqual([{ path: OTHER, mode: EXE, id: ID_B }]);
    });

    it('When our side is the file Then the leaf sits at our recorded path', () => {
      // Arrange
      const conflict = { ourPath: OTHER, ourId: ID_A, ourMode: REG };

      // Act
      const result = settle('file-directory', conflict);

      // Assert
      expect(result).toEqual([{ path: OTHER, mode: REG, id: ID_A }]);
    });

    it('When our side is the file with no recorded path Then the leaf sits at the conflict path', () => {
      // Arrange
      const conflict = { ourId: ID_A, ourMode: REG };

      // Act
      const result = settle('file-directory', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
    });
  });

  describe('Given a rename-delete conflict', () => {
    it('When our side renamed Then the leaf is our blob', () => {
      // Arrange
      const conflict = { ourId: ID_A, ourMode: REG, theirMode: EXE };

      // Act
      const result = settle('rename-delete', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
    });

    it('When their side renamed Then the leaf is their blob', () => {
      // Arrange
      const conflict = { theirId: ID_B, theirMode: EXE, ourMode: REG };

      // Act
      const result = settle('rename-delete', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: EXE, id: ID_B }]);
    });
  });

  describe('Given a rename-rename conflict', () => {
    it('When the split carries merged bytes Then the leaf holds them', () => {
      // Arrange
      const conflict = { conflictContent: BYTES, ourMode: REG, ourId: ID_A };

      // Act
      const result = settle('rename-rename', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: REG, bytes: BYTES }]);
    });

    it('When the split staged our blob Then the leaf is our blob', () => {
      // Arrange
      const conflict = { ourId: ID_A, ourMode: REG, theirMode: EXE };

      // Act
      const result = settle('rename-rename', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: REG, id: ID_A }]);
    });

    it('When the split staged their blob Then the leaf is their blob', () => {
      // Arrange
      const conflict = { theirId: ID_B, theirMode: EXE, ourMode: REG };

      // Act
      const result = settle('rename-rename', conflict);

      // Assert
      expect(result).toEqual([{ path: P, mode: EXE, id: ID_B }]);
    });
  });
});
