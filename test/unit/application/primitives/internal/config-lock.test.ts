import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
        const config = '[core]\n\tconfigLockTimeout = 0\n';
        const { ctx, path } = await seeded(config);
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
        expect(await ctx.fs.readUtf8(path)).toBe(config);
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

const held = async (
  config = 'before\n',
): Promise<{ readonly ctx: Context; readonly path: string }> => {
  const repo = await seeded(config);
  await repo.ctx.fs.writeUtf8(`${repo.path}.lock`, 'theirs\n');
  return repo;
};

/** Says how a call ended, without leaving its rejection unhandled while time is advanced. */
const tracked = <T>(
  call: Promise<T>,
): { readonly settled: () => boolean; readonly ended: Promise<unknown> } => {
  let done = false;
  const ended = call.then(
    (value) => {
      done = true;
      return value;
    },
    (error: unknown) => {
      done = true;
      return error;
    },
  );
  return { settled: () => done, ended };
};

const lockedData = (path: string) => ({
  code: 'RESOURCE_LOCKED',
  resource: 'config',
  path: `${path}.lock`,
});

const useFixedJitter = (random = 0.5): void => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(random);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
};

describe('editConfigFile waiting for a held lock', () => {
  useFixedJitter();

  describe('Given a lock released during the wait', () => {
    describe('When editConfigFile is called', () => {
      it('Then it edits the file', async () => {
        // Arrange
        const { ctx, path } = await held();
        const sut = editConfigFile;
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(50);

        // Act
        await ctx.fs.rm(`${path}.lock`);
        await vi.advanceTimersByTimeAsync(2000);
        const result = await call.ended;

        // Assert
        expect(result).toEqual({ before: 'before\n', after: 'after\n' });
      });
    });
  });

  describe('Given a lock never released and no timeout configured', () => {
    describe('When editConfigFile is called', () => {
      it('Then it refuses after a second, not before, leaving the file and the lock', async () => {
        // Arrange
        const { ctx, path } = await held();
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(999);
        const settledEarly = call.settled();
        await vi.advanceTimersByTimeAsync(1001);
        const result = await call.ended;

        // Assert
        expect(settledEarly).toBe(false);
        expect((result as TsgitError).data).toEqual(lockedData(path));
        expect(await ctx.fs.readUtf8(path)).toBe('before\n');
        expect(await ctx.fs.readUtf8(`${path}.lock`)).toBe('theirs\n');
      });
    });
  });
});

const withTimeout = (value: string): string => `[core]\n\tconfigLockTimeout = ${value}\n`;

