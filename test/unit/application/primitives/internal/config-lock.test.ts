import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { readConfig } from '../../../../../src/application/primitives/config-read.js';
import {
  editConfigFile,
  inTurn,
  type Turns,
} from '../../../../../src/application/primitives/internal/config-lock.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import type { Context } from '../../../../../src/ports/context.js';

const seeded = async (
  config?: string,
): Promise<{ readonly ctx: Context; readonly path: string }> => {
  const ctx = createMemoryContext();
  await ctx.fs.mkdir(ctx.layout.gitDir);
  const path = `${ctx.layout.gitDir}/config`;
  if (config !== undefined) await ctx.fs.writeUtf8(path, config);
  return { ctx, path };
};

describe('editConfigFile', () => {
  describe('Given a config file', () => {
    describe('When editConfigFile gives it a new text', () => {
      it('Then the edit reads the text under the lock', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const lockedAtEdit: Array<Promise<boolean>> = [];
        const sut = editConfigFile;

        // Act
        const result = await sut(ctx, path, (text) => {
          lockedAtEdit.push(ctx.fs.exists(`${path}.lock`));
          return `${text}after\n`;
        });

        // Assert
        expect(await lockedAtEdit[0]).toBe(true);
        expect(result).toEqual({ before: 'before\n', after: 'before\nafter\n' });
        expect(await ctx.fs.readUtf8(path)).toBe('before\nafter\n');
        expect(await ctx.fs.exists(`${path}.lock`)).toBe(false);
      });
    });
  });

  describe('Given a config file holding a byte no UTF-8 sequence takes', () => {
    describe('When editConfigFile appends to it', () => {
      it('Then that byte is written back as it was', async () => {
        // Arrange
        const { ctx, path } = await seeded();
        await ctx.fs.write(path, Uint8Array.of(0x61, 0xff, 0x0a));
        const sut = editConfigFile;

        // Act
        await sut(ctx, path, (text) => `${text}b\n`);

        // Assert
        expect(await ctx.fs.read(path)).toEqual(Uint8Array.of(0x61, 0xff, 0x0a, 0x62, 0x0a));
      });
    });
  });

  describe('Given no config file', () => {
    describe('When editConfigFile gives a text', () => {
      it('Then the edit reads an empty text and the file is created', async () => {
        // Arrange
        const { ctx, path } = await seeded();
        const sut = editConfigFile;

        // Act
        const result = await sut(ctx, path, () => 'new\n');

        // Assert
        expect(result).toEqual({ before: '', after: 'new\n' });
        expect(await ctx.fs.readUtf8(path)).toBe('new\n');
      });
    });
  });

  describe('Given an edit that has nothing to write', () => {
    describe('When editConfigFile runs it', () => {
      it('Then the file is left alone and no lock remains', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const write = vi.spyOn(ctx.fs, 'write');
        const rename = vi.spyOn(ctx.fs, 'rename');
        const sut = editConfigFile;

        // Act
        const result = await sut(ctx, path, () => undefined);

        // Assert
        expect(result).toEqual({ before: 'before\n', after: undefined });
        expect(write).not.toHaveBeenCalled();
        expect(rename).not.toHaveBeenCalled();
        expect(await ctx.fs.exists(`${path}.lock`)).toBe(false);
      });
    });
  });

  describe('Given a lock another holder has', () => {
    describe('When editConfigFile is called', () => {
      it('Then it refuses naming the config lock and leaves the file and the lock', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        await ctx.fs.writeUtf8(`${path}.lock`, 'theirs\n');
        const edit = vi.fn(() => 'after\n');
        const sut = editConfigFile;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, path, edit);
          expect.unreachable();
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'RESOURCE_LOCKED',
          resource: 'config',
          path: `${path}.lock`,
        });
        expect(edit).not.toHaveBeenCalled();
        expect(await ctx.fs.readUtf8(path)).toBe('before\n');
        expect(await ctx.fs.readUtf8(`${path}.lock`)).toBe('theirs\n');
      });
    });
  });

  describe('Given an edit that throws', () => {
    describe('When editConfigFile runs it', () => {
      it('Then that fault is thrown, the file is intact and no lock remains', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const fault = new Error('edit failed');
        const sut = editConfigFile;

        // Act
        const result = sut(ctx, path, () => {
          throw fault;
        });

        // Assert
        await expect(result).rejects.toBe(fault);
        expect(await ctx.fs.readUtf8(path)).toBe('before\n');
        expect(await ctx.fs.exists(`${path}.lock`)).toBe(false);
      });
    });
  });

  describe('Given a lock that cannot be written', () => {
    describe('When editConfigFile writes the new text', () => {
      it('Then that fault is thrown, the file is intact and no lock remains', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const fault = new TsgitError({ code: 'PERMISSION_DENIED', path: `${path}.lock` });
        vi.spyOn(ctx.fs, 'write').mockRejectedValue(fault);
        const sut = editConfigFile;

        // Act
        const result = sut(ctx, path, () => 'after\n');

        // Assert
        await expect(result).rejects.toBe(fault);
        expect(await ctx.fs.readUtf8(path)).toBe('before\n');
        expect(await ctx.fs.exists(`${path}.lock`)).toBe(false);
      });
    });
  });

  describe('Given a lock that cannot be renamed onto the file', () => {
    describe('When editConfigFile writes the new text', () => {
      it('Then that fault is thrown, the file is intact and no lock remains', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const fault = new TsgitError({ code: 'PERMISSION_DENIED', path });
        vi.spyOn(ctx.fs, 'rename').mockRejectedValue(fault);
        const sut = editConfigFile;

        // Act
        const result = sut(ctx, path, () => 'after\n');

        // Assert
        await expect(result).rejects.toBe(fault);
        expect(await ctx.fs.readUtf8(path)).toBe('before\n');
        expect(await ctx.fs.exists(`${path}.lock`)).toBe(false);
      });
    });
  });

  describe('Given a config already read in this session', () => {
    describe('When editConfigFile changes it and leaves its stat as it was', () => {
      it('Then the next read gives the new value', async () => {
        // Arrange
        const { ctx, path } = await seeded('[core]\n\thooksPath = aaa\n');
        const stat = await ctx.fs.stat(path);
        vi.spyOn(ctx.fs, 'stat').mockResolvedValue(stat);
        const earlier = await readConfig(ctx);
        const sut = editConfigFile;

        // Act
        await sut(ctx, path, (text) => text.replace('aaa', 'bbb'));
        const result = await readConfig(ctx);

        // Assert
        expect(earlier.core?.hooksPath).toBe('aaa');
        expect(result.core?.hooksPath).toBe('bbb');
      });
    });
  });
});

