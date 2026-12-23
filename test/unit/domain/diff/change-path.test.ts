import { describe, expect, it } from 'vitest';
import { mapChangePaths, primaryPath } from '../../../../src/domain/diff/change-path.js';
import { MAX_SCORE } from '../../../../src/domain/diff/similarity.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const ID_A = 'a'.repeat(40) as ObjectId;
const ID_B = 'b'.repeat(40) as ObjectId;
const MODE: FileMode = FILE_MODE.REGULAR;

describe('primaryPath — per-variant sort key', () => {
  describe('Given a change of any discriminated-union variant', () => {
    describe('When primaryPath called', () => {
      it.each([
        {
          variant: 'AddChange',
          change: {
            type: 'add' as const,
            newPath: 'added' as FilePath,
            newId: ID_A,
            newMode: MODE,
          },
          expected: 'added',
        },
        {
          variant: 'DeleteChange',
          change: {
            type: 'delete' as const,
            oldPath: 'gone' as FilePath,
            oldId: ID_A,
            oldMode: MODE,
          },
          expected: 'gone',
        },
        {
          variant: 'RenameChange',
          change: {
            type: 'rename' as const,
            oldPath: 'src' as FilePath,
            newPath: 'dest' as FilePath,
            oldId: ID_A,
            newId: ID_A,
            oldMode: MODE,
            newMode: MODE,
            similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          expected: 'dest',
        },
        {
          variant: 'ModifyChange',
          change: {
            type: 'modify' as const,
            path: 'changed' as FilePath,
            oldId: ID_A,
            newId: ID_B,
            oldMode: MODE,
            newMode: MODE,
          },
          expected: 'changed',
        },
        {
          variant: 'TypeChangeChange',
          change: {
            type: 'type-change' as const,
            path: 'retyped' as FilePath,
            oldId: ID_A,
            newId: ID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.SYMLINK,
          },
          expected: 'retyped',
        },
        {
          variant: 'CopyChange',
          change: {
            type: 'copy' as const,
            oldPath: 'src' as FilePath,
            newPath: 'dst' as FilePath,
            oldId: ID_A,
            newId: ID_B,
            oldMode: MODE,
            newMode: MODE,
            similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          expected: 'dst',
        },
      ])('Then $variant returns $expected', ({ change, expected }) => {
        // Arrange + Act
        const result = primaryPath(change);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});

describe('mapChangePaths', () => {
  const add = { type: 'add' as const, newPath: 'n' as FilePath, newId: ID_A, newMode: MODE };
  const remove = { type: 'delete' as const, oldPath: 'o' as FilePath, oldId: ID_A, oldMode: MODE };
  const both = { oldId: ID_A, newId: ID_B, oldMode: MODE, newMode: MODE };
  const moved = {
    ...both,
    oldPath: 'o' as FilePath,
    newPath: 'n' as FilePath,
    similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
  };

  describe('Given a change of any variant', () => {
    describe('When its paths are mapped', () => {
      it.each([
        { change: add, mapped: { ...add, newPath: '<n>' } },
        { change: remove, mapped: { ...remove, oldPath: '<o>' } },
        {
          change: { ...moved, type: 'rename' as const },
          mapped: { ...moved, type: 'rename', oldPath: '<o>', newPath: '<n>' },
        },
        {
          change: { ...moved, type: 'copy' as const },
          mapped: { ...moved, type: 'copy', oldPath: '<o>', newPath: '<n>' },
        },
        {
          change: { ...both, type: 'modify' as const, path: 'p' as FilePath },
          mapped: { ...both, type: 'modify', path: '<p>' },
        },
        {
          change: { ...both, type: 'type-change' as const, path: 'p' as FilePath },
          mapped: { ...both, type: 'type-change', path: '<p>' },
        },
      ])('Then every path of a $change.type is, and nothing else', ({ change, mapped }) => {
        // Arrange
        const sut = mapChangePaths;

        // Act
        const result = sut(change, (path) => `<${path}>` as FilePath);

        // Assert
        expect(result).toEqual(mapped);
      });
    });
  });
});