describe('editConfigFile with a configured lock timeout', () => {
  useFixedJitter();

  describe('Given a timeout of 0 and a held lock', () => {
    describe('When editConfigFile is called', () => {
      it('Then it tries the lock once and refuses without waiting', async () => {
        // Arrange
        const { ctx, path } = await held(withTimeout('0'));
        const writeExclusive = vi.spyOn(ctx.fs, 'writeExclusive');
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(call.settled()).toBe(true);
        expect(((await call.ended) as TsgitError).data).toEqual(lockedData(path));
        expect(writeExclusive).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });

  describe('Given a negative timeout and a lock released after a minute', () => {
    describe('When editConfigFile is called', () => {
      it('Then it is still waiting then, and edits the file', async () => {
        // Arrange
        const { ctx, path } = await held(withTimeout('-1'));
        const sut = editConfigFile;
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(60_000);
        const settledEarly = call.settled();

        // Act
        await ctx.fs.rm(`${path}.lock`);
        await vi.advanceTimersByTimeAsync(2000);
        const result = await call.ended;

        // Assert
        expect(settledEarly).toBe(false);
        expect(result).toEqual({ before: withTimeout('-1'), after: 'after\n' });
      });
    });
  });

  describe('Given a timeout with a unit suffix and a held lock', () => {
    describe('When editConfigFile is called', () => {
      it('Then it waits that many times 1024 ms before refusing', async () => {
        // Arrange
        const { ctx, path } = await held(withTimeout('1k'));
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(1023);
        const settledEarly = call.settled();
        await vi.advanceTimersByTimeAsync(277);

        // Assert
        expect(settledEarly).toBe(false);
        expect(call.settled()).toBe(true);
        expect(((await call.ended) as TsgitError).data).toEqual(lockedData(path));
      });
    });
  });

  describe('Given a bad timeout followed by a timeout of 0 and a held lock', () => {
    describe('When editConfigFile is called', () => {
      it('Then only the last value counts', async () => {
        // Arrange
        const { ctx, path } = await held(`${withTimeout('abc')}\tconfigLockTimeout = 0\n`);
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(((await call.ended) as TsgitError).data).toEqual(lockedData(path));
      });
    });
  });
});

describe('editConfigFile over a config that does not parse', () => {
  useFixedJitter();

  describe('Given a malformed config file and a lock released during the wait', () => {
    describe('When editConfigFile is called', () => {
      it('Then it waits the default time and hands the text to the edit', async () => {
        // Arrange
        const { ctx, path } = await held('[core\n');
        const sut = editConfigFile;
        const call = tracked(sut(ctx, path, () => undefined));
        await vi.advanceTimersByTimeAsync(500);

        // Act
        await ctx.fs.rm(`${path}.lock`);
        await vi.advanceTimersByTimeAsync(1000);
        const result = await call.ended;

        // Assert
        expect(result).toEqual({ before: '[core\n', after: undefined });
      });
    });
  });
});

describe('editConfigFile with a lock timeout that is not a number', () => {
  describe.each([
    { label: 'a word', config: withTimeout('abc'), value: 'abc', reason: 'invalid unit' },
    { label: 'empty', config: withTimeout(''), value: '', reason: 'invalid unit' },
    {
      label: 'valueless',
      config: '[core]\n\tconfigLockTimeout\n',
      value: '',
      reason: 'invalid unit',
    },
    { label: 'above an int', config: withTimeout('3g'), value: '3g', reason: 'out of range' },
    { label: 'below an int', config: withTimeout('-3g'), value: '-3g', reason: 'out of range' },
  ])('Given a timeout that is $label and no held lock', ({ config, value, reason }) => {
    describe('When editConfigFile is called', () => {
      it('Then it refuses naming the key and its file, and writes nothing', async () => {
        // Arrange
        const { ctx, path } = await seeded(config);
        const writeExclusive = vi.spyOn(ctx.fs, 'writeExclusive');
        const sut = editConfigFile;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, path, () => 'after\n');
          expect.unreachable();
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'core.configlocktimeout',
          source: path,
          value,
          reason,
        });
        expect(writeExclusive).not.toHaveBeenCalled();
        expect(await ctx.fs.readUtf8(path)).toBe(config);
      });
    });
  });
});

const FORTY_WAITS = 40;
const squareOrCeiling = Array.from({ length: FORTY_WAITS }, (_, index) =>
  Math.min((index + 1) ** 2, 1000),
);

describe.each([
  { label: 'the lowest', random: 0, factor: 0.75 },
  { label: 'close to the highest', random: 0.999999, factor: 1.2499995 },
])('editConfigFile with $label jitter', ({ random, factor }) => {
  useFixedJitter(random);

  describe('Given no limit and a held lock', () => {
    describe('When editConfigFile retries', () => {
      it('Then wait n lasts n squared ms, at most 1000, times the jitter', async () => {
        // Arrange
        const { ctx, path } = await held(withTimeout('-1'));
        const timers = vi.spyOn(globalThis, 'setTimeout');
        const abandoned = new AbortController();
        const sut = editConfigFile;

        // Act
        tracked(sut({ ...ctx, signal: abandoned.signal }, path, () => 'after\n'));
        while (timers.mock.calls.length < FORTY_WAITS) await vi.advanceTimersToNextTimerAsync();

        // Assert
        const delays = timers.mock.calls.slice(0, FORTY_WAITS).map(([, delay]) => delay);
        delays.forEach((delay, index) => {
          expect(delay).toBeCloseTo((squareOrCeiling[index] as number) * factor, 6);
        });
        abandoned.abort();
      });
    });
  });
});

describe('editConfigFile with the settings of another repository', () => {
  useFixedJitter();

  describe('Given settings holding 0 and a context holding no limit, under a held lock', () => {
    describe('When editConfigFile is called', () => {
      it('Then the key of the settings counts, and the one of the context does not', async () => {
        // Arrange
        const { ctx, path } = await held(withTimeout('-1'));
        const { ctx: settings } = await seeded(withTimeout('0'));
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n', settings));
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(call.settled()).toBe(true);
        expect(((await call.ended) as TsgitError).data).toEqual(lockedData(path));
      });
    });
  });
});

describe('editConfigFile over a layout that is not accepted', () => {
  useFixedJitter();

  describe('Given a bad timeout in the file being written', () => {
    describe('When editConfigFile is called', () => {
      it('Then it refuses naming that file', async () => {
        // Arrange
        const { ctx, path } = await seeded(withTimeout('abc'));
        const unaccepted: Context = { ...ctx, layout: { ...ctx.layout, untrusted: true } };
        const sut = editConfigFile;

        // Act
        let caught: unknown;
        try {
          await sut(unaccepted, path, () => 'after\n');
          expect.unreachable();
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'CONFIG_BAD_NUMERIC_VALUE',
          key: 'core.configlocktimeout',
          source: path,
          value: 'abc',
          reason: 'invalid unit',
        });
        expect(await ctx.fs.readUtf8(path)).toBe(withTimeout('abc'));
      });
    });
  });
});

