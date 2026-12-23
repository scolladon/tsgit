import { describe, expect, it } from 'vitest';
import { withoutHiddenGitlinks } from '../../../../../src/application/primitives/internal/hidden-gitlinks.js';
import type { DiffChange } from '../../../../../src/domain/diff/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';

const bump = (path: string): DiffChange => ({
  type: 'modify',
  path: path as FilePath,
  oldId: 'a'.repeat(40) as ObjectId,
  newId: 'b'.repeat(40) as ObjectId,
  oldMode: FILE_MODE.GITLINK,
  newMode: FILE_MODE.GITLINK,
});

describe('withoutHiddenGitlinks', () => {
  describe('Given a gitlink whose name holds a byte that is not UTF-8', () => {
    describe('When the hidden gitlinks are left out', () => {
      it('Then it is asked about by the path a reader sees', async () => {
        // Arrange
        const asked: string[] = [];
        const hidesGitlink = async (path: FilePath): Promise<boolean> => {
          asked.push(path);
          return false;
        };
        const change = bump('\udce9');
        const sut = withoutHiddenGitlinks;

        // Act
        const result = await sut([change], hidesGitlink);

        // Assert
        expect(asked).toEqual(['\ufffd']);
        expect(result).toEqual([change]);
      });
    });
  });
});
