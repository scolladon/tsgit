import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../../src/domain/error.js';
import { decodeEscapingInvalid, lossyView } from '../../../../src/domain/objects/encoding.js';
import type { Context } from '../../../../src/ports/context.js';
import { REMOVALS, type Removal } from './raw-name-before-removal-fixtures.js';

/** A letter, any bytes above ASCII or letters, then a byte UTF-8 never holds. */
const rawName = fc
  .array(fc.oneof(fc.integer({ min: 0x61, max: 0x7a }), fc.integer({ min: 0x80, max: 0xff })), {
    maxLength: 4,
  })
  .map((bytes) => decodeEscapingInvalid(Uint8Array.from([0x66, ...bytes, 0xff])));

/** Distinct as git tells them apart, and once decoded: the tracked twins are files of their own. */
const rawNames = fc.uniqueArray(rawName, { minLength: 1, maxLength: 4, selector: lossyView });

const attempt = async ({ run }: Removal, ctx: Context): Promise<void> => {
  try {
    await run(ctx);
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
  }
};

describe('Given any names that are not UTF-8, each beside a tracked and ignored file that has its decoded spelling', () => {
  describe.each(REMOVALS)(
    'When $command is about to remove their directory, unforced',
    (removal) => {
      it('Then every one of them stays', async () => {
        await fc.assert(
          fc.asyncProperty(rawNames, async (names) => {
            // Arrange
            const { ctx, directory } = await removal.seed(names.map(lossyView), 'f*\n');
            for (const name of names) await ctx.fs.writeUtf8(`${directory}/${name}`, 'precious');
            const sut = attempt;

            // Act
            await sut(removal, ctx);

            // Assert
            const left = (await ctx.fs.readdir(directory)).map((entry) => entry.name);
            expect(left).toEqual(expect.arrayContaining(names));
          }),
          { numRuns: 50 },
        );
      });
    },
  );
});
