/** `stash.pop` over a stash git made, which can hold names that are not UTF-8. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  applyAutostash,
  stashApply,
  stashList,
  stashPop,
  stashPush,
} from '../../../../src/application/commands/stash.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
import type { ObjectId } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { readingRawAsDecoded } from '../primitives/fixtures.js';
import { seedStash } from './raw-name-before-removal-fixtures.js';
import { type StashParts, stageAt, storeStash, writeStash } from './raw-stash-fixtures.js';
import { workPath } from './submodule-fixtures.js';

const RAW = 'd/f\uDCE9';

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return (error as TsgitError).data;
  }
  return expect.unreachable();
};

const stashedIn = async (ctx: Context): Promise<ReadonlyArray<ObjectId>> =>
  (await stashList(ctx)).entries.map(({ stash }) => stash);

const REFUSED: ReadonlyArray<{
  readonly given: string;
  readonly tracked: ReadonlyArray<string>;
  readonly parts: StashParts;
}> = [
  { given: 'an untracked raw file', tracked: ['b'], parts: { untracked: { [RAW]: 'p' } } },
  {
    given: 'an untracked raw file and an untracked plain one',
    tracked: ['b'],
    parts: { untracked: { [RAW]: 'p', 'd/new': 'p' } },
  },
  {
    given: 'an untracked file below a raw directory',
    tracked: ['b'],
    parts: { untracked: { 'n\uDCE9/x': 'p' } },
  },
  {
    given: 'an edit of a tracked raw file',
    tracked: ['b', 'f\uDCE9'],
    parts: { working: { [RAW]: 'p' } },
  },
  {
    given: 'a staged new raw file',
    tracked: ['b'],
    parts: { working: { [RAW]: 'p' }, index: { [RAW]: 'p' } },
  },
];

describe('stashPop over names that are not UTF-8', () => {
  describe.each(REFUSED)(
    'Given a stash that holds $given beside a plain edit',
    ({ tracked, parts }) => {
      const seed = async () => {
        const ctx = await seedStash(tracked);
        const edited = { ...parts, working: { ...parts.working, 'keep/a': 'edited' } };
        return { ctx, stash: await storeStash(ctx, edited) };
      };

      describe.each([{ restoreIndex: false }, { restoreIndex: true }])(
        'When it is popped, restoring the index: $restoreIndex',
        (input) => {
          it('Then it refuses before any write and keeps the stash', async () => {
            // Arrange
            const { ctx, stash } = await seed();
            const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
            const sut = stashPop;

            // Act
            const result = await refusalOf(() => sut(ctx, input));

            // Assert
            expect(result).toStrictEqual({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'stash',
              reason: 'the stash holds a path that is not UTF-8, which pop would drop unrestored',
            });
            expect(await stashedIn(ctx)).toEqual([stash]);
            expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(before);
            expect(await ctx.fs.readUtf8(workPath(ctx, 'keep/a'))).toBe('a');
          });
        },
      );

      describe('When it is applied', () => {
        it('Then the rest is restored and the stash stays', async () => {
          // Arrange
          const { ctx, stash } = await seed();
          const sut = stashApply;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.kind).toBe('applied');
          expect(await ctx.fs.readUtf8(workPath(ctx, 'keep/a'))).toBe('edited');
          expect(await stashedIn(ctx)).toEqual([stash]);
        });
      });

      describe('When a command gives it back as its autostash', () => {
        it('Then it is kept in the stash list', async () => {
          // Arrange
          const ctx = await seedStash(tracked);
          const stash = await writeStash(ctx, parts);
          const sut = applyAutostash;

          // Act
          await sut(ctx, stash);

          // Assert
          expect(await stashedIn(ctx)).toEqual([stash]);
        });
      });
    },
  );

  describe('Given a stash that makes a raw file executable, the file on disk not being so', () => {
    describe('When it is popped', () => {
      it('Then it refuses, for the mode would be lost', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        await ctx.fs.writeUtf8(workPath(ctx, RAW), '#!x');
        await storeStash(ctx, { working: { [RAW]: '#!x' } });
        const sut = stashPop;

        // Act
        const result = await refusalOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      });
    });
  });

  describe('Given a stash that turns a raw file into a link to its own content', () => {
    describe('When it is popped', () => {
      it('Then it refuses, for the link would be lost', async () => {
        // Arrange
        const ctx = await seedStash(['b', 'f\uDCE9']);
        await storeStash(ctx, { working: { [RAW]: '->tracked' } });
        const sut = stashPop;

        // Act
        const result = await refusalOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      });
    });
  });

  describe('Given a stash that edits a plain file beside a raw file of its base', () => {
    describe('When it is popped after the raw file changed', () => {
      it('Then the plain edit comes back, for the stash does not alone hold the raw file', async () => {
        // Arrange
        const ctx = await seedStash(['b', 'f\uDCE9']);
        await storeStash(ctx, { working: { 'd/b': 'edited' } });
        await ctx.fs.writeUtf8(workPath(ctx, RAW), 'later');
        const sut = stashPop;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('applied');
        expect(await ctx.fs.readUtf8(workPath(ctx, 'd/b'))).toBe('edited');
        expect(await ctx.fs.readUtf8(workPath(ctx, RAW))).toBe('later');
        expect(await stashedIn(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a file system that reads a raw name as its U+FFFD spelling, which a real file has', () => {
    describe('When a stash that holds the raw file is popped', () => {
      it('Then it refuses, for the real file is another one', async () => {
        // Arrange
        const ctx = await seedStash(['f\uFFFD']);
        await storeStash(ctx, { working: { [RAW]: 'tracked' } });
        const sut = stashPop;

        // Act
        const result = await refusalOf(() => sut(readingRawAsDecoded(ctx)));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
      });
    });
  });

  describe('Given a stash whose raw path is the one of its base', () => {
    describe('When it is popped', () => {
      it('Then the plain edit comes back and the stash goes', async () => {
        // Arrange
        const ctx = await seedStash(['b', 'f\uDCE9']);
        await storeStash(ctx, { working: { 'keep/a': 'edited' } });
        const sut = stashPop;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('applied');
        expect(await ctx.fs.readUtf8(workPath(ctx, 'keep/a'))).toBe('edited');
        expect(await stashedIn(ctx)).toEqual([]);
      });
    });
  });

  describe.each([
    { given: 'a new raw file', tracked: ['b'] },
    { given: 'an edit of a tracked raw file', tracked: ['b', 'f\uDCE9'] },
  ])('Given $given staged and on disk beside a plain edit, pushed here', ({ tracked }) => {
    const seedPushed = async (): Promise<Context> => {
      const ctx = await seedStash(tracked);
      await stageAt(ctx, RAW, 'staged');
      await ctx.fs.writeUtf8(workPath(ctx, RAW), 'staged');
      await ctx.fs.writeUtf8(workPath(ctx, 'keep/a'), 'edited');
      await stashPush(ctx, {});
      return ctx;
    };

    describe('When it is popped', () => {
      it('Then the plain edit comes back, for the raw file never left the disk', async () => {
        // Arrange
        const ctx = await seedPushed();
        const sut = stashPop;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.kind).toBe('applied');
        expect(await ctx.fs.readUtf8(workPath(ctx, 'keep/a'))).toBe('edited');
        expect(await ctx.fs.readUtf8(workPath(ctx, RAW))).toBe('staged');
      });
    });

    describe('When it is popped after the raw file changed', () => {
      it('Then it refuses and keeps the stash', async () => {
        // Arrange
        const ctx = await seedPushed();
        await ctx.fs.writeUtf8(workPath(ctx, RAW), 'later');
        const sut = stashPop;

        // Act
        const result = await refusalOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
        expect(await stashedIn(ctx)).toHaveLength(1);
      });
    });
  });

  describe('Given a stash whose index part alone holds a new raw file', () => {
    describe('When it is popped without its index', () => {
      it('Then it refuses and keeps the stash', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        const stash = await storeStash(ctx, { index: { [RAW]: 'p' } });
        const sut = stashPop;

        // Act
        const result = await refusalOf(() => sut(ctx));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
        expect(await stashedIn(ctx)).toEqual([stash]);
      });
    });

    describe('When it is popped with its index', () => {
      it('Then the index holds the file again', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        await storeStash(ctx, { index: { [RAW]: 'p' } });
        const sut = stashPop;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect((await readIndex(ctx)).entries.map(escapedPathOf)).toContain(RAW);
      });
    });
  });

  describe('Given any mix of plain and raw files in the parts of a stash', () => {
    describe('When it is popped', () => {
      it('Then no raw file it alone holds is dropped', async () => {
        const files = fc.dictionary(
          fc.constantFrom('d/x', 'd/f\uDCE9', 'd/f\uFFFD', 'n\uDCE9/x', 'd/b'),
          fc.constantFrom('p', 'q'),
        );
        await fc.assert(
          fc.asyncProperty(files, files, async (working, untracked) => {
            // Arrange
            const ctx = await seedStash(['b', 'f\uDCE9']);
            const stash = await storeStash(ctx, { working, untracked });
            const isRaw = (path: string): boolean => path.includes('\uDCE9');
            const holdsRaw = [...Object.keys(working), ...Object.keys(untracked)].some(isRaw);
            const sut = stashPop;

            // Act
            try {
              await sut(ctx);
            } catch {
              // A refusal keeps the stash, which is what the assertion reads.
            }

            // Assert
            if (holdsRaw) expect(await stashedIn(ctx)).toEqual([stash]);
          }),
          { numRuns: 60, seed: 4 },
        );
      });
    });
  });
});
