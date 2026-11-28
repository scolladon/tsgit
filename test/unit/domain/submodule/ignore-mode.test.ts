/**
 * Example-only: the grammar is four exact literals, so there is no input space for a
 * generator to explore and a property sibling would only restate the examples.
 */
import { describe, expect, it } from 'vitest';

import { parseSubmoduleIgnore } from '../../../../src/domain/submodule/ignore-mode.js';

describe('Given a raw submodule ignore value', () => {
  describe('When the value is one of the four modes', () => {
    it.each(['none', 'untracked', 'dirty', 'all'])('Then `%s` parses', (mode) => {
      // Arrange + Act + Assert
      expect(parseSubmoduleIgnore(mode)).toBe(mode);
    });
  });

  describe.each(['NONE', 'All', 'bogus', ''])('When the value is %j', (value) => {
    it('Then it is rejected because the comparison is exact', () => {
      // Arrange + Act + Assert
      expect(parseSubmoduleIgnore(value)).toBeUndefined();
    });
  });
});
