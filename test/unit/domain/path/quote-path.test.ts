import { describe, expect, it } from 'vitest';
import { quoteCStyle } from '../../../../src/domain/path/quote-path.js';

describe('quoteCStyle', () => {
  describe.each([
    { label: 'a bell', name: 'a\x07b', quoted: '"a\\ab"' },
    { label: 'a backspace', name: 'a\bb', quoted: '"a\\bb"' },
    { label: 'a TAB', name: 'a\tb', quoted: '"a\\tb"' },
    { label: 'a newline', name: 'a\nb', quoted: '"a\\nb"' },
    { label: 'a vertical tab', name: 'a\vb', quoted: '"a\\vb"' },
    { label: 'a form feed', name: 'a\fb', quoted: '"a\\fb"' },
    { label: 'a CR', name: 'a\rb', quoted: '"a\\rb"' },
    { label: 'a double quote', name: 'a"b', quoted: '"a\\"b"' },
    { label: 'a backslash', name: 'a\\b', quoted: '"a\\\\b"' },
    { label: 'a NUL', name: 'a\x00b', quoted: '"a\\000b"' },
    { label: 'the byte 01', name: 'a\x01b', quoted: '"a\\001b"' },
    { label: 'the byte 1f', name: 'a\x1fb', quoted: '"a\\037b"' },
    { label: 'a DEL', name: 'a\x7fb', quoted: '"a\\177b"' },
    { label: 'two escapes', name: '\n\n', quoted: '"\\n\\n"' },
  ])('Given a name holding $label', ({ name, quoted }) => {
    describe('When it is quoted', () => {
      it('Then it is wrapped in quotes with that character escaped', () => {
        // Arrange
        const sut = quoteCStyle;

        // Act
        const result = sut(name, 'keep');

        // Assert
        expect(result).toBe(quoted);
      });
    });
  });

  describe.each([
    { label: 'only plain characters', name: 'dir/a b.txt' },
    { label: 'a space and a tilde', name: ' ~' },
    { label: 'a character above DEL', name: 'é€\u{1f600}' },
    { label: 'a lone surrogate', name: 'a\udce9b' },
  ])('Given a name holding $label', ({ name }) => {
    describe('When it is quoted', () => {
      it('Then it is returned as is', () => {
        // Arrange
        const sut = quoteCStyle;

        // Act
        const result = sut(name, 'keep');

        // Assert
        expect(result).toBe(name);
      });
    });
  });

  describe('Given a high byte next to a newline', () => {
    describe('When it is quoted', () => {
      it('Then only the newline is escaped', () => {
        // Arrange
        const sut = quoteCStyle;

        // Act
        const result = sut('é\udce9\n', 'keep');

        // Assert
        expect(result).toBe('"é\udce9\\n"');
      });
    });
  });
  describe.each([
    { label: 'a two-byte character', name: 'é', quoted: '"\\303\\251"' },
    { label: 'a lone surrogate standing for the byte e9', name: '\udce9', quoted: '"\\351"' },
    {
      label: 'high bytes beside a space, a quote and a newline',
      name: 'é "\n',
      quoted: '"\\303\\251 \\"\\n"',
    },
    { label: 'only printable ASCII', name: 'dir/a b.txt', quoted: 'dir/a b.txt' },
  ])('Given a name holding $label', ({ name, quoted }) => {
    describe('When it is quoted with its high bytes escaped', () => {
      it('Then every byte from 0x80 is three octal digits', () => {
        // Arrange
        const sut = quoteCStyle;

        // Act
        const result = sut(name, 'escape');

        // Assert
        expect(result).toBe(quoted);
      });
    });
  });
});
