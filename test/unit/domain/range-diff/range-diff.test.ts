import { describe, expect, it } from 'vitest';
import { FILE_MODE, type FilePath, type ObjectId } from '../../../../src/domain/objects/index.js';
import { diffSize } from '../../../../src/domain/range-diff/diff-size.js';
import type { CommitPatchInput, RenderedPatch } from '../../../../src/domain/range-diff/index.js';
import { rangeDiffEntries, renderRangePatch } from '../../../../src/domain/range-diff/index.js';
import { interleave } from '../../../../src/domain/range-diff/interleave.js';

const oid = (char: string): ObjectId => char.repeat(40) as ObjectId;
const path = (p: string): FilePath => p as FilePath;
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

const addFile = (id: string, name: string, content: string, message: string): CommitPatchInput => ({
  id: oid(id),
  authorName: 'A',
  authorEmail: 'a@x',
  subject: message,
  message: `${message}\n`,
  files: [
    {
      change: { type: 'add', newPath: path(name), newId: oid('f'), newMode: FILE_MODE.REGULAR },
      newContent: bytes(content),
    },
  ],
});

const rendered = (id: string, name: string, content: string, message: string): RenderedPatch =>
  renderRangePatch(addFile(id, name, content, message));

describe('rangeDiffEntries', () => {
  describe('Given two single-commit series that add the same content under different messages, When run', () => {
    it('Then the commit is matched and reported as changed', () => {
      // Arrange
      const old = [rendered('1', 'f.txt', 'hello\n', 'old message')];
      const next = [rendered('2', 'f.txt', 'hello\n', 'new message')];

      // Act
      const result = rangeDiffEntries(old, next, 60);

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0]?.status).toBe('changed');
      expect(result[0]?.old?.position).toBe(1);
      expect(result[0]?.new?.position).toBe(1);
    });
  });

  describe('Given series that add unrelated files, When run', () => {
    it('Then the old commit is a deletion and the new commit a creation', () => {
      // Arrange
      const old = [rendered('1', 'a.txt', 'aaa\n', 'add a')];
      const next = [rendered('2', 'b.txt', 'bbb\n', 'add b')];

      // Act
      const result = rangeDiffEntries(old, next, 60);

      // Assert
      expect(result.map((entry) => entry.status)).toEqual(['only-old', 'only-new']);
    });
  });

  describe('Given two empty series, When run', () => {
    it('Then there are no entries', () => {
      // Arrange & Act
      const result = rangeDiffEntries([], [], 60);

      // Assert
      expect(result).toEqual([]);
    });
  });
});

describe('diffSize', () => {
  describe('Given two texts that differ by one byte outside UTF-8', () => {
    describe('When measured', () => {
      it('Then the hunk header and both lines are counted', () => {
        // Arrange
        const sut = diffSize;

        // Act
        const result = sut('caf\uDCE9\n', 'caf\uDCE8\n');

        // Assert
        expect(result).toBe(3);
      });
    });
  });
});

describe('interleave', () => {
  describe('Given a matched pair whose patch texts differ by one byte outside UTF-8', () => {
    describe('When interleaved', () => {
      it('Then each side of the diff of diffs holds its own byte', () => {
        // Arrange
        const matched = (id: string, patch: string) => [
          { patch: { id: oid(id), subject: 's', patch, diff: '', diffsize: 0 }, matching: 0 },
        ];
        const sut = interleave;

        // Act
        const result = sut(matched('1', 'caf\uDCE9\n'), matched('2', 'caf\uDCE8\n'));

        // Assert
        const lines = result[0]?.diffOfDiffs;
        const hex = (side: ReadonlyArray<Uint8Array> | undefined): ReadonlyArray<string> =>
          (side ?? []).map((line) => Buffer.from(line).toString('hex'));
        expect(hex(lines?.oursLines)).toEqual(['636166e90a']);
        expect(hex(lines?.theirsLines)).toEqual(['636166e80a']);
      });
    });
  });
});
