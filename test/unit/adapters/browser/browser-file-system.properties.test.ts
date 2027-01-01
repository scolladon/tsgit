/// <reference lib="dom" />
/**
 * Property tests for what a caller finds at a path while the store changes or fails under the
 * adapter: a read gives one version of the file, whole, and a refused create leaves nothing.
 */
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserFileSystem } from '../../../../src/adapters/browser/browser-file-system.js';

const INVARIANT_NUM_RUNS = 100;
const MAX_FILE_BYTES = 8;
const MAX_CHANGES = 6;

const rejectionNamed = (name: string): { readonly name: string } => ({ name });

/** The bytes of the `index`-th version: one value fills it, so a mix of two versions shows. */
const versionBytes = (size: number, index: number): Uint8Array =>
  new Uint8Array(size).fill(index + 1);

/** How an engine reads a `File` whose file was replaced since: through the new bytes at the old
 *  length, not at all, or as it was. */
const STALE_READS = ['through', 'rejects', 'kept'] as const;

interface Store {
  readonly sizes: ReadonlyArray<number>;
  readonly changes: ReadonlyArray<boolean>;
  readonly staleRead: (typeof STALE_READS)[number];
}

const arbStore = (): fc.Arbitrary<Store> =>
  fc.record({
    sizes: fc.array(fc.integer({ min: 1, max: MAX_FILE_BYTES }), {
      minLength: 1,
      maxLength: MAX_CHANGES,
    }),
    changes: fc.array(fc.boolean(), { maxLength: 3 * MAX_CHANGES }),
    staleRead: fc.constantFrom(...STALE_READS),
  });

/** A root whose one file may become its next version before each call on it. */
const rootReplacing = ({ sizes, changes, staleRead }: Store): FileSystemDirectoryHandle => {
  const versions = sizes.map(versionBytes);
  const schedule = [...changes];
  let current = 0;
  const now = (): Uint8Array => {
    if (schedule.shift() === true) current = Math.min(current + 1, versions.length - 1);
    return versions[current] as Uint8Array;
  };
  const readAs = (seen: Uint8Array, from: number, to: number): ArrayBuffer => {
    const held = now();
    if (held === seen || staleRead === 'kept') return new Uint8Array(seen.slice(from, to)).buffer;
    if (staleRead === 'rejects') throw rejectionNamed('NotReadableError');
    return new Uint8Array(held.slice(from, to)).buffer;
  };
  const blobOf = (seen: Uint8Array, from: number, to: number) => ({
    size: to - from,
    arrayBuffer: async () => readAs(seen, from, to),
  });
  const getFile = async () => {
    const seen = now();
    return {
      ...blobOf(seen, 0, seen.length),
      lastModified: current,
      slice: (from: number, to: number) =>
        blobOf(seen, Math.min(from, seen.length), Math.min(to, seen.length)),
    };
  };
  return { getFileHandle: async () => ({ getFile }) } as unknown as FileSystemDirectoryHandle;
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

describe('BrowserFileSystem while the store changes', () => {
  describe('Given an arbitrary file replaced between any two calls', () => {
    describe('When it is read', () => {
      it('Then the bytes are one version, whole', async () => {
        // Arrange
        const arbitrary = arbStore();

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbitrary, async (store) => {
            const sut = new BrowserFileSystem(rootReplacing(store));

            const result = await sut.read('f');

            expect(store.sizes.map(versionBytes)).toContainEqual(result);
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
          fc.asyncProperty(arbStore(), bound, bound, async (store, offset, length) => {
            const sut = new BrowserFileSystem(rootReplacing(store));

            const result = await sut.readSlice('f', offset, length);

            const ranges = store.sizes.map((size, index) =>
              versionBytes(size, index).slice(offset, offset + length),
            );
            expect(ranges).toContainEqual(result);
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
