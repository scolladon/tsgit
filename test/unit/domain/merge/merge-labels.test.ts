import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MERGE_LABELS,
  mergeLabelsWithBase,
  replayLabels,
  revertLabels,
  STASH_LABELS,
} from '../../../../src/domain/merge/merge-labels.js';

describe('replayLabels', () => {
  describe('Given an abbreviated commit id and subject', () => {
    describe('When building the cherry-pick / rebase labels', () => {
      it('Then ours is HEAD, theirs carries the whole id, base is its parent', () => {
        // Arrange
        const sut = replayLabels;

        // Act
        const result = sut('abc123456789', 'feat subject');

        // Assert
        expect(result).toEqual({
          ours: 'HEAD',
          theirs: 'abc123456789 (feat subject)',
          base: 'parent of abc123456789 (feat subject)',
        });
      });
    });
  });
});

describe('revertLabels', () => {
  describe('Given an abbreviated commit id and subject', () => {
    describe('When building the revert labels', () => {
      it('Then theirs is the parent and base carries the whole id', () => {
        // Arrange
        const sut = revertLabels;

        // Act
        const result = sut('abc123456789', 'change to X');

        // Assert
        expect(result).toEqual({
          ours: 'HEAD',
          theirs: 'parent of abc123456789 (change to X)',
          base: 'abc123456789 (change to X)',
        });
      });
    });
  });
});

describe('mergeLabelsWithBase', () => {
  describe('Given a rev name and a ready-made base label', () => {
    describe('When building the merge labels', () => {
      it('Then the base label is used verbatim, not abbreviated', () => {
        // Arrange
        const baseLabel = 'merged common ancestors';
        const sut = mergeLabelsWithBase;

        // Act
        const result = sut('feature', baseLabel);

        // Assert
        expect(result).toEqual({
          ours: 'HEAD',
          theirs: 'feature',
          base: 'merged common ancestors',
        });
      });
    });
  });
});

describe('STASH_LABELS', () => {
  describe('Given the fixed stash labels', () => {
    describe('When read', () => {
      it('Then they are git`s Updated upstream / Stashed changes / Stash base', () => {
        // Arrange + Act + Assert
        expect(STASH_LABELS).toEqual({
          ours: 'Updated upstream',
          theirs: 'Stashed changes',
          base: 'Stash base',
        });
      });
    });
  });
});

describe('DEFAULT_MERGE_LABELS', () => {
  describe('Given the fallback content-merge labels', () => {
    describe('When read', () => {
      it('Then ours is `ours`, theirs is `theirs`, and base is empty', () => {
        // Arrange + Act + Assert
        expect(DEFAULT_MERGE_LABELS).toEqual({ ours: 'ours', theirs: 'theirs', base: '' });
      });
    });
  });
});
