import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { inConfigBatch } from '../../../../../src/application/commands/internal/config-batch.js';
import type { ConfigOperation } from '../../../../../src/application/primitives/update-config.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { Context } from '../../../../../src/ports/context.js';
import type { FileStat } from '../../../../../src/ports/file-system.js';

const FIRST = '[a]\n\tk = 1\n';
const setting = (section: string, value: string): ConfigOperation => ({
  kind: 'set',
  section,
  key: 'k',
  value,
});

const configFile = (ctx: Context): string => `${ctx.layout.gitDir}/config`;

/** A context whose writes of the config are noted, each refused with `fault` when there is one. */
const noting = async (fault?: Error) => {
  const base = createMemoryContext();
  await base.fs.mkdir(base.layout.gitDir);
  const written: string[] = [];
  const warned: unknown[] = [];
  const note = (text: string): void => {
    written.push(text);
    if (fault !== undefined) throw fault;
  };
  const fs: Context['fs'] = Object.assign(Object.create(base.fs) as Context['fs'], {
    write: async (path: string, bytes: Uint8Array): Promise<FileStat> => {
      if (path === configFile(base)) note(new TextDecoder().decode(bytes));
      return base.fs.write(path, bytes);
    },
    writeUtf8: async (path: string, text: string): Promise<void> => {
      if (path === configFile(base)) note(text);
      return base.fs.writeUtf8(path, text);
    },
    // A rename onto the config writes it, with the text its source holds.
    rename: async (src: string, dst: string): Promise<void> => {
      if (dst === configFile(base)) note(await base.fs.readUtf8(src));
      return base.fs.rename(src, dst);
    },
  });
  const logger = { warn: (message: string, more?: unknown) => warned.push([message, more]) };
  return { ctx: { ...base, fs, logger } as Context, written, warned };
};

describe('inConfigBatch', () => {
  describe('Given settings taken one after the other', () => {
    describe('When the work is done', () => {
      it('Then they are written at once, in their order, and the answer goes through', async () => {
        // Arrange
        const { ctx, written } = await noting();
        const sut = inConfigBatch;

        // Act
        const result = await sut(ctx, async (batch) => {
          batch.add(setting('a', '1'));
          batch.add(setting('b', '2'));
          return 'done';
        });

        // Assert
        expect(result).toBe('done');
        expect(written).toEqual([`${FIRST}[b]\n\tk = 2\n`]);
      });
    });

    describe('When the work writes them midway', () => {
      it('Then only those taken since are written at the end', async () => {
        // Arrange
        const { ctx, written } = await noting();
        const sut = inConfigBatch;

        // Act
        await sut(ctx, async (batch) => {
          batch.add(setting('a', '1'));
          await batch.flush();
          batch.add(setting('b', '2'));
        });

        // Assert
        expect(written).toEqual([FIRST, `${FIRST}[b]\n\tk = 2\n`]);
      });
    });

    describe('When the work refuses after the first', () => {
      it('Then the first is written and the refusal goes through', async () => {
        // Arrange
        const { ctx } = await noting();
        const refusal = new Error('refused');
        const sut = inConfigBatch;

        // Act
        const result = sut(ctx, async (batch) => {
          batch.add(setting('a', '1'));
          throw refusal;
        });

        // Assert
        await expect(result).rejects.toBe(refusal);
        expect(await ctx.fs.readUtf8(configFile(ctx))).toBe(FIRST);
      });
    });
  });

  describe('Given no setting', () => {
    describe('When the work is done', () => {
      it('Then nothing is written', async () => {
        // Arrange
        const { ctx, written } = await noting();
        const sut = inConfigBatch;

        // Act
        await sut(ctx, async () => undefined);

        // Assert
        expect(written).toEqual([]);
      });
    });
  });

  describe('Given a config that cannot be written', () => {
    describe('When the work refuses', () => {
      it('Then its refusal goes through and the failed write is logged', async () => {
        // Arrange
        const fault = new Error('no space');
        const { ctx, warned } = await noting(fault);
        const refusal = new Error('refused');
        const sut = inConfigBatch;

        // Act
        const result = sut(ctx, async (batch) => {
          batch.add(setting('a', '1'));
          throw refusal;
        });

        // Assert
        await expect(result).rejects.toBe(refusal);
        expect(warned).toEqual([
          ['config settings left unwritten after a refusal', { error: fault }],
        ]);
      });
    });

    describe('When the work is done', () => {
      it('Then the failed write goes through', async () => {
        // Arrange
        const fault = new Error('no space');
        const { ctx, warned } = await noting(fault);
        const sut = inConfigBatch;

        // Act
        const result = sut(ctx, async (batch) => batch.add(setting('a', '1')));

        // Assert
        await expect(result).rejects.toBe(fault);
        expect(warned).toEqual([]);
      });
    });
  });

  describe('Given a value no config can hold', () => {
    describe('When it is taken', () => {
      it('Then it refuses at once, and what came before is written', async () => {
        // Arrange
        const { ctx } = await noting();
        const reached: string[] = [];
        const sut = inConfigBatch;

        // Act
        const result = await sut(ctx, async (batch) => {
          batch.add(setting('a', '1'));
          batch.add(setting('b', 'x\0y'));
          reached.push('past the refusal');
        }).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toMatchObject({ code: 'INVALID_OPTION', option: 'config' });
        expect(reached).toEqual([]);
        expect(await ctx.fs.readUtf8(configFile(ctx))).toBe(FIRST);
      });
    });
  });
});
