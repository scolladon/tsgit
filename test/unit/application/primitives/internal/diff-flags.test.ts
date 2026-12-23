import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import { readDiffFlag } from '../../../../../src/application/primitives/internal/diff-flags.js';
import type { Context } from '../../../../../src/ports/context.js';

const SPELLINGS = ['suppressBlankEmpty', 'suppress-blank-empty'];

const seededCtx = async (config: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  return ctx;
};

interface Row {
  readonly label: string;
  readonly config: string;
  readonly fallback: boolean;
  readonly expected: boolean;
}

const ROWS: ReadonlyArray<Row> = [
  { label: 'no entry and a false fallback', config: '', fallback: false, expected: false },
  { label: 'no entry and a true fallback', config: '', fallback: true, expected: true },
  {
    label: 'a true entry',
    config: '[diff]\n\tsuppressBlankEmpty = true\n',
    fallback: false,
    expected: true,
  },
  {
    label: 'a false entry',
    config: '[diff]\n\tsuppressBlankEmpty = false\n',
    fallback: true,
    expected: false,
  },
  {
    label: 'a valueless entry',
    config: '[diff]\n\tsuppressBlankEmpty\n',
    fallback: false,
    expected: true,
  },
  {
    label: 'the alias alone',
    config: '[diff]\n\tsuppress-blank-empty = true\n',
    fallback: false,
    expected: true,
  },
  {
    label: 'the alias turning off an earlier entry',
    config: '[diff]\n\tsuppressBlankEmpty = true\n\tsuppress-blank-empty = false\n',
    fallback: false,
    expected: false,
  },
  {
    label: 'the alias turned off by a later entry',
    config: '[diff]\n\tsuppress-blank-empty = true\n\tsuppressBlankEmpty = false\n',
    fallback: true,
    expected: false,
  },
  {
    label: 'a value the grammar refuses and a false fallback',
    config: '[diff]\n\tsuppressBlankEmpty = maybe\n',
    fallback: false,
    expected: false,
  },
  {
    label: 'a value the grammar refuses and a true fallback',
    config: '[diff]\n\tsuppressBlankEmpty = maybe\n',
    fallback: true,
    expected: true,
  },
];

describe('readDiffFlag', () => {
  describe.each(ROWS)('Given $label', ({ config, fallback, expected }) => {
    describe('When the flag is read', () => {
      it(`Then it is ${expected}`, async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = readDiffFlag;

        // Act
        const result = await sut(ctx, SPELLINGS, fallback);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });
});
