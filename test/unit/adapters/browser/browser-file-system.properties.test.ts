/// <reference lib="dom" />
/**
 * Property tests for what a caller finds at a path while another replaces it or the store
 * fails: a read gives one version of the file, whole, and a refused create leaves nothing. And for
 * what a writable is handed: the bytes of the caller's view, and no other byte of its buffer.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFileSystem } from '../../../../src/adapters/browser/browser-file-system.js';
import { CHUNK_WRITERS, chunkRecorder } from './chunk-recorder-double.js';
import { lockManager } from './web-locks-double.js';

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: lockManager().locks });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const INVARIANT_NUM_RUNS = 100;
const MAX_FILE_BYTES = 8;
const MAX_REPLACEMENTS = 6;
const MAX_READS = 6;
const MAX_TICKS = 12;
// About as long as the replacements take, so that reads meet the last ones too.
const MAX_TICKS_BEFORE_READ = 20 * MAX_TICKS;
// Long enough for a read to be under way.
const MAX_TICKS_BEFORE_SHOWN = 4 * MAX_TICKS;

const rejectionNamed = (name: string): { readonly name: string } => ({ name });

/** The bytes of the `index`-th version: one value fills it, so a mix of two versions shows. */
const versionBytes = (size: number, index: number): Uint8Array =>
  new Uint8Array(size).fill(index + 1);

/** How an engine reads a `File` whose file was replaced since: through the new bytes at the old
 *  length, not at all, or as it was. */
const STALE_READS = ['through', 'rejects', 'kept'] as const;

/** Dates do not tell two versions apart: one engine gives them to the second. */
const ONE_DATE = 1;

const REPLACEMENT_KINDS = ['rename', 'write', 'writeStream', 'append'] as const;

interface Replacement {
  readonly kind: (typeof REPLACEMENT_KINDS)[number];
  readonly size: number;
}

interface Race {
  readonly firstSize: number;
  readonly replacements: ReadonlyArray<Replacement>;
  /** How many ticks each read waits before it starts. */
  readonly readStarts: ReadonlyArray<number>;
  /** How many ticks each call on a handle takes. */
  readonly delays: ReadonlyArray<number>;
  /** How many ticks after its close the bytes of a writable show. */
  readonly ticksBeforeShown: number;
  readonly staleRead: (typeof STALE_READS)[number];
}

const arbRace = (): fc.Arbitrary<Race> => {
  const ticks = fc.integer({ min: 0, max: MAX_TICKS });
  const size = fc.integer({ min: 1, max: MAX_FILE_BYTES });
  return fc.record({
    firstSize: size,
    replacements: fc.array(fc.record({ kind: fc.constantFrom(...REPLACEMENT_KINDS), size }), {
      minLength: 1,
      maxLength: MAX_REPLACEMENTS,
    }),
    readStarts: fc.array(fc.integer({ min: 0, max: MAX_TICKS_BEFORE_READ }), {
      minLength: 1,
      maxLength: MAX_READS,
    }),
    delays: fc.array(ticks, { minLength: 1, maxLength: MAX_TICKS }),
    ticksBeforeShown: fc.integer({ min: 0, max: MAX_TICKS_BEFORE_SHOWN }),
    staleRead: fc.constantFrom(...STALE_READS),
  });
};

const wait = async (ticks: number): Promise<void> => {
  for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve();
};

/** What `f` holds at first and after each replacement: an append keeps what was there. */
const versionsOf = ({ firstSize, replacements }: Race): ReadonlyArray<Uint8Array> => {
  let current = versionBytes(firstSize, 0);
  const versions = [current];
  for (const [index, { kind, size }] of replacements.entries()) {
    const kept = kind === 'append' ? current : [];
    current = new Uint8Array([...kept, ...versionBytes(size, index + 1)]);
    versions.push(current);
  }
  return versions;
};

/** A chunk as `write` or `writeStream` gives it, or as `append` does. */
type Chunk = Uint8Array | { readonly data: Uint8Array; readonly position: number };

