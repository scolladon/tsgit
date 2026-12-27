/** `rm` of a tracked path that is not UTF-8, whose staged content only the index may hold. */
import { describe, expect, it } from 'vitest';
import { rm } from '../../../../src/application/commands/rm.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
import type { Context } from '../../../../src/ports/context.js';
import { withoutRawBytes } from '../primitives/fixtures.js';
import { seedStash } from './raw-name-before-removal-fixtures.js';
import { stageAt } from './raw-stash-fixtures.js';
import { workPath } from './submodule-fixtures.js';

const RAW = 'd/f\uDCE9';

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

const isTracked = async (ctx: Context): Promise<boolean> =>
  (await readIndex(ctx)).entries.some((entry) => escapedPathOf(entry) === RAW);

const VERDICTS: ReadonlyArray<{
  readonly given: string;
  readonly staged?: string;
  readonly onDisk?: string;
  readonly refusal: string | undefined;
}> = [
  {
    given: 'staged content that differs from the file and from HEAD',
    staged: 'staged',
    onDisk: 'other',
    refusal: 'RM_STAGED_AND_LOCAL_CHANGES',
  },
  {
    given: 'staged content that the file holds too',
    staged: 'staged',
    onDisk: 'staged',
    refusal: 'RM_STAGED_CHANGES',
  },
  { given: 'an edited file', onDisk: 'other', refusal: 'RM_LOCAL_MODIFICATIONS' },
  { given: 'an unchanged file', onDisk: 'tracked', refusal: undefined },
  { given: 'staged content and no file', staged: 'staged', refusal: undefined },
];

describe.each(VERDICTS)('Given a tracked raw path with $given', ({ staged, onDisk, refusal }) => {
  describe('When the whole tree is removed, unforced', () => {
    it('Then git decides alike, and a refusal keeps the entry', async () => {
      // Arrange
      const ctx = await seedStash(['b', 'f\uDCE9']);
      if (staged !== undefined) await stageAt(ctx, RAW, staged);
      if (onDisk !== undefined) await ctx.fs.writeUtf8(workPath(ctx, RAW), onDisk);
      const sut = rm;

      // Act
      const result = await codeOf(() => sut(ctx, ['.'], { recursive: true }));

      // Assert
      expect(result).toBe(refusal);
      expect(await isTracked(ctx)).toBe(refusal !== undefined);
    });
  });
});

describe('Given a tracked raw link', () => {
  describe.each([
    { state: 'as it was staged', target: 'staged', refusal: 'RM_STAGED_CHANGES' },
    { state: 'edited since', target: 'other', refusal: 'RM_STAGED_AND_LOCAL_CHANGES' },
  ])('When the tree is removed, the link being $state', ({ target, refusal }) => {
    it(`Then it refuses with ${refusal}`, async () => {
      // Arrange
      const ctx = await seedStash(['b']);
      await stageAt(ctx, RAW, '->staged');
      await ctx.fs.symlink(target, workPath(ctx, RAW));
      const sut = rm;

      // Act
      const result = await codeOf(() => sut(ctx, ['.'], { recursive: true }));

      // Assert
      expect(result).toBe(refusal);
    });
  });
});

describe('Given staged content at a raw path where a directory stands', () => {
  describe('When the tree is removed', () => {
    it('Then the entry goes, as with no file there, and the directory stays', async () => {
      // Arrange
      const ctx = await seedStash(['b']);
      await stageAt(ctx, RAW, 'staged');
      await ctx.fs.writeUtf8(workPath(ctx, `${RAW}/u`), 'untracked');
      const sut = rm;

      // Act
      const result = await codeOf(() => sut(ctx, ['.'], { recursive: true }));

      // Assert
      expect(result).toBeUndefined();
      expect(await isTracked(ctx)).toBe(false);
      expect(await ctx.fs.exists(workPath(ctx, `${RAW}/u`))).toBe(true);
    });
  });
});

describe('Given staged content at a raw path, on a file system that cannot hold it', () => {
  describe('When the tree is removed', () => {
    it('Then it goes, as with no file there', async () => {
      // Arrange
      const ctx = await seedStash(['b']);
      await stageAt(ctx, RAW, 'staged');
      await ctx.fs.writeUtf8(workPath(ctx, RAW), 'other');
      const sut = rm;

      // Act
      const result = await codeOf(() => sut(withoutRawBytes(ctx), ['.'], { recursive: true }));

      // Assert
      expect(result).toBeUndefined();
    });
  });
});
