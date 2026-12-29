import { describe, expect, it } from 'vitest';

import { isUnsafeSubmoduleName } from '../../../../src/domain/submodule/name.js';

describe('Given a .gitmodules subsection name', () => {
  describe('When the name is unsafe', () => {
    it.each([
      ['empty', ''],
      ['dot segment', '.'],
      ['double-dot segment', '..'],
      ['nested double-dot', 'a/../b'],
      ['nested dot', 'a/./b'],
      ['empty segment (trailing slash)', 'foo/'],
      ['empty segment (double slash)', 'foo//bar'],
      ['backslash', 'a\\b'],
      ['leading slash (POSIX absolute)', '/foo'],
      ['drive-letter prefix', 'C:/foo'],
      ['leading dash (option-like)', '-flag'],
      ['NUL byte', `a${String.fromCharCode(0)}b`],
    ])('Then %s returns true', (_label, name) => {
      // Arrange + Act
      const result = isUnsafeSubmoduleName(name);
      // Assert
      expect(result).toBe(true);
    });
  });

  describe('When the name holds a control character other than NUL', () => {
    it.each([
      ['a final CR after a slash', 'q/f\r'],
      ['a final CR', 'a\r'],
      ['a final LF', 'a\n'],
      ['a CR inside', 'a\rb'],
      ['a CR before a slash', 'a\r/b'],
      ['a double dot followed by a CR', '..\r/x'],
      ['double dots followed by DEL and by 0x01', '..\x7f/..\x01'],
      ['a CR before a dash', '\r-u'],
      ['an escape sequence', 'a\x1b]0;t\x07'],
      ['a TAB', 'a\tb'],
      ['a unit separator (0x1f)', 'a\x1fb'],
      ['a DEL', 'a\x7fb'],
    ])('Then %s returns false', (_label, name) => {
      // Arrange
      const sut = isUnsafeSubmoduleName;
      // Act
      const result = sut(name);
      // Assert
      expect(result).toBe(false);
    });

    it.each([...Array.from({ length: 0x1f }, (_, index) => index + 1), 0x7f])(
      'Then the code %i inside a name returns false',
      (code) => {
        // Arrange
        const sut = isUnsafeSubmoduleName;
        // Act
        const result = sut(`a${String.fromCharCode(code)}b`);
        // Assert
        expect(result).toBe(false);
      },
    );
  });

  describe('When the name holds a control character and also breaks another rule', () => {
    it.each([
      ['a double-dot segment after a LF', 'a\n/../../x'],
      ['a leading double-dot segment before a final CR', '../x\r'],
      ['a double-dot segment after a CR', 'a\r/../x'],
      ['a dot segment after a CR', 'a\r/./x'],
      ['an empty segment after a CR', 'a\r//x'],
      ['a leading slash before a CR', '/\r'],
      ['a drive letter before a CR', 'C:\r'],
      ['a backslash after a CR', 'a\r\\x'],
      ['a trailing slash after a CR', 'a\r/'],
      ['a leading dash before 0x01', '-\x01'],
    ])('Then %s returns true', (_label, name) => {
      // Arrange
      const sut = isUnsafeSubmoduleName;
      // Act
      const result = sut(name);
      // Assert
      expect(result).toBe(true);
    });
  });

  describe('When the name is a plain name', () => {
    it('Then it is accepted', () => {
      // Arrange + Act
      const result = isUnsafeSubmoduleName('libfoo');
      // Assert
      expect(result).toBe(false);
    });
  });

  describe('When the name carries a slash (legitimate for nested module dirs)', () => {
    it('Then it is accepted', () => {
      // Arrange + Act
      const result = isUnsafeSubmoduleName('libs/foo');
      // Assert
      expect(result).toBe(false);
    });
  });
});