const deferred = (): { readonly opened: Promise<void>; readonly open: () => void } => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
};

describe('editConfigFile turns', () => {
  describe('Given two calls at once on one file', () => {
    describe('When both edit it', () => {
      it('Then both succeed and write in call order', async () => {
        // Arrange
        const { ctx, path } = await seeded('start\n');
        const sut = editConfigFile;

        // Act
        await Promise.all([
          sut(ctx, path, (text) => `${text}first\n`),
          sut(ctx, path, (text) => `${text}second\n`),
        ]);

        // Assert
        expect(await ctx.fs.readUtf8(path)).toBe('start\nfirst\nsecond\n');
      });
    });
  });

  describe('Given two contexts that share a session', () => {
    describe('When both edit one file at once', () => {
      it('Then both succeed', async () => {
        // Arrange
        const { ctx, path } = await seeded('start\n');
        const sibling: Context = { ...ctx };
        const sut = editConfigFile;

        // Act
        await Promise.all([
          sut(ctx, path, (text) => `${text}first\n`),
          sut(sibling, path, (text) => `${text}second\n`),
        ]);

        // Assert
        expect(await ctx.fs.readUtf8(path)).toBe('start\nfirst\nsecond\n');
      });
    });
  });

  describe('Given a first call that is refused', () => {
    describe('When a second one waits for its turn', () => {
      it('Then the second one still runs', async () => {
        // Arrange
        const { ctx, path } = await seeded('start\n');
        const sut = editConfigFile;

        // Act
        const [refused, served] = await Promise.allSettled([
          sut(ctx, path, () => {
            throw new Error('refused');
          }),
          sut(ctx, path, (text) => `${text}second\n`),
        ]);

        // Assert
        expect(refused.status).toBe('rejected');
        expect(served.status).toBe('fulfilled');
        expect(await ctx.fs.readUtf8(path)).toBe('start\nsecond\n');
      });
    });
  });

  describe('Given a call held while it takes the lock of one file', () => {
    describe('When another file is edited', () => {
      it('Then that edit does not wait for it', async () => {
        // Arrange
        const { ctx, path } = await seeded('start\n');
        const other = `${ctx.layout.gitDir}/other`;
        const gate = deferred();
        const writeExclusive = ctx.fs.writeExclusive.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (target, content) => {
          if (target === `${path}.lock`) await gate.opened;
          await writeExclusive(target, content);
        });
        const sut = editConfigFile;
        const held = sut(ctx, path, () => 'held\n');

        // Act
        const result = await sut(ctx, other, () => 'free\n');

        // Assert
        expect(result.after).toBe('free\n');
        expect(await ctx.fs.readUtf8(path)).toBe('start\n');
        gate.open();
        await held;
      });
    });
  });
});

describe('inTurn', () => {
  describe('Given calls that succeed on one path', () => {
    describe('When the last one ends', () => {
      it('Then no queue is left', async () => {
        // Arrange
        const queues: Turns = new Map();
        const sut = inTurn;

        // Act
        const result = await Promise.all([
          sut(queues, 'a', async () => 1),
          sut(queues, 'a', async () => 2),
        ]);

        // Assert
        expect(result).toEqual([1, 2]);
        expect(queues.size).toBe(0);
      });
    });
  });

  describe('Given a call that is refused', () => {
    describe('When it ends', () => {
      it('Then its fault is thrown and no queue is left', async () => {
        // Arrange
        const queues: Turns = new Map();
        const fault = new Error('refused');
        const sut = inTurn;

        // Act
        const result = sut(queues, 'a', async () => {
          throw fault;
        });

        // Assert
        await expect(result).rejects.toBe(fault);
        expect(queues.size).toBe(0);
      });
    });
  });

  describe('Given a first call that ends while a second one is queued', () => {
    describe('When a third one arrives', () => {
      it('Then it still waits for the second one', async () => {
        // Arrange
        const queues: Turns = new Map();
        const gate = deferred();
        const ran: string[] = [];
        const sut = inTurn;
        const first = sut(queues, 'a', async () => {});
        const second = sut(queues, 'a', async () => {
          await gate.opened;
          ran.push('second');
        });
        await first;

        // Act
        const third = sut(queues, 'a', async () => {
          ran.push('third');
        });
        gate.open();
        await Promise.all([second, third]);

        // Assert
        expect(ran).toEqual(['second', 'third']);
      });
    });
  });
});
