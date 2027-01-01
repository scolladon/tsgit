/// <reference lib="dom" />
/**
 * Property tests for what a caller finds at a path while another renames over it or the store
 * fails: a read gives one version of the file, whole, and a refused create leaves nothing.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFileSystem } from '../../../../src/adapters/browser/browser-file-system.js';
import { lockManager } from './web-locks-double.js';

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: lockManager().locks });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const INVARIANT_NUM_RUNS = 100;
const MAX_FILE_BYTES = 8;
const MAX_RENAMES = 6;
const MAX_READS = 6;
const MAX_TICKS = 12;

const rejectionNamed = (name: string): { readonly name: string } => ({ name });

/** The bytes of the `index`-th version: one value fills it, so a mix of two versions shows. */
const versionBytes = (size: number, index: number): Uint8Array =>
  new Uint8Array(size).fill(index + 1);

/** How an engine reads a `File` whose file was replaced since: through the new bytes at the old
 *  length, not at all, or as it was. */
const STALE_READS = ['through', 'rejects', 'kept'] as const;

/** Dates do not tell two versions apart: one engine gives them to the second. */
const ONE_DATE = 1;

interface Race {
  readonly sizes: ReadonlyArray<number>;
  /** How many ticks each read waits before it starts. */
  readonly readStarts: ReadonlyArray<number>;
  /** How many ticks each call on a handle takes. */
  readonly delays: ReadonlyArray<number>;
  readonly staleRead: (typeof STALE_READS)[number];
}

const arbRace = (): fc.Arbitrary<Race> => {
  const ticks = fc.integer({ min: 0, max: MAX_TICKS });
  return fc.record({
    sizes: fc.array(fc.integer({ min: 1, max: MAX_FILE_BYTES }), {
      minLength: 1,
      maxLength: MAX_RENAMES + 1,
    }),
    readStarts: fc.array(ticks, { minLength: 1, maxLength: MAX_READS }),
    delays: fc.array(ticks, { minLength: 1, maxLength: MAX_TICKS }),
    staleRead: fc.constantFrom(...STALE_READS),
  });
};

const wait = async (ticks: number): Promise<void> => {
  for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
};

/** A root with the first version at `f` and each later one at its own name, to be moved there. */
const rootRacing = ({ sizes, delays, staleRead }: Race): FileSystemDirectoryHandle => {
  const files = new Map(
    sizes.map((size, index) => [index === 0 ? 'f' : `v${index}`, versionBytes(size, index)]),
  );
  let calls = 0;
  const pause = (): Promise<void> => {
    calls += 1;
    return wait(delays[calls % delays.length] as number);
  };
  const halfAs = (name: string, seen: Uint8Array, from: number, to: number): Uint8Array => {
    const held = files.get(name);
    if (held === seen || staleRead === 'kept') return seen.slice(from, to);
    if (held === undefined || staleRead === 'rejects') throw rejectionNamed('NotReadableError');
    return held.slice(from, to);
  };
  const blobOf = (name: string, seen: Uint8Array, from: number, to: number) => ({
    size: to - from,
    arrayBuffer: async () => {
      const middle = from + Math.floor((to - from) / 2);
      await pause();
      const start = halfAs(name, seen, from, middle);
      await pause();
      return new Uint8Array([...start, ...halfAs(name, seen, middle, to)]).buffer;
    },
  });
  const handleOf = (name: string) => ({
    getFile: async () => {
      await pause();
      const seen = files.get(name);
      if (seen === undefined) throw rejectionNamed('NotFoundError');
      return {
        ...blobOf(name, seen, 0, seen.length),
        lastModified: ONE_DATE,
        slice: (from: number, to: number) =>
          blobOf(name, seen, Math.min(from, seen.length), Math.min(to, seen.length)),
      };
    },
    move: async (_directory: unknown, leaf: string) => {
      await pause();
      files.set(leaf, files.get(name) as Uint8Array);
      files.delete(name);
      await pause();
    },
  });
  const getFileHandle = async (name: string) => {
    if (!files.has(name)) throw rejectionNamed('NotFoundError');
    return handleOf(name);
  };
  return { getFileHandle } as unknown as FileSystemDirectoryHandle;
};

/** Renames every later version onto `f`, one after the other, while `read` reads it. */
const readsBesideRenames = async (
  race: Race,
  read: (sut: BrowserFileSystem) => Promise<Uint8Array>,
): Promise<ReadonlyArray<Uint8Array>> => {
  const root = rootRacing(race);
  const mover = new BrowserFileSystem(root);
  const sut = new BrowserFileSystem(root);
  const renameAll = async (): Promise<void> => {
    for (let index = 1; index < race.sizes.length; index += 1) {
      await mover.rename(`v${index}`, 'f');
    }
  };
  const readAfter = async (ticks: number): Promise<Uint8Array> => {
    await wait(ticks);
    return read(sut);
  };
  const [results] = await Promise.all([Promise.all(race.readStarts.map(readAfter)), renameAll()]);
  return results;
};

