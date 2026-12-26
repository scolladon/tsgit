import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  finalizePushRefspecs,
  type PushRefspecPlan,
} from '../../../../../src/application/commands/internal/push-refspecs.js';
import type {
  Force,
  ParsedRefspec,
} from '../../../../../src/application/commands/internal/refspec.js';
import { ObjectId, RefName } from '../../../../../src/domain/objects/object-id.js';
import type { Advertisement } from '../../../../../src/domain/protocol/index.js';

const NUM_RUNS = 100;
const OID = ObjectId.from('a'.repeat(40));

// A tiny alphabet makes local heads, advertised refs and claims collide often.
const nameArb = fc
  .tuple(fc.constantFrom('refs/heads/', 'refs/tags/'), fc.stringMatching(/^[a-c]{1,2}$/))
  .map(([prefix, part]) => `${prefix}${part}`);
const headArb = fc.stringMatching(/^[a-c]{1,2}$/).map((part) => RefName.from(`refs/heads/${part}`));
const forceArb: fc.Arbitrary<Force> = fc.constantFrom('force', 'normal');
const claimArb: fc.Arbitrary<ParsedRefspec> = nameArb.map((dst) => ({
  force: 'normal',
  src: 'refs/heads/src',
  dst,
  isDelete: false,
}));
const advertisementArb: fc.Arbitrary<Advertisement> = fc
  .array(nameArb, { maxLength: 6 })
  .map((names) => ({ capabilities: [], refs: names.map((name) => ({ name, id: OID })) }));

const planOf = (force: Force): PushRefspecPlan => ({
  kind: 'matching',
  force,
  refspecs: [],
  written: [],
});

describe('finalizePushRefspecs properties', () => {
  describe('Given an arbitrary matching plan, local heads, advertisement and claims', () => {
    describe('When finalizePushRefspecs expands it', () => {
      it('Then every expansion is a local head the peer advertises under refs/heads/ and no claim names it', () => {
        // Arrange
        const sut = finalizePushRefspecs;

        // Act + Assert
        fc.assert(
          fc.property(
            forceArb,
            fc.array(claimArb, { maxLength: 4 }),
            advertisementArb,
            fc.array(headArb, { maxLength: 6 }),
            (force, claims, adv, heads) => {
              const result = sut(planOf(force), claims, adv, heads).slice(claims.length);
              const advertised = new Set(adv.refs.map((ref) => ref.name));
              const claimed = new Set(claims.map((claim) => claim.dst));
              for (const expansion of result) {
                expect(heads).toContain(expansion.dst);
                expect(advertised.has(expansion.dst)).toBe(true);
                expect(claimed.has(expansion.dst)).toBe(false);
              }
            },
          ),
          { numRuns: NUM_RUNS },
        );
      });

      it('Then the result is the claims followed by every advertised, unclaimed local head in local order', () => {
        // Arrange
        const sut = finalizePushRefspecs;

        // Act + Assert
        fc.assert(
          fc.property(
            forceArb,
            fc.array(claimArb, { maxLength: 4 }),
            advertisementArb,
            fc.array(headArb, { maxLength: 6 }),
            (force, claims, adv, heads) => {
              const advertised = new Set(adv.refs.map((ref) => ref.name));
              const claimed = new Set(claims.map((claim) => claim.dst));
              const expected = heads
                .filter((head) => advertised.has(head) && !claimed.has(head))
                .map((head) => ({
                  force,
                  src: head,
                  dst: head,
                  isDelete: false,
                  origin: 'listed',
                }));
              expect(sut(planOf(force), claims, adv, heads)).toEqual([...claims, ...expected]);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      });

      it('Then every expansion carries the plan force', () => {
        // Arrange
        const sut = finalizePushRefspecs;

        // Act + Assert
        fc.assert(
          fc.property(
            forceArb,
            advertisementArb,
            fc.array(headArb, { maxLength: 6 }),
            (force, adv, heads) => {
              const result = sut(planOf(force), [], adv, heads);
              expect(result.every((expansion) => expansion.force === force)).toBe(true);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      });

      it('Then the result starts with the explicit entries, in order', () => {
        // Arrange
        const sut = finalizePushRefspecs;

        // Act + Assert
        fc.assert(
          fc.property(
            forceArb,
            fc.array(claimArb, { maxLength: 4 }),
            advertisementArb,
            fc.array(headArb, { maxLength: 6 }),
            (force, claims, adv, heads) => {
              const result = sut(planOf(force), claims, adv, heads);
              expect(result.slice(0, claims.length)).toEqual(claims);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      });
    });

    describe('When one more claim is added', () => {
      it('Then no expansion appears that was not there before', () => {
        // Arrange
        const sut = finalizePushRefspecs;

        // Act + Assert
        fc.assert(
          fc.property(
            forceArb,
            fc.array(claimArb, { maxLength: 4 }),
            claimArb,
            advertisementArb,
            fc.array(headArb, { maxLength: 6 }),
            (force, claims, extra, adv, heads) => {
              const before = sut(planOf(force), claims, adv, heads).slice(claims.length);
              const after = sut(planOf(force), [...claims, extra], adv, heads).slice(
                claims.length + 1,
              );
              for (const expansion of after) {
                expect(before).toContainEqual(expansion);
              }
            },
          ),
          { numRuns: NUM_RUNS },
        );
      });
    });
  });
});
