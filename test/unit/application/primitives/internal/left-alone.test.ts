import { describe, expect, it } from 'vitest';
import { pathsKeptAsOurs } from '../../../../../src/application/primitives/internal/left-alone.js';
import { serializeAndHash } from '../../../../../src/application/primitives/internal/serialize-and-hash.js';
import type { FlatTreeEntry } from '../../../../../src/domain/diff/flat-tree.js';
import type { MergeConflict } from '../../../../../src/domain/merge/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import { buildSeededContext } from '../fixtures.js';

const OURS_ID = 'a'.repeat(40) as ObjectId;
const THEIRS_ID = 'b'.repeat(40) as ObjectId;
const LINK_ID = 'c'.repeat(40) as ObjectId;
const BASE_ID = 'd'.repeat(40) as ObjectId;

const path = (value: string): FilePath => value as FilePath;

const treeOf = (
  entries: ReadonlyArray<readonly [string, FlatTreeEntry]>,
): ReadonlyMap<FilePath, FlatTreeEntry> =>
  new Map(entries.map(([name, entry]) => [path(name), entry]));

const OUR_FILE: FlatTreeEntry = { id: OURS_ID, mode: FILE_MODE.REGULAR };

describe('pathsKeptAsOurs', () => {
  const sut = pathsKeptAsOurs;

  describe('Given a modify/delete conflict', () => {
    describe('When the merge keeps a file', () => {
      it.each([
        {
          title: 'ours',
          conflict: { ourId: OURS_ID, ourMode: FILE_MODE.REGULAR },
          expected: ['f'],
        },
        {
          title: 'theirs',
          conflict: { theirId: THEIRS_ID, theirMode: FILE_MODE.REGULAR },
          expected: [],
        },
        {
          title: 'ours with the same id but another mode',
          conflict: {
            ourId: OURS_ID,
            ourMode: FILE_MODE.EXECUTABLE,
            mergedMode: FILE_MODE.EXECUTABLE,
          },
          expected: [],
        },
      ])('Then $title kept names $expected', async ({ conflict, expected }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          { type: 'modify-delete', path: path('f'), ...conflict },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([['f', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual(expected);
      });
    });
  });

  describe('Given a conflict holding the merged bytes', () => {
    describe('When the store holds no blob', () => {
      it.each([
        { title: 'the bytes of our blob', bytes: 'ours\n', expected: ['f'] },
        { title: 'other bytes', bytes: 'merged\n', expected: [] },
      ])('Then $title names $expected', async ({ bytes, expected }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const ours = await serializeAndHash(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('ours\n'),
          id: '' as ObjectId,
        });
        const conflicts = [
          {
            type: 'content',
            path: path('f'),
            ourId: ours.id,
            ourMode: FILE_MODE.REGULAR,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
            conflictContent: new TextEncoder().encode(bytes),
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(
          ctx,
          conflicts,
          treeOf([['f', { id: ours.id, mode: FILE_MODE.REGULAR }]]),
        );

        // Assert
        expect([...result]).toEqual(expected);
      });
    });
  });

  describe('Given conflicts that record their own paths', () => {
    describe('When ours holds a link at the path and theirs a file beside it', () => {
      it('Then only the path ours holds is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'distinct-types',
            path: path('f'),
            ourPath: path('f'),
            theirPath: path('f~side'),
            ourId: LINK_ID,
            ourMode: FILE_MODE.SYMLINK,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(
          ctx,
          conflicts,
          treeOf([['f', { id: LINK_ID, mode: FILE_MODE.SYMLINK }]]),
        );

        // Assert
        expect([...result]).toEqual(['f']);
      });
    });

    describe('When a rename source is vacated and in neither tree', () => {
      it('Then it is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'rename-delete',
            path: path('old'),
            baseId: BASE_ID,
            baseMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([]));

        // Assert
        expect([...result]).toEqual(['old']);
      });
    });

    describe('When a file/directory conflict moved our file aside', () => {
      it('Then neither the directory path nor the moved file is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          {
            type: 'file-directory',
            path: path('d'),
            ourPath: path('d~HEAD'),
            theirPath: path('d/x'),
            ourId: OURS_ID,
            ourMode: FILE_MODE.REGULAR,
            theirId: THEIRS_ID,
            theirMode: FILE_MODE.REGULAR,
          },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, treeOf([['d', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given a file whose id our tree contradicts', () => {
    describe('When our tree lacks the path or holds another blob', () => {
      it.each([
        { title: 'lacks the path', ours: treeOf([]) },
        {
          title: 'holds another blob',
          ours: treeOf([['f', { id: THEIRS_ID, mode: FILE_MODE.REGULAR }]]),
        },
      ])('Then nothing is kept when our tree $title', async ({ ours }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const conflicts = [
          { type: 'modify-delete', path: path('f'), ourId: OURS_ID, ourMode: FILE_MODE.REGULAR },
        ] as MergeConflict[];

        // Act
        const result = await sut(ctx, conflicts, ours);

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given no conflict', () => {
    describe('When the predicate runs', () => {
      it('Then nothing is kept', async () => {
        // Arrange
        const ctx = await buildSeededContext();

        // Act
        const result = await sut(ctx, [], treeOf([['f', OUR_FILE]]));

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });
});
