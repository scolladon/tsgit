import { describe, expect, it } from 'vitest';
import {
  type MoveIndex,
  namedSources,
  parseRequest,
  planUnderLock,
} from '../../../../../src/application/commands/internal/mv-plan.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import { indexPathKey } from '../../../../../src/domain/git-index/index-path-key.js';
import type { StageZeroEntry } from '../../../../../src/domain/git-index/stage-zero-rewrite.js';
import { FILE_MODE } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { seedIndex } from '../add-index-fixtures.js';
import { withSubmodule, workPath } from '../submodule-fixtures.js';

const moveIndexOf = async (ctx: Context): Promise<MoveIndex> => {
  const { entries, indexMtime } = await readIndex(ctx);
  const byPath = new Map(
    entries.map((entry) => [indexPathKey(entry), entry as StageZeroEntry] as const),
  );
  return { read: entries, indexMtime, byPath, unmerged: new Map(), unmergedGitlinks: new Set() };
};

const planned = async (ctx: Context, source: string, destination: string) => {
  const request = parseRequest(ctx, namedSources([source]), destination);
  return planUnderLock(ctx, await moveIndexOf(ctx), request, {});
};

const gitlink = (path: string) => ({ path, text: 'recorded\n', mode: FILE_MODE.GITLINK });

const CONNECTED = expect.objectContaining({ kind: 'repository', via: 'gitfile' });

describe('planUnderLock', () => {
  describe('Given a populated submodule', () => {
    describe('When planUnderLock moves it by name', () => {
      it('Then its gitlink is planned with the repository it is connected to', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const sut = planned;

        // Act
        const result = await sut(ctx, 'sub', 'sub2');

        // Assert
        expect(result.planned.map(({ kind }) => kind)).toEqual(['submodule']);
        expect(result.planned[0]?.gitlinks).toEqual([
          { from: 'sub', to: 'sub2', repository: CONNECTED },
        ]);
      });
    });
  });

  describe('Given a directory with a file and with populated, empty and absent gitlinks', () => {
    describe('When planUnderLock moves it', () => {
      it('Then each gitlink that has a directory is planned, in index order', async () => {
        // Arrange
        const { ctx } = await withSubmodule('d/sub');
        await ctx.fs.writeUtf8(workPath(ctx, 'd/f'), 'f\n');
        await ctx.fs.mkdir(workPath(ctx, 'd/empty'));
        await seedIndex(ctx, [
          gitlink('d/empty'),
          { path: 'd/f', text: 'f\n' },
          { ...gitlink('d/gone'), skipWorktree: true },
          gitlink('d/sub'),
        ]);
        const sut = planned;

        // Act
        const result = await sut(ctx, 'd', 'e');

        // Assert
        expect(result.planned[0]?.gitlinks).toEqual([
          { from: 'd/empty', to: 'e/empty', repository: undefined },
          { from: 'd/sub', to: 'e/sub', repository: CONNECTED },
        ]);
      });
    });
  });

  describe('Given a file where a gitlink is recorded', () => {
    describe('When planUnderLock moves it', () => {
      it('Then it is planned as a file that takes no gitlink along', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rmRecursive(workPath(ctx, 'sub'));
        await ctx.fs.writeUtf8(workPath(ctx, 'sub'), 'file\n');
        const sut = planned;

        // Act
        const result = await sut(ctx, 'sub', 'sub2');

        // Assert
        expect(result.planned.map(({ kind, gitlinks }) => ({ kind, gitlinks }))).toEqual([
          { kind: 'file', gitlinks: [] },
        ]);
      });
    });
  });
});
