/** The walks of a work tree whose ignore rules name entries that are not UTF-8. */
import { describe, expect, it } from 'vitest';
import { add } from '../../../../src/application/commands/add.js';
import { status } from '../../../../src/application/commands/status.js';
import type { Context } from '../../../../src/ports/context.js';
import { seedStash } from './raw-name-before-removal-fixtures.js';
import { workPath } from './submodule-fixtures.js';

const untrackedOf = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await status(ctx)).untracked;

const stagedByPathspec = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await add(ctx, ['.'])).added;

const stagedByAll = async (ctx: Context): Promise<ReadonlyArray<string>> =>
  (await add(ctx, [], { all: true })).added;

const WALKS = [
  { command: 'status', walked: untrackedOf },
  { command: 'add of the whole tree', walked: stagedByPathspec },
  { command: 'add with all', walked: stagedByAll },
];

const IGNORED = [
  {
    given: 'a raw directory a pattern with the same bytes covers',
    ignore: 'n\uDCE9/\n',
    raw: 'n\uDCE9/x',
  },
  { given: 'a raw file a pattern with the same bytes covers', ignore: 'f\uDCE9\n', raw: 'f\uDCE9' },
  { given: 'a raw file ? covers', ignore: 'f?\n', raw: 'f\uDCE9' },
  { given: 'a raw file a plain pattern covers', ignore: 'f*\n', raw: 'f\uDCE9' },
];

describe.each(IGNORED)('Given $given beside a new file', ({ ignore, raw }) => {
  describe.each(WALKS)('When $command walks the tree', ({ walked }) => {
    it('Then it meets the new file alone', async () => {
      // Arrange
      const ctx = await seedStash(['b'], ignore);
      await ctx.fs.writeUtf8(workPath(ctx, `d/${raw}`), 'built');
      await ctx.fs.writeUtf8(workPath(ctx, 'd/new'), 'new');
      const sut = walked;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual(['d/new']);
    });
  });
});

describe('Given a file really named with U+FFFD, which a pattern that is not UTF-8 decodes to', () => {
  describe.each(WALKS)('When $command walks the tree', ({ walked }) => {
    it('Then it meets the file', async () => {
      // Arrange
      const ctx = await seedStash(['b'], 'f\uDCE9\n');
      await ctx.fs.writeUtf8(workPath(ctx, 'd/f\uFFFD'), 'real');
      const sut = walked;

      // Act
      const result = await sut(ctx);

      // Assert
      expect(result).toEqual(['d/f\uFFFD']);
    });
  });
});
