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
const sharedPath = (ctx: Context): string => `${ctx.layout.gitDir}/shared`;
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

  describe.each([
    { leads: 'to a file, by a relative path', target: () => '../shared' },
    { leads: 'to a file, by an absolute path', target: (ctx: Context) => sharedPath(ctx) },
    { leads: 'to no file', target: () => '../gone' },
    { leads: 'into a directory that is not there', target: () => '../absent/pat' },
    { leads: 'to a directory', target: () => '../refs' },
    { leads: 'to another link', target: () => 'hop' },
    { leads: 'to itself', target: () => 'sparse-checkout' },
  ])('Given a pattern file that is a link $leads', ({ target }) => {
    const seedLinked = async (): Promise<Context> => {
      const ctx = createMemoryContext();
      await ctx.fs.writeUtf8(sharedPath(ctx), '/old/\n');
      await ctx.fs.mkdir(`${ctx.layout.gitDir}/refs`);
      await ctx.fs.mkdir(`${ctx.layout.gitDir}/info`);
      await ctx.fs.symlink('../shared', `${ctx.layout.gitDir}/info/hop`);
      await ctx.fs.symlink(target(ctx), sparsePath(ctx));
      return ctx;
    };

    describe('When withSparsePatternLock runs', () => {
      it('Then it refuses, runs nothing and writes nothing', async () => {
        // Arrange
        const { ctx, calls } = instrumentedContext(await seedLinked());
        const body = vi.fn(async () => undefined);
        const sut = withSparsePatternLock;

        // Act
        const result = await refusalOf(() => sut(ctx, body));

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: sparsePath(ctx),
        });
        expect(body).not.toHaveBeenCalled();
        expect(
          calls().filter(({ method }) => ['writeExclusive', 'write', 'rename'].includes(method)),
        ).toEqual([]);
        expect(await ctx.fs.readlink(sparsePath(ctx))).toBe(target(ctx));
        expect(await ctx.fs.readUtf8(sharedPath(ctx))).toBe('/old/\n');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/absent`)).toBe(false);
      });
    });
  });

  describe('Given a pattern file that is a link, and a lock another process holds', () => {
    describe('When withSparsePatternLock runs', () => {
      it('Then the link is the fault named and the lock stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(lockPath(ctx), 'held');
        await ctx.fs.symlink('../shared', sparsePath(ctx));
        const sut = withSparsePatternLock;

        // Act
        const result = await refusalOf(() => sut(ctx, async () => undefined));

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: sparsePath(ctx),
        });
        expect(await ctx.fs.readUtf8(lockPath(ctx))).toBe('held');
      });
    });
  });
});
