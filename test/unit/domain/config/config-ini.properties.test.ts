/**
 * Property test for the config tokeniser — a total function over the config
 * grammar (lens 3): on any printable-ASCII input it either tokenises or
 * refuses with the grammar's own structured parse error, never anything
 * else. The example file pins the literal token shapes; this proves the
 * totality the examples cannot enumerate.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseIniSections, tokenizeConfig } from '../../../../src/domain/config/config-ini.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { arbConfigTextChar, arbWrittenValue } from './arbitraries.js';

const TOTALITY_NUM_RUNS = 100;

// 4 KiB — each generated char is one code unit, so maxLength doubles as the byte cap.
const MAX_CONFIG_TEXT_LENGTH = 4096;

describe('tokenizeConfig properties', () => {
  describe('Given arbitrary printable-ASCII config text up to 4 KiB', () => {
    describe('When tokenizeConfig runs', () => {
      it('Then it returns tokens or throws CONFIG_PARSE_ERROR — never any other failure', () => {
        // Arrange
        const sut = tokenizeConfig;

        // Act & Assert
        fc.assert(
          fc.property(
            fc.string({ unit: arbConfigTextChar(), maxLength: MAX_CONFIG_TEXT_LENGTH }),
            (text) => {
              try {
                const result = sut(text, '/repo/.git/config');
                expect(Array.isArray(result)).toBe(true);
              } catch (err) {
                expect(err).toBeInstanceOf(TsgitError);
                expect((err as TsgitError).data.code).toBe('CONFIG_PARSE_ERROR');
              }
            },
          ),
          { numRuns: TOTALITY_NUM_RUNS },
        );
      });
    });
  });

  describe('Given arbitrary config text behind a byte order mark', () => {
    describe('When tokenizeConfig runs', () => {
      it('Then the outcome is that of the text alone', () => {
        // Arrange
        const sut = (text: string): unknown => {
          try {
            return tokenizeConfig(text);
          } catch (error) {
            return (error as TsgitError).data;
          }
        };

        // Act & Assert
        fc.assert(
          fc.property(fc.string({ unit: arbConfigTextChar(), maxLength: 200 }), (text) => {
            expect(sut(`\uFEFF${text}`)).toEqual(sut(text));
          }),
          { numRuns: TOTALITY_NUM_RUNS },
        );
      });
    });
  });
});

describe('Given an unquoted value of blanks, escapes, continuations and NULs', () => {
  describe('When its text is parsed', () => {
    it('Then it holds what git reads, up to the end of its line', () => {
      // Arrange
      const sut = parseIniSections;

      // Act & Assert
      fc.assert(
        fc.property(arbWrittenValue(), ({ raw, read }) => {
          const result = sut(`[s]\nk = ${raw}`);
          expect(result[0]?.entries).toEqual([{ key: 'k', value: read }]);
        }),
        { seed: 20_260_103, numRuns: 500 },
      );
    });
  });
});
