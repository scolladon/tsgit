import { describe, expect, it } from 'vitest';

import { sequencerCleanupMode } from '../../../../src/domain/sequencer/cleanup-mode.js';

describe('sequencerCleanupMode', () => {
  describe('Given a word that names a cleanup mode', () => {
    describe('When the mode is read', () => {
      it.each(['verbatim', 'whitespace', 'strip', 'scissors'])('Then %s names itself', (word) => {
        // Arrange
        const sut = sequencerCleanupMode;

        // Act
        const result = sut(word);

        // Assert
        expect(result).toBe(word);
      });
    });
  });

  describe('Given a word that names no cleanup mode', () => {
    describe('When the mode is read', () => {
      it.each(['default', 'bogus', 'STRIP', '', null])('Then %j names none', (word) => {
        // Arrange
        const sut = sequencerCleanupMode;

        // Act
        const result = sut(word);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});
