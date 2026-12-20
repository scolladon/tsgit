import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { IndexEntry } from '../../../../src/domain/git-index/index-entry.js';
import { indexPathKey } from '../../../../src/domain/git-index/index-path-key.js';
import {
  isStageZero,
  rewriteStageZero,
  type StageZeroEntry,
} from '../../../../src/domain/git-index/stage-zero-rewrite.js';
import { arbIndexEntry } from './arbitraries.js';

const NUM_RUNS = 100;

const asStageZero = (entry: IndexEntry): StageZeroEntry => ({
  ...entry,
  flags: { ...entry.flags, stage: 0 },
});

interface Scenario {
  readonly read: ReadonlyArray<IndexEntry>;
  readonly keepMask: ReadonlyArray<boolean>;
  readonly resolving: ReadonlyArray<IndexEntry>;
}

const arbScenario = (): fc.Arbitrary<Scenario> =>
  fc.record({
    read: fc.array(arbIndexEntry(), { maxLength: 12 }),
    keepMask: fc.array(fc.boolean(), { maxLength: 12 }),
    resolving: fc.array(arbIndexEntry(), { maxLength: 4 }),
  });

const run = (scenario: Scenario) => {
  const output: StageZeroEntry[] = [];
  const result = rewriteStageZero(scenario.read, (merged) => {
    const kept = merged.filter((_, index) => scenario.keepMask[index] ?? false);
    output.push(...kept, ...scenario.resolving.map(asStageZero));
    return output;
  });
  const resolved = new Set(output.map(indexPathKey));
  const unmerged = scenario.read.filter((entry) => !isStageZero(entry));
  return { result, output, resolved, unmerged };
};

describe('rewriteStageZero properties', () => {
  describe('Given any index and any rewrite', () => {
    describe('When rewritten', () => {
      it('Then every unmerged entry of an unresolved path is in the result once', () => {
        fc.assert(
          fc.property(arbScenario(), (scenario) => {
            // Arrange
            const sut = run;

            // Act
            const { result, resolved, unmerged } = sut(scenario);

            // Assert
            for (const entry of unmerged.filter((e) => !resolved.has(indexPathKey(e)))) {
              expect(result.filter((candidate) => candidate === entry)).toHaveLength(1);
            }
          }),
          { numRuns: NUM_RUNS },
        );
      });

      it('Then no unmerged entry of a resolved path is in the result', () => {
        fc.assert(
          fc.property(arbScenario(), (scenario) => {
            // Arrange
            const sut = run;

            // Act
            const { result, resolved } = sut(scenario);

            // Assert
            const leftover = result.filter((e) => !isStageZero(e) && resolved.has(indexPathKey(e)));
            expect(leftover).toEqual([]);
          }),
          { numRuns: NUM_RUNS },
        );
      });

      it('Then the stage-0 part of the result is the rewrite output, in order', () => {
        fc.assert(
          fc.property(arbScenario(), (scenario) => {
            // Arrange
            const sut = run;

            // Act
            const { result, output } = sut(scenario);

            // Assert
            expect(result.filter(isStageZero)).toEqual(output);
          }),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