/** A root with the first version at `f`, and at `v<index>` each file to be moved there. */
const rootRacing = ({
  firstSize,
  replacements,
  delays,
  ticksBeforeShown,
  staleRead,
}: Race): FileSystemDirectoryHandle => {
  const files = new Map([['f', versionBytes(firstSize, 0)]]);
  for (const [index, { size }] of replacements.entries()) {
    files.set(`v${index + 1}`, versionBytes(size, index + 1));
  }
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
  const handleOf = (name: string) => {
    // One engine ends a close before its bytes show; a look through the same handle waits for them.
    let shown = Promise.resolve();
    const getFile = async () => {
      await shown;
      await pause();
      const seen = files.get(name);
      if (seen === undefined) throw rejectionNamed('NotFoundError');
      return {
        ...blobOf(name, seen, 0, seen.length),
        lastModified: ONE_DATE,
        slice: (from: number, to: number) =>
          blobOf(name, seen, Math.min(from, seen.length), Math.min(to, seen.length)),
      };
    };
    const createWritable = async () => {
      let pending = new Uint8Array(0);
      await pause();
      return {
        write: async (chunk: Chunk) => {
          const isPlain = chunk instanceof Uint8Array;
          const kept = isPlain ? pending : (files.get(name) as Uint8Array).slice(0, chunk.position);
          pending = new Uint8Array([...kept, ...(isPlain ? chunk : chunk.data)]);
        },
        close: async () => {
          await pause();
          shown = wait(ticksBeforeShown).then(() => {
            files.set(name, pending);
          });
        },
      };
    };
    const move = async (_directory: unknown, leaf: string) => {
      await pause();
      files.set(leaf, files.get(name) as Uint8Array);
      files.delete(name);
      await pause();
    };
    return { getFile, createWritable, move };
  };
  const getFileHandle = async (name: string) => {
    if (!files.has(name)) throw rejectionNamed('NotFoundError');
    return handleOf(name);
  };
  return { getFileHandle } as unknown as FileSystemDirectoryHandle;
};

const bytewise = async function* (bytes: Uint8Array) {
  for (const byte of bytes) yield new Uint8Array([byte]);
};

const replace = async (
  writer: BrowserFileSystem,
  { kind, size }: Replacement,
  index: number,
): Promise<void> => {
  const bytes = versionBytes(size, index);
  if (kind === 'rename') await writer.rename(`v${index}`, 'f');
  if (kind === 'write') await writer.write('f', bytes);
  if (kind === 'writeStream') await writer.writeStream('f', bytewise(bytes));
  if (kind === 'append') await writer.append('f', bytes);
};

/** Makes the replacements of `f`, one after the other, while `read` reads it. */
const readsBesideReplacements = async (
  race: Race,
  read: (sut: BrowserFileSystem) => Promise<Uint8Array>,
): Promise<ReadonlyArray<Uint8Array>> => {
  const root = rootRacing(race);
  const writer = new BrowserFileSystem(root);
  const sut = new BrowserFileSystem(root);
  const replaceAll = async (): Promise<void> => {
    for (const [index, replacement] of race.replacements.entries()) {
      await replace(writer, replacement, index + 1);
    }
  };
  const readAfter = async (ticks: number): Promise<Uint8Array> => {
    await wait(ticks);
    return read(sut);
  };
  const [results] = await Promise.all([Promise.all(race.readStarts.map(readAfter)), replaceAll()]);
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

describe('BrowserFileSystem reads beside replacements', () => {
  describe('Given an arbitrary file replaced while it is read', () => {
    describe('When the whole file is read', () => {
      it('Then the bytes are one version, whole', async () => {
        // Arrange
        const arbitrary = arbRace();

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbitrary, async (race) => {
            const results = await readsBesideReplacements(race, (sut) => sut.read('f'));

            const versions = versionsOf(race);
            for (const result of results) expect(versions).toContainEqual(result);
          }),
          { numRuns: INVARIANT_NUM_RUNS },
        );
      });
    });

    describe('When a range of it is read', () => {
      it('Then the bytes are that range of one version', async () => {
        // Arrange
        const arbOffset = fc.integer({ min: 0, max: MAX_FILE_BYTES / 2 });
        const arbLength = fc.integer({ min: 0, max: MAX_FILE_BYTES });

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(arbRace(), arbOffset, arbLength, async (race, offset, length) => {
            const results = await readsBesideReplacements(race, (sut) =>
              sut.readSlice('f', offset, length),
            );

            const ranges = versionsOf(race).map((version) =>
              version.slice(offset, offset + length),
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

describe('BrowserFileSystem bytes handed to a writable', () => {
  describe.each(CHUNK_WRITERS)('Given an arbitrary view of a buffer', ({ name, invoke }) => {
    describe(`When ${name} writes it`, () => {
      it('Then the writable is handed the bytes of the view, in a buffer of their own', async () => {
        // Arrange
        vi.stubGlobal('navigator', { locks: lockManager().locks });
        const bound = fc.nat({ max: 2 * MAX_FILE_BYTES });
        const buffer = fc.uint8Array({ maxLength: 2 * MAX_FILE_BYTES });

        // Act + Assert
        await fc.assert(
          fc.asyncProperty(buffer, bound, bound, async (bytes, from, to) => {
            const { root, handed } = chunkRecorder();
            const sut = new BrowserFileSystem(root);

            await invoke(sut, bytes.subarray(from, to));

            expect(handed.map((chunk) => new Uint8Array(chunk.buffer))).toEqual([
              bytes.slice(from, to),
            ]);
          }),
          { numRuns: INVARIANT_NUM_RUNS },
        );
      });
    });
  });
});
