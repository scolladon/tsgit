import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  type LocalPushRefs,
  matchPushSource,
} from '../../../../../src/application/commands/internal/push-explicit-match.js';
import { parseRefspec } from '../../../../../src/application/commands/internal/refspec.js';

const NUM_RUNS = 100;

const componentArb = fc.stringMatching(/^[a-z]{1,6}$/);
const prefixArb = fc.constantFrom('refs/heads/', 'refs/tags/', 'refs/remotes/', 'refs/');
const nameArb = fc.tuple(prefixArb, componentArb).map(([prefix, part]) => `${prefix}${part}`);
const holdersArb = fc.subarray(['refs/heads/', 'refs/tags/', 'refs/remotes/'], { minLength: 1 });
const namesArb = fc.array(nameArb, { maxLength: 8 });
// A two-letter alphabet makes the written source collide with the names often,
// so matched, ambiguous and fallback verdicts all occur.
const collidingComponentArb = fc.stringMatching(/^[ab]{1,2}$/);
const collidingNamesArb = fc.uniqueArray(
  fc.tuple(prefixArb, collidingComponentArb).map(([prefix, part]) => `${prefix}${part}`),
  { maxLength: 8 },
);

const verdict = (written: string, names: ReadonlyArray<string>) => {
  const local: LocalPushRefs = { names, symrefs: new Map() };
  return matchPushSource(`${written}:x`, parseRefspec(`${written}:x`), local);
};

describe('matchPushSource properties', () => {
  describe('Given a verdict that found a ref or found two', () => {
    describe('When a one-level ref of the same name is added', () => {
      it('Then the verdict does not change', () => {
        // Arrange
        const sut = verdict;

        // Act + Assert
        fc.assert(
          fc.property(componentArb, namesArb, holdersArb, (written, names, holders) => {
            const found = [...names, ...holders.map((prefix) => `${prefix}${written}`)];
            const before = sut(written, found);
            expect(sut(written, [...found, `refs/${written}`])).toEqual(before);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });

  describe('Given a branch of a name', () => {
    describe('When a tag of the same name is added', () => {
      it('Then the source is ambiguous', () => {
        // Arrange
        const sut = verdict;

        // Act + Assert
        fc.assert(
          fc.property(componentArb, namesArb, (written, names) => {
            const withBoth = [...names, `refs/heads/${written}`, `refs/tags/${written}`];
            expect(sut(written, withBoth)).toEqual({ kind: 'ambiguous', src: written });
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });

  describe('Given the local refs in any order', () => {
    describe('When a source is matched', () => {
      it('Then the verdict does not depend on the order', () => {
        // Arrange
        const sut = verdict;

        // Act + Assert
        fc.assert(
          fc.property(collidingComponentArb, collidingNamesArb, (written, names) => {
            expect(sut(written, [...names].reverse())).toEqual(sut(written, names));
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