const FAULT_STEPS = ['getFileHandle', 'createWritable', 'write', 'close', 'none'] as const;

interface Creation {
  readonly fault: (typeof FAULT_STEPS)[number];
  readonly occupant: Uint8Array | undefined;
  readonly data: Uint8Array;
}

const arbCreation = (): fc.Arbitrary<Creation> =>
  fc.record({
    fault: fc.constantFrom(...FAULT_STEPS),
    occupant: fc.option(fc.uint8Array({ maxLength: MAX_FILE_BYTES }), { nil: undefined }),
    data: fc.uint8Array({ maxLength: MAX_FILE_BYTES }),
  });

const FAULT = rejectionNamed('QuotaExceededError');

/** A root that holds `occupant` at `f`, and fails at one step of a creation. An open writable
 *  keeps the entry from being removed, and its bytes show once it is closed. */
const rootFailing = ({ fault, occupant }: Creation) => {
  const files = new Map<string, Uint8Array>(occupant === undefined ? [] : [['f', occupant]]);
  let isOpen = false;
  const failAt = (step: Creation['fault']): void => {
    if (step === fault) throw FAULT;
  };
  const writableOf = (name: string) => {
    let pending = new Uint8Array(0);
    return {
      write: async (bytes: Uint8Array) => {
        failAt('write');
        pending = new Uint8Array(bytes);
      },
      close: async () => {
        failAt('close');
        isOpen = false;
        files.set(name, pending);
      },
      abort: async () => {
        isOpen = false;
      },
    };
  };
  const handleOf = (name: string) => ({
    createWritable: async () => {
      failAt('createWritable');
      isOpen = true;
      return writableOf(name);
    },
  });
  const getFileHandle = async (name: string, options?: { readonly create?: boolean }) => {
    if (files.has(name)) return handleOf(name);
    if (options?.create !== true) throw rejectionNamed('NotFoundError');
    failAt('getFileHandle');
    files.set(name, new Uint8Array(0));
    return handleOf(name);
  };
  const removeEntry = async (name: string): Promise<void> => {
    if (isOpen) throw rejectionNamed('NoModificationAllowedError');
    files.delete(name);
  };
  return { root: { getFileHandle, removeEntry } as unknown as FileSystemDirectoryHandle, files };
};

describe('BrowserFileSystem reads beside renames', () => {
  describe('Given an arbitrary file renamed over while it is read', () => {
    describe('When the whole file is read', () => {
      it('Then the bytes are one version, whole', async () => {
        // Arrange
        const arbitrary = arbRace();

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbitrary, async (race) => {
            const results = await readsBesideRenames(race, (sut) => sut.read('f'));

            const versions = race.sizes.map(versionBytes);
            for (const result of results) expect(versions).toContainEqual(result);
          }),
          { numRuns: INVARIANT_NUM_RUNS },
        );
      });
    });

    describe('When a range of it is read', () => {
      it('Then the bytes are that range of one version', async () => {
        // Arrange
        const bound = fc.integer({ min: 0, max: MAX_FILE_BYTES });

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbRace(), bound, bound, async (race, offset, length) => {
            const results = await readsBesideRenames(race, (sut) =>
              sut.readSlice('f', offset, length),
            );

            const ranges = race.sizes.map((size, index) =>
              versionBytes(size, index).slice(offset, offset + length),
            );
            for (const result of results) expect(ranges).toContainEqual(result);
          }),
          { numRuns: INVARIANT_NUM_RUNS },
        );
      });
    });
  });
});

describe('BrowserFileSystem writeExclusive over a store that fails', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('Given an arbitrary fault and occupant', () => {
    describe('When a file is created', () => {
      it('Then the path holds the new file when the call succeeds, else what it held before', async () => {
        // Arrange
        vi.stubGlobal('navigator', {
          locks: { request: (_name: string, run: () => Promise<void>) => run() },
        });

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbCreation(), async (creation) => {
            const { root, files } = rootFailing(creation);
            const sut = new BrowserFileSystem(root);

            const isCreated = await sut.writeExclusive('f', creation.data).then(
              () => true,
              () => false,
            );

            expect(files.get('f')).toEqual(isCreated ? creation.data : creation.occupant);
            expect(isCreated).toBe(creation.occupant === undefined && creation.fault === 'none');
          }),
          { numRuns: INVARIANT_NUM_RUNS },
        );
      });
    });
  });
});
