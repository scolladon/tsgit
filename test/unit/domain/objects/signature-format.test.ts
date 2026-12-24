import { describe, expect, it } from 'vitest';

import {
  SIGNATURE_MARKERS,
  signatureFormat,
  signatureStart,
} from '../../../../src/domain/objects/signature-format.js';

const PGP = '-----BEGIN PGP SIGNATURE-----';

describe('signature-format', () => {
  describe('Given the line starts git reads as a signature', () => {
    describe('When listing them with their formats', () => {
      it('Then the four of git are there, in its order', () => {
        // Arrange
        const sut = SIGNATURE_MARKERS;

        // Act
        const result = sut.map(([marker, format]) => `${format} ${marker}`);

        // Assert
        expect(result).toEqual([
          'openpgp -----BEGIN PGP SIGNATURE-----',
          'openpgp -----BEGIN PGP MESSAGE-----',
          'x509 -----BEGIN SIGNED MESSAGE-----',
          'ssh -----BEGIN SSH SIGNATURE-----',
        ]);
      });
    });
  });

  describe('Given a signature', () => {
    describe('When reading its format off the line that opens it', () => {
      it.each([
        { signature: '-----BEGIN PGP SIGNATURE-----\nabc\n', expected: 'openpgp' },
        { signature: '-----BEGIN PGP MESSAGE-----\nabc\n', expected: 'openpgp' },
        { signature: '-----BEGIN SIGNED MESSAGE-----\nabc\n', expected: 'x509' },
        { signature: '-----BEGIN SSH SIGNATURE-----\nabc\n', expected: 'ssh' },
        { signature: '-----BEGIN SSH SIGNATURE-----tail', expected: 'ssh' },
      ])('Then $signature is $expected', ({ signature, expected }) => {
        // Arrange
        const sut = signatureFormat;

        // Act
        const result = sut(signature);

        // Assert
        expect(result).toBe(expected);
      });
    });

    describe('When no line that opens a signature comes first', () => {
      it.each([
        '',
        'abc\n',
        ' -----BEGIN PGP SIGNATURE-----\n',
        'text\n-----BEGIN SSH SIGNATURE-----\n',
        '-----begin pgp signature-----\n',
      ])('Then %j has no format', (signature) => {
        // Arrange
        const sut = signatureFormat;

        // Act
        const result = sut(signature);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given a text with lines that open a signature', () => {
    describe('When looking for where the signature starts', () => {
      it.each([
        { label: 'the only such line', text: `a\n${PGP}\nb\n`, expected: 2 },
        { label: 'the last of two such lines', text: `${PGP}\na\n${PGP}\nb\n`, expected: 32 },
        { label: 'the first line', text: `${PGP}\n`, expected: 0 },
        { label: 'an unterminated last line', text: `a\n${PGP}`, expected: 2 },
        { label: 'a line that goes on after the marker', text: `a\n${PGP}xyz\n`, expected: 2 },
        {
          label: 'a marker of each format',
          text: SIGNATURE_MARKERS.map(([marker]) => `${marker}\n`).join(''),
          expected: 89,
        },
      ])('Then with $label it is the offset of that line', ({ text, expected }) => {
        // Arrange
        const sut = signatureStart;

        // Act
        const result = sut(text);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a text with no line that opens a signature', () => {
    describe('When looking for where the signature starts', () => {
      it.each([
        { label: 'an empty text', text: '' },
        { label: 'plain lines', text: 'a\nb\n' },
        { label: 'a marker after other characters', text: `a ${PGP}\n` },
        { label: 'a marker cut short', text: `a\n${PGP.slice(0, -1)}\n` },
        { label: 'a marker in lower case', text: `a\n${PGP.toLowerCase()}\n` },
      ])('Then with $label it is the length of the text', ({ text }) => {
        // Arrange
        const sut = signatureStart;

        // Act
        const result = sut(text);

        // Assert
        expect(result).toBe(text.length);
      });
    });
  });
});
