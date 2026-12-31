import { describe, expect, it } from 'vitest';
import { connectedRepository } from '../../../../../src/application/commands/internal/submodule-move.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { embedRepository, withSubmodule, workPath } from '../submodule-fixtures.js';

const SUB = 'sub' as FilePath;
const moduleDir = (ctx: Context): string => `${ctx.layout.gitDir}/modules/sub`;

type Arrange = (ctx: Context) => Promise<void>;

const asCommitted: Arrange = async () => {};

const withoutDotGit: Arrange = (ctx) => ctx.fs.rm(workPath(ctx, 'sub/.git'));

const emptied: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.rm(workPath(ctx, 'sub/u'));
};

const embedded: Arrange = (ctx) => embedRepository(ctx, 'sub', moduleDir(ctx));

const linkedToModule: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.symlink('../.git/modules/sub', workPath(ctx, 'sub/.git'));
};

const linkedToPointer: Arrange = async (ctx) => {
  await ctx.fs.rm(workPath(ctx, 'sub/.git'));
  await ctx.fs.writeUtf8(workPath(ctx, 'pointer'), 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.symlink('../pointer', workPath(ctx, 'sub/.git'));
};

describe('connectedRepository', () => {
  describe.each([
    { given: 'a .git file that leads to a repository', arrange: asCommitted },
    { given: 'a .git link to a pointer file', arrange: linkedToPointer },
  ])('Given $given', ({ arrange }) => {
    describe('When connectedRepository', () => {
      it('Then it answers the repository behind the gitfile', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await arrange(ctx);
        const sut = connectedRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toMatchObject({ kind: 'repository', via: 'gitfile' });
        expect((await result?.context())?.layout.gitDir).toBe(moduleDir(ctx));
      });
    });
  });

  describe.each([
    { given: 'a directory without .git', arrange: withoutDotGit },
    { given: 'an empty directory', arrange: emptied },
    { given: 'a .git directory', arrange: embedded },
    { given: 'a .git link to the module directory', arrange: linkedToModule },
  ])('Given $given', ({ arrange }) => {
    describe('When connectedRepository', () => {
      it('Then it answers nothing', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await arrange(ctx);
        const sut = connectedRepository;

        // Act
        const result = await sut(ctx, SUB);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a .git file that names nothing', () => {
    describe('When connectedRepository', () => {
      it('Then it throws GITFILE_NOT_A_REPOSITORY naming it', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(workPath(ctx, 'sub/.git'), 'gitdir: ../nowhere\n');
        const sut = connectedRepository;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, SUB);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toMatchObject({
          code: 'GITFILE_NOT_A_REPOSITORY',
          path: 'sub/.git',
        });
      });
    });
  });
});
