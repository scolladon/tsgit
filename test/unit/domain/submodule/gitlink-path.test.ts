import { describe, expect, it } from 'vitest';

import { relativePathBetween } from '../../../../src/domain/submodule/gitlink-path.js';

describe('Given a module directory and a working-tree path', () => {
  describe('When deriving the relative path between them', () => {
    it('Then a linked worktree module climbs to the common directory and descends into the worktree', () => {
      // Arrange
      const from = '/r/super/.git/worktrees/wt/modules/sub';
      const to = '/r/wt/sub';

      // Act
      const result = relativePathBetween(from, to);

      // Assert
      expect(result).toBe('../../../../../../wt/sub');
    });

    it.each([
      [
        'linked worktree inside the superproject',
        '/r/.git/worktrees/wt/modules/sub',
        '/r/wt/sub',
        '../../../../../wt/sub',
      ],
      ['main worktree', '/r/.git/modules/sub', '/r/sub', '../../../sub'],
      ['nested name', '/r/.git/modules/a/b', '/r/sub', '../../../../sub'],
      ['an ancestor', '/r/.git/modules/sub', '/r', '../../../'],
      ['the root', '/r/a', '/', '../../'],
      ['the directory itself', '/r/a', '/r/a', './'],
      ['a directory below', '/r/a', '/r/a/b', 'b'],
      ['nested path', '/r/.git/modules/sub', '/r/x/y', '../../../x/y'],
    ])('Then %s matches the submodule core.worktree shape', (_label, from, to, expected) => {
      // Arrange + Act
      const result = relativePathBetween(from, to);

      // Assert
      expect(result).toBe(expected);
    });

    it('Then the main layout climbs to the superproject and descends into the path', () => {
      // Arrange + Act
      const result = relativePathBetween('/r/.git/modules/a/b', '/r/x/y');

      // Assert
      expect(result).toBe('../../../../x/y');
    });
  });
});
