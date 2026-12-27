import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRefStore } from '../../../../src/application/primitives/ref-store.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext, withNameLimit, withoutRawBytes } from './fixtures.js';

const ID = 'a'.repeat(40) as ObjectId;
const LONGEST_TAIL = 30_000;

const packedContext = async (name: string): Promise<Context> => {
  const ctx = await buildSeededContext();
  await ctx.fs.write(`${ctx.layout.gitDir}/packed-refs`, encodeEscaped(`${ID} ${name}\n`));
  return ctx;
};

describe('Given a packed name of any shape, on a file system with a longest component', () => {
  describe('When it is resolved as a listed name', () => {
    it('Then it holds the value the list shows', async () => {
      // Arrange
      const component = fc
        .record({ length: fc.integer({ min: 1, max: 400 }), isRaw: fc.boolean() })
        .map(({ length, isRaw }) => `${'x'.repeat(length)}${isRaw ? '\uDCFF' : ''}`);
      const names = fc
        .array(component, { minLength: 1, maxLength: 5 })
        .map((components) => `refs/heads/${components.join('/')}`);

      // Act + Assert
      await fc.assert(
        fc.asyncProperty(names, async (name) => {
          const sut = createRefStore(withNameLimit(await packedContext(name)));
          const result = await sut.resolveListed(name as RefName);
          expect(await sut.listRefs('refs/' as RefName)).toEqual([{ name, value: result }]);
        }),
        { numRuns: 100 },
      );
    });
  });
});

describe('Given a packed name of any depth on either side of a byte that is not UTF-8', () => {
  describe('When it is resolved, with or without a regular file above that byte', () => {
    it('Then the file hides it, and nothing else does', async () => {
      // Arrange
      const depths = fc.record({
        above: fc.integer({ min: 1, max: 8 }),
        below: fc.integer({ min: 0, max: LONGEST_TAIL }),
        isBlocked: fc.boolean(),
      });

      // Act + Assert
      await fc.assert(
        fc.asyncProperty(depths, async ({ above, below, isBlocked }) => {
          const parent = `refs/heads${'/d'.repeat(above)}`;
          const name = `${parent}/\uDCFF${'/a'.repeat(below)}`;
          const ctx = withoutRawBytes(await packedContext(name));
          if (isBlocked) await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${parent}`, `${ID}\n`);
          const sut = createRefStore(ctx);
          const result = await sut.resolveDirect(name as RefName);
          expect(result).toEqual(isBlocked ? { kind: 'missing' } : { kind: 'direct', id: ID });
        }),
        { numRuns: 100, endOnFailure: true },
      );
    });
  });
});
