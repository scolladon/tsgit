import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { bootstrapRepository } from '../../../../../src/application/commands/internal/bootstrap.js';
import { gitDirUndo } from '../../../../../src/application/commands/internal/git-dir-undo.js';
import type { Context } from '../../../../../src/ports/context.js';

const namesIn = async (ctx: Context): Promise<ReadonlyArray<string> | undefined> => {
  if (!(await ctx.fs.exists(ctx.layout.gitDir))) return undefined;
  return (await ctx.fs.readdir(ctx.layout.gitDir)).map(({ name }) => name);
};

const buildRepository = async (ctx: Context): Promise<void> => {
  await bootstrapRepository(ctx, { initialBranch: 'main', bare: false });
};

describe('gitDirUndo', () => {
  describe('Given no git directory', () => {
    describe('When what was made there is undone', () => {
      it('Then the directory goes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await namesIn(ctx)).toBeUndefined();
      });
    });
  });

  describe('Given an empty git directory', () => {
    describe('When what was made there is undone', () => {
      it('Then it is empty again', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(ctx.layout.gitDir);
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await namesIn(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a git directory that holds something', () => {
    describe('When what was made there is undone', () => {
      it('Then all of it stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/b/HEAD`, 'own\n');
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await buildRepository(ctx);
        await undo();

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/b/HEAD`)).toBe('own\n');
      });
    });
  });

  describe('Given a file where the git directory goes', () => {
    describe('When it is undone', () => {
      it('Then the file stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(ctx.layout.gitDir, 'own\n');
        const sut = gitDirUndo;

        // Act
        const undo = await sut(ctx);
        await undo();

        // Assert
        expect(await ctx.fs.readUtf8(ctx.layout.gitDir)).toBe('own\n');
      });
    });
  });
});
