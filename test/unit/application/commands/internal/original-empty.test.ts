import { describe, expect, it } from 'vitest';
import { originallyEmptyOids } from '../../../../../src/application/commands/internal/original-empty.js';
import { createCommit } from '../../../../../src/application/primitives/create-commit.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../../src/application/primitives/write-tree.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { AuthorIdentity, Blob, ObjectId } from '../../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../../src/ports/context.js';
import { buildSeededContext } from '../../primitives/fixtures.js';

const AUTHOR: AuthorIdentity = {
  name: 'Alice',
  email: 'a@a.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const blobOf = (ctx: Context, file: string): Promise<ObjectId> => {
  const blob: Blob = {
    type: 'blob',
    content: new TextEncoder().encode(`${file}\n`),
    id: '' as ObjectId,
  };
  return writeObject(ctx, blob);
};

const treeOfFiles = async (ctx: Context, files: ReadonlyArray<string>): Promise<ObjectId> =>
  writeTree(
    ctx,
    await Promise.all(
      [...files]
        .sort()
        .map(async (path) => treeEntry(FILE_MODE.REGULAR, path, await blobOf(ctx, path))),
    ),
  );

const commitOf = async (
  ctx: Context,
  files: ReadonlyArray<string>,
  parents: ReadonlyArray<ObjectId>,
  message: string,
): Promise<ObjectId> =>
  createCommit(ctx, {
    tree: await treeOfFiles(ctx, files),
    parents,
    author: AUTHOR,
    committer: AUTHOR,
    message,
  });

describe('originallyEmptyOids', () => {
  describe('Given a linear range base, c1 (adds f), c2 (same tree), c3 (adds g)', () => {
    describe('When originallyEmptyOids runs over [c1, c2, c3]', () => {
      it('Then the set is {c2}', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();
        const base = await commitOf(ctx, ['a'], [], 'base');
        const c1 = await commitOf(ctx, ['a', 'f'], [base], 'c1');
        const c2 = await commitOf(ctx, ['a', 'f'], [c1], 'c2');
        const c3 = await commitOf(ctx, ['a', 'f', 'g'], [c2], 'c3');

        // Act
        const result = await sut(ctx, [c1, c2, c3]);

        // Assert
        expect([...result]).toEqual([c2]);
      });
    });
  });

  describe('Given an empty root commit', () => {
    describe('When originallyEmptyOids runs over it', () => {
      it('Then it is in the set', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();
        const root = await commitOf(ctx, [], [], 'root');

        // Act
        const result = await sut(ctx, [root]);

        // Assert
        expect([...result]).toEqual([root]);
      });
    });
  });

  describe('Given a non-empty root commit', () => {
    describe('When originallyEmptyOids runs over it', () => {
      it('Then the set is empty', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();
        const root = await commitOf(ctx, ['a'], [], 'root');

        // Act
        const result = await sut(ctx, [root]);

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given a commit whose first parent is not the previous oid and has the same tree', () => {
    describe('When originallyEmptyOids runs over [c3, c2]', () => {
      it('Then the fallback reads the parent and finds it empty', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();
        const c1 = await commitOf(ctx, ['f'], [], 'c1');
        const c2 = await commitOf(ctx, ['f'], [c1], 'c2');
        const c3 = await commitOf(ctx, ['f', 'g'], [c2], 'c3');

        // Act
        const result = await sut(ctx, [c3, c2]);

        // Assert
        expect([...result]).toEqual([c2]);
      });
    });
  });

  describe('Given a commit whose first parent is not the previous oid and a different tree', () => {
    describe('When originallyEmptyOids runs over [c1, c3]', () => {
      it('Then the fallback reads the parent and finds it not empty', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();
        const c1 = await commitOf(ctx, ['f', 'g'], [], 'c1');
        const c2 = await commitOf(ctx, ['f'], [c1], 'c2');
        const c3 = await commitOf(ctx, ['f', 'g'], [c2], 'c3');

        // Act
        const result = await sut(ctx, [c1, c3]);

        // Assert
        expect([...result]).toEqual([]);
      });
    });
  });

  describe('Given no oids', () => {
    describe('When originallyEmptyOids runs', () => {
      it('Then the set is empty', async () => {
        // Arrange
        const sut = originallyEmptyOids;
        const ctx = await buildSeededContext();

        // Act
        const result = await sut(ctx, []);

        // Assert
        expect(result.size).toBe(0);
      });
    });
  });
});
