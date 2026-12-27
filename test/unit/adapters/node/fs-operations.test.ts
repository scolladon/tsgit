import { constants } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  answersExactly,
  answersExactlySync,
  realFsOps,
  realSyncFsOps,
  takesSystemPath,
  takesSystemPathSync,
  takesTwoSystemPaths,
} from '../../../../src/adapters/node/fs-operations.js';
import { TsgitError } from '../../../../src/domain/index.js';

const PLAIN = '/r/café';
const ESCAPED = '/r/caf\uDCE9';
const ESCAPED_BYTES = Buffer.from('/r/caf\xE9', 'latin1');
/** Two escapes that spell the bytes of `é`, whose one spelling is `é`. */
const MISSPELLED = '/r/\uDCC3\uDCA9';
const MISSPELLED_REFUSAL = {
  code: 'UNSUPPORTED_OPERATION',
  operation: 'filesystem',
  reason: 'the path is not the spelling of its bytes',
};
const LOSSY = '/r/caf\uFFFD';
const OPTIONS = { recursive: true };

type Answer = string | Buffer;

/** An operation that keeps the arguments of each call and gives `answers` in turn. */
const recording = (...answers: ReadonlyArray<Answer>) => {
  const calls: unknown[][] = [];
  const operation = (...args: unknown[]): Answer => {
    calls.push(args);
    return answers[calls.length - 1] ?? 'answer';
  };
  return { calls, operation, asynchronous: async (...args: unknown[]) => operation(...args) };
};

const refusalOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
  return expect.unreachable();
};

const ONE_PATH_FORMS = [
  {
    form: 'asynchronous',
    wrapped: (made: ReturnType<typeof recording>) => takesSystemPath(made.asynchronous),
  },
  {
    form: 'synchronous',
    wrapped: (made: ReturnType<typeof recording>) => takesSystemPathSync(made.operation),
  },
];

describe.each(ONE_PATH_FORMS)('Given an $form operation on one path', ({ wrapped }) => {
  describe('When the path holds no escape', () => {
    it('Then the call gets the same string and options', async () => {
      // Arrange
      const made = recording();
      const sut = wrapped;

      // Act
      const result = await sut(made)(PLAIN, OPTIONS);

      // Assert
      expect(result).toBe('answer');
      expect(made.calls).toStrictEqual([[PLAIN, OPTIONS]]);
    });
  });

  describe('When the path holds an escape', () => {
    it('Then the call gets its bytes and the options', async () => {
      // Arrange
      const made = recording();
      const sut = wrapped;

      // Act
      const result = await sut(made)(ESCAPED, OPTIONS);

      // Assert
      expect(result).toBe('answer');
      expect(made.calls).toStrictEqual([[ESCAPED_BYTES, OPTIONS]]);
    });
  });

  describe('When the path is not the spelling of its bytes', () => {
    it('Then it is refused and no call is made', async () => {
      // Arrange
      const made = recording();
      const sut = wrapped;

      // Act
      const result = await refusalOf(() => sut(made)(MISSPELLED));

      // Assert
      expect(result).toStrictEqual(MISSPELLED_REFUSAL);
      expect(made.calls).toStrictEqual([]);
    });
  });
});

describe('Given an operation on two paths', () => {
  describe.each([
    { label: 'no path', args: [PLAIN, '/r/b'], passed: [PLAIN, '/r/b'] },
    { label: 'the first path', args: [ESCAPED, PLAIN], passed: [ESCAPED_BYTES, PLAIN] },
    { label: 'the second path', args: [PLAIN, ESCAPED], passed: [PLAIN, ESCAPED_BYTES] },
  ] as const)('When $label holds an escape', ({ args, passed }) => {
    it('Then the call gets each path as the system names it, and the options', async () => {
      // Arrange
      const made = recording();
      const sut = takesTwoSystemPaths;

      // Act
      const result = await sut(made.asynchronous)(...args, OPTIONS);

      // Assert
      expect(result).toBe('answer');
      expect(made.calls).toStrictEqual([[...passed, OPTIONS]]);
    });
  });

  describe.each([
    { label: 'first', args: [MISSPELLED, PLAIN] },
    { label: 'second', args: [PLAIN, MISSPELLED] },
  ] as const)('When the $label path is not the spelling of its bytes', ({ args }) => {
    it('Then it is refused and no call is made', async () => {
      // Arrange
      const made = recording();
      const sut = takesTwoSystemPaths;

      // Act
      const result = await refusalOf(() => sut(made.asynchronous)(...args));

      // Assert
      expect(result).toStrictEqual(MISSPELLED_REFUSAL);
      expect(made.calls).toStrictEqual([]);
    });
  });
});

describe('Given an asynchronous operation and a path that is not the spelling of its bytes', () => {
  describe.each([
    {
      label: 'an operation on one path',
      call: () => takesSystemPath(recording().asynchronous)(MISSPELLED),
    },
    {
      label: 'an operation on two paths',
      call: () => takesTwoSystemPaths(recording().asynchronous)(PLAIN, MISSPELLED),
    },
    {
      label: 'an operation that answers a path',
      call: () => answersExactly(recording().asynchronous)(MISSPELLED),
    },
  ])('When $label is called', ({ call }) => {
    it('Then the refusal is a rejection, not a throw in the turn of the caller', async () => {
      // Arrange
      const sut = call;

      // Act
      const result = sut().catch((error: unknown) => error);

      // Assert
      expect(((await result) as TsgitError).data).toStrictEqual(MISSPELLED_REFUSAL);
    });
  });
});

const ANSWERING_FORMS = [
  {
    form: 'asynchronous',
    wrapped: (made: ReturnType<typeof recording>) => answersExactly(made.asynchronous),
  },
  {
    form: 'synchronous',
    wrapped: (made: ReturnType<typeof recording>) => answersExactlySync(made.operation),
  },
];

