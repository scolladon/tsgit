import { describe, expect, it } from 'vitest';

import { parseGitBoolean, tokenizeConfig } from '../../../../src/domain/config/config-ini.js';
import { TsgitError } from '../../../../src/domain/error.js';

describe('config-ini', () => {
  describe('tokenizeConfig', () => {
    describe('Given a well-formed `[section "sub"]` header followed by an entry', () => {
      describe('When tokenized', () => {
        it('Then it produces the header and entry tokens with correct line and hasComment', () => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          const result = sut('[section "sub"]\n  key = value\n');

          // Assert
          expect(result).toEqual([
            { kind: 'header', section: 'section', subsection: 'sub', line: 0, hasComment: false },
            { kind: 'entry', key: 'key', value: 'value', startLine: 1, endLine: 2 },
          ]);
        });
      });
    });

    describe('Given a value whose continuation is the last line of the text', () => {
      describe('When tokenized', () => {
        it.each([
          { label: 'without a final newline', text: '[s]\nk = a \\' },
          { label: 'with its newline', text: '[s]\nk = a \\\n' },
        ])('Then the entry $label ends at the last line', ({ text }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          const result = sut(text);

          // Assert
          expect(result[1]).toMatchObject({ kind: 'entry', endLine: text.split('\n').length });
        });
      });
    });

    describe('Given a chained header whose second span is an unterminated quoted subsection', () => {
      describe('When tokenized', () => {
        it('Then it throws CONFIG_PARSE_ERROR carrying the partial name', () => {
          // Arrange
          const sut = tokenizeConfig;

          // Act + Assert
          try {
            sut('[a][b "x\n');
            expect.unreachable('tokenizeConfig must refuse an unterminated quoted subsection');
          } catch (err) {
            if (!(err instanceof TsgitError)) throw err;
            expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
            if (err.data.code === 'CONFIG_PARSE_ERROR') {
              expect(err.data.line).toBe(1);
              expect(err.data.partialSectionName).toBe('b.x');
            }
          }
        });
      });
    });

    describe('Given a chained header whose second span has a space inside a plain section name', () => {
      describe('When tokenized', () => {
        it('Then it throws CONFIG_PARSE_ERROR with no partial name', () => {
          // Arrange
          const sut = tokenizeConfig;

          // Act + Assert
          try {
            sut('[a][b c]\n');
            expect.unreachable('tokenizeConfig must refuse a spaced plain section name');
          } catch (err) {
            if (!(err instanceof TsgitError)) throw err;
            expect(err.data.code).toBe('CONFIG_PARSE_ERROR');
            if (err.data.code === 'CONFIG_PARSE_ERROR') {
              expect(err.data.line).toBe(1);
              expect(err.data.partialSectionName).toBeUndefined();
            }
          }
        });
      });
    });

    describe('Given a text that starts with a byte order mark', () => {
      describe('When tokenized', () => {
        it.each([
          { before: 'a header', text: '[core]\n\tx = 1\n' },
          { before: 'a header sharing its line', text: '[core] x = 1\n' },
          { before: 'a comment', text: '# c\n[core]\n' },
          { before: 'an entry', text: 'x = 1\n' },
          { before: 'a blank line', text: '\n[core]\n' },
          { before: 'nothing', text: '' },
        ])('Then the mark before $before changes no token', ({ text }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          const result = sut(`\uFEFF${text}`);

          // Assert
          expect(result).toEqual(sut(text));
        });
      });
    });

    describe('Given a byte order mark git does not skip', () => {
      describe('When tokenized', () => {
        it.each([
          { where: 'after another one', text: '\uFEFF\uFEFF[core]\n', line: 1 },
          { where: 'after a space', text: ' \uFEFF[core]\n', line: 1 },
          { where: 'at the start of line 2', text: '\n\uFEFF[core]\n', line: 2 },
          { where: 'before a comment on line 2', text: '\n\uFEFF# c\n', line: 2 },
          { where: 'alone on line 2', text: '\n\uFEFF\n', line: 2 },
          { where: 'cut to its first two bytes', text: '\uDCEF\uDCBB[core]\n', line: 1 },
        ])('Then the one $where is a bad config line', ({ text, line }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          try {
            sut(text);
            expect.unreachable('tokenizeConfig must refuse the mark');
          } catch (error) {
            // Assert
            expect((error as TsgitError).data).toEqual({ code: 'CONFIG_PARSE_ERROR', line });
          }
        });
      });
    });

    describe('Given a value git ends or goes on with in an unusual way', () => {
      describe('When tokenized', () => {
        it.each([
          {
            label: 'goes on after a backslash before CRLF',
            text: 'k = v \\\r\n w\n',
            value: 'v  w',
          },
          {
            label: 'keeps the space before a backslash that ends the text',
            text: 'k = a \\',
            value: 'a ',
          },
          {
            label: 'keeps the space before a backslash and an empty line',
            text: 'k = a \\\n\n',
            value: 'a ',
          },
          { label: 'ends at a NUL', text: 'k = a\0b\n', value: 'a' },
          { label: 'keeps the space before a NUL', text: 'k = a \0b\n', value: 'a ' },
          { label: 'is empty when it starts with a NUL', text: 'k = \0b\n', value: '' },
          { label: 'is missing before CRLF', text: 'k\r\n', value: null },
        ])('Then it $label', ({ text, value }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          const result = sut(text)[0];

          // Assert
          expect(result).toMatchObject({ kind: 'entry', key: 'k', value });
        });
      });
    });

    describe('Given an open quote and a backslash that ends the text', () => {
      describe('When tokenized', () => {
        it('Then the line after it is a bad config line, as git counts', () => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          try {
            sut('k = "a\\');
            expect.unreachable('tokenizeConfig must refuse the open quote');
          } catch (error) {
            // Assert
            expect((error as TsgitError).data).toEqual({ code: 'CONFIG_PARSE_ERROR', line: 2 });
          }
        });
      });
    });

    describe('Given a text that ends with a CR and no LF', () => {
      describe('When tokenized', () => {
        it.each([
          { after: 'a key without a value', text: '\nk\r' },
          { after: 'a backslash', text: '\nk = v\\\r' },
        ])('Then the CR after $after is a bad config line', ({ text }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          try {
            sut(text);
            expect.unreachable('tokenizeConfig must refuse the CR');
          } catch (error) {
            // Assert
            expect((error as TsgitError).data).toEqual({ code: 'CONFIG_PARSE_ERROR', line: 2 });
          }
        });
      });
    });

    describe('Given a line that opens with carriage returns git reads as white space', () => {
      describe('When tokenized', () => {
        it.each([
          { content: 'a header', text: '\r[core]\n', kind: 'header' },
          { content: 'an entry', text: '\r\tx = 1\n', kind: 'entry' },
          { content: 'a comment', text: '\r; c\n', kind: 'comment' },
        ])('Then $content is read after them', ({ text, kind }) => {
          // Arrange
          const sut = tokenizeConfig;

          // Act
          const result = sut(text);

          // Assert
          expect(result.map((token) => token.kind)).toEqual([kind]);
        });
      });
    });
  });

  describe('parseGitBoolean', () => {
    describe('Given a valueless key (null)', () => {
      describe('When parsed', () => {
        it('Then it is ok with value true', () => {
          // Arrange
          const sut = parseGitBoolean;

          // Act
          const result = sut(null);

          // Assert
          expect(result).toEqual({ ok: true, value: true });
        });
      });
    });

    describe('Given a word outside the boolean and integer grammars', () => {
      describe('When parsed', () => {
        it('Then it is not ok', () => {
          // Arrange
          const sut = parseGitBoolean;

          // Act
          const result = sut('banana');

          // Assert
          expect(result).toEqual({ ok: false });
        });
      });
    });
  });
});
