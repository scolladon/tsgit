import { describe, expect, it } from 'vitest';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { refuseReplacedRaw } from '../../../../src/application/commands/internal/stash-raw-names.js';
import { stashPush } from '../../../../src/application/commands/stash.js';
import { stage0Entry } from '../../../../src/application/primitives/internal/synthetic-index-entry.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { EscapedFlatTree } from '../../../../src/domain/diff/flat-tree.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { readingRawAsDecoded } from '../primitives/fixtures.js';
import {
  onDiskIn,
  replaceIndexEntries,
  seedStash,
  stashedUntracked,
  trackRaw,
} from './raw-name-before-removal-fixtures.js';
import { SUBMODULE_AUTHOR, workPath } from './submodule-fixtures.js';

const RAW = 'f\uDCE9';
const SOME_COMMIT = 'c'.repeat(40) as ObjectId;

/** What a refused push leaves alone. */
const stateOf = async (ctx: Context) => ({
  index: await ctx.fs.read(`${ctx.layout.gitDir}/index`),
  hasStash: await ctx.fs.exists(`${ctx.layout.gitDir}/refs/stash`),
  objects: (await ctx.fs.readdir(`${ctx.layout.gitDir}/objects`)).length,
});

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return (error as TsgitError).data;
  }
  return expect.unreachable();
};

const CANNOT_SAVE = [
  { given: 'an untracked raw file', tracked: ['b'], raw: RAW },
  { given: 'one beside its tracked U+FFFD spelling', tracked: ['f\uFFFD'], raw: RAW },
  { given: 'one in an untracked raw directory', tracked: ['b'], raw: `n\uDCE8/${RAW}` },
  { given: 'a plain file in an untracked raw directory', tracked: ['b'], raw: 'n\uDCE8/x' },
  {
    given: 'an untracked file in a tracked raw directory',
    tracked: ['n\uDCE8/y'],
    raw: 'n\uDCE8/x',
  },
];

