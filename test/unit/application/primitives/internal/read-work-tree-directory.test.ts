import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  readDirectoryForRemoval,
  readWorkTreeDirectory,
} from '../../../../../src/application/primitives/internal/read-work-tree-directory.js';
import type { DirEntry, FileSystem } from '../../../../../src/ports/file-system.js';

const listing = (entries: ReadonlyArray<DirEntry>): FileSystem => ({
  ...createMemoryContext().fs,
  readdir: async () => entries,
});

const FILE = { isFile: true, isDirectory: false, isSymbolicLink: false };
const DIRECTORY = { isFile: false, isDirectory: true, isSymbolicLink: false };
const LINK = { isFile: false, isDirectory: false, isSymbolicLink: true };

describe('readWorkTreeDirectory', () => {
  describe.each([
    ['a file', FILE],
    ['a directory', DIRECTORY],
    ['a symbolic link', LINK],
  ])('Given %s whose name holds a byte that is not UTF-8', (_label, kind) => {
    describe('When its directory is listed', () => {
      it('Then the byte reads as U+FFFD, and the exact name and the kind are kept', async () => {
        // Arrange
        const sut = readWorkTreeDirectory;
        const fs = listing([{ name: 'f\uDCE9', ...kind }]);

        // Act
        const result = await sut(fs, '/repo');

        // Assert
        expect(result).toEqual([{ name: 'f\uFFFD', exactName: 'f\uDCE9', ...kind }]);
      });
    });
  });

  describe('Given an entry whose name is UTF-8', () => {
    describe('When its directory is listed', () => {
      it('Then the entry comes back as the same object', async () => {
        // Arrange
        const sut = readWorkTreeDirectory;
        const entry: DirEntry = { name: 'f\u00E9', ...FILE };

        // Act
        const result = await sut(listing([entry]), '/repo');

        // Assert
        expect(result[0]).toBe(entry);
      });
    });
  });
});

describe('readDirectoryForRemoval', () => {
  describe('Given a name that is not UTF-8 beside the one that has its U+FFFD spelling', () => {
    describe('When their directory is listed', () => {
      it('Then only the second can be paired with a path, and the first keeps its exact name', async () => {
        // Arrange
        const sut = readDirectoryForRemoval;
        const raw = { name: 'f\uDCE9', ...FILE };
        const twin = { name: 'f\uFFFD', ...FILE };

        // Act
        const result = await sut(listing([raw, twin]), '/repo');

        // Assert
        expect(result).toEqual({ entries: [twin], raw: [raw] });
      });
    });
  });
});
