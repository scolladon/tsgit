import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRefStore } from '../../../../src/application/primitives/ref-store.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';
import { buildSeededContext } from './fixtures.js';

const ID = 'a'.repeat(40) as ObjectId;
const LONG_TAIL = 30_000;
const SEED = 20_260_101;

/** Resolves a packed name, with a regular file at `blocker` when one is given. */
const resolvePackedName = async (name: string, blocker?: string) => {
  const ctx = await buildSeededContext();
  await ctx.fs.write(`${ctx.layout.gitDir}/packed-refs`, encodeEscaped(`${ID} ${name}\n`));
  if (blocker !== undefined) await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${blocker}`, `${ID}\n`);
  return createRefStore(ctx).resolveDirect(name as RefName);
};

describe('Given a packed name with many components after a byte that is not UTF-8', () => {
  describe('When it is resolved', () => {
    it.each([
      { label: 'a long tail', tail: '/a'.repeat(LONG_TAIL) },
      { label: 'a long tail of raw components', tail: '/\uDCFF'.repeat(LONG_TAIL) },
    ])('Then $label is answered by its packed id', async ({ tail }) => {
      // Arrange
      const sut = resolvePackedName;

      // Act
      const result = await sut(`refs/heads/d/\uDCFF${tail}`);

      // Assert
      expect(result).toEqual({ kind: 'direct', id: ID });
    });

    it('Then a regular file above the first such byte still hides it', async () => {
      // Arrange
      const sut = resolvePackedName;

      // Act
      const result = await sut(`refs/heads/d/\uDCFF${'/a'.repeat(LONG_TAIL)}`, 'refs/heads/d');

      // Assert
      expect(result).toEqual({ kind: 'missing' });
    });

    it('Then any depth on either side of the byte gives the same two answers', async () => {
      // Arrange
      const sut = resolvePackedName;
      const depths = fc.record({
        above: fc.integer({ min: 1, max: 8 }),
        below: fc.integer({ min: 0, max: LONG_TAIL }),
        isBlocked: fc.boolean(),
      });

      // Act + Assert
      await fc.assert(
        fc.asyncProperty(depths, async ({ above, below, isBlocked }) => {
          const parent = `refs/heads${'/d'.repeat(above)}`;
          const name = `${parent}/\uDCFF${'/a'.repeat(below)}`;
          const result = await sut(name, isBlocked ? parent : undefined);
          expect(result).toEqual(isBlocked ? { kind: 'missing' } : { kind: 'direct', id: ID });
        }),
        { seed: SEED, numRuns: 25 },
      );
    });
  });
});
