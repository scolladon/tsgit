import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  type IgnoreRuleset,
  parseGitignore,
  patternOfLine,
} from '../../../../src/domain/ignore/parse-gitignore.js';
import { arbGitignorePattern, arbGitignoreText } from './arbitraries.js';

// Reduce rules to the structurally-comparable shape: the opaque `compiled`
// matcher cannot be compared by `toEqual`, but everything else is plain data.
function structural(rules: IgnoreRuleset): ReadonlyArray<{
  readonly pattern: string;
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly anchored: boolean;
}> {
  return rules.map((rule) => ({
    pattern: rule.pattern,
    negated: rule.negated,
    directoryOnly: rule.directoryOnly,
    anchored: rule.anchored,
  }));
}

function rulesToText(rules: IgnoreRuleset): string {
  return rules.map((r) => r.pattern).join('\n');
}

describe('parse-gitignore properties', () => {
  describe('Given an arbitrary `.gitignore` text', () => {
    describe('When the rules are emitted back as lines and re-parsed', () => {
      it('Then the second parse yields structurally identical rules (parser idempotence)', () => {
        // Arrange + Act + Assert
        fc.assert(
          fc.property(arbGitignoreText(), (text) => {
            const firstPass = parseGitignore(text);
            const secondPass = parseGitignore(rulesToText(firstPass));
            expect(structural(secondPass)).toEqual(structural(firstPass));
          }),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given an arbitrary list of pattern lines', () => {
    describe('When parsed', () => {
      it('Then the count of negated rules equals the count of `!`-prefixed input lines', () => {
        // Arrange + Act + Assert
        const arbPatternLines = fc.array(arbGitignorePattern(), { minLength: 0, maxLength: 8 });
        fc.assert(
          fc.property(arbPatternLines, (patterns) => {
            const text = patterns.join('\n');
            const result = parseGitignore(text);
            const negatedRules = result.filter((r) => r.negated).length;
            const negatedInputs = patterns.filter((p) => p.startsWith('!')).length;
            expect(negatedRules).toBe(negatedInputs);
          }),
          { numRuns: 100 },
        );
      });

      it('Then the count of directory-only rules equals the count of input lines ending with `/`', () => {
        // Arrange + Act + Assert
        const arbPatternLines = fc.array(arbGitignorePattern(), { minLength: 0, maxLength: 8 });
        fc.assert(
          fc.property(arbPatternLines, (patterns) => {
            const text = patterns.join('\n');
            const result = parseGitignore(text);
            const directoryRules = result.filter((r) => r.directoryOnly).length;
            const directoryInputs = patterns.filter((p) => p.endsWith('/')).length;
            expect(directoryRules).toBe(directoryInputs);
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given arbitrary text composed only of `#`-prefixed comment lines', () => {
    describe('When parsed', () => {
      it('Then it yields zero rules', () => {
        // Arrange + Act + Assert
        const arbCommentText = fc
          .array(
            fc
              .string({ minLength: 0, maxLength: 20 })
              .filter((s) => !s.includes('\n'))
              .map((body) => `#${body}`),
            { minLength: 1, maxLength: 8 },
          )
          .map((lines) => lines.join('\n'));
        fc.assert(
          fc.property(arbCommentText, (text) => {
            const result = parseGitignore(text);
            expect(result).toEqual([]);
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given arbitrary `.gitignore` text', () => {
    describe('When parsed', () => {
      it('Then every rule lineNumber falls within [1, sourceLineCount] and is strictly ascending', () => {
        // Arrange + Act + Assert — line numbers are 1-based source positions,
        // not rule indices: skipped (comment/blank) lines leave gaps.
        fc.assert(
          fc.property(arbGitignoreText(), (text) => {
            const result = parseGitignore(text);
            const sourceLineCount = text.split('\n').length;
            let previous = 0;
            for (const rule of result) {
              expect(rule.lineNumber).toBeGreaterThanOrEqual(1);
              expect(rule.lineNumber).toBeLessThanOrEqual(sourceLineCount);
              expect(rule.lineNumber).toBeGreaterThan(previous);
              previous = rule.lineNumber;
            }
          }),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given arbitrary non-empty lines that end in no CR', () => {
    describe('When joined by CRLF and by LF', () => {
      it('Then both texts give the same rules on the same lines', () => {
        // Arrange
        const sut = parseGitignore;
        const arbLine = fc
          .array(fc.constantFrom(' ', '\\', '\r', '\0', '\t', '#', '!', '/', '*', 'a'), {
            minLength: 1,
            maxLength: 8,
          })
          .map((chars) => chars.join(''))
          .filter((line) => !line.endsWith('\r'));
        const plain = (text: string) => sut(text).map(({ compiled: _compiled, ...rule }) => rule);

        // Act + Assert
        fc.assert(
          fc.property(fc.array(arbLine, { maxLength: 8 }), (lines) => {
            expect(plain(lines.join('\r\n'))).toEqual(plain(lines.join('\n')));
          }),
          { numRuns: 200 },
        );
      });
    });
  });

  describe('Given an arbitrary line of spaces, backslashes and letters', () => {
    describe('When read', () => {
      it('Then the pattern is a prefix, only spaces are removed and a second read is a no-op', () => {
        // Arrange
        const sut = patternOfLine;
        const arbLine = fc
          .array(fc.constantFrom(' ', '\\', 'a'), { minLength: 1, maxLength: 12 })
          .map((chars) => chars.join(''));

        // Act + Assert
        fc.assert(
          fc.property(arbLine, (line) => {
            const result = sut(line) as string;
            expect(line.startsWith(result)).toBe(true);
            expect(line.slice(result.length).replaceAll(' ', '')).toBe('');
            expect(sut(result) ?? '').toBe(result);
          }),
          { numRuns: 200 },
        );
      });
    });
  });
});
