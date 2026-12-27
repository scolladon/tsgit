import { describe, expect, it } from 'vitest';
import { lstatIfReachable } from '../../../../src/application/primitives/internal/fs-probes.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { Context } from '../../../../src/ports/context.js';
import { MERGE, REMOVALS, type Removal } from './raw-name-before-removal-fixtures.js';

/** The code `run` refuses with, `undefined` when it ran. */
const codeOf = async ({ run }: Removal, ctx: Context): Promise<string | undefined> => {
  try {
    await run(ctx);
    return undefined;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

const RAW_NAMES = [
  {
    given: 'a file whose name is not UTF-8 beside the tracked one that has its U+FFFD spelling',
    tracked: ['f\uFFFD'],
    ignore: '',
    raw: 'f\uDCE9',
  },
  {
    given: 'a file whose name is not UTF-8 and reads as an ignored one',
    tracked: ['b'],
    ignore: 'f\uFFFD\n',
    raw: 'f\uDCE9',
  },
  {
    given:
      'a directory whose name is not UTF-8 beside the tracked one that has its U+FFFD spelling',
    tracked: ['f\uFFFD/x'],
    ignore: '',
    raw: 'f\uDCE9/x',
  },
];

describe.each(RAW_NAMES)('Given $given', ({ tracked, ignore, raw }) => {
  describe.each(REMOVALS)('When $command is about to remove its directory, unforced', (removal) => {
    it('Then it counts as content to keep', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(tracked, ignore);
      await ctx.fs.writeUtf8(`${directory}/${raw}`, 'precious');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBe(removal.refusal);
      expect(await ctx.fs.readUtf8(`${directory}/${raw}`)).toBe('precious');
    });
  });
});

describe('Given a file whose name is not UTF-8 in an ignored directory', () => {
  describe.each(REMOVALS)('When $command is about to remove what holds it, unforced', (removal) => {
    it('Then it goes with that directory', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(['b'], 'node_modules/\n');
      await ctx.fs.writeUtf8(`${directory}/node_modules/f\uDCE9`, 'built');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBeUndefined();
      expect(await lstatIfReachable(ctx.fs, `${directory}/node_modules/f\uDCE9`)).toBeUndefined();
    });
  });
});

/** The commands of the table that remove the directory whatever stands in it: the others remove what holds it. */
const IGNORED_WHOLE = [...REMOVALS, MERGE];

describe('Given a file whose name is not UTF-8 in a directory that is itself ignored', () => {
  describe.each(IGNORED_WHOLE)('When $command removes that directory, unforced', (removal) => {
    it('Then it goes with it', async () => {
      // Arrange
      const { ctx, directory } = await removal.seed(['b'], '/d/\n');
      await ctx.fs.writeUtf8(`${directory}/f\uDCE9`, 'built');
      const sut = codeOf;

      // Act
      const result = await sut(removal, ctx);

      // Assert
      expect(result).toBeUndefined();
      expect(await lstatIfReachable(ctx.fs, `${directory}/f\uDCE9`)).toBeUndefined();
    });
  });
});
