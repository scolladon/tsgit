import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { isUnsafeSubmoduleName } from '../../../../src/domain/submodule/name.js';
import { parseGitfilePointer } from '../../../../src/domain/worktree/gitfile.js';
import { arbNameWithControlChar } from './arbitraries.js';

/** A safe name ending in a letter, then a run of CR and LF. */
const arbNameAndLineEnd = (): fc.Arbitrary<{ readonly body: string; readonly end: string }> =>
  fc.record({
    body: arbNameWithControlChar().map((name) => `${name}z`),
    end: fc.array(fc.constantFrom('\r', '\n'), { maxLength: 4 }).map((parts) => parts.join('')),
  });

describe('isUnsafeSubmoduleName properties', () => {
  describe('Given a safe name with a control character other than NUL put inside a segment', () => {
    describe('When checked', () => {
      it('Then it stays safe', () => {
        // Arrange
        const sut = isUnsafeSubmoduleName;
        // Act + Assert
        fc.assert(
          fc.property(arbNameWithControlChar(), (name) => {
            expect(sut(name)).toBe(false);
          }),
          { numRuns: 100 },
        );
      });
    });

    describe('When the pointer to it is read back', () => {
      it('Then only its final run of CR and LF is lost', () => {
        // Arrange
        const sut = parseGitfilePointer;
        // Act + Assert
        fc.assert(
          fc.property(arbNameAndLineEnd(), ({ body, end }) => {
            expect(sut(`gitdir: ${body}${end}\n`)).toEqual({ kind: 'ok', path: body });
          }),
          { numRuns: 100 },
        );
      });
    });
  });

  describe('Given a safe name with a NUL put anywhere', () => {
    describe('When checked', () => {
      it('Then it is unsafe', () => {
        // Arrange
        const sut = isUnsafeSubmoduleName;
        // Act + Assert
        fc.assert(
          fc.property(arbNameWithControlChar(), fc.nat(), (name, seed) => {
            const at = seed % (name.length + 1);
            expect(sut(`${name.slice(0, at)}\0${name.slice(at)}`)).toBe(true);
          }),
          { numRuns: 100 },
        );
      });
    });
  });
});
