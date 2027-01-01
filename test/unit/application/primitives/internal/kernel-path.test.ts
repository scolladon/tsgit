import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  isOpenedAsSpelled,
  takesPathAsLongAs,
} from '../../../../../src/application/primitives/internal/kernel-path.js';
import { pathTooLong, permissionDenied } from '../../../../../src/domain/error.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';

const DIRECTORY = '/repo/sub';
const LONGER_TEXT = `${DIRECTORY}/${'x'.repeat(20)}`;

/** A file system that answers every `stat` with `refusal`. */
const refusingStat = (refusal: Error): FileSystem => ({
  ...createMemoryContext().fs,
  stat: () => Promise.reject(refusal),
});

describe('takesPathAsLongAs', () => {
  describe('Given a host that refuses a path as too long', () => {
    describe('When it is asked for a longer text than the directory', () => {
      it('Then it does not take it', async () => {
        // Arrange
        const fs = refusingStat(pathTooLong(DIRECTORY as FilePath));
        const sut = takesPathAsLongAs;

        // Act
        const result = await sut(fs, DIRECTORY, LONGER_TEXT);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a host that refuses a path for another reason than its length', () => {
    describe('When it is asked for a longer text than the directory', () => {
      it('Then the refusal surfaces', async () => {
        // Arrange
        const refusal = permissionDenied(DIRECTORY);
        const sut = takesPathAsLongAs;

        // Act
        const result = await sut(refusingStat(refusal), DIRECTORY, LONGER_TEXT).catch(
          (error: unknown) => error,
        );

        // Assert
        expect(result).toBe(refusal);
      });
    });
  });
});

describe('isOpenedAsSpelled', () => {
  describe('Given an adapter that refuses what stands above its root', () => {
    describe('When the path climbs past the file system root and comes back', () => {
      it('Then it is opened, the directories within the climb are not asked for', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.mkdir(DIRECTORY);
        await ctx.fs.mkdir('/repo/r');
        const sut = isOpenedAsSpelled;

        // Act
        const result = await sut(ctx, `${DIRECTORY}/../../../repo/r`);

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given more links than git follows, which the host follows to a directory', () => {
    describe('When the path goes through them', () => {
      it('Then it is not opened', async () => {
        // Arrange
        const base = createMemoryContext();
        await base.fs.mkdir('/repo/r');
        await base.fs.symlink('r', '/repo/l1');
        await base.fs.symlink('l1', '/repo/l2');
        await base.fs.symlink('l2', '/repo/l3');
        const ctx: Context = { ...base, symlinkHopLimit: 1 };
        const sut = isOpenedAsSpelled;

        // Act
        const result = await sut(ctx, '/repo/l3');

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});
