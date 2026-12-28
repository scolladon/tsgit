import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import {
  withSparsePatternLock,
  writeSparsePatternText,
} from '../../../../src/application/primitives/write-sparse-checkout.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { Context } from '../../../../src/ports/context.js';
import { instrumentedContext } from './fixtures.js';

const sparsePath = (ctx: Context): string => `${ctx.layout.gitDir}/info/sparse-checkout`;
const lockPath = (ctx: Context): string => `${sparsePath(ctx)}.lock`;

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe('primitives/write-sparse-checkout', () => {
  describe('Given pattern text', () => {
    describe('When writeSparsePatternText', () => {
      it('Then the file is written at .git/info/sparse-checkout', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const text = '/*\n!/*/\n/src/\n';

        // Act
        await writeSparsePatternText(ctx, text);

        // Assert
        const written = await ctx.fs.readUtf8(sparsePath(ctx));
        expect(written).toBe(text);
      });
    });
  });

  describe('Given an existing pattern file', () => {
    describe('When writeSparsePatternText', () => {
      it('Then the file is overwritten', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeSparsePatternText(ctx, '/old/\n');

        // Act
        await writeSparsePatternText(ctx, '/new/\n');

        // Assert
        const written = await ctx.fs.readUtf8(sparsePath(ctx));
        expect(written).toBe('/new/\n');
      });
    });
  });

  describe('Given a fresh repository', () => {
    describe('When writeSparsePatternText', () => {
      it('Then .git/info is made, the lock is taken and written, and it is renamed onto the file', async () => {
        // Arrange
        const { ctx, calls } = instrumentedContext(createMemoryContext());

        // Act
        await writeSparsePatternText(ctx, '/src/\n');

        // Assert
        const writes = ['mkdir', 'writeExclusive', 'write', 'rename'];
        expect(calls().filter((call) => writes.includes(call.method))).toEqual([
          { method: 'mkdir', path: `${ctx.layout.gitDir}/info` },
          { method: 'writeExclusive', path: lockPath(ctx) },
          { method: 'write', path: lockPath(ctx) },
          { method: 'rename', path: `${lockPath(ctx)}->${sparsePath(ctx)}` },
        ]);
        expect(await ctx.fs.exists(lockPath(ctx))).toBe(false);
      });
    });
  });

  describe('Given a pattern lock another process holds', () => {
    describe('When withSparsePatternLock runs', () => {
      it('Then it refuses, runs nothing and leaves the lock and the file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(sparsePath(ctx), '/old/\n');
        await ctx.fs.writeUtf8(lockPath(ctx), 'held');
        const body = vi.fn(async () => undefined);
        const sut = withSparsePatternLock;

        // Act
        const result = await refusalOf(() => sut(ctx, body));

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'sparse-checkout',
          path: lockPath(ctx),
        });
        expect(body).not.toHaveBeenCalled();
        expect(await ctx.fs.readUtf8(lockPath(ctx))).toBe('held');
        expect(await ctx.fs.readUtf8(sparsePath(ctx))).toBe('/old/\n');
      });
    });
  });

  describe('Given a body that fails under the lock', () => {
    describe('When withSparsePatternLock runs', () => {
      it('Then its error comes out, the lock is gone and the file keeps its text', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(sparsePath(ctx), '/old/\n');
        const failure = new Error('stopped');
        const sut = withSparsePatternLock;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, async () => {
            throw failure;
          }),
        );

        // Assert
        expect(result).toBe(failure);
        expect(await ctx.fs.exists(lockPath(ctx))).toBe(false);
        expect(await ctx.fs.readUtf8(sparsePath(ctx))).toBe('/old/\n');
      });
    });
  });

  describe('Given a body that replaces the text and answers', () => {
    describe('When withSparsePatternLock runs', () => {
      it('Then the lock is held until the text is replaced, and the answer comes out', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const held: boolean[] = [];
        const sut = withSparsePatternLock;

        // Act
        const result = await sut(ctx, async (replace) => {
          held.push(await ctx.fs.exists(lockPath(ctx)));
          await replace('/new/\n');
          held.push(await ctx.fs.exists(lockPath(ctx)));
          return 'done';
        });

        // Assert
        expect(result).toBe('done');
        expect(held).toEqual([true, false]);
        expect(await ctx.fs.readUtf8(sparsePath(ctx))).toBe('/new/\n');
      });
    });
  });

  describe('Given a pattern file that is a relative link', () => {
    describe('When writeSparsePatternText', () => {
      it('Then the file it leads to is replaced and the link stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const target = `${ctx.layout.gitDir}/shared`;
        await ctx.fs.writeUtf8(target, '/old/\n');
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/info`);
        await ctx.fs.symlink('../shared', sparsePath(ctx));
        const sut = writeSparsePatternText;

        // Act
        await sut(ctx, '/new/\n');

        // Assert
        expect(await ctx.fs.readUtf8(target)).toBe('/new/\n');
        expect(await ctx.fs.readlink(sparsePath(ctx))).toBe('../shared');
      });

      it('Then a held lock beside its target is the one named', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const target = `${ctx.layout.gitDir}/shared`;
        await ctx.fs.writeUtf8(`${target}.lock`, 'held');
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/info`);
        await ctx.fs.symlink(target, sparsePath(ctx));
        const sut = writeSparsePatternText;

        // Act
        const result = await refusalOf(() => sut(ctx, '/new/\n'));

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'sparse-checkout',
          path: `${target}.lock`,
        });
      });
    });
  });

  describe('Given a chain of six links', () => {
    describe('When writeSparsePatternText', () => {
      it('Then five are followed and the sixth is replaced, as git does', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const info = `${ctx.layout.gitDir}/info`;
        await ctx.fs.writeUtf8(`${info}/end`, '/old/\n');
        await ctx.fs.symlink('end', `${info}/l5`);
        for (const hop of [4, 3, 2, 1]) await ctx.fs.symlink(`l${hop + 1}`, `${info}/l${hop}`);
        await ctx.fs.symlink('l1', sparsePath(ctx));
        const sut = writeSparsePatternText;

        // Act
        await sut(ctx, '/new/\n');

        // Assert
        expect((await ctx.fs.lstat(`${info}/l4`)).isSymbolicLink).toBe(true);
        expect((await ctx.fs.lstat(`${info}/l5`)).isSymbolicLink).toBe(false);
        expect(await ctx.fs.readUtf8(`${info}/l5`)).toBe('/new/\n');
        expect(await ctx.fs.readUtf8(`${info}/end`)).toBe('/old/\n');
      });
    });
  });
});
