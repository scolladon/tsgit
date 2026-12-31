import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { withLockFile } from '../../../../src/application/primitives/atomic-write.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { buildSeededContext } from './fixtures.js';

const NUM_RUNS = 100;
/** What a lock is created with under the usual umask, and under none. */
const CREATED_MODES = [0o644, 0o666] as const;
const READERS = 0o444;
const OWNER_WRITE = 0o200;
const PATH = '/repo/.git/config';
const CONTENT = new TextEncoder().encode('[user]\n\ttoken = private\n');

const onLocked = (path: string): TsgitError =>
  new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'config', path });

describe('withLockFile and the readers of a private file', () => {
  describe('Given any mode of the file to replace', () => {
    describe('When the lock is committed with that mode', () => {
      it('Then its content is never open to more readers, and the mode is kept', async () => {
        // Arrange
        const sut = withLockFile;
        const property = fc.asyncProperty(
          fc.integer({ min: 0, max: 0o7777 }),
          fc.constantFrom(...CREATED_MODES),
          async (mode, created) => {
            const ctx = await buildSeededContext();
            const { write } = ctx.fs;
            let current: number = created;
            const modesWithContent: number[] = [];
            const modesWrittenAt: number[] = [];
            let holdsContent = false;
            const note = (): void => {
              if (holdsContent) modesWithContent.push(current);
            };
            vi.spyOn(ctx.fs, 'chmod').mockImplementation(async (_, next) => {
              current = next;
              note();
            });
            vi.spyOn(ctx.fs, 'write').mockImplementation(async (target, data) => {
              modesWrittenAt.push(current);
              holdsContent = true;
              note();
              return write.call(ctx.fs, target, data);
            });

            // Act
            await sut(ctx, PATH, onLocked, (commit) => commit(CONTENT, mode));

            // Assert
            const readers = mode & READERS;
            expect(modesWithContent.map((seen) => seen & READERS & ~readers)).toEqual(
              modesWithContent.map(() => 0),
            );
            expect(modesWithContent.at(-1)).toBe(mode);
            expect(modesWrittenAt.map((seen) => seen & OWNER_WRITE)).toEqual([OWNER_WRITE]);
          },
        );
        await fc.assert(property, { numRuns: NUM_RUNS });
      });
    });
  });
});
