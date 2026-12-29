import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../../src/application/commands/init.js';
import { readTrailerConfig } from '../../../../../src/application/primitives/internal/trailer-config.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { Context } from '../../../../../src/ports/context.js';

const configPath = (ctx: Context): string => `${ctx.layout.gitDir}/config`;

const seededCtx = async (config: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(configPath(ctx), config);
  return ctx;
};

const catchTsgitError = async (thunk: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await thunk();
  } catch (err) {
    return err as TsgitError;
  }
  throw new Error('expected thunk to throw');
};

describe('readTrailerConfig', () => {
  describe.each([
    { key: 'trailer.separators', config: '[trailer]\n\tseparators\n' },
    { key: 'trailer.t.key', config: '[trailer "t"]\n\tkey\n' },
    { key: 'trailer.t.command', config: '[trailer "t"]\n\tcommand\n' },
    { key: 'trailer.t.cmd', config: '[trailer "t"]\n\tcmd\n' },
  ])('Given a valueless $key', ({ key, config }) => {
    describe('When the trailer config is read', () => {
      it('Then it refuses with the key, source and line', async () => {
        // Arrange
        const ctx = await seededCtx(config);
        const sut = readTrailerConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(error.data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key,
          source: configPath(ctx),
          line: 2,
        });
      });
    });
  });

  describe('Given a valueless token key above a valueless separators', () => {
    describe('When the trailer config is read', () => {
      it('Then it names trailer.separators', async () => {
        // Arrange
        const ctx = await seededCtx('[trailer "t"]\n\tkey\n[trailer]\n\tseparators\n');
        const sut = readTrailerConfig;

        // Act
        const error = await catchTsgitError(() => sut(ctx));

        // Assert
        expect(error.data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'trailer.separators',
          source: configPath(ctx),
          line: 4,
        });
      });
    });
  });

  describe('Given separators, a token key and a comment string', () => {
    describe('When the trailer config is read', () => {
      it('Then it gives all three', async () => {
        // Arrange
        const ctx = await seededCtx(
          '[core]\n\tcommentChar = ";"\n[trailer]\n\tseparators = ":="\n[trailer "t"]\n\tkey = Acked-by\n',
        );
        const sut = readTrailerConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({
          separators: ':=',
          keys: new Map([['t', 'Acked-by']]),
          comment: ';',
        });
      });
    });
  });

  describe('Given no trailer section and no comment string', () => {
    describe('When the trailer config is read', () => {
      it('Then it gives an empty config', async () => {
        // Arrange
        const ctx = await seededCtx('[core]\n\tbare = false\n');
        const sut = readTrailerConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toStrictEqual({});
      });
    });
  });

  describe('Given a valueless where', () => {
    describe('When the trailer config is read', () => {
      it('Then it gives the token without a key', async () => {
        // Arrange
        const ctx = await seededCtx('[trailer "t"]\n\twhere\n');
        const sut = readTrailerConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual({ keys: new Map([['t', undefined]]) });
      });
    });
  });

  describe('Given a valueless key outside any subsection', () => {
    describe('When the trailer config is read', () => {
      it('Then it is inert', async () => {
        // Arrange
        const ctx = await seededCtx('[trailer]\n\tkey\n');
        const sut = readTrailerConfig;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toStrictEqual({});
      });
    });
  });
});