describe('stashPush over names that are not UTF-8', () => {
  describe.each(CANNOT_SAVE)('Given $given', ({ tracked, raw }) => {
    describe('When push would have to save it', () => {
      it('Then it refuses before any write', async () => {
        // Arrange
        const ctx = await seedStash(tracked);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${raw}`), 'precious');
        await ctx.fs.writeUtf8(workPath(ctx, 'keep/a'), 'edited');
        const before = await stateOf(ctx);
        const sut = stashPush;

        // Act
        const result = await refusalOf(() => sut(ctx, { includeUntracked: true }));

        // Assert
        expect(result).toStrictEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'stash',
          reason: 'an untracked path holds a byte that is not UTF-8',
        });
        expect(await stateOf(ctx)).toStrictEqual(before);
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${raw}`))).toBe('precious');
      });
    });

    describe('When push leaves untracked files alone', () => {
      it('Then it saves the rest and keeps that file', async () => {
        // Arrange
        const ctx = await seedStash(tracked);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${raw}`), 'precious');
        await ctx.fs.writeUtf8(workPath(ctx, 'keep/a'), 'edited');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${raw}`))).toBe('precious');
      });
    });
  });

  describe.each([
    { given: 'a tracked raw file', tracked: ['b', RAW], onDisk: RAW, ignore: '' },
    {
      given: 'a file in a tracked raw directory',
      tracked: ['n\uDCE8/y'],
      onDisk: 'n\uDCE8/y',
      ignore: '',
    },
    {
      given: 'an untracked raw file in an ignored directory',
      tracked: ['b'],
      onDisk: `i/${RAW}`,
      ignore: 'i/\n',
    },
  ])('Given $given and another untracked file', ({ tracked, onDisk, ignore }) => {
    describe('When push saves the untracked files', () => {
      it('Then it saves that other file alone', async () => {
        // Arrange
        const ctx = await seedStash(tracked, ignore);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${onDisk}`), 'kept');
        await ctx.fs.writeUtf8(workPath(ctx, 'd/plain'), 'saved');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await stashedUntracked(ctx)).toStrictEqual(['plain']);
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${onDisk}`))).toBe('kept');
      });
    });
  });

  describe('Given an empty raw directory and another untracked file', () => {
    describe('When push saves the untracked files', () => {
      it('Then the directory holds nothing to save', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        await ctx.fs.mkdir(workPath(ctx, `d/${RAW}`));
        await ctx.fs.writeUtf8(workPath(ctx, 'd/plain'), 'saved');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await stashedUntracked(ctx)).toStrictEqual(['plain']);
      });
    });
  });

  describe('Given a real U+FFFD file beside a tracked raw name that decodes to it', () => {
    describe('When push saves the untracked files', () => {
      it('Then the stash holds the file', async () => {
        // Arrange
        const ctx = await seedStash(['b', RAW]);
        await ctx.fs.writeUtf8(workPath(ctx, 'd/f\uFFFD'), 'precious');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await stashedUntracked(ctx)).toStrictEqual(['f\uFFFD']);
        expect(await onDiskIn(ctx, 'd')).not.toContain('f\uFFFD');
      });
    });
  });

  describe('Given an untracked file really named with U+FFFD, which an ignore pattern that is not UTF-8 decodes to', () => {
    describe('When push saves the untracked files', () => {
      it('Then the stash holds the file', async () => {
        // Arrange
        const ctx = await seedStash(['b'], `${RAW}\n`);
        await ctx.fs.writeUtf8(workPath(ctx, 'd/f\uFFFD'), 'precious');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await stashedUntracked(ctx)).toStrictEqual(['f\uFFFD']);
      });
    });
  });

  describe('Given an edited raw file the index tracks below a directory that HEAD holds as a file', () => {
    const seedReplacedFile = async (): Promise<Context> => {
      const ctx = await seedStash(['b']);
      await ctx.fs.rm(workPath(ctx, 'keep/a'));
      await ctx.fs.mkdir(workPath(ctx, 'keep/a'));
      await ctx.fs.writeUtf8(workPath(ctx, 'keep/a/x'), 'x');
      await add(ctx, ['.']);
      await trackRaw(ctx, [RAW], 'keep/a');
      await ctx.fs.writeUtf8(workPath(ctx, `keep/a/${RAW}`), 'edited');
      return ctx;
    };

    describe.each([{ keepIndex: false }, { keepIndex: true }])(
      'When push would reset that directory to the file, $keepIndex kept index',
      ({ keepIndex }) => {
        it('Then it refuses, for the stash cannot hold the edit', async () => {
          // Arrange
          const ctx = await seedReplacedFile();
          const sut = stashPush;

          // Act
          const result = await refusalOf(() => sut(ctx, { keepIndex }));

          // Assert
          expect(result).toStrictEqual({
            code: 'UNSUPPORTED_OPERATION',
            operation: 'stash',
            reason: 'a tracked path that holds a byte that is not UTF-8 would be replaced',
          });
          expect(await ctx.fs.readUtf8(workPath(ctx, `keep/a/${RAW}`))).toBe('edited');
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/refs/stash`)).toBe(false);
        });
      },
    );
  });

  describe('Given a real U+FFFD directory a tracked raw one decodes to, holding an untracked file alone', () => {
    describe('When push saves the untracked files', () => {
      it('Then the directory goes with its file', async () => {
        // Arrange
        const ctx = await seedStash(['b', 'n\uDCE8/y']);
        await ctx.fs.writeUtf8(workPath(ctx, 'd/n\uFFFD/p'), 'saved');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await onDiskIn(ctx, 'd')).toStrictEqual(['b']);
      });
    });
  });

  describe('Given a tracked raw file on disk and a staged edit in another directory', () => {
    describe('When push runs', () => {
      it('Then it saves the edit and leaves the raw file', async () => {
        // Arrange
        const ctx = await seedStash(['b', RAW]);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${RAW}`), 'kept');
        await ctx.fs.writeUtf8(workPath(ctx, 'keep/a'), 'staged');
        await add(ctx, ['keep/a']);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${RAW}`))).toBe('kept');
      });
    });
  });

  describe('Given a raw file the index alone holds below a directory that HEAD holds as a file', () => {
    describe('When push resets that directory to the file', () => {
      it('Then it saves, for nothing on disk is lost', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        await ctx.fs.rm(workPath(ctx, 'keep/a'));
        await ctx.fs.writeUtf8(workPath(ctx, 'keep/a/x'), 'x');
        await add(ctx, ['.']);
        await trackRaw(ctx, [RAW], 'keep/a');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.readUtf8(workPath(ctx, 'keep/a'))).toBe('a');
      });
    });
  });

  describe('Given a raw file below a submodule HEAD records, which the index holds as a directory', () => {
    describe('When push runs', () => {
      it('Then it saves, for a submodule replaces no directory', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        const { entries } = await readIndex(ctx);
        const others = entries.filter((entry) => entry.path !== 'keep/a');
        const gitlink = stage0Entry('keep/a' as FilePath, SOME_COMMIT, FILE_MODE.GITLINK);
        await replaceIndexEntries(ctx, [...others, gitlink]);
        await commit(ctx, { message: 'a submodule', author: SUBMODULE_AUTHOR });
        await ctx.fs.rm(workPath(ctx, 'keep/a'));
        await ctx.fs.mkdir(workPath(ctx, 'keep/a'));
        await replaceIndexEntries(ctx, others);
        await trackRaw(ctx, [RAW], 'keep/a');
        await ctx.fs.writeUtf8(workPath(ctx, `keep/a/${RAW}`), 'kept');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.readUtf8(workPath(ctx, `keep/a/${RAW}`))).toBe('kept');
      });
    });
  });

  describe('Given a raw file HEAD tracks below a directory the index holds as a submodule', () => {
    describe('When push keeps the index', () => {
      it('Then it saves, for a submodule replaces no directory', async () => {
        // Arrange
        const ctx = await seedStash(['b', RAW]);
        const { entries } = await readIndex(ctx);
        const others = entries.filter((entry) => !escapedPathOf(entry).startsWith('d/'));
        const gitlink = stage0Entry('d' as FilePath, SOME_COMMIT, FILE_MODE.GITLINK);
        await replaceIndexEntries(ctx, [...others, gitlink]);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${RAW}`), 'kept');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { keepIndex: true });

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${RAW}`))).toBe('kept');
      });
    });
  });

  describe('Given a file system that reads a raw name as its U+FFFD spelling, which a real file has', () => {
    describe('When the tracked raw file it would stand for is judged', () => {
      it('Then nothing is refused, for no raw file can be there', async () => {
        // Arrange
        const ctx = await seedStash(['b']);
        await ctx.fs.rm(workPath(ctx, 'keep/a'));
        await ctx.fs.writeUtf8(workPath(ctx, 'keep/a/f\uFFFD'), 'real');
        await trackRaw(ctx, [RAW], 'keep/a');
        const { entries } = await readIndex(ctx);
        const head = { entries: new Map(), isComplete: true } as unknown as EscapedFlatTree;
        const sut = refuseReplacedRaw;

        // Act
        const result = await sut(
          readingRawAsDecoded(ctx),
          workPath(ctx, '').slice(0, -1),
          entries,
          head,
        );

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given an edited raw file HEAD alone tracks, below a directory the index holds as a file', () => {
    describe('When push would keep the index', () => {
      it('Then it refuses, for the stash cannot hold the edit', async () => {
        // Arrange
        const ctx = await seedStash(['b', RAW]);
        const { entries } = await readIndex(ctx);
        const [donor] = entries.filter((entry) => entry.path === 'd/b');
        if (donor === undefined) throw new Error('expected d/b');
        const others = entries.filter((entry) => !escapedPathOf(entry).startsWith('d/'));
        await replaceIndexEntries(ctx, [...others, { ...donor, path: 'd' as typeof donor.path }]);
        await ctx.fs.writeUtf8(workPath(ctx, `d/${RAW}`), 'edited');
        const sut = stashPush;

        // Act
        const result = await refusalOf(() => sut(ctx, { keepIndex: true }));

        // Assert
        expect(result).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
        expect(await ctx.fs.readUtf8(workPath(ctx, `d/${RAW}`))).toBe('edited');
      });
    });
  });
});
