import { describe, expect, it } from 'vitest';
import {
  firstBlockingPath,
  narrowedToFirstPath,
} from '../../../../../src/application/commands/internal/first-blocking-path.js';
import {
  checkoutOverwriteDirty,
  type WouldOverwriteClasses,
} from '../../../../../src/domain/commands/error.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import type { FilePath } from '../../../../../src/domain/objects/index.js';

const paths = (...names: ReadonlyArray<string>): ReadonlyArray<FilePath> => names as FilePath[];

const classesOf = (
  localChanges: ReadonlyArray<string>,
  untracked: ReadonlyArray<string>,
): WouldOverwriteClasses => ({
  localChanges: paths(...localChanges),
  untracked: paths(...untracked),
});

const dataOf = (error: unknown): unknown => (error as TsgitError).data;

const caught = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
};

describe('firstBlockingPath', () => {
  const sut = firstBlockingPath;

  describe('Given a local change that sorts before the first untracked path', () => {
    describe('When the first blocking path is taken', () => {
      it('Then only that local change is kept', () => {
        // Arrange
        const classes = classesOf(['a', 'c'], ['b', 'd']);

        // Act
        const result = sut(classes);

        // Assert
        expect(result).toEqual({ localChanges: ['a'], untracked: [] });
      });
    });
  });

  describe('Given an untracked path that sorts before the first local change', () => {
    describe('When the first blocking path is taken', () => {
      it('Then only that untracked path is kept', () => {
        // Arrange
        const classes = classesOf(['b', 'c'], ['a', 'd']);

        // Act
        const result = sut(classes);

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['a'] });
      });
    });
  });

  describe('Given local changes and no untracked path', () => {
    describe('When the first blocking path is taken', () => {
      it('Then only the first local change is kept', () => {
        // Arrange
        const classes = classesOf(['a', 'b'], []);

        // Act
        const result = sut(classes);

        // Assert
        expect(result).toEqual({ localChanges: ['a'], untracked: [] });
      });
    });
  });

  describe('Given untracked paths and no local change', () => {
    describe('When the first blocking path is taken', () => {
      it('Then only the first untracked path is kept', () => {
        // Arrange
        const classes = classesOf([], ['a', 'b']);

        // Act
        const result = sut(classes);

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['a'] });
      });
    });
  });
});

describe('narrowedToFirstPath', () => {
  const sut = narrowedToFirstPath;

  describe('Given a run that succeeds', () => {
    describe('When it is narrowed', () => {
      it('Then its value is returned', async () => {
        // Arrange
        const run = async (): Promise<string> => 'done';

        // Act
        const result = await sut(run, checkoutOverwriteDirty);

        // Assert
        expect(result).toBe('done');
      });
    });
  });

  describe('Given a run refused for several paths of both classes', () => {
    describe('When it is narrowed', () => {
      it('Then the raised error carries only the first blocking path', async () => {
        // Arrange
        const run = async (): Promise<never> => {
          throw checkoutOverwriteDirty(classesOf(['b', 'c'], ['a', 'd']));
        };

        // Act
        const error = await caught(() => sut(run, checkoutOverwriteDirty));

        // Assert
        expect(dataOf(error)).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['a'],
        });
      });
    });
  });

  describe('Given a run that throws something that is not a TsgitError', () => {
    describe('When it is narrowed', () => {
      it('Then that same value is rethrown', async () => {
        // Arrange
        const thrown = new RangeError('boom');
        const run = async (): Promise<never> => {
          throw thrown;
        };

        // Act
        const error = await caught(() => sut(run, checkoutOverwriteDirty));

        // Assert
        expect(error).toBe(thrown);
      });
    });
  });

  describe('Given a run that throws a TsgitError of another code', () => {
    describe('When it is narrowed', () => {
      it('Then that same error is rethrown', async () => {
        // Arrange
        const thrown = new TsgitError({
          code: 'WORKING_TREE_DIRTY',
          localChanges: paths('a'),
          untracked: paths('b'),
        });
        const run = async (): Promise<never> => {
          throw thrown;
        };

        // Act
        const error = await caught(() => sut(run, checkoutOverwriteDirty));

        // Assert
        expect(error).toBe(thrown);
        expect(dataOf(error)).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a'],
          untracked: ['b'],
        });
      });
    });
  });
});
