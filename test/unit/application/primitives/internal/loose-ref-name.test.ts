import { describe, expect, it } from 'vitest';
import { MemoryFileSystem } from '../../../../../src/adapters/memory/memory-file-system.js';
import {
  assertLoosePaths,
  assertStorePaths,
  hasPath,
  hasStorePath,
} from '../../../../../src/application/primitives/internal/loose-ref-name.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { RefName } from '../../../../../src/domain/objects/index.js';
import { parseWorktreeRef } from '../../../../../src/domain/refs/per-worktree-ref.js';
import type { FileSystem } from '../../../../../src/ports/file-system.js';

const PLAIN = 'refs/heads/caf\u00E9';
const RAW = 'refs/heads/caf\uDCE9';

const withFlag = (holdsRawBytes: boolean): FileSystem =>
  Object.defineProperty(new MemoryFileSystem({ rootDir: '/r' }), 'holdsRawBytes', {
    value: holdsRawBytes,
  });

const withoutFlag = (): FileSystem =>
  Object.defineProperty(new MemoryFileSystem({ rootDir: '/r' }), 'holdsRawBytes', {
    value: undefined,
  });

const FLAGS = [
  { flag: 'says it holds raw bytes', fsOf: () => withFlag(true), hasRaw: true },
  { flag: 'says it holds none', fsOf: () => withFlag(false), hasRaw: false },
  { flag: 'says nothing', fsOf: withoutFlag, hasRaw: false },
];

describe.each(FLAGS)('Given a file system that $flag', ({ fsOf, hasRaw }) => {
  describe('When hasPath is asked about a name without an escape', () => {
    it('Then it has a path', () => {
      // Arrange
      const sut = hasPath;

      // Act
      const result = sut(fsOf(), PLAIN);

      // Assert
      expect(result).toBe(true);
    });
  });

  describe('When hasPath is asked about a name with an escape', () => {
    it(`Then the answer is ${hasRaw}`, () => {
      // Arrange
      const sut = hasPath;

      // Act
      const result = sut(fsOf(), RAW);

      // Assert
      expect(result).toBe(hasRaw);
    });
  });

  describe('When hasStorePath is asked about the worktree of a ref', () => {
    it.each([
      { target: 'a raw worktree id', name: 'worktrees/w\uDCE9/HEAD', expected: hasRaw },
      {
        target: 'a raw name under a plain id',
        name: 'worktrees/wt/refs/bisect/\uDCFF',
        expected: true,
      },
      { target: 'a raw name of its own worktree', name: RAW, expected: true },
    ])('Then the answer for $target is $expected', ({ name, expected }) => {
      // Arrange
      const sut = hasStorePath;

      // Act
      const result = sut(fsOf(), parseWorktreeRef(name as RefName));

      // Assert
      expect(result).toBe(expected);
    });
  });
});

const namesOf = (...names: ReadonlyArray<string>): ReadonlyArray<RefName> =>
  names as ReadonlyArray<RefName>;

describe('Given a file system that holds no raw bytes', () => {
  describe('When assertLoosePaths is given three names, one of them raw', () => {
    it.each([
      { position: 'first', names: namesOf(RAW, 'refs/heads/a', 'refs/heads/b') },
      { position: 'last', names: namesOf('refs/heads/a', 'refs/heads/b', RAW) },
    ])('Then it refuses the $position one and does not echo it', ({ names }) => {
      // Arrange
      const sut = assertLoosePaths;

      // Act
      let result: unknown;
      try {
        sut(withFlag(false), names);
        expect.unreachable();
      } catch (err) {
        result = (err as TsgitError).data;
      }

      // Assert
      expect(result).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'write a loose ref',
        reason: 'the ref name holds a byte that is not UTF-8',
      });
    });
  });

  describe('When assertStorePaths is given names, one of them of a raw worktree id', () => {
    it.each([
      { position: 'first', names: namesOf('worktrees/w\uDCE9/HEAD', 'refs/heads/a') },
      { position: 'last', names: namesOf('refs/heads/a', 'worktrees/w\uDCE9/HEAD') },
    ])('Then it refuses the $position one and does not echo it', ({ names }) => {
      // Arrange
      const sut = assertStorePaths;

      // Act
      let result: unknown;
      try {
        sut(withFlag(false), names);
        expect.unreachable();
      } catch (err) {
        result = (err as TsgitError).data;
      }

      // Assert
      expect(result).toEqual({
        code: 'UNSUPPORTED_OPERATION',
        operation: 'write a ref of another worktree',
        reason: 'the worktree id holds a byte that is not UTF-8',
      });
    });
  });

  describe('When assertStorePaths is given raw names of worktrees with a plain id', () => {
    it('Then it answers nothing', () => {
      // Arrange
      const sut = assertStorePaths;

      // Act
      const result = sut(withFlag(false), namesOf(RAW, 'worktrees/wt/refs/bisect/\uDCFF'));

      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe('Given a file system that holds raw bytes', () => {
  describe('When assertLoosePaths is given a raw name', () => {
    it('Then it answers nothing', () => {
      // Arrange
      const sut = assertLoosePaths;

      // Act
      const result = sut(withFlag(true), namesOf(RAW));

      // Assert
      expect(result).toBeUndefined();
    });
  });

  describe('When assertStorePaths is given a ref of a raw worktree id', () => {
    it('Then it answers nothing', () => {
      // Arrange
      const sut = assertStorePaths;

      // Act
      const result = sut(withFlag(true), namesOf('worktrees/w\uDCE9/HEAD'));

      // Assert
      expect(result).toBeUndefined();
    });
  });
});
