/** A pattern file that names a path which is not UTF-8. */
import { describe, expect, it } from 'vitest';
import { checkout } from '../../../../src/application/commands/checkout.js';
import {
  sparseCheckoutAdd,
  sparseCheckoutReapply,
} from '../../../../src/application/commands/sparse-checkout.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { escapedPathOf } from '../../../../src/domain/git-index/index-path-key.js';
import { decodeEscapingInvalid, encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { Context } from '../../../../src/ports/context.js';
import { seedStash } from './raw-name-before-removal-fixtures.js';
import { workPath } from './submodule-fixtures.js';

const patternFile = (ctx: Context): string => `${ctx.layout.gitDir}/info/sparse-checkout`;

/** Tracks a real U+FFFD file and the raw one that decodes to it; only the raw one is left out. */
const seed = async (): Promise<Context> => {
  const ctx = await seedStash(['f\uFFFD', 'f\uDCE9']);
  await ctx.fs.append(
    `${ctx.layout.gitDir}/config`,
    encodeEscaped('[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n'),
  );
  invalidateConfigCache(ctx);
  await ctx.fs.write(patternFile(ctx), encodeEscaped('/*\n!f\uDCE9\n'));
  return ctx;
};

const skippedIn = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await readIndex(ctx)).entries.filter(({ flags }) => flags.skipWorktree).map(escapedPathOf);

const APPLIED = [
  { when: 'the patterns are reapplied', apply: sparseCheckoutReapply },
  {
    when: 'a pattern is added',
    apply: (ctx: Context) => sparseCheckoutAdd(ctx, { patterns: ['/z'] }),
  },
  {
    when: 'a checkout rewrites the tree',
    apply: (ctx: Context) => checkout(ctx, { rev: 'main', force: true }),
  },
];

describe('Given a sparse pattern that is not UTF-8, and a tracked file really named as it decodes', () => {
  describe.each(APPLIED)('When $when', ({ apply }) => {
    it('Then the file stays and the raw one alone is left out', async () => {
      // Arrange
      const ctx = await seed();
      const sut = apply;

      // Act
      await sut(ctx);

      // Assert
      expect(await ctx.fs.readUtf8(workPath(ctx, 'd/f\uFFFD'))).toBe('tracked');
      expect(await skippedIn(ctx)).toEqual(['d/f\uDCE9']);
    });
  });

  describe('When a pattern is added', () => {
    it('Then the pattern file keeps its bytes', async () => {
      // Arrange
      const ctx = await seed();
      const sut = sparseCheckoutAdd;

      // Act
      await sut(ctx, { patterns: ['/z'] });

      // Assert
      const result = decodeEscapingInvalid(await ctx.fs.read(patternFile(ctx)));
      expect(result).toBe('/*\n!f\uDCE9\n/z\n');
    });
  });
});
