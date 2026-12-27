import { describe, expect, it } from 'vitest';
import { attributeBlobLookup } from '../../../../../src/application/primitives/internal/read-gitattributes.js';
import { skippedGitignoreIds } from '../../../../../src/application/primitives/internal/read-gitignore.js';
import { stage0Entry } from '../../../../../src/application/primitives/internal/synthetic-index-entry.js';
import type { IndexEntry } from '../../../../../src/domain/git-index/index.js';
import { indexPathOfEscaped } from '../../../../../src/domain/git-index/index-path-key.js';
import { FILE_MODE } from '../../../../../src/domain/objects/index.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/object-id.js';

const RAW_ID = 'a'.repeat(40) as ObjectId;
const REAL_ID = 'b'.repeat(40) as ObjectId;

const entryAt = (path: string, id: ObjectId): IndexEntry => {
  const entry = stage0Entry(path as FilePath, id, FILE_MODE.REGULAR);
  return {
    ...entry,
    ...indexPathOfEscaped(path as FilePath),
    flags: { ...entry.flags, skipWorktree: true },
  };
};

const LOOKUPS = [
  {
    file: '.gitignore',
    lookup: (entries: ReadonlyArray<IndexEntry>, path: string) =>
      skippedGitignoreIds(entries).get(path),
  },
  {
    file: '.gitattributes',
    lookup: (entries: ReadonlyArray<IndexEntry>, path: string) =>
      attributeBlobLookup(entries)(path as FilePath),
  },
];

describe.each(LOOKUPS)('Given a tracked $file in a raw directory', ({ file, lookup }) => {
  describe('When the real directory it decodes to asks for its rules', () => {
    it.each([
      { given: 'none of its own', own: [], expected: undefined },
      { given: 'its own', own: [entryAt(`d\uFFFD/${file}`, REAL_ID)], expected: REAL_ID },
    ])('Then it gets $given', ({ own, expected }) => {
      // Arrange
      const entries = [...own, entryAt(`d\uDCE9/${file}`, RAW_ID)];
      const sut = lookup;

      // Act
      const result = sut(entries, `d\uFFFD/${file}`);

      // Assert
      expect(result).toBe(expected);
    });
  });
});
