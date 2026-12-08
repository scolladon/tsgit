import { describe, expect, it } from 'vitest';
import {
  conflictFiles,
  leavesNothingAtItsPath,
} from '../../../../src/domain/merge/conflict-files.js';
import type { MergeConflict } from '../../../../src/domain/merge/merge-types.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const PATH = 'dir/file.txt' as FilePath;
const OURS = 'a'.repeat(40) as ObjectId;
const THEIRS = 'b'.repeat(40) as ObjectId;

const conflictOf = (fields: Partial<MergeConflict>): MergeConflict => ({
  type: 'modify-delete',
  path: PATH,
  ...fields,
});

describe('conflictFiles', () => {
  describe('Given a conflict', () => {
    describe.each([
      {
        title: 'ours alone',
        fields: { ourId: OURS, ourMode: FILE_MODE.REGULAR },
        expected: [{ status: 'resolved-known', path: PATH, id: OURS, mode: FILE_MODE.REGULAR }],
      },
      {
        title: 'theirs alone',
        fields: { theirId: THEIRS, theirMode: FILE_MODE.EXECUTABLE },
        expected: [
          { status: 'resolved-known', path: PATH, id: THEIRS, mode: FILE_MODE.EXECUTABLE },
        ],
      },
      {
        title: 'both sides and no bytes',
        fields: {
          ourId: OURS,
          ourMode: FILE_MODE.REGULAR,
          theirId: THEIRS,
          theirMode: FILE_MODE.EXECUTABLE,
        },
        expected: [{ status: 'resolved-known', path: PATH, id: OURS, mode: FILE_MODE.REGULAR }],
      },
      {
        title: 'a merged mode over ours',
        fields: {
          ourId: OURS,
          ourMode: FILE_MODE.REGULAR,
          theirId: THEIRS,
          theirMode: FILE_MODE.EXECUTABLE,
          mergedMode: FILE_MODE.EXECUTABLE,
        },
        expected: [{ status: 'resolved-known', path: PATH, id: OURS, mode: FILE_MODE.EXECUTABLE }],
      },
    ])('When its files are listed with $title', ({ fields, expected }) => {
      it('Then the file left is the one expected', () => {
        // Arrange
        const sut = conflictFiles;

        // Act
        const result = sut(conflictOf(fields));

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe.each([
      { title: 'a side with an id and no mode', fields: { ourId: OURS } },
      { title: 'a side with a mode and no id', fields: { ourMode: FILE_MODE.REGULAR } },
      { title: 'no side', fields: {} },
    ])('When its files are listed with $title', ({ fields }) => {
      it('Then no file is left', () => {
        // Arrange
        const sut = conflictFiles;

        // Act
        const result = sut(conflictOf(fields));

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When its content is conflicted with a mode', () => {
      it('Then one merged file holds the bytes at the merged mode', () => {
        // Arrange
        const sut = conflictFiles;
        const bytes = new Uint8Array([1, 2, 3]);

        // Act
        const result = sut(
          conflictOf({
            type: 'content',
            conflictContent: bytes,
            ourId: OURS,
            ourMode: FILE_MODE.REGULAR,
            mergedMode: FILE_MODE.EXECUTABLE,
          }),
        );

        // Assert
        expect(result).toEqual([
          { status: 'resolved-merged', path: PATH, bytes, mode: FILE_MODE.EXECUTABLE },
        ]);
      });
    });

    describe('When its content is conflicted and no mode is known', () => {
      it('Then no file is left', () => {
        // Arrange
        const sut = conflictFiles;

        // Act
        const result = sut(conflictOf({ conflictContent: new Uint8Array([1]) }));

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe.each([
      {
        title: 'distinct types with both paths',
        type: 'distinct-types' as const,
        fields: {
          ourPath: 'f~HEAD' as FilePath,
          theirPath: 'f~other' as FilePath,
          ourId: OURS,
          ourMode: FILE_MODE.REGULAR,
          theirId: THEIRS,
          theirMode: FILE_MODE.SYMLINK,
        },
        expected: [
          { status: 'resolved-known', path: 'f~HEAD', id: OURS, mode: FILE_MODE.REGULAR },
          { status: 'resolved-known', path: 'f~other', id: THEIRS, mode: FILE_MODE.SYMLINK },
        ],
      },
      {
        title: 'distinct types with one path',
        type: 'distinct-types' as const,
        fields: {
          ourPath: PATH,
          ourId: OURS,
          ourMode: FILE_MODE.REGULAR,
          theirId: THEIRS,
          theirMode: FILE_MODE.SYMLINK,
        },
        expected: [{ status: 'resolved-known', path: PATH, id: OURS, mode: FILE_MODE.REGULAR }],
      },
      {
        title: 'a file and a directory',
        type: 'file-directory' as const,
        fields: {
          ourPath: 'f~HEAD' as FilePath,
          ourId: OURS,
          ourMode: FILE_MODE.REGULAR,
        },
        expected: [{ status: 'resolved-known', path: 'f~HEAD', id: OURS, mode: FILE_MODE.REGULAR }],
      },
    ])('When its files are listed with $title', ({ type, fields, expected }) => {
      it('Then each side is left at its own path, ours first', () => {
        // Arrange
        const sut = conflictFiles;

        // Act
        const result = sut(conflictOf({ type, ...fields }));

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });
});

describe('leavesNothingAtItsPath', () => {
  describe('Given a file/directory conflict', () => {
    describe.each([
      {
        title: 'our file moved aside',
        fields: { ourPath: 'f~HEAD' as FilePath, ourId: OURS, ourMode: FILE_MODE.REGULAR },
        expected: true,
      },
      {
        title: 'their file moved aside',
        fields: { theirPath: 'f~side' as FilePath, theirId: THEIRS, theirMode: FILE_MODE.REGULAR },
        expected: false,
      },
      {
        title: 'our file left in place',
        fields: { ourPath: PATH, ourId: OURS, ourMode: FILE_MODE.REGULAR },
        expected: false,
      },
    ])('When it holds $title', ({ fields, expected }) => {
      it(`Then our path is ${expected ? 'vacated' : 'not vacated'}`, () => {
        // Arrange
        const sut = leavesNothingAtItsPath;

        // Act
        const result = sut(conflictOf({ type: 'file-directory', ...fields }));

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
