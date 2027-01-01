/**
 * What is staged is the bytes of a file that stood at `.gitmodules`, never those a link leads to,
 * at whichever call of the file system another writer puts that link there.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stagedGitmodules } from '../../../../../src/application/commands/internal/gitmodules-file.js';
import { readBlob } from '../../../../../src/application/primitives/read-blob.js';
import { TsgitError } from '../../../../../src/domain/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { withSubmodule, workPath } from '../submodule-fixtures.js';

const NUM_RUNS = 100;
const LAST_CALL = 12;
const TEXT = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n';
const SECRET = 'secret\n';

/** The file system of `ctx`, a link put at `.gitmodules` before its call number `at`. */
const swappedAtCall = (ctx: Context, at: number): Context => {
  const file = workPath(ctx, '.gitmodules');
  let calls = 0;
  const swap = async (): Promise<void> => {
    await ctx.fs.rm(file);
    await ctx.fs.symlink('held', file);
  };
  const fs = new Proxy(ctx.fs, {
    get: (target, property) => {
      const member = Reflect.get(target, property);
      if (typeof member !== 'function') return member;
      return async (...args: unknown[]) => {
        if (calls++ === at) await swap();
        return member.apply(target, args);
      };
    },
  });
  return { ...ctx, fs };
};

const stagedText = async (ctx: Context, swapped: Context): Promise<string | undefined> => {
  const sut = stagedGitmodules;
  try {
    const { id } = await sut(swapped, undefined);
    return new TextDecoder().decode((await readBlob(ctx, id)).content);
  } catch (error) {
    if (error instanceof TsgitError) return undefined;
    throw error;
  }
};

describe('internal/gitmodules-file stagedGitmodules', () => {
  describe('Given a link put at .gitmodules at an arbitrary call', () => {
    describe('When stagedGitmodules runs', () => {
      it('Then it stages the text of the file or refuses', async () => {
        await fc.assert(
          fc.asyncProperty(fc.nat({ max: LAST_CALL }), async (at) => {
            // Arrange
            const { ctx } = await withSubmodule();
            await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), TEXT);
            await ctx.fs.writeUtf8(workPath(ctx, 'held'), SECRET);

            // Act
            const result = await stagedText(ctx, swappedAtCall(ctx, at));

            // Assert
            expect([TEXT, undefined]).toContain(result);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
