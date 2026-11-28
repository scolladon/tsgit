import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { pairStagedRenames } from '../../../../src/application/commands/internal/status-rename-pairing.js';
import { mv } from '../../../../src/application/commands/mv.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { status } from '../../../../src/application/commands/status.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { DiffChange, TreeDiff } from '../../../../src/domain/diff/diff-change.js';
import type {
  AuthorIdentity,
  Blob,
  FileMode,
  FilePath,
  ObjectId,
} from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'A',
  email: 'a@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const REGULAR = '100644';
const TEN_LINES = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n';

const seededRepo = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c`, TEN_LINES);
  await add(ctx, ['c']);
  await commit(ctx, { message: 'one', author: AUTHOR });
  return ctx;
};

const blobId = (ctx: Context, content: string): Promise<ObjectId> => {
  const blob: Blob = {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  };
  return writeObject(ctx, blob);
};

const addOf = (path: string, id: ObjectId): DiffChange => ({
  type: 'add',
  newPath: path as FilePath,
  newId: id,
  newMode: REGULAR as FileMode,
});

const deleteOf = (path: string, id: ObjectId): DiffChange => ({
  type: 'delete',
  oldPath: path as FilePath,
  oldId: id,
  oldMode: REGULAR as FileMode,
});

describe('status staged renames', () => {
  describe('Given a tracked file moved with mv', () => {
    describe('When status runs', () => {
      it('Then one renamed record carries the origin and the source blob', async () => {
        // Arrange
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a file moved and rewritten to a partial match', () => {
    describe('When status runs', () => {
      it('Then the score is the detector percentage rounded down', async () => {
        // Arrange
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        const content = `${TEN_LINES.split('\n').slice(0, 7).join('\n')}\nn8\nn9\nn10\n`;
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, content);
        await add(ctx, ['d']);
        const index = await blobId(ctx, content);
        const head = await blobId(ctx, TEN_LINES);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            origin: { path: 'c', score: 67 },
            head: { id: head, mode: REGULAR },
            index: { id: index, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a file replaced by an unrelated one', () => {
    describe('When status runs', () => {
      it('Then it reports a deletion and an addition', async () => {
        // Arrange
        const ctx = await seededRepo();
        await rm(ctx, ['c']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, 'x\ny\nz\n');
        await add(ctx, ['d']);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes.map(({ path, staged }) => [path, staged])).toEqual([
          ['c', 'deleted'],
          ['d', 'added'],
        ]);
      });
    });
  });

  describe('Given a renamed file edited in the work tree', () => {
    describe('When status runs', () => {
      it('Then the record is renamed and unstaged modified', async () => {
        // Arrange
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, `${TEN_LINES}more\n`);
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            unstaged: 'modified',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
            worktree: { mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a renamed file removed from the work tree', () => {
    describe('When status runs', () => {
      it('Then the record is renamed and unstaged deleted with no worktree side', async () => {
        // Arrange
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.rm(`${ctx.layout.workDir}/d`);
        const blob = await blobId(ctx, TEN_LINES);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes).toEqual([
          {
            path: 'd',
            staged: 'renamed',
            unstaged: 'deleted',
            origin: { path: 'c', score: 100 },
            head: { id: blob, mode: REGULAR },
            index: { id: blob, mode: REGULAR },
          },
        ]);
      });
    });
  });

  describe('Given a deleted file and one added file of the same content', () => {
    describe('When the rename limit is forced to one', () => {
      it('Then the exact pairs still pair', async () => {
        // Arrange
        const ctx = await seededRepo();
        const staged: TreeDiff = {
          changes: [
            deleteOf('c', await blobId(ctx, TEN_LINES)),
            addOf('d', await blobId(ctx, TEN_LINES)),
            deleteOf('e', await blobId(ctx, 'second\nfile\n')),
            addOf('f', await blobId(ctx, 'second\nfile\n')),
          ],
        };
        // Act
        const sut = await pairStagedRenames(ctx, staged, { mode: 'renames', limit: 1 });
        // Assert
        expect(sut.changes.map((change) => change.type)).toEqual(['rename', 'rename']);
      });
    });
  });

  describe('Given one deleted file and two added files of the same content', () => {
    describe('When status runs with copies off', () => {
      it('Then one is renamed and the other stays added', async () => {
        // Arrange
        const ctx = await seededRepo();
        await mv(ctx, ['c'], 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/e`, TEN_LINES);
        await add(ctx, ['e']);
        // Act
        const sut = await status(ctx);
        // Assert
        expect(sut.changes.map(({ path, staged }) => [path, staged])).toEqual([
          ['d', 'renamed'],
          ['e', 'added'],
        ]);
      });
    });
  });

  describe('Given a staged diff holding only additions', () => {
    describe('When pairing runs', () => {
      it('Then the same diff object comes back untouched', async () => {
        // Arrange
        const ctx = await seededRepo();
        const staged: TreeDiff = { changes: [addOf('d', await blobId(ctx, TEN_LINES))] };
        // Act
        const sut = await pairStagedRenames(ctx, staged, { mode: 'renames', limit: undefined });
        // Assert
        expect(sut).toBe(staged);
      });
    });
  });
});