describe.each(ANSWERING_FORMS)('Given an $form operation whose answer is a path', ({ wrapped }) => {
  describe('When the answer holds no U+FFFD', () => {
    it('Then it is returned after one call, made with the options', async () => {
      // Arrange
      const made = recording(PLAIN);
      const sut = wrapped;

      // Act
      const result = await sut(made)(ESCAPED, 'utf8');

      // Assert
      expect(result).toBe(PLAIN);
      expect(made.calls).toStrictEqual([[ESCAPED_BYTES, 'utf8']]);
    });
  });

  describe('When the answer holds U+FFFD', () => {
    it('Then it is asked again as bytes, and the second answer is used whole', async () => {
      // Arrange
      const made = recording(LOSSY, Buffer.from('/s/th\xE9', 'latin1'));
      const sut = wrapped;

      // Act
      const result = await sut(made)(ESCAPED);

      // Assert
      expect(result).toBe('/s/th\uDCE9');
      expect(made.calls).toStrictEqual([[ESCAPED_BYTES], [ESCAPED_BYTES, 'buffer']]);
    });
  });

  describe('When the runtime answers text where bytes are asked', () => {
    it('Then the text is the answer', async () => {
      // Arrange
      const made = recording(LOSSY, LOSSY);
      const sut = wrapped;

      // Act
      const result = await sut(made)(PLAIN);

      // Assert
      expect(result).toBe(LOSSY);
      expect(made.calls).toStrictEqual([[PLAIN], [PLAIN, 'buffer']]);
    });
  });

  describe('When the path is not the spelling of its bytes', () => {
    it('Then it is refused and no call is made', async () => {
      // Arrange
      const made = recording();
      const sut = wrapped;

      // Act
      const result = await refusalOf(() => sut(made)(MISSPELLED));

      // Assert
      expect(result).toStrictEqual(MISSPELLED_REFUSAL);
      expect(made.calls).toStrictEqual([]);
    });
  });
});

describe('Given the operations of production', () => {
  describe.each([
    { name: 'access', call: () => realFsOps.access(MISSPELLED, constants.X_OK) },
    { name: 'appendFile', call: () => realFsOps.appendFile(MISSPELLED, '') },
    { name: 'chmod', call: () => realFsOps.chmod(MISSPELLED, 0o600) },
    { name: 'lstat', call: () => realFsOps.lstat(MISSPELLED) },
    { name: 'lutimes', call: () => realFsOps.lutimes(MISSPELLED, 0, 0) },
    { name: 'mkdir', call: () => realFsOps.mkdir(MISSPELLED) },
    { name: 'open', call: () => realFsOps.open(MISSPELLED) },
    { name: 'opendir', call: () => realFsOps.opendir(MISSPELLED) },
    { name: 'readdir', call: () => realFsOps.readdir(MISSPELLED) },
    { name: 'readFile', call: () => realFsOps.readFile(MISSPELLED) },
    { name: 'readlink', call: () => realFsOps.readlink(MISSPELLED) },
    { name: 'realpath', call: () => realFsOps.realpath(MISSPELLED) },
    { name: 'rename, from', call: () => realFsOps.rename(MISSPELLED, PLAIN) },
    { name: 'rename, to', call: () => realFsOps.rename(PLAIN, MISSPELLED) },
    { name: 'rm', call: () => realFsOps.rm(MISSPELLED) },
    { name: 'rmdir', call: () => realFsOps.rmdir(MISSPELLED) },
    { name: 'stat', call: () => realFsOps.stat(MISSPELLED) },
    { name: 'symlink, its target', call: () => realFsOps.symlink(MISSPELLED, PLAIN) },
    { name: 'symlink, its path', call: () => realFsOps.symlink(PLAIN, MISSPELLED) },
    { name: 'writeFile', call: () => realFsOps.writeFile(MISSPELLED, '') },
    { name: 'accessSync', call: () => realSyncFsOps.accessSync(MISSPELLED) },
    { name: 'lstatSync', call: () => realSyncFsOps.lstatSync(MISSPELLED) },
    { name: 'openSync', call: () => realSyncFsOps.openSync(MISSPELLED, 'r') },
    { name: 'readlinkSync', call: () => realSyncFsOps.readlinkSync(MISSPELLED) },
    { name: 'realpathSync', call: () => realSyncFsOps.realpathSync.native(MISSPELLED) },
    { name: 'statSync', call: () => realSyncFsOps.statSync(MISSPELLED) },
  ])('When $name takes a path that is not the spelling of its bytes', ({ call }) => {
    it('Then it is refused', async () => {
      // Arrange
      const sut = call;

      // Act
      const result = await refusalOf(sut);

      // Assert
      expect(result).toStrictEqual(MISSPELLED_REFUSAL);
    });
  });

  // Windows keeps a link target as UTF-16, which cannot hold the byte.
  describe.skipIf(process.platform === 'win32')('When a link is made to a raw target', () => {
    let directory: string;

    beforeEach(async () => {
      directory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'tsgit-fs-operations-'));
    });

    afterEach(async () => {
      await fsPromises.rm(directory, { recursive: true, force: true });
    });

    it('Then the link holds the bytes, and both reads give the escape back', async () => {
      // Arrange
      const link = path.join(directory, 'link');
      const sut = realFsOps;

      // Act
      await sut.symlink('to\uDCE9', link);

      // Assert
      expect(await fsPromises.readlink(link, 'buffer')).toStrictEqual(
        Buffer.from('to\xE9', 'latin1'),
      );
      expect(await sut.readlink(link)).toBe('to\uDCE9');
      expect(realSyncFsOps.readlinkSync(link)).toBe('to\uDCE9');
    });
  });
});