describe('editConfigFile when the lock cannot be created', () => {
  useFixedJitter();

  describe('Given a fault other than a held lock', () => {
    describe('When editConfigFile tries the lock', () => {
      it('Then that fault is thrown after one attempt', async () => {
        // Arrange
        const { ctx, path } = await seeded('before\n');
        const fault = new TsgitError({ code: 'PERMISSION_DENIED', path: `${path}.lock` });
        const writeExclusive = vi.spyOn(ctx.fs, 'writeExclusive').mockRejectedValue(fault);
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(await call.ended).toBe(fault);
        expect(writeExclusive).toHaveBeenCalledTimes(1);
      });
    });
  });
});

const aborting = (ctx: Context): { readonly ctx: Context; readonly abort: () => void } => {
  const controller = new AbortController();
  return { ctx: { ...ctx, signal: controller.signal }, abort: () => controller.abort() };
};

describe('editConfigFile aborted while the lock is held', () => {
  useFixedJitter();

  describe('Given a signal aborted before the first wait', () => {
    describe('When editConfigFile meets the held lock', () => {
      it('Then it ends as aborted, leaving the lock and no timer', async () => {
        // Arrange
        const repo = await held(withTimeout('-1'));
        const { ctx, abort } = aborting(repo.ctx);
        abort();
        const sut = editConfigFile;

        // Act
        const call = tracked(sut(ctx, repo.path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(call.settled()).toBe(true);
        expect(((await call.ended) as TsgitError).data).toEqual({ code: 'OPERATION_ABORTED' });
        expect(await ctx.fs.readUtf8(`${repo.path}.lock`)).toBe('theirs\n');
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });

  describe('Given a signal aborted during a wait', () => {
    describe('When editConfigFile is waiting', () => {
      it('Then it ends as aborted at once, leaving no timer', async () => {
        // Arrange
        const repo = await held(withTimeout('-1'));
        const { ctx, abort } = aborting(repo.ctx);
        const sut = editConfigFile;
        const call = tracked(sut(ctx, repo.path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(5000);

        // Act
        abort();
        await vi.advanceTimersByTimeAsync(0);

        // Assert
        expect(call.settled()).toBe(true);
        expect(((await call.ended) as TsgitError).data).toEqual({ code: 'OPERATION_ABORTED' });
        expect(vi.getTimerCount()).toBe(0);
      });
    });
  });

  describe('Given a signal that lives through several waits', () => {
    describe('When editConfigFile takes the lock in the end', () => {
      it('Then every abort listener it added is removed', async () => {
        // Arrange
        const repo = await held(withTimeout('-1'));
        const { ctx } = aborting(repo.ctx);
        const added = vi.spyOn(ctx.signal as AbortSignal, 'addEventListener');
        const removed = vi.spyOn(ctx.signal as AbortSignal, 'removeEventListener');
        const sut = editConfigFile;
        const call = tracked(sut(ctx, repo.path, () => 'after\n'));
        await vi.advanceTimersByTimeAsync(50);

        // Act
        await ctx.fs.rm(`${repo.path}.lock`);
        await vi.advanceTimersByTimeAsync(2000);
        await call.ended;

        // Assert
        expect(added.mock.calls.length).toBeGreaterThan(1);
        expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(
          added.mock.calls.map(([, listener]) => listener),
        );
      });
    });
  });
});

describe('editConfigFile called several times at once', () => {
  useFixedJitter();

  describe('Given three calls under a lock that stays', () => {
    describe('When one timeout has passed', () => {
      it('Then all are refused, each after at least one attempt', async () => {
        // Arrange
        const { ctx, path } = await held();
        const writeExclusive = vi.spyOn(ctx.fs, 'writeExclusive');
        const sut = editConfigFile;
        const calls = ['first', 'second', 'third'].map((name) =>
          tracked(sut(ctx, path, () => `${name}\n`)),
        );
        await vi.advanceTimersByTimeAsync(999);
        const attemptsOfTheFirst = writeExclusive.mock.calls.length;

        // Act
        await vi.advanceTimersByTimeAsync(301);

        // Assert
        expect(calls.map((call) => call.settled())).toEqual([true, true, true]);
        const results = await Promise.all(calls.map((call) => call.ended));
        expect(results.map((result) => (result as TsgitError).data)).toEqual(
          [path, path, path].map(lockedData),
        );
        expect(writeExclusive.mock.calls.length).toBeGreaterThanOrEqual(attemptsOfTheFirst + 3);
      });
    });
  });
});
