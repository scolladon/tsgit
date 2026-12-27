import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TsgitError } from '../../../../src/domain/error.js';
import { decodeEscapingInvalid, lossyView } from '../../../../src/domain/objects/encoding.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  MERGE,
  onDiskIn,
  REMOVALS,
  type Removal,
  STASH,
  seedStash,
  stashedUntracked,
} from './raw-name-before-removal-fixtures.js';
import { workPath } from './submodule-fixtures.js';

/** A letter, any bytes above ASCII or letters, then a byte UTF-8 never holds. */
const rawName = fc
  .array(fc.oneof(fc.integer({ min: 0x61, max: 0x7a }), fc.integer({ min: 0x80, max: 0xff })), {
    maxLength: 4,
  })
  .map((bytes) => decodeEscapingInvalid(Uint8Array.from([0x66, ...bytes, 0xff])));

/** Distinct as git tells them apart, and once decoded: the tracked twins are files of their own. */
const rawNames = fc.uniqueArray(rawName, { minLength: 1, maxLength: 4, selector: lossyView });

const attempt = async ({ run }: Pick<Removal, 'run'>, ctx: Context): Promise<void> => {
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

describe('Given any tracked names that are not UTF-8 in an ignored directory, or real files that spell them once decoded', () => {
  describe.each([...REMOVALS, MERGE])(
    'When $command is about to remove their directory, unforced',
    (removal) => {
      it('Then every edited one of them stays, and every real file that has a decoded spelling', async () => {
        await fc.assert(
          fc.asyncProperty(rawNames, fc.boolean(), async (names, ignored) => {
            // Arrange
            const { ctx, directory } = await removal.seed(['b', ...names], ignored ? '/d/\n' : '');
            const files = ignored ? names : names.map(lossyView);
            for (const file of files) await ctx.fs.writeUtf8(`${directory}/${file}`, 'precious');
            const sut = attempt;

            // Act
            await sut(removal, ctx);

            // Assert
            const left = (await ctx.fs.readdir(directory)).map((entry) => entry.name);
            expect(left).toEqual(expect.arrayContaining(files));
          }),
          { numRuns: 50 },
        );
      });
    },
  );
});

describe('Given any names that are not UTF-8 as ignore patterns, and untracked files that really have their decoded spelling', () => {
  describe.each([...REMOVALS, MERGE])(
    'When $command is about to remove their directory, unforced',
    (removal) => {
      it('Then every one of them stays', async () => {
        await fc.assert(
          fc.asyncProperty(rawNames, async (names) => {
            // Arrange
            const { ctx, directory } = await removal.seed(['b'], `${names.join('\n')}\n`);
            const files = names.map(lossyView);
            for (const file of files) await ctx.fs.writeUtf8(`${directory}/${file}`, 'precious');
            const sut = attempt;

            // Act
            await sut(removal, ctx);

            // Assert
            const left = (await ctx.fs.readdir(directory)).map((entry) => entry.name);
            expect(left).toEqual(expect.arrayContaining(files));
          }),
          { numRuns: 50 },
        );
      });
    },
  );
});

describe('Given any mix of untracked raw names and of real files that spell a tracked raw name', () => {
  describe('When stash.push saves the untracked files', () => {
    it('Then each one is on disk or in the stash', async () => {
      await fc.assert(
        fc.asyncProperty(rawNames, fc.boolean(), async (names, untrackedRaw) => {
          // Arrange
          const ctx = await seedStash(untrackedRaw ? names.map(lossyView) : names);
          const files = untrackedRaw ? names : names.map(lossyView);
          for (const file of files) await ctx.fs.writeUtf8(workPath(ctx, `d/${file}`), 'precious');
          const sut = attempt;

          // Act
          await sut(STASH, ctx);

          // Assert
          const held = [...(await onDiskIn(ctx, 'd')), ...(await stashedUntracked(ctx))];
          expect(held).toEqual(expect.arrayContaining(files));
        }),
        { numRuns: 50 },
      );
    });
  });
});
