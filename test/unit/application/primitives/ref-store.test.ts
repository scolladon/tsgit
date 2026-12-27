import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { lstatIfPresent } from '../../../../src/application/primitives/internal/fs-probes.js';
import { validateHead } from '../../../../src/application/primitives/internal/head-file.js';
import { assertRepository } from '../../../../src/application/primitives/internal/repo-state.js';
import {
  createRefStore,
  getRefStore,
  type RefUpdate,
} from '../../../../src/application/primitives/ref-store.js';
import { appendReflog, readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { MAX_REFLOG_BYTES } from '../../../../src/application/primitives/types.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import {
  fileExists,
  fileNotFound,
  notADirectory,
  pathTooLong,
  permissionDenied,
  TsgitError,
  unsupportedOperation,
} from '../../../../src/domain/error.js';
import { encode, encodeEscaped, hasEscapedBytes } from '../../../../src/domain/objects/encoding.js';
import type { AuthorIdentity, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/index.js';
import type { Context } from '../../../../src/ports/context.js';
import type { DirEntry, FileStat } from '../../../../src/ports/file-system.js';
import {
  buildRefBlock,
  buildReftable,
  buildReftableHeader,
} from '../../../fixtures/refs/reftable-writers.js';
import {
  buildSeededContext,
  instrumentedContext,
  withoutRawBytes,
  writeForgedTag,
} from './fixtures.js';
import { commonReftableDir, withReftableStorage, writeReftableFiles } from './reftable-fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/** Makes listing the given directories fail as the permissions do. */
function refuseListing(ctx: Context, dirs: ReadonlyArray<string>): void {
  const readdir = ctx.fs.readdir.bind(ctx.fs);
  vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (p: string) => {
    if (dirs.includes(p)) throw permissionDenied(p);
    return readdir(p);
  });
}

/** A single-record ref-block table naming `refName -> id`. */
function buildSingleRefTable(refName: string, id: Uint8Array): Uint8Array {
  const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
  const header = buildReftableHeader(headerSpec);
  const block = buildRefBlock({
    records: [{ name: refName, value: { kind: 'direct', id } }],
    restartIndices: [0],
    isFirstBlock: true,
    headerLength: header.length,
  });
  return buildReftable({ ...headerSpec, blocks: [block] });
}

/** Every port method that answers a path's metadata without reading its bytes. */
const METADATA_PROBES: ReadonlySet<string> = new Set(['stat', 'lstat']);

/** Every port method a loose ref's content can be read through. */
const LOOSE_READS: ReadonlySet<string> = new Set(['readUtf8', 'openWithNoFollow']);

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1716240000,
  timezoneOffset: '+0000',
};

const reflogEntry = (overrides: Partial<ReflogEntry> = {}): ReflogEntry => ({
  oldId: 'a'.repeat(40) as ObjectId,
  newId: 'b'.repeat(40) as ObjectId,
  identity: IDENTITY,
  message: 'commit: seed',
  ...overrides,
});

describe('ref-store', () => {
  describe('Given refs that resolve to a direct id', () => {
    describe('When resolveDirect', () => {
      it.each([
        {
          label: 'returns the direct id of a loose ref',
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [],
          name: 'refs/heads/main' as RefName,
          expected: 'a'.repeat(40),
        },
        {
          label: 'returns the direct id of a packed-only ref',
          refs: [],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
          name: 'refs/tags/v1' as RefName,
          expected: 'b'.repeat(40),
        },
        {
          label: 'returns the loose id when both a loose and packed ref exist (loose wins)',
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [{ name: 'refs/heads/main' as RefName, id: 'c'.repeat(40) as ObjectId }],
          name: 'refs/heads/main' as RefName,
          expected: 'a'.repeat(40),
        },
      ])('Then $label', async ({ refs, packedRefs, name, expected }) => {
        // Arrange
        const ctx = await buildSeededContext({ refs, packedRefs });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(name);

        // Assert
        expect(result.kind).toBe('direct');
        if (result.kind === 'direct') {
          expect(result.id).toBe(expected);
        }
      });
    });
  });

  describe('Given a missing ref', () => {
    describe('When resolveDirect', () => {
      it('Then returns missing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/nope' as RefName);

        // Assert
        expect(result.kind).toBe('missing');
      });
    });
  });

  describe('Given a loose ref that exists', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the loose content is read without a separate existence probe', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.resolveDirect('refs/heads/main' as RefName);

        // Assert — one no-follow open and no `exists` or `lstat` probe on the loose path.
        const loosePath = `${ctx.layout.gitDir}/refs/heads/main`;
        expect(calls().filter((c) => c.path === loosePath)).toEqual([
          { method: 'openWithNoFollow', path: loosePath },
        ]);
      });
    });
  });

  describe('Given a symbolic loose ref', () => {
    describe('When resolveDirect', () => {
      it('Then returns symbolic target', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result.kind).toBe('symbolic');
        if (result.kind === 'symbolic') expect(result.target).toBe('refs/heads/main');
      });
    });
  });

  describe('Given a set update', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then resolveDirect returns the written id', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'set', name: 'refs/heads/new' as RefName, id: 'd'.repeat(40) as ObjectId },
        ]);
        const result = await sut.resolveDirect('refs/heads/new' as RefName);

        // Assert
        expect(result.kind).toBe('direct');
        if (result.kind === 'direct') expect(result.id).toBe('d'.repeat(40));
      });
    });
  });

  describe('Given a loose-and-packed ref (the loose value shadows the packed one)', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then both the loose file and the packed-refs line are gone — resolveDirect reports it missing', async () => {
        // Arrange — git's `-d` on a loose-and-packed ref removes both; the
        // packed value must never resurrect once the loose shadow is gone.
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [{ name: 'refs/heads/main' as RefName, id: 'c'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/main' as RefName }]);
        const result = await sut.resolveDirect('refs/heads/main' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
        expect(await ctx.fs.exists('/repo/.git/refs/heads/main')).toBe(false);
        const packedContent = await ctx.fs.readUtf8('/repo/.git/packed-refs');
        expect(packedContent).not.toContain('refs/heads/main');
      });
    });
  });

  describe('Given two updates in one list', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then both refs are written', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);
        const idA = 'a'.repeat(40) as ObjectId;
        const idB = 'b'.repeat(40) as ObjectId;

        // Act
        await sut.applyRefUpdates([
          { kind: 'set', name: 'refs/heads/one' as RefName, id: idA },
          { kind: 'set', name: 'refs/heads/two' as RefName, id: idB },
        ]);
        const one = await sut.resolveDirect('refs/heads/one' as RefName);
        const two = await sut.resolveDirect('refs/heads/two' as RefName);

        // Assert
        expect(one).toEqual({ kind: 'direct', id: idA });
        expect(two).toEqual({ kind: 'direct', id: idB });
      });
    });
  });

  describe('Given a list whose second update carries a mismatched expected', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then it throws REF_UPDATE_CONFLICT with name, expected and actual populated', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([
            { kind: 'set', name: 'refs/heads/one' as RefName, id: 'b'.repeat(40) as ObjectId },
            {
              kind: 'set',
              name: 'refs/heads/main' as RefName,
              id: 'c'.repeat(40) as ObjectId,
              expected: 'd'.repeat(40) as ObjectId,
            },
          ]);
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('REF_UPDATE_CONFLICT');
        if (data.code === 'REF_UPDATE_CONFLICT') {
          expect(data.name).toBe('refs/heads/main');
          expect(data.expected).toBe('d'.repeat(40));
          expect(data.actual).toBe('a'.repeat(40));
        }
      });
    });
  });

  describe('Given a set update whose lock file is observed at rename time', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then it writes through the ref lock (transient .lock, then gone)', async () => {
        // Arrange — kills a mutant that swaps `atomicWriteRef` for a plain
        // write: intercepting `rename` observes the lock file mid-flight,
        // right before atomicWriteRef renames it onto the final ref path.
        const ctx = await buildSeededContext();
        const lockPath = '/repo/.git/refs/heads/atomic.lock';
        let lockExistedDuringWrite = false;
        const wrapped = {
          ...ctx,
          fs: {
            ...ctx.fs,
            rename: async (from: string, to: string) => {
              lockExistedDuringWrite = await ctx.fs.exists(lockPath);
              return ctx.fs.rename(from, to);
            },
          },
        };
        const sut = createRefStore(wrapped);

        // Act
        await sut.applyRefUpdates([
          { kind: 'set', name: 'refs/heads/atomic' as RefName, id: 'f'.repeat(40) as ObjectId },
        ]);

        // Assert
        expect(lockExistedDuringWrite).toBe(true);
        expect(await ctx.fs.exists(lockPath)).toBe(false);
      });
    });
  });

  describe('Given a reflogOnly update', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then it appends to the reflog without touching the ref', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);
        const name = 'refs/heads/untouched' as RefName;
        const idA = 'a'.repeat(40) as ObjectId;
        const idB = 'b'.repeat(40) as ObjectId;

        // Act
        await sut.applyRefUpdates([
          { kind: 'reflogOnly', name, reflog: { oldId: idA, newId: idB, message: 'reflog-only' } },
        ]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/heads/untouched')).toBe(false);
        const log = await readReflog(ctx, name);
        expect(log).toHaveLength(1);
        expect(log[0]?.oldId).toBe(idA);
        expect(log[0]?.newId).toBe(idB);
        expect(log[0]?.message).toBe('reflog-only');
      });
    });
  });

  describe('Given an existing ref with a reflog', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then the ref and its reflog are both removed', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);
        const name = 'refs/heads/tmp' as RefName;
        const idA = 'a'.repeat(40) as ObjectId;
        await sut.applyRefUpdates([
          {
            kind: 'set',
            name,
            id: idA,
            reflog: { oldId: 'e'.repeat(40) as ObjectId, newId: idA, message: 'seed' },
          },
        ]);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name }]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/heads/tmp')).toBe(false);
        expect(await ctx.fs.exists('/repo/.git/logs/refs/heads/tmp')).toBe(false);
      });
    });
  });

  describe('Given a packed-only ref', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then packed-refs is rewritten without it and resolveDirect reports it missing', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          packedRefs: [
            { name: 'refs/heads/kept' as RefName, id: 'b'.repeat(40) as ObjectId },
            { name: 'refs/tags/old' as RefName, id: 'a'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/tags/old' as RefName }]);

        // Assert
        expect(await sut.resolveDirect('refs/tags/old' as RefName)).toEqual({ kind: 'missing' });
        expect(await sut.resolveDirect('refs/heads/kept' as RefName)).toEqual({
          kind: 'direct',
          id: 'b'.repeat(40),
        });
        const packedContent = await ctx.fs.readUtf8('/repo/.git/packed-refs');
        expect(packedContent).not.toContain('refs/tags/old');
        expect(packedContent.startsWith('# pack-refs with: peeled fully-peeled sorted ')).toBe(
          true,
        );
      });
    });
  });

  describe('Given a loose-only ref with a canonical packed-refs present', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then the packed-refs lock is taken and released but nothing is written through it or renamed onto packed-refs', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/lo' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const packedRefsPath = '/repo/.git/packed-refs';
        const canonical = `# pack-refs with: peeled fully-peeled sorted \n${'b'.repeat(40)} refs/tags/other\n`;
        await base.fs.writeUtf8(packedRefsPath, canonical);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/lo' as RefName }]);

        // Assert
        const lockPath = `${packedRefsPath}.lock`;
        const log = calls();
        expect(
          log.filter((c) => c.method === 'writeExclusive' && c.path === lockPath),
        ).toHaveLength(1);
        expect(log.filter((c) => c.method === 'write' && c.path === lockPath)).toEqual([]);
        expect(
          log.filter((c) => c.method === 'rename' && c.path.endsWith(`->${packedRefsPath}`)),
        ).toEqual([]);
        expect(await base.fs.readUtf8(packedRefsPath)).toBe(canonical);
        expect(await base.fs.exists(lockPath)).toBe(false);
        expect(await base.fs.exists('/repo/.git/refs/heads/lo')).toBe(false);
      });
    });
  });

  describe('Given two loose and two packed-only tracking refs under one remote directory, and a ref outside it', () => {
    const PACKED_REFS = '/repo/.git/packed-refs';
    const ORIGIN_DIR = '/repo/.git/refs/remotes/origin';
    const names = [
      'refs/remotes/origin/a',
      'refs/remotes/origin/b',
      'refs/remotes/origin/c',
      'refs/remotes/origin/d',
    ] as RefName[];
    const seed = (): Promise<Context> =>
      buildSeededContext({
        refs: [
          { name: 'refs/remotes/origin/a' as RefName, id: 'a'.repeat(40) as ObjectId },
          { name: 'refs/remotes/origin/b' as RefName, id: 'b'.repeat(40) as ObjectId },
        ],
        packedRefs: [
          { name: 'refs/heads/kept' as RefName, id: 'e'.repeat(40) as ObjectId },
          { name: 'refs/remotes/origin/c' as RefName, id: 'c'.repeat(40) as ObjectId },
          { name: 'refs/remotes/origin/d' as RefName, id: 'd'.repeat(40) as ObjectId },
        ],
      });

    describe('When one applyRefUpdates call deletes all four', () => {
      it('Then packed-refs is locked and rewritten once, the directory pruned with one removal attempt, and every ref gone', async () => {
        // Arrange
        const base = await seed();
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates(names.map((name) => ({ kind: 'delete' as const, name })));

        // Assert
        const log = calls();
        expect(
          log.filter((c) => c.method === 'writeExclusive' && c.path === `${PACKED_REFS}.lock`),
        ).toHaveLength(1);
        expect(
          log.filter(
            (c) => c.method === 'rename' && c.path === `${PACKED_REFS}.lock->${PACKED_REFS}`,
          ),
        ).toHaveLength(1);
        expect(log.filter((c) => c.method === 'rmdir' && c.path === ORIGIN_DIR)).toHaveLength(1);
        expect(await base.fs.exists(ORIGIN_DIR)).toBe(false);
        expect(await base.fs.readUtf8(PACKED_REFS)).toBe(
          `# pack-refs with: peeled fully-peeled sorted \n${'e'.repeat(40)} refs/heads/kept\n`,
        );
        for (const name of names) {
          expect(await sut.resolveDirect(name)).toEqual({ kind: 'missing' });
        }
      });
    });

    describe('When the last delete in the call carries a mismatched expected id', () => {
      it('Then it refuses REF_UPDATE_CONFLICT before any ref, file or lock is touched', async () => {
        // Arrange
        const ctx = await seed();
        const packedBefore = await ctx.fs.readUtf8(PACKED_REFS);
        const sut = createRefStore(ctx);
        const updates = names.map((name) => ({ kind: 'delete' as const, name }));
        const mismatched = { ...updates[3], expected: 'f'.repeat(40) as ObjectId } as RefUpdate;

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([...updates.slice(0, 3), mismatched]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'REF_UPDATE_CONFLICT',
          name: 'refs/remotes/origin/d',
          expected: 'f'.repeat(40),
          actual: 'd'.repeat(40),
        });
        expect(await ctx.fs.readUtf8(`${ORIGIN_DIR}/a`)).toBe(`${'a'.repeat(40)}\n`);
        expect(await ctx.fs.readUtf8(PACKED_REFS)).toBe(packedBefore);
      });
    });

    describe("When the second delete's loose lock is already held", () => {
      it('Then it refuses REF_LOCKED naming it, the first ref is untouched and no lock it took remains', async () => {
        // Arrange
        const ctx = await seed();
        await ctx.fs.write(`${ORIGIN_DIR}/b.lock`, new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates(names.map((name) => ({ kind: 'delete' as const, name })));
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'REF_LOCKED',
          name: 'refs/remotes/origin/b',
        });
        expect(await ctx.fs.readUtf8(`${ORIGIN_DIR}/a`)).toBe(`${'a'.repeat(40)}\n`);
        expect(await ctx.fs.exists(`${ORIGIN_DIR}/a.lock`)).toBe(false);
        expect(await ctx.fs.exists(`${PACKED_REFS}.lock`)).toBe(false);
      });
    });
  });

  describe('Given branches a and b, and a held lock on a', () => {
    const seedAB = async (): Promise<Context> => {
      const ctx = await buildSeededContext({
        refs: [
          { name: 'refs/heads/a' as RefName, id: 'a'.repeat(40) as ObjectId },
          { name: 'refs/heads/b' as RefName, id: 'b'.repeat(40) as ObjectId },
        ],
      });
      await ctx.fs.write('/repo/.git/refs/heads/a.lock', new Uint8Array(0));
      return ctx;
    };

    describe('When one applyRefUpdates call deletes a name more than once', () => {
      it.each([
        {
          label: 'the smallest duplicated name is named, as git sorts before rejecting',
          updates: ['refs/heads/b', 'refs/heads/b', 'refs/heads/a', 'refs/heads/a'],
          duplicate: 'refs/heads/a',
          expected: undefined,
        },
        {
          label: 'the duplicate refuses before the held lock on a is met',
          updates: ['refs/heads/a', 'refs/heads/b', 'refs/heads/b'],
          duplicate: 'refs/heads/b',
          expected: undefined,
        },
        {
          label: 'the duplicate refuses before a mismatched compare-and-swap',
          updates: ['refs/heads/b', 'refs/heads/b'],
          duplicate: 'refs/heads/b',
          expected: 'f'.repeat(40),
        },
      ])('Then $label and nothing changes', async ({ updates, duplicate, expected }) => {
        // Arrange
        const ctx = await seedAB();
        const sut = createRefStore(ctx);
        const deletes = updates.map(
          (name): RefUpdate => ({
            kind: 'delete',
            name: name as RefName,
            ...(expected === undefined ? {} : { expected: expected as ObjectId }),
          }),
        );

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates(deletes);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'REF_CYCLE_DETECTED',
          chain: [duplicate, duplicate],
        });
        expect(await sut.resolveDirect('refs/heads/a' as RefName)).toEqual({
          kind: 'direct',
          id: 'a'.repeat(40),
        });
        expect(await sut.resolveDirect('refs/heads/b' as RefName)).toEqual({
          kind: 'direct',
          id: 'b'.repeat(40),
        });
        expect(await ctx.fs.exists('/repo/.git/refs/heads/a.lock')).toBe(true);
        expect(await ctx.fs.exists('/repo/.git/refs/heads/b.lock')).toBe(false);
      });
    });
  });

  describe('Given a packed-refs snapshot the store has already loaded', () => {
    describe('When a loose-only ref is deleted', () => {
      it('Then the packed-refs file is not read again', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/lo' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [{ name: 'refs/tags/p' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);
        await sut.resolveDirect('refs/tags/p' as RefName);
        const before = calls().length;

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/lo' as RefName }]);

        // Assert
        const reads = calls()
          .slice(before)
          .filter((c) => c.path === '/repo/.git/packed-refs' && !METADATA_PROBES.has(c.method));
        expect(reads).toEqual([]);
        expect(await sut.resolveDirect('refs/heads/lo' as RefName)).toEqual({ kind: 'missing' });
      });
    });

    describe('When a packed-only ref is deleted and another packed ref is resolved afterwards', () => {
      it('Then the rewrite re-seeds the snapshot — the later lookup reads no packed-refs bytes', async () => {
        // Arrange
        const base = await buildSeededContext({
          packedRefs: [
            { name: 'refs/heads/kept' as RefName, id: 'b'.repeat(40) as ObjectId },
            { name: 'refs/tags/old' as RefName, id: 'a'.repeat(40) as ObjectId },
          ],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/tags/old' as RefName }]);
        const before = calls().length;

        // Act
        const result = await sut.resolveDirect('refs/heads/kept' as RefName);

        // Assert
        const reads = calls()
          .slice(before)
          .filter((c) => c.path === '/repo/.git/packed-refs' && !METADATA_PROBES.has(c.method));
        expect(reads).toEqual([]);
        expect(result).toEqual({ kind: 'direct', id: 'b'.repeat(40) });
        expect(await sut.resolveDirect('refs/tags/old' as RefName)).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given the only ref under a nested namespace directory', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then the now-empty nested directory is pruned, matching git', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/remotes/origin/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: 'refs/remotes/origin/main' as RefName },
        ]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/remotes/origin')).toBe(false);
      });
    });
  });

  describe('Given the only ref under a nested namespace directory, with a reflog', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then the now-empty nested LOG directory is pruned too, matching git', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/remotes/origin/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await appendReflog(ctx, 'refs/remotes/origin/main' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: 'refs/remotes/origin/main' as RefName },
        ]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/logs/refs/remotes/origin')).toBe(false);
      });
    });
  });

  describe('Given a two-component ref that is the only ref and the only reflog', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then refs, logs and logs/refs all survive — no parent at or above the namespace root is pruned', async () => {
        // Arrange
        const name = 'refs/foo' as RefName;
        const ctx = await buildSeededContext({ refs: [{ name, id: 'a'.repeat(40) as ObjectId }] });
        await appendReflog(ctx, name, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name }]);

        // Assert
        expect(await ctx.fs.readdir('/repo/.git/refs')).toEqual([]);
        expect(await ctx.fs.readdir('/repo/.git/logs/refs')).toEqual([]);
        expect((await ctx.fs.readdir('/repo/.git/logs')).map((entry) => entry.name)).toEqual([
          'refs',
        ]);
      });
    });
  });

  describe('Given the only ref and log under a nested namespace directory', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then both nested directories are pruned without listing any directory', async () => {
        // Arrange
        const name = 'refs/remotes/origin/main' as RefName;
        const base = await buildSeededContext({ refs: [{ name, id: 'a'.repeat(40) as ObjectId }] });
        await appendReflog(base, name, reflogEntry());
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name }]);

        // Assert
        expect(calls().filter((call) => call.method === 'readdir')).toEqual([]);
        expect(await base.fs.exists('/repo/.git/refs/remotes/origin')).toBe(false);
        expect(await base.fs.exists('/repo/.git/logs/refs/remotes/origin')).toBe(false);
        expect(await base.fs.exists('/repo/.git/refs/remotes')).toBe(true);
        expect(await base.fs.exists('/repo/.git/logs/refs/remotes')).toBe(true);
      });
    });
  });

  describe('Given the only branch in the repository, with a reflog', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then logs/refs/heads survives empty, matching git', async () => {
        // Arrange
        const name = 'refs/heads/main' as RefName;
        const ctx = await buildSeededContext({ refs: [{ name, id: 'a'.repeat(40) as ObjectId }] });
        await appendReflog(ctx, name, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name }]);

        // Assert
        expect(await ctx.fs.readdir('/repo/.git/logs/refs/heads')).toEqual([]);
      });
    });
  });

  describe("Given an orphan log file where a nested ref's log directory would be, on an adapter whose exists reports a path under a file as absent", () => {
    describe('When applyRefUpdates deletes that nested ref', () => {
      it.each([
        { label: 'the log parent itself is the file', name: 'refs/remotes/q/z' },
        { label: 'a component above the log parent is the file', name: 'refs/remotes/q/sub/z' },
      ])('Then $label and the orphan log survives byte-unchanged', async ({ name }) => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: name as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await base.fs.writeUtf8('/repo/.git/logs/refs/remotes/q', 'orphan log\n');
        const logPath = `/repo/.git/logs/${name}`;
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            exists: async (path) => (path === logPath ? false : base.fs.exists(path)),
          },
        };
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: name as RefName }]);

        // Assert
        expect(await base.fs.readUtf8('/repo/.git/logs/refs/remotes/q')).toBe('orphan log\n');
        expect(await base.fs.exists('/repo/.git/refs/remotes/q')).toBe(false);
      });
    });
  });

  describe('Given a packed-only ref whose loose directory does not exist', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then the directory its lock created is gone', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          packedRefs: [{ name: 'refs/remotes/gone/z' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/remotes/gone/z' as RefName }]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/remotes/gone')).toBe(false);
        expect(await sut.resolveDirect('refs/remotes/gone/z' as RefName)).toEqual({
          kind: 'missing',
        });
      });
    });
  });

  describe('Given a loose ref file refs/remotes/q in the way of packed refs under it', () => {
    const PACKED = '/repo/.git/packed-refs';
    const BLOCKING = '/repo/.git/refs/remotes/q';
    const seedInTheWay = (): Promise<Context> =>
      buildSeededContext({
        refs: [{ name: 'refs/remotes/q' as RefName, id: 'b'.repeat(40) as ObjectId }],
        packedRefs: [
          { name: 'refs/heads/pk' as RefName, id: 'c'.repeat(40) as ObjectId },
          { name: 'refs/remotes/q/z' as RefName, id: 'a'.repeat(40) as ObjectId },
          { name: 'refs/remotes/q/sub/z' as RefName, id: 'a'.repeat(40) as ObjectId },
        ],
      });
    /** An `fs` answering as the browser adapter does for a path under a
     *  regular file: absent, never "not a directory". */
    const browserLike = (base: Context): Context => {
      const underFile = (p: string): boolean => p.startsWith(`${BLOCKING}/`);
      return {
        ...base,
        fs: {
          ...base.fs,
          exists: async (p) => (underFile(p) ? false : base.fs.exists(p)),
          stat: async (p) => (underFile(p) ? Promise.reject(fileNotFound(p)) : base.fs.stat(p)),
          readUtf8: async (p) =>
            underFile(p) ? Promise.reject(fileNotFound(p)) : base.fs.readUtf8(p),
          writeExclusive: async (p, d) =>
            underFile(p) ? Promise.reject(fileNotFound(p)) : base.fs.writeExclusive(p, d),
        },
      };
    };
    const asIs = (ctx: Context): Context => ctx;

    describe('When applyRefUpdates applies updates under refs/remotes/q', () => {
      it.each([
        {
          label: 'a delete of a packed ref directly under it',
          updates: [{ kind: 'delete', name: 'refs/remotes/q/z' }],
          adapt: asIs,
        },
        {
          label: 'a delete of a packed ref two levels under it',
          updates: [{ kind: 'delete', name: 'refs/remotes/q/sub/z' }],
          adapt: asIs,
        },
        {
          label: 'a delete run whose other delete is a plain packed ref',
          updates: [
            { kind: 'delete', name: 'refs/heads/pk' },
            { kind: 'delete', name: 'refs/remotes/q/z' },
          ],
          adapt: asIs,
        },
        {
          label: 'a delete on an adapter reporting paths under a file as absent',
          updates: [{ kind: 'delete', name: 'refs/remotes/q/sub/z' }],
          adapt: browserLike,
        },
        {
          label: 'a write of a new ref under it',
          updates: [{ kind: 'set', name: 'refs/remotes/q/new', id: 'd'.repeat(40) }],
          adapt: asIs,
        },
        {
          label: 'a write on an adapter reporting paths under a file as absent',
          updates: [{ kind: 'set', name: 'refs/remotes/q/sub/new', id: 'd'.repeat(40) }],
          adapt: browserLike,
        },
      ])(
        'Then $label refuses NOT_A_DIRECTORY naming refs/remotes/q and changes nothing',
        async ({ updates, adapt }) => {
          // Arrange
          const base = await seedInTheWay();
          const packedBefore = await base.fs.readUtf8(PACKED);
          const sut = createRefStore(adapt(base));

          // Act
          let caught: unknown;
          try {
            await sut.applyRefUpdates(updates as RefUpdate[]);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect((caught as TsgitError).data).toEqual({ code: 'NOT_A_DIRECTORY', path: BLOCKING });
          expect(await base.fs.readUtf8(PACKED)).toBe(packedBefore);
          expect(await base.fs.readUtf8(BLOCKING)).toBe(`${'b'.repeat(40)}\n`);
          expect(await base.fs.exists(`${PACKED}.lock`)).toBe(false);
          expect(await base.fs.exists(`${BLOCKING}.lock`)).toBe(false);
        },
      );
    });
  });

  describe('Given refs under refs/remotes/d while refs/remotes/d itself is written, deleted or read', () => {
    const PACKED = '/repo/.git/packed-refs';
    const D = 'refs/remotes/d' as RefName;
    const ID_D = 'a'.repeat(40) as ObjectId;
    const ID_X = 'b'.repeat(40) as ObjectId;
    const NEW_ID = 'd'.repeat(40) as ObjectId;
    const header = '# pack-refs with: peeled fully-peeled sorted ';
    /** Answers as the browser adapter does around a directory: reading it
     *  reports it absent, writing or renaming onto it is denied, removing a
     *  non-empty one reports it absent. */
    const browserLike = (base: Context): Context => ({
      ...base,
      fs: {
        ...base.fs,
        readUtf8: async (p) =>
          (await base.fs.exists(p)) && (await base.fs.stat(p)).isDirectory
            ? Promise.reject(fileNotFound(p))
            : base.fs.readUtf8(p),
        rm: async (p) =>
          (await base.fs.exists(p)) && (await base.fs.stat(p)).isDirectory
            ? Promise.reject(fileNotFound(p))
            : base.fs.rm(p),
      },
    });
    const asIs = (ctx: Context): Context => ctx;
    const seed = async (layout: {
      readonly loose?: ReadonlyArray<string>;
      readonly packed?: ReadonlyArray<string>;
      readonly logged?: ReadonlyArray<string>;
    }): Promise<Context> => {
      const ctx = await buildSeededContext({
        refs: (layout.loose ?? []).map((name) => ({ name: name as RefName, id: ID_X })),
        packedRefs: [
          { name: 'refs/heads/pk' as RefName, id: ID_D },
          ...(layout.packed ?? []).map((name) => ({ name: name as RefName, id: ID_D })),
        ],
      });
      for (const name of layout.logged ?? []) {
        await appendReflog(ctx, name as RefName, reflogEntry());
      }
      return ctx;
    };

    describe('When resolveDirect reads packed refs/remotes/d over a loose directory', () => {
      it.each([
        { label: 'as git reads a directory at a loose path', adapt: asIs },
        { label: 'on an adapter reporting the directory absent', adapt: browserLike },
      ])('Then it resolves the packed value, $label', async ({ adapt }) => {
        // Arrange
        const base = await seed({ loose: ['refs/remotes/d/x'], packed: [D] });
        const sut = createRefStore(adapt(base));

        // Act
        const result = await sut.resolveDirect(D);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: ID_D });
      });
    });

    describe('When applyRefUpdates deletes packed refs/remotes/d over a loose directory', () => {
      it.each([
        {
          label: 'the packed line goes and the directory with its ref stays',
          layout: { loose: ['refs/remotes/d/x'], packed: [D] },
          updates: [D],
          adapt: asIs,
        },
        {
          label: 'a logged ref under it keeps its log directory',
          layout: { loose: ['refs/remotes/d/x'], packed: [D], logged: ['refs/remotes/d/x'] },
          updates: [D],
          adapt: asIs,
        },
        {
          label: 'a run deleting another packed ref first changes both lines',
          layout: { loose: ['refs/remotes/d/x'], packed: [D] },
          updates: ['refs/heads/pk', D],
          adapt: asIs,
        },
        {
          label: 'on an adapter reporting the directory absent',
          layout: { loose: ['refs/remotes/d/x'], packed: [D] },
          updates: [D],
          adapt: browserLike,
        },
      ])('Then $label', async ({ layout, updates, adapt }) => {
        // Arrange
        const base = await seed(layout);
        const logBefore = (layout.logged ?? []).length
          ? await base.fs.readUtf8('/repo/.git/logs/refs/remotes/d/x')
          : undefined;
        const sut = createRefStore(adapt(base));

        // Act
        await sut.applyRefUpdates(
          updates.map((name) => ({ kind: 'delete', name: name as RefName })),
        );

        // Assert
        const pk = updates.some((name) => name === 'refs/heads/pk')
          ? ''
          : `${ID_D} refs/heads/pk\n`;
        expect(await base.fs.readUtf8(PACKED)).toBe(`${header}\n${pk}`);
        expect(await base.fs.readUtf8('/repo/.git/refs/remotes/d/x')).toBe(`${ID_X}\n`);
        expect(await base.fs.exists('/repo/.git/refs/remotes/d.lock')).toBe(false);
        expect(await base.fs.exists(`${PACKED}.lock`)).toBe(false);
        if (logBefore !== undefined) {
          expect(await base.fs.readUtf8('/repo/.git/logs/refs/remotes/d/x')).toBe(logBefore);
        }
      });

      it('Then an empty directory at refs/remotes/d is left in place, as git leaves it', async () => {
        // Arrange
        const base = await seed({ packed: [D] });
        await base.fs.mkdir('/repo/.git/refs/remotes/d');
        const sut = createRefStore(base);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: D }]);

        // Assert
        expect((await base.fs.stat('/repo/.git/refs/remotes/d')).isDirectory).toBe(true);
        expect(await sut.resolveDirect(D)).toEqual({ kind: 'missing' });
      });
    });

    describe('When applyRefUpdates writes refs/remotes/d while refs sit under it', () => {
      it.each([
        {
          label: 'a loose ref under it',
          layout: { loose: ['refs/remotes/d/x'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/x',
          adapt: asIs,
        },
        {
          label: 'a packed-only ref under it',
          layout: { packed: ['refs/remotes/d/x'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/x',
          adapt: asIs,
        },
        {
          label: 'a smaller packed ref beside a loose one',
          layout: { loose: ['refs/remotes/d/y'], packed: ['refs/remotes/d/a'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/a',
          adapt: asIs,
        },
        {
          label: 'a smaller loose ref beside a packed one',
          layout: { loose: ['refs/remotes/d/a'], packed: ['refs/remotes/d/y'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/a',
          adapt: asIs,
        },
        {
          label: 'the smaller of two packed refs under it',
          layout: { packed: ['refs/remotes/d/a', 'refs/remotes/d/y'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/a',
          adapt: asIs,
        },
        {
          label: 'a loose ref beside a smaller lock file, which is not a ref',
          layout: { loose: ['refs/remotes/d/x', 'refs/remotes/d/a.lock'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/x',
          adapt: asIs,
        },
        {
          label: 'a loose ref nested two levels under it',
          layout: { loose: ['refs/remotes/d/sub/x'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/sub/x',
          adapt: asIs,
        },
        {
          label: 'a loose ref under it, written symbolic',
          layout: { loose: ['refs/remotes/d/x'] },
          update: { kind: 'setSymbolic', name: D, target: 'refs/heads/pk' },
          existing: 'refs/remotes/d/x',
          adapt: asIs,
        },
        {
          label: 'a loose ref under it, on an adapter reporting the directory absent',
          layout: { loose: ['refs/remotes/d/x'] },
          update: { kind: 'set', name: D, id: NEW_ID },
          existing: 'refs/remotes/d/x',
          adapt: browserLike,
        },
      ])(
        'Then $label refuses FILE_EXISTS naming it and changes nothing',
        async ({ layout, update, existing, adapt }) => {
          // Arrange
          const base = await seed(layout);
          const packedBefore = await base.fs.readUtf8(PACKED);
          const sut = createRefStore(adapt(base));

          // Act
          let caught: unknown;
          try {
            await sut.applyRefUpdates([update as RefUpdate]);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect((caught as TsgitError).data).toEqual({
            code: 'FILE_EXISTS',
            path: `/repo/.git/${existing}`,
          });
          expect(await base.fs.readUtf8(PACKED)).toBe(packedBefore);
          expect(await base.fs.exists('/repo/.git/refs/remotes/d.lock')).toBe(false);
          expect(await sut.resolveDirect(D)).toEqual({ kind: 'missing' });
        },
      );

      it('Then writing HEAD never reads packed-refs for refs under it', async () => {
        // Arrange
        const base = await seed({ packed: ['refs/remotes/d/x'] });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'set', name: 'HEAD' as RefName, id: NEW_ID }]);

        // Assert
        expect(calls().filter((c) => c.path === PACKED)).toEqual([]);
      });

      it('Then a held lock on refs/remotes/d refuses REF_LOCKED first, as git takes the lock before checking', async () => {
        // Arrange
        const base = await seed({ packed: ['refs/remotes/d/x'] });
        await base.fs.write('/repo/.git/refs/remotes/d.lock', new Uint8Array(0));
        const sut = createRefStore(base);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([{ kind: 'set', name: D, id: NEW_ID }]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'REF_LOCKED', name: D });
      });
    });
  });

  describe("Given the loose ref's parent directory cannot be stat'ed for a reason other than absence", () => {
    describe('When applyRefUpdates deletes the ref', () => {
      it('Then that error propagates and the loose file stays', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/lo' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const denied = permissionDenied('/repo/.git/refs/heads');
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            stat: async (path) => {
              if (path === '/repo/.git/refs/heads') throw denied;
              return base.fs.stat(path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/lo' as RefName }]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(denied);
        expect(await base.fs.exists('/repo/.git/refs/heads/lo')).toBe(true);
      });
    });
  });

  describe('Given an adapter that reports removing a non-empty directory as absent, and a sibling ref remaining', () => {
    describe('When applyRefUpdates deletes the other ref in the nested directory', () => {
      it('Then the delete completes and the directory and sibling are kept', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [
            { name: 'refs/remotes/origin/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/remotes/origin/dev' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            rm: async (path) => {
              if (path === '/repo/.git/refs/remotes/origin') throw fileNotFound(path);
              return base.fs.rm(path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: 'refs/remotes/origin/main' as RefName },
        ]);

        // Assert
        expect(await base.fs.exists('/repo/.git/refs/remotes/origin/main')).toBe(false);
        expect(await base.fs.exists('/repo/.git/refs/remotes/origin/dev')).toBe(true);
      });
    });
  });

  describe('Given a nested directory whose removal fails for a reason other than being non-empty or absent', () => {
    describe('When applyRefUpdates deletes the only ref in it', () => {
      it('Then that error propagates after the ref is gone', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/remotes/origin/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const denied = permissionDenied('/repo/.git/refs/remotes/origin');
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            rmdir: async (path) => {
              if (path === '/repo/.git/refs/remotes/origin') throw denied;
              return base.fs.rmdir?.(path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([
            { kind: 'delete', name: 'refs/remotes/origin/main' as RefName },
          ]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBe(denied);
        expect(await base.fs.exists('/repo/.git/refs/remotes/origin/main')).toBe(false);
      });
    });
  });

  describe('Given HEAD has the only reflog in the repository', () => {
    describe('When applyRefUpdates deletes HEAD through the store', () => {
      it('Then logs/ itself survives — the refs/ pruning never applies to a bare pseudo-ref', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'HEAD' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'HEAD' as RefName }]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/logs')).toBe(true);
      });
    });
  });

  describe('Given the only branch in the repository', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then refs/heads itself survives empty, matching git', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/main' as RefName }]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/heads')).toBe(true);
        expect(await ctx.fs.readdir('/repo/.git/refs/heads')).toEqual([]);
      });
    });
  });

  describe('Given a sibling ref remaining under a nested namespace directory', () => {
    describe('When applyRefUpdates deletes the other ref in it', () => {
      it('Then the directory is kept — it is not empty', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/remotes/origin/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/remotes/origin/dev' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: 'refs/remotes/origin/main' as RefName },
        ]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/remotes/origin')).toBe(true);
        expect(await ctx.fs.exists('/repo/.git/refs/remotes/origin/dev')).toBe(true);
      });
    });
  });

  describe('Given a packed-refs.lock already held', () => {
    describe('When a delete of a packed-only ref is applied', () => {
      it('Then it refuses RESOURCE_LOCKED naming the ref resource and packed-refs.lock path', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          packedRefs: [{ name: 'refs/tags/p' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.write('/repo/.git/packed-refs.lock', new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/tags/p' as RefName }]);
          expect.unreachable();
        } catch (err) {
          const data = (err as TsgitError).data;
          expect(data.code).toBe('RESOURCE_LOCKED');
          if (data.code === 'RESOURCE_LOCKED') {
            expect(data.resource).toBe('ref');
            expect(data.path).toBe('/repo/.git/packed-refs.lock');
          }
        }
      });
    });

    describe('When a delete of a loose-only ref is applied', () => {
      it('Then it refuses RESOURCE_LOCKED and the loose file stays', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/lo' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.write('/repo/.git/packed-refs.lock', new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/lo' as RefName }]);
          expect.unreachable();
        } catch (err) {
          expect((err as TsgitError).data.code).toBe('RESOURCE_LOCKED');
        }
        expect(await ctx.fs.exists('/repo/.git/refs/heads/lo')).toBe(true);
      });
    });

    describe('When a delete of an absent ref is applied', () => {
      it('Then it refuses RESOURCE_LOCKED too — the no-op delete is still gated by the lock', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.write('/repo/.git/packed-refs.lock', new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/never' as RefName }]);
          expect.unreachable();
        } catch (err) {
          expect((err as TsgitError).data.code).toBe('RESOURCE_LOCKED');
        }
      });
    });
  });

  describe('Given a <ref>.lock already held', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then it refuses REF_LOCKED naming the ref, winning over a held packed-refs.lock', async () => {
        // Arrange — both locks are held; REF_LOCKED must win since the
        // loose-ref lock is acquired before the packed-refs lock is ever
        // attempted.
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/busy' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.write('/repo/.git/refs/heads/busy.lock', new Uint8Array(0));
        await ctx.fs.write('/repo/.git/packed-refs.lock', new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/busy' as RefName }]);
          expect.unreachable();
        } catch (err) {
          const data = (err as TsgitError).data;
          expect(data.code).toBe('REF_LOCKED');
          if (data.code === 'REF_LOCKED') expect(data.name).toBe('refs/heads/busy');
        }
      });
    });
  });

  describe('Given an absent ref under a directory that does not exist', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then it resolves without creating the intermediate directory', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: 'refs/heads/deep/er/absent' as RefName },
        ]);

        // Assert
        expect(await ctx.fs.exists('/repo/.git/refs/heads/deep')).toBe(false);
      });
    });
  });

  describe('Given a malformed packed-refs file', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then it refuses INVALID_PACKED_REFS, leaves the loose file intact and removes the lock', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/lo' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await ctx.fs.writeUtf8('/repo/.git/packed-refs', 'not-a-line\n');
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/lo' as RefName }]);
          expect.unreachable();
        } catch (err) {
          expect((err as TsgitError).data.code).toBe('INVALID_PACKED_REFS');
        }
        expect(await ctx.fs.exists('/repo/.git/refs/heads/lo')).toBe(true);
        expect(await ctx.fs.exists('/repo/.git/packed-refs.lock')).toBe(false);
      });
    });
  });

  describe('Given HEAD deleted through the store', () => {
    describe('When applyRefUpdates applies a delete update', () => {
      it('Then the HEAD slot is invalidated — a later resolveDirect(HEAD) observes it missing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/HEAD', `${'a'.repeat(40)}\n`);
        await assertRepository(ctx);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'HEAD' as RefName }]);
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given packed-refs containing multiple entries and resolveDirect of the SECOND one', () => {
    describe('When called', () => {
      it('Then returns the second id (not the first)', async () => {
        // Arrange
        // Kills the `entry.name === name` ConditionalExpression `true` mutant: under
        // `true`, the first entry would always be returned regardless of name.
        const ctx = await buildSeededContext({
          packedRefs: [
            { name: 'refs/tags/first' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/tags/second' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/second' as RefName);

        // Assert
        expect(result.kind).toBe('direct');
        if (result.kind === 'direct') expect(result.id).toBe('b'.repeat(40));
      });
    });
  });

  describe('Given a large packed-refs file', () => {
    describe('When resolveDirect looks up the very last entry', () => {
      it('Then it still returns the right id (name-indexed lookup, not a linear scan)', async () => {
        // Arrange
        const REF_COUNT = 500;
        const packedRefEntry = (i: number): { readonly name: RefName; readonly id: ObjectId } => ({
          name: `refs/tags/t${String(i).padStart(4, '0')}` as RefName,
          id: (i % 10 === 9 ? 'f' : `${i % 10}`).repeat(40) as ObjectId,
        });
        const packedRefs = Array.from({ length: REF_COUNT }, (_, i) => packedRefEntry(i));
        const last = packedRefEntry(REF_COUNT - 1);
        const ctx = await buildSeededContext({ packedRefs });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(last.name);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: last.id });
      });
    });
  });

  describe('Given listRefNames already ran once', () => {
    describe('When resolveDirect looks up a packed-only ref afterward', () => {
      it('Then it still resolves correctly — resolution does not depend on listRefNames having run first', async () => {
        // Arrange — `listRefNames`/`listRefs` scan `packed.entries` directly
        // and never call `packed.byName()`, so this only proves the two
        // paths coexist correctly against the same cached `loaded` instance,
        // not that `byName()`'s index is built lazily (that stays an
        // internal memoisation detail, unobserved here).
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);
        await sut.listRefNames();

        // Act
        const result = await sut.resolveDirect('refs/tags/v1' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'b'.repeat(40) });
      });
    });
  });

  describe('Given a delete update on a ref that exists in neither loose nor packed storage', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then it resolves without creating anything', async () => {
        // Arrange
        // Kills the `if (await ctx.fs.exists(path))` ConditionalExpression `true`
        // mutant: under `true`, rm is always called and would fail on missing path.
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/never' as RefName }]);

        // Assert
        expect(await sut.resolveDirect('refs/heads/never' as RefName)).toEqual({
          kind: 'missing',
        });
        expect(await ctx.fs.exists('/repo/.git/refs/heads/never')).toBe(false);
      });
    });
  });

  describe('Given a set update of a ref that has no loose file yet', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the loose file was created (applySet body is not empty)', async () => {
        // Arrange
        // Kills the BlockStatement `{}` mutant on applySet's body.
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'set', name: 'refs/heads/new2' as RefName, id: 'e'.repeat(40) as ObjectId },
        ]);
        const exists = await ctx.fs.exists('/repo/.git/refs/heads/new2');

        // Assert
        expect(exists).toBe(true);
      });
    });
  });

  describe('Given a packed-refs file whose mtime/size changes between lookups', () => {
    describe('When resolveDirect is called again', () => {
      it('Then the cache is invalidated (key mismatch reloads)', async () => {
        // Arrange
        // Kills `mtimeKey === key` ConditionalExpression `true`: under `true` the
        // cache would be returned stale despite a modification, and the second
        // lookup would yield the pre-update id instead of the new one.
        const ctx = await buildSeededContext({
          packedRefs: [{ name: 'refs/tags/vol' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const first = await sut.resolveDirect('refs/tags/vol' as RefName);

        // Assert
        expect(first.kind).toBe('direct');
        if (first.kind === 'direct') expect(first.id).toBe('a'.repeat(40));

        // Act — Rewrite packed-refs with a different id + different mtime/size.
        await ctx.fs.writeUtf8(
          '/repo/.git/packed-refs',
          `# pack-refs with: peeled\n${'b'.repeat(40)} refs/tags/vol\n`,
        );
        const second = await sut.resolveDirect('refs/tags/vol' as RefName);

        // Assert
        expect(second.kind).toBe('direct');
        if (second.kind === 'direct') expect(second.id).toBe('b'.repeat(40));
      });
    });
  });

  describe('Given two resolveDirect calls on the same packed-refs', () => {
    describe('When called back-to-back', () => {
      it('Then the file is read only once (mtime-based cache)', async () => {
        // Arrange
        // Kills the cache-key StringLiteral and the mtime-caching ConditionalExpression.
        const ctx = await buildSeededContext({
          packedRefs: [{ name: 'refs/tags/cached' as RefName, id: 'f'.repeat(40) as ObjectId }],
        });
        let reads = 0;
        const originalReadUtf8 = ctx.fs.readUtf8.bind(ctx.fs);
        const wrapped = {
          ...ctx,
          fs: {
            ...ctx.fs,
            readUtf8: async (path: string) => {
              if (path === '/repo/.git/packed-refs') reads += 1;
              return originalReadUtf8(path);
            },
          },
        };
        const sut = createRefStore(wrapped);

        // Act
        await sut.resolveDirect('refs/tags/cached' as RefName);
        await sut.resolveDirect('refs/tags/cached' as RefName);

        // Assert — at-most-once: leaves room for a future legitimate
        // stat-then-read pair without pinning the implementation.
        expect(reads).toBeLessThanOrEqual(1);
      });
    });
  });

  describe('Given packed-refs is absent', () => {
    describe('When resolveDirect falls through to loadPackedRefs', () => {
      it('Then it issues one no-follow probe and no exists probe on the packed-refs path', async () => {
        // Arrange
        // Kills a mutant that reintroduces an `exists`-then-`stat` pair: the
        // packed-refs path must see exactly one `lstat` call and zero
        // `exists` calls.
        const base = await buildSeededContext();
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);
        const packedPath = `${ctx.layout.gitDir}/packed-refs`;

        // Act
        await sut.resolveDirect('refs/tags/missing' as RefName);

        // Assert
        expect(calls().filter((c) => c.path === packedPath)).toEqual([
          { method: 'lstat', path: packedPath },
        ]);
      });
    });
  });

  describe('Given a reftable repository with MERGE_HEAD as a file and a branch in the stack', () => {
    describe('When resolveDirect reads each', () => {
      it('Then MERGE_HEAD comes from the file and the branch from the stack', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await writeReftableFiles(ctx, commonReftableDir(ctx), [
          {
            name: 'table1.ref',
            bytes: buildSingleRefTable('refs/heads/main', new Uint8Array(20).fill(0xaa)),
          },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'cc'.repeat(20)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const merge = await sut.resolveDirect('MERGE_HEAD' as RefName);
        const branch = await sut.resolveDirect('refs/heads/main' as RefName);

        // Assert
        expect(merge).toEqual({ kind: 'direct', id: 'cc'.repeat(20) });
        expect(branch).toEqual({ kind: 'direct', id: 'aa'.repeat(20) });
      });
    });
  });

  describe('Given packed-refs is a symbolic link to a packed-refs file', () => {
    describe('When resolveDirect falls through to loadPackedRefs', () => {
      it('Then the followed file answers the name', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const target = `${ctx.layout.gitDir}/repo/elsewhere-packed`;
        await ctx.fs.writeUtf8(target, `${'b'.repeat(40)} refs/tags/p\n`);
        await ctx.fs.symlink(target, `${ctx.layout.gitDir}/packed-refs`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/p' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'b'.repeat(40) });
      });
    });
  });

  describe('Given packed-refs is a dangling symbolic link', () => {
    describe('When resolveDirect falls through to loadPackedRefs', () => {
      it('Then the name is missing, as with no packed-refs at all', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink(`${ctx.layout.gitDir}/nowhere`, `${ctx.layout.gitDir}/packed-refs`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/p' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a symbolic link at packed-refs whose followed stat faults', () => {
    describe('When resolveDirect falls through to loadPackedRefs', () => {
      it('Then the fault propagates instead of reading as absent packed-refs', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const packedPath = `${ctx.layout.gitDir}/packed-refs`;
        await ctx.fs.symlink(`${ctx.layout.gitDir}/repo/elsewhere`, packedPath);
        const fault = permissionDenied(packedPath);
        vi.spyOn(ctx.fs, 'stat').mockRejectedValue(fault);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/p' as RefName).catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given the no-follow probe of a loose ref path faults', () => {
    describe('When resolveDirect reads the name', () => {
      it('Then the fault propagates and the leaf is never opened', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const loosePath = `${ctx.layout.gitDir}/refs/heads/main`;
        const fault = permissionDenied(loosePath);
        vi.spyOn(ctx.fs, 'lstatIfReachable').mockRejectedValue(fault);
        const open = vi.spyOn(ctx.fs, 'openWithNoFollow');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut
          .resolveDirect('refs/heads/main' as RefName)
          .catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
        expect(open).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a directory sitting at the packed-refs path', () => {
    describe('When resolveDirect falls through to loadPackedRefs', () => {
      it('Then the filesystem fault still propagates instead of reading as absent packed-refs', async () => {
        // Arrange — the `stat`-based absence check must scope its
        // FILE_NOT_FOUND swallow to the `stat` call alone: a directory
        // stats successfully (isDirectory: true) and only fails downstream,
        // at the read step. A mutant that widens the try/catch to also cover
        // that read would wrongly resolve this as "no packed refs".
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir(`${ctx.layout.gitDir}/packed-refs`);
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('refs/tags/missing' as RefName);
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert — a directory read refuses PERMISSION_DENIED, as the Node adapter's EISDIR
        // mapping does
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('PERMISSION_DENIED');
        if (data.code === 'PERMISSION_DENIED') {
          expect(data.path).toBe(`${ctx.layout.gitDir}/packed-refs`);
        }
      });
    });
  });

  describe('Given packed refs listed in descending name order', () => {
    describe('When listRefNames runs with no prefix', () => {
      it('Then the result is still sorted ascending — the comparator actually swaps', async () => {
        // Arrange — descending insertion order forces `.sort` to actually
        // reorder elements; an already-ascending fixture would pass even
        // with a comparator that never returns 1.
        const ctx = await buildSeededContext({
          packedRefs: [
            { name: 'refs/heads/zebra' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/mango' as RefName, id: 'b'.repeat(40) as ObjectId },
            { name: 'refs/heads/apple' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames();

        // Assert
        expect(result).toEqual(['refs/heads/apple', 'refs/heads/mango', 'refs/heads/zebra']);
      });
    });
  });

  describe('Given a repository with a loose ref, a packed ref and a nested loose ref', () => {
    describe('When listing refs with no prefix', () => {
      it('Then all three are returned sorted by name', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/feat/x' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs();

        // Assert
        expect(result.map((entry) => entry.name)).toEqual([
          'refs/heads/feat/x',
          'refs/heads/main',
          'refs/tags/v1',
        ]);
      });
    });

    describe('When listing refs with prefix refs/heads/', () => {
      it('Then only the heads refs are returned, including the nested one', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/feat/x' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('refs/heads/' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/heads/feat/x', 'refs/heads/main']);
      });
    });
  });

  describe('Given the same ref name loose AND packed (loose shadows packed)', () => {
    describe('When listing refs with no prefix', () => {
      it('Then exactly one entry is returned, carrying the LOOSE oid', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
          packedRefs: [{ name: 'refs/heads/main' as RefName, id: 'c'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs();

        // Assert — a flipped/dropped `!looseSet.has(entry.name)` dedup guard
        // would emit the packed oid as a second, duplicate entry.
        const matches = result.filter((entry) => entry.name === 'refs/heads/main');
        expect(matches).toHaveLength(1);
        expect(matches[0]?.value).toEqual({ kind: 'direct', id: 'a'.repeat(40) });
      });
    });
  });

  describe('Given loose refs under refs/heads/ and a sibling refs/tags/ namespace', () => {
    describe('When listing refs with prefix refs/heads/', () => {
      it('Then the walk never reads the refs/tags directory', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.listRefs('refs/heads/' as RefName);

        // Assert
        const tagsDir = `${ctx.layout.gitDir}/refs/tags`;
        expect(calls().some((c) => c.path === tagsDir)).toBe(false);
      });
    });
  });

  describe('Given 64 packed-only tag names and no loose refs', () => {
    describe('When listRefs runs with the tags prefix', () => {
      it('Then no packed-only name is probed as a loose file', async () => {
        // Arrange — before this part, each packed-only name still went
        // through `resolveEntry`, costing one `readUtf8` ENOENT per name;
        // the snapshot already carries every packed oid.
        const packedRefs = Array.from({ length: 64 }, (_, i) => ({
          name: `refs/tags/t${String(i).padStart(3, '0')}` as RefName,
          id: (i % 10 === 9 ? 'f' : `${i % 10}`).repeat(40) as ObjectId,
        }));
        const base = await buildSeededContext({ packedRefs });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);
        const tagsDir = `${ctx.layout.gitDir}/refs/tags/`;

        // Act
        const result = await sut.listRefs('refs/tags/' as RefName);

        // Assert
        expect(result).toHaveLength(64);
        expect(calls().some((c) => LOOSE_READS.has(c.method) && c.path.startsWith(tagsDir))).toBe(
          false,
        );
      });
    });
  });

  describe('Given a prefix that cannot match anything under refs/', () => {
    describe('When listing refs with that prefix', () => {
      it('Then no refs directory is ever read and the result is empty', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('other/' as RefName);

        // Assert
        expect(result).toEqual([]);
        expect(calls().some((c) => c.path.includes('/refs'))).toBe(false);
      });
    });
  });

  describe('Given a prefix shorter than the refs/ root itself', () => {
    describe('When listing refs with that prefix', () => {
      it('Then the whole refs tree is still walked', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('ref' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/heads/main']);
      });
    });
  });

  describe('Given a prefix that is exactly refs, with no trailing slash', () => {
    describe('When listing refs with that prefix', () => {
      it('Then the whole refs tree is still walked — the boundary itself still matches', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('refs' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/heads/main']);
      });
    });
  });

  describe('Given a prefix that is a single segment directly under refs/, with no further slash', () => {
    describe('When listing refs with that prefix', () => {
      it('Then the walk root pushes down only to refs itself, not the slash-free segment', async () => {
        // Arrange — isolates `lastSlash === -1` (no further `/` after
        // `refs/`), never exercised by the mid-segment fixture below (which
        // always has a further `/` to find).
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/tags/v1' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/main' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('refs/tags' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/tags/v1']);
      });
    });
  });

  describe('Given a prefix that ends mid-segment inside refs/heads/', () => {
    describe('When listing refs with that prefix', () => {
      it('Then only names sharing that partial segment are returned', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/heads/feature' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/fix' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('refs/heads/fea' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/heads/feature']);
      });
    });
  });

  describe('Given a prefix whose pushed-down walk root is itself a loose ref FILE, not a directory', () => {
    describe('When listing ref names with that prefix', () => {
      it('Then it returns empty rather than throwing a filesystem not-a-directory error', async () => {
        // Arrange — `refsWalkRoot` pushes `refs/remotes/origin/main` down to
        // `refs/remotes/origin`; here that path is itself a loose ref
        // FILE (a D/F collision a fetch or a stray write can produce), not
        // a `refs/**` directory. The pre-push-down whole-tree walk would
        // have silently contributed nothing for a root shaped like this
        // too — pushing the walk down must not change that.
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/remotes/origin`, `${'a'.repeat(40)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames('refs/remotes/origin/main' as RefName);

        // Assert
        expect(names).toEqual([]);
      });
    });
  });

  describe('Given the refs root cannot be statted for a reason other than FILE_NOT_FOUND', () => {
    describe('When listing refs', () => {
      it('Then the fault propagates rather than reading as an absent refs directory', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const refsRoot = `${ctx.layout.gitDir}/refs`;
        const fault = permissionDenied(refsRoot);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === refsRoot) throw fault;
          return originalStat(path);
        });
        const sut = createRefStore(ctx);

        // Act + Assert
        await expect(sut.listRefs()).rejects.toBe(fault);
      });
    });
  });

  describe('Given a prefix that only HEAD could match', () => {
    describe('When listing refs with that prefix', () => {
      it('Then the HEAD existence probe is skipped entirely', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs('refs/heads/' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/heads/main']);
        const headPath = `${ctx.layout.gitDir}/HEAD`;
        expect(calls().some((c) => c.path === headPath)).toBe(false);
      });
    });
  });

  describe('Given a symbolic HEAD', () => {
    describe('When listing refs with no prefix', () => {
      it('Then HEAD is returned with its symbolic target', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs();

        // Assert
        const head = result.find((entry) => entry.name === 'HEAD');
        expect(head?.value).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      });
    });
  });

  describe('Given a symlinked HEAD whose link text is a valid refname outside refs/', () => {
    describe('When resolveDirect(HEAD) runs', () => {
      it('Then the link is read through to the file it names, never reported symbolic', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = 'a'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/heads/main', `${id}\n`);
        await ctx.fs.symlink('heads/main', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id });
      });
    });
  });

  describe('Given a SYMLINKED HEAD whose link text names a ref', () => {
    describe('When resolveDirect(HEAD) runs', () => {
      it('Then it reports symbolic, matching git, without dereferencing the link', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('refs/heads/main', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      });
    });
  });

  describe('Given a DANGLING symlinked HEAD (its target ref does not exist)', () => {
    describe('When resolveDirect(HEAD) runs', () => {
      it('Then it still reports symbolic — judged by link text, not target existence', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('refs/heads/ghost', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/ghost' });
      });
    });
  });

  describe('Given a symlinked HEAD whose link text is refs/-prefixed but not a valid refname', () => {
    describe('When resolveDirect(HEAD) runs', () => {
      it('Then an absent target reads through to missing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });

      it('Then a target file holding an oid reads through to a direct result', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = 'a'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/a..b', `${id}\n`);
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert — proves the read-through: a dangling link's `missing` alone would pass
        // on any adapter without ever reading the target
        expect(result).toEqual({ kind: 'direct', id });
      });

      it('Then a target file holding a symbolic-ref line reads through to a symbolic result', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/a..b', 'ref: refs/heads/side\n');
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/side' });
      });

      it('Then a link text with a `..` segment that resolves to a valid refname still reads through', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = 'b'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/side', `${id}\n`);
        await ctx.fs.symlink('refs/heads/../heads/side', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id });
      });

      it('Then a `.lock`-suffixed link text reads through', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = 'c'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/x.lock', `${id}\n`);
        await ctx.fs.symlink('refs/heads/x.lock', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id });
      });

      it('Then a link text carrying a space reads through', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = 'd'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/sp ace', `${id}\n`);
        await ctx.fs.symlink('refs/heads/sp ace', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id });
      });

      it('Then a directory at the target path reads through to missing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir('/repo/.git/refs/heads/a..b');
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert — the directory check runs before the read, so this stays `missing`
        // rather than surfacing the memory adapter's PERMISSION_DENIED directory-read refusal
        expect(result).toEqual({ kind: 'missing' });
      });

      it('Then a backslash-separated link text is normalised before the refname check', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('refs\\heads\\main', '/repo/.git/HEAD');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      });

      it.each([
        { label: 'content that is neither an id nor a ref line', content: 'PRIVATE-LINE\n' },
        { label: 'a ref line naming an invalid refname', content: 'ref: refs/heads/..PRIVATE\n' },
      ])(
        'Then $label refuses INVALID_REF for HEAD without echoing the followed bytes',
        async ({ content }) => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8('/repo/secret.txt', content);
          await ctx.fs.symlink('refs/../../secret.txt', '/repo/.git/HEAD');
          const sut = createRefStore(ctx);

          // Act
          let caught: unknown;
          try {
            await sut.resolveDirect('HEAD' as RefName);
          } catch (err) {
            caught = err;
          }

          // Assert
          expect((caught as TsgitError).data).toEqual({
            code: 'INVALID_REF',
            reason: 'HEAD is a symbolic link to content that is not a ref',
          });
          expect(JSON.stringify((caught as TsgitError).data)).not.toContain('PRIVATE');
        },
      );

      it('Then a stat fault on the followed target propagates instead of reading as missing', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        const wrappedCtx: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            stat: async (p: string) =>
              p === '/repo/.git/HEAD' ? Promise.reject(permissionDenied(p)) : ctx.fs.stat(p),
          },
        };
        const sut = createRefStore(wrappedCtx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('HEAD' as RefName);
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given loose refs holding content that is not a ref', () => {
    describe('When resolveDirect reads each', () => {
      it('Then a symlinked ref refuses INVALID_REF naming it without echoing the followed bytes', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/secret.txt', 'PRIVATE-LINE\n');
        await ctx.fs.symlink('../../../secret.txt', '/repo/.git/refs/heads/x');
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('refs/heads/x' as RefName);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_REF',
          reason: 'refs/heads/x is a symbolic link to content that is not a ref',
        });
        expect(JSON.stringify((caught as TsgitError).data)).not.toContain('PRIVATE');
      });

      it('Then a regular ref file refuses INVALID_REF naming it, never echoing its bytes', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/g', 'garbage\n');
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('refs/heads/g' as RefName);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_REF',
          reason: 'refs/heads/g is broken',
        });
      });

      it('Then a name composed through a symlinked directory refuses without the file bytes', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir('/repo/foreign');
        await ctx.fs.writeUtf8('/repo/foreign/passwd', `PRIVATE-LINE\n${'z'.repeat(5000)}\n`);
        await ctx.fs.symlink('../../../foreign', '/repo/.git/refs/heads/x');
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('refs/heads/x/passwd' as RefName);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_REF',
          reason: 'refs/heads/x/passwd is broken',
        });
        expect(JSON.stringify((caught as TsgitError).data)).not.toContain('PRIVATE');
      });
    });
  });

  describe('Given a gate already validated a symlinked, format-invalid HEAD on this Context', () => {
    describe('When resolveDirect(HEAD) is called again after the target is rewritten', () => {
      it('Then the freshly-read target is returned — the followed content is never slotted', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idX = 'e'.repeat(40) as ObjectId;
        const idY = 'f'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/a..b', `${idX}\n`);
        await ctx.fs.symlink('refs/heads/a..b', '/repo/.git/HEAD');
        await validateHead(ctx);
        const sut = createRefStore(ctx);
        const first = await sut.resolveDirect('HEAD' as RefName);

        // Act
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/a..b', `${idY}\n`);
        const second = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(first).toEqual({ kind: 'direct', id: idX });
        expect(second).toEqual({ kind: 'direct', id: idY });
        expect((await ctx.fs.lstat('/repo/.git/HEAD')).isSymbolicLink).toBe(true);
      });
    });
  });

  describe('Given a gate has already validated HEAD on this Context', () => {
    describe('When resolveDirect(HEAD) runs afterward', () => {
      it("Then it issues no readUtf8 at all — the store shares the gate's read", async () => {
        // Arrange — the gate must run against the SAME Context object the
        // store resolves against: the slot is keyed on Context identity, so
        // a freshly-derived instrumented Context would never see it.
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        const { ctx, calls } = instrumentedContext(base);
        await assertRepository(ctx);
        const sut = createRefStore(ctx);
        const before = calls().length;

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);
        const duringCall = calls().slice(before);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
        expect(duringCall).toEqual([]);
      });
    });
  });

  describe('Given a primitive-only sequence that never calls the gate', () => {
    describe('When resolveDirect(HEAD) runs twice in a row', () => {
      it('Then each call re-validates by lstat — neither trusts the other', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.resolveDirect('HEAD' as RefName);
        const firstLstats = calls().filter(
          (c) => c.method === 'lstat' && c.path === '/repo/.git/HEAD',
        ).length;
        await sut.resolveDirect('HEAD' as RefName);
        const totalLstats = calls().filter(
          (c) => c.method === 'lstat' && c.path === '/repo/.git/HEAD',
        ).length;

        // Assert
        expect(firstLstats).toBe(1);
        expect(totalLstats).toBe(2);
      });
    });
  });

  describe('Given HEAD is unreadable (EACCES-equivalent) at the lstat probe', () => {
    describe('When resolveDirect(HEAD) runs', () => {
      it('Then it rethrows PERMISSION_DENIED rather than collapsing to missing', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        const target = '/repo/.git/HEAD';
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            lstat: async (path: string) => {
              if (path === target) throw permissionDenied(path);
              return base.fs.lstat(path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.resolveDirect('HEAD' as RefName);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PERMISSION_DENIED');
      });
    });
  });

  describe('Given a trusted HEAD slot from a prior gate check', () => {
    describe('When applyRefUpdates sets HEAD symbolically', () => {
      it('Then the slot is invalidated — a later resolveDirect(HEAD) observes the new target', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
        await assertRepository(ctx);
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'setSymbolic', name: 'HEAD' as RefName, target: 'refs/heads/other' as RefName },
        ]);
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/other' });
      });
    });
  });

  describe('Given a loose ref, a packed ref and a nested loose ref listed by name only', () => {
    describe('When listRefNames runs with no prefix', () => {
      it('Then it returns the exact same names listRefs resolves', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/feat/x' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames();

        // Assert
        expect(names).toEqual((await sut.listRefs()).map((entry) => entry.name));
      });
    });

    describe('When listRefNames runs with prefix refs/heads/', () => {
      it('Then only matching names come back', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/feat/x' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames('refs/heads/' as RefName);

        // Assert
        expect(names).toEqual(['refs/heads/feat/x', 'refs/heads/main']);
      });
    });
  });

  describe('Given loose refs whose content is never read for listRefNames', () => {
    describe('When listRefNames runs', () => {
      it('Then no loose ref file content is read — names only', async () => {
        // Arrange
        const base = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/other' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames();

        // Assert — scoped to the loose refs tree: an unrelated legitimate
        // readUtf8 (a `core.*` config read, say) is not this test's concern
        // and must not turn it red for an unrelated reason.
        expect(names).toEqual(['refs/heads/main', 'refs/heads/other']);
        const looseRefsDir = `${ctx.layout.gitDir}/refs/`;
        expect(
          calls().some((c) => LOOSE_READS.has(c.method) && c.path.startsWith(looseRefsDir)),
        ).toBe(false);
      });
    });
  });

  describe('Given resolveDirect throws something other than a TsgitError while listing', () => {
    describe('When listing refs', () => {
      it('Then the fault propagates rather than silently excluding the ref', async () => {
        // Arrange — distinct from the malformed-loose-ref case below, which
        // is a recognised TsgitError parse failure the enumeration is
        // designed to tolerate; an UNEXPECTED failure shape must still
        // surface as a bug, not vanish from the listing.
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const loosePath = `${ctx.layout.gitDir}/refs/heads/main`;
        const fault = new Error('boom');
        const originalOpen = ctx.fs.openWithNoFollow.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'openWithNoFollow').mockImplementation(async (path, mode) => {
          if (path === loosePath) throw fault;
          return originalOpen(path, mode);
        });
        const sut = createRefStore(ctx);

        // Act + Assert
        await expect(sut.listRefs()).rejects.toBe(fault);
      });
    });
  });

  describe('Given a loose ref whose body is neither an oid nor a symbolic ref', () => {
    describe('When listRefNames runs', () => {
      it('Then the malformed ref name is still included, unlike listRefs', async () => {
        // Arrange — listRefNames is the pre-migration "zero per-ref reads"
        // enumeration: it never opens a loose file to validate its content,
        // so a name it finds is reported regardless of what that file holds.
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/garbage', 'not-a-valid-sha\n');
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames();
        const entries = await sut.listRefs();

        // Assert
        expect(names).toContain('refs/heads/garbage');
        expect(entries.map((entry) => entry.name)).not.toContain('refs/heads/garbage');
      });
    });

    describe('When verifyIntegrity is called', () => {
      it('Then a badRefContent finding is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/garbage', 'not-a-valid-sha\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({ ref: 'refs/heads/garbage', msgId: 'badRefContent' });
      });
    });
  });

  describe('Given a loose symref whose referent git rejects', () => {
    describe.each([
      { shape: 'the ref sorts first', name: 'a' },
      { shape: 'the ref sorts last', name: 'z' },
    ])('$shape', ({ name }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then badReferentName and symrefTargetIsNotARef carry the referent as read', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/${name}`, 'ref: x..y\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          const ref = `refs/heads/${name}`;
          expect(result).toContainEqual({ ref, msgId: 'badReferentName', referent: 'x..y' });
          expect(result).toContainEqual({ ref, msgId: 'symrefTargetIsNotARef', referent: 'x..y' });
        });
      });
    });
  });

  describe('Given a loose symref to a valid ref outside refs/', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then only symrefTargetIsNotARef is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/s`, 'ref: foo/bar\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(
          result.filter((finding) => 'ref' in finding && finding.ref === 'refs/heads/s'),
        ).toEqual([{ ref: 'refs/heads/s', msgId: 'symrefTargetIsNotARef', referent: 'foo/bar' }]);
      });
    });
  });

  describe('Given a loose symref to a root ref', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then no referent finding is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/s`, 'ref: ORIG_HEAD\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(
          result.filter((finding) => 'ref' in finding && finding.ref === 'refs/heads/s'),
        ).toEqual([]);
      });
    });
  });

  describe('Given a loose ref holding an upper case object name', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then it is no finding', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const id = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/u`, `${id.toUpperCase()}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(
          result.filter((finding) => 'ref' in finding && finding.ref === 'refs/heads/u'),
        ).toEqual([]);
      });
    });
  });

  describe('Given a loose ref holding a sixty-four digit name in a sha1 repository', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then it is badRefContent', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/w`, `${'a'.repeat(64)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({ ref: 'refs/heads/w', msgId: 'badRefContent' });
      });
    });
  });

  describe('Given a loose ref file whose read is refused for permission', () => {
    describe.each([
      { shape: 'the ref sorts first', name: 'a' },
      { shape: 'the ref sorts last', name: 'z' },
    ])('$shape', ({ name }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then a cannotReadRef finding names the absolute path as opened', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          const refPath = `${ctx.layout.gitDir}/refs/heads/${name}`;
          await ctx.fs.writeUtf8(refPath, `${'1'.repeat(40)}\n`);
          const read = ctx.fs.readUtf8.bind(ctx.fs);
          vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (p: string) => {
            if (p === refPath) throw permissionDenied(p);
            return read(p);
          });
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            ref: `refs/heads/${name}`,
            msgId: 'cannotReadRef',
            path: refPath,
            reason: 'PERMISSION_DENIED',
          });
        });
      });
    });
  });

  describe('Given a loose ref file whose read faults for another reason', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then that fault propagates and no finding is made', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const refPath = `${ctx.layout.gitDir}/refs/heads/main`;
        await ctx.fs.writeUtf8(refPath, `${'1'.repeat(40)}\n`);
        const fault = new Error('EIO');
        const read = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (p: string) => {
          if (p === refPath) throw fault;
          return read(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a root ref file whose read and whose lstat are both refused', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then an unreadableRefPath finding with the stat operation is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const refPath = `${ctx.layout.gitDir}/ORIG_HEAD`;
        await ctx.fs.writeUtf8(refPath, `${'1'.repeat(40)}\n`);
        const read = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (p: string) => {
          if (p === refPath) throw permissionDenied(p);
          return read(p);
        });
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === refPath) throw permissionDenied(p);
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({
          msgId: 'unreadableRefPath',
          operation: 'stat',
          path: refPath,
          reason: 'PERMISSION_DENIED',
        });
      });
    });
  });

  describe.each([
    { shape: 'a symbolic link', seed: 'link' },
    { shape: 'a directory', seed: 'directory' },
  ])('Given $shape under refs/ whose lstat the permissions refuse', ({ seed }) => {
    const plant = async (ctx: Context, path: string): Promise<void> => {
      if (seed === 'link') await ctx.fs.symlink('main', path);
      else await ctx.fs.writeUtf8(`${path}/x`, `${'1'.repeat(40)}\n`);
    };

    describe('When verifyIntegrity is called', () => {
      it('Then an unreadableRefPath finding with the stat operation is returned and the entry is skipped', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const entryPath = `${ctx.layout.gitDir}/refs/heads/entry`;
        await plant(ctx, entryPath);
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === entryPath) throw permissionDenied(p);
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'stat',
            path: entryPath,
            reason: 'PERMISSION_DENIED',
          },
        ]);
      });
    });
  });

  describe.each([
    { shape: 'a symbolic link', seed: 'link' },
    { shape: 'a directory', seed: 'directory' },
  ])('Given $shape under refs/ whose lstat faults for another reason', ({ seed }) => {
    describe('When verifyIntegrity is called', () => {
      it('Then that fault propagates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const entryPath = `${ctx.layout.gitDir}/refs/heads/entry`;
        if (seed === 'link') await ctx.fs.symlink('main', entryPath);
        else await ctx.fs.writeUtf8(`${entryPath}/x`, `${'1'.repeat(40)}\n`);
        const fault = new Error('EIO');
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === entryPath) throw fault;
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a directory under refs/ whose listing is refused for permission', () => {
    describe.each([
      { shape: 'the directory sorts first', refused: 'a', sibling: 'z' },
      { shape: 'the directory sorts last', refused: 'z', sibling: 'a' },
    ])('$shape', ({ refused, sibling }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then an unreadableRefPath finding names it and the walk reaches the sibling', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          const heads = `${ctx.layout.gitDir}/refs/heads`;
          await ctx.fs.writeUtf8(`${heads}/${refused}/x`, `${'1'.repeat(40)}\n`);
          await ctx.fs.writeUtf8(`${heads}/${sibling}`, 'garbage\n');
          refuseListing(ctx, [`${heads}/${refused}`]);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            msgId: 'unreadableRefPath',
            operation: 'open-directory',
            path: `${heads}/${refused}`,
            reason: 'PERMISSION_DENIED',
          });
          expect(result).toContainEqual({ ref: `refs/heads/${sibling}`, msgId: 'badRefContent' });
        });
      });
    });
  });

  describe('Given a nested directory and the refs/heads root whose listing is refused', () => {
    describe.each([
      { shape: 'nested', relative: 'refs/heads/d/e' },
      { shape: 'root', relative: 'refs/heads' },
    ])('$shape', ({ relative }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then it is the one finding and nothing is thrown', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          const dir = `${ctx.layout.gitDir}/${relative}`;
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/d/e/x`, `${'1'.repeat(40)}\n`);
          refuseListing(ctx, [dir]);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            {
              msgId: 'unreadableRefPath',
              operation: 'open-directory',
              path: dir,
              reason: 'PERMISSION_DENIED',
            },
          ]);
        });
      });
    });
  });

  describe('Given healthy regular loose refs and a directory beside them', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then only the directory is statted ahead of the walk', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const heads = `${ctx.layout.gitDir}/refs/heads`;
        await ctx.fs.writeUtf8(`${heads}/main`, `${'1'.repeat(40)}\n`);
        await ctx.fs.writeUtf8(`${heads}/d/x`, `${'1'.repeat(40)}\n`);
        const lstat = vi.spyOn(ctx.fs, 'lstat');
        const sut = createRefStore(ctx);

        // Act
        await sut.verifyIntegrity();

        // Assert
        const statted = lstat.mock.calls.map(([target]) => target);
        expect(statted).toContain(`${heads}/d`);
        expect(statted).not.toContain(`${heads}/main`);
        expect(statted).not.toContain(`${heads}/d/x`);
      });
    });
  });

  describe('Given the refs root whose listing is refused', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then the refused directory is followed by a failed walk of that root', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const root = `${ctx.layout.gitDir}/refs`;
        await ctx.fs.writeUtf8(`${root}/heads/d/x`, `${'1'.repeat(40)}\n`);
        refuseListing(ctx, [root]);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'open-directory',
            path: root,
            reason: 'PERMISSION_DENIED',
          },
          { msgId: 'refsWalkFailed', path: root, reason: 'PERMISSION_DENIED' },
        ]);
      });
    });
  });

  describe('Given a directory under refs/ whose listing faults for another reason', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then that fault propagates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const dir = `${ctx.layout.gitDir}/refs/heads/d`;
        await ctx.fs.writeUtf8(`${dir}/x`, `${'1'.repeat(40)}\n`);
        const fault = new Error('EIO');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (p: string) => {
          if (p === dir) throw fault;
          return readdir(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given an adapter that lists a directory in the operating system order', () => {
    const reversedListing = (ctx: Awaited<ReturnType<typeof buildSeededContext>>): void => {
      const readdir = ctx.fs.readdir.bind(ctx.fs);
      Object.assign(ctx.fs, {
        readdirInOsOrder: async (p: string) => [...(await readdir(p))].reverse(),
      });
    };

    describe('When verifyIntegrity walks two loose refs holding garbage', () => {
      it('Then the findings follow that order, not the sorted one', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const heads = `${ctx.layout.gitDir}/refs/heads`;
        await ctx.fs.writeUtf8(`${heads}/a`, 'garbage\n');
        await ctx.fs.writeUtf8(`${heads}/z`, 'garbage\n');
        reversedListing(ctx);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result.map((finding) => ('ref' in finding ? finding.ref : ''))).toEqual([
          'refs/heads/z',
          'refs/heads/a',
        ]);
      });
    });

    describe('When verifyIntegrity checks two root refs holding garbage', () => {
      it('Then the findings follow that order, not the sorted one', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/BAR_HEAD`, 'garbage\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/ZED_HEAD`, 'garbage\n');
        reversedListing(ctx);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result.map((finding) => ('ref' in finding ? finding.ref : ''))).toEqual([
          'ZED_HEAD',
          'BAR_HEAD',
        ]);
      });
    });

    describe('When that listing faults for another reason than permission', () => {
      it('Then the fault propagates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const fault = new Error('EIO');
        Object.assign(ctx.fs, {
          readdirInOsOrder: async () => {
            throw fault;
          },
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a regular loose ref whose read and whose lstat the permissions refuse', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then the one finding is the refused stat, as when the walk statted it first', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const refPath = `${ctx.layout.gitDir}/refs/heads/main`;
        await ctx.fs.writeUtf8(refPath, `${'1'.repeat(40)}\n`);
        const read = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (p: string) => {
          if (p === refPath) throw permissionDenied(p);
          return read(p);
        });
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === refPath) throw permissionDenied(p);
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'stat',
            path: refPath,
            reason: 'PERMISSION_DENIED',
          },
        ]);
      });
    });
  });

  describe('Given a loose ref file whose read is refused and whose lstat faults otherwise', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then the lstat fault propagates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const refPath = `${ctx.layout.gitDir}/refs/heads/main`;
        await ctx.fs.writeUtf8(refPath, `${'1'.repeat(40)}\n`);
        const statFault = new Error('EIO');
        const read = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (p: string) => {
          if (p === refPath) throw permissionDenied(p);
          return read(p);
        });
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === refPath) throw statFault;
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(statFault);
      });
    });
  });

  describe('Given a HEAD and a ref under refs/ both holding garbage', () => {
    describe.each([
      { shape: 'the ref sorts first', name: 'a' },
      { shape: 'the ref sorts last', name: 'z' },
    ])('$shape', ({ name }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then the ref finding precedes the HEAD finding', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8('/repo/.git/HEAD', 'not-a-valid-sha\n');
          await ctx.fs.writeUtf8(`/repo/.git/refs/heads/${name}`, 'not-a-valid-sha\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: `refs/heads/${name}`, msgId: 'badRefContent' },
            { ref: 'HEAD', msgId: 'badRefContent' },
          ]);
        });
      });
    });
  });

  describe('Given a root ref other than HEAD and a ref under refs/ both holding garbage', () => {
    describe.each([
      { shape: 'the root ref sorts first', root: 'A_HEAD', ref: 'z' },
      { shape: 'the root ref sorts last', root: 'ZED_HEAD', ref: 'a' },
    ])('$shape', ({ root, ref }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then the ref finding precedes the root ref finding', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8(`/repo/.git/${root}`, 'not-a-valid-sha\n');
          await ctx.fs.writeUtf8(`/repo/.git/refs/heads/${ref}`, 'not-a-valid-sha\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: `refs/heads/${ref}`, msgId: 'badRefContent' },
            { ref: root, msgId: 'badRefContent' },
          ]);
        });
      });
    });
  });

  describe('Given HEAD and a root ref both holding garbage', () => {
    describe.each([
      { shape: 'HEAD is listed first', first: 'HEAD', second: 'BAR_HEAD' },
      { shape: 'HEAD is listed last', first: 'BAR_HEAD', second: 'HEAD' },
    ])('$shape', ({ first, second }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then the findings follow the gitdir listing order', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8(`/repo/.git/${first}`, 'not-a-valid-sha\n');
          await ctx.fs.writeUtf8(`/repo/.git/${second}`, 'not-a-valid-sha\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: first, msgId: 'badRefContent' },
            { ref: second, msgId: 'badRefContent' },
          ]);
        });
      });
    });
  });

  describe.each(['FETCH_HEAD', 'MERGE_HEAD', 'FOO1_HEAD', 'config'])(
    'Given %s holding garbage in the gitdir',
    (name) => {
      describe('When verifyIntegrity is called', () => {
        it('Then no finding is returned for it', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8(`/repo/.git/${name}`, 'not-a-valid-sha\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([]);
        });
      });
    },
  );

  describe('Given a directory named like a root ref in the gitdir', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then no finding is returned for it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/DIR_HEAD/inner', 'not-a-valid-sha\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a link onto a ref whose body is neither an oid nor a symbolic ref', () => {
    describe.each([
      { shape: 'the link sorts first', link: 'a', target: 'm' },
      { shape: 'the link sorts last', link: 'z', target: 'm' },
    ])('$shape', ({ link, target }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then the link is a symlinkRef and only the real name is a badRefContent', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8(`/repo/.git/refs/heads/${target}`, 'not-a-valid-sha\n');
          await ctx.fs.symlink(target, `/repo/.git/refs/heads/${link}`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toHaveLength(2);
          expect(result).toContainEqual({ ref: `refs/heads/${link}`, msgId: 'symlinkRef' });
          expect(result).toContainEqual({ ref: `refs/heads/${target}`, msgId: 'badRefContent' });
        });
      });
    });
  });

  describe('Given a link onto a directory holding a ref with an unreadable body', () => {
    describe.each([
      { shape: 'the link sorts first', link: 'a' },
      { shape: 'the link sorts last', link: 'z' },
    ])('$shape', ({ link }) => {
      describe('When verifyIntegrity is called', () => {
        it('Then only the link is reported, nothing beneath it', async () => {
          // Arrange
          const ctx = await buildSeededContext();
          await ctx.fs.writeUtf8('/repo/.git/refs/other/garbage', 'not-a-valid-sha\n');
          await ctx.fs.symlink('../other', `/repo/.git/refs/heads/${link}`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toHaveLength(2);
          expect(result).toContainEqual({ ref: `refs/heads/${link}`, msgId: 'symlinkRef' });
          expect(result).toContainEqual({ ref: 'refs/other/garbage', msgId: 'badRefContent' });
        });
      });
    });
  });

  describe('Given a loose ref naming a well-formed but unknown oid', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then a badRefOid finding is returned with the target oid', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const unknownOid = 'a'.repeat(40) as ObjectId;
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/broken', `${unknownOid}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({
          ref: 'refs/heads/broken',
          msgId: 'badRefOid',
          target: unknownOid,
        });
      });
    });
  });

  describe('Given a loose ref naming a known oid', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then no finding is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('x'),
          id: '' as ObjectId,
        });
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${blobId}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a refs root with far more entries than V8’s spread-call argument ceiling', () => {
    describe('When listRefNames runs', () => {
      it('Then it does not throw — the loose-name collector loops rather than spread-pushing', async () => {
        // Arrange — a large unpacked ref space (a mirror's `refs/pull/*`, a
        // fetch not yet followed by `pack-refs`) can legitimately exceed
        // V8's ~10^5 spread-argument ceiling; `names.push(...bigArray)`
        // throws `RangeError: Maximum call stack size exceeded` past it.
        // `readdir` is stubbed rather than seeding 150,000 real files, which
        // would make this test itself the slow thing.
        const ctx = await buildSeededContext();
        const entryCount = 150_000;
        const entries: readonly DirEntry[] = Array.from({ length: entryCount }, (_, i) => ({
          name: `ref${i}`,
          isFile: true,
          isDirectory: false,
          isSymbolicLink: false,
        }));
        const refsDir = `${ctx.layout.gitDir}/refs`;
        await ctx.fs.writeUtf8(`${refsDir}/placeholder`, `${'a'.repeat(40)}\n`);
        const originalReaddir = ctx.fs.readdir.bind(ctx.fs);
        const patchedCtx: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            readdir: async (path: string) => (path === refsDir ? entries : originalReaddir(path)),
          },
        };
        const sut = createRefStore(patchedCtx);

        // Act
        const names = await sut.listRefNames();

        // Assert
        expect(names).toHaveLength(entryCount);
      });
    });
  });

  describe('Given more loose ref names than the ioBound limit', () => {
    describe('When listRefs runs', () => {
      it('Then loose-name resolution peaks at exactly the bound, and the result stays sorted', async () => {
        // Arrange — an explicit ioBound distinct from cpuBound so a
        // bucket-swap regression fails loudly. A `boundedMapFor` →
        // `for…await` mutant would read a max in-flight of 1 here.
        const ioBound = 4;
        const width = 64;
        const refs = Array.from({ length: width }, (_, i) => ({
          name: `refs/heads/b${String(i).padStart(3, '0')}` as RefName,
          id: (i % 10 === 9 ? 'f' : `${i % 10}`).repeat(40) as ObjectId,
        }));
        const base = await buildSeededContext({ refs });
        const ctx: Context = { ...base, concurrency: { cpuBound: 1, ioBound } };
        let inFlight = 0;
        let maxInFlight = 0;
        const originalOpen = ctx.fs.openWithNoFollow.bind(ctx.fs);
        const instrumented: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            openWithNoFollow: async (path, mode) => {
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              await Promise.resolve();
              inFlight -= 1;
              return originalOpen(path, mode);
            },
          },
        };
        const sut = createRefStore(instrumented);

        // Act
        const result = await sut.listRefs();

        // Assert
        expect(maxInFlight).toBe(ioBound);
        expect(result.map((entry) => entry.name)).toEqual(
          refs
            .map((ref) => ref.name)
            .slice()
            .sort(),
        );
      });
    });
  });

  describe('Given a ref and refs under its name coexisting across loose and packed storage', () => {
    const header = '# pack-refs with: peeled fully-peeled sorted ';
    const blob = (ctx: Context, text: string): Promise<ObjectId> =>
      writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new TextEncoder().encode(text),
      });

    describe('When packRefs packs a loose file refs/remotes/q with a packed refs/remotes/q/z', () => {
      it('Then both are packed and the loose file is pruned, as git pack-refs --all does', async () => {
        // Arrange
        const base = await buildSeededContext();
        const idQ = await blob(base, 'q');
        const idZ = await blob(base, 'q/z');
        await base.fs.writeUtf8('/repo/.git/refs/remotes/q', `${idQ}\n`);
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${header}\n${idZ} refs/remotes/q/z\n`);
        const sut = createRefStore(base);

        // Act
        const result = await sut.packRefs();

        // Assert
        expect(result).toEqual({
          packedRefCount: 2,
          prunedLooseRefCount: 1,
          removedOrphanCount: 0,
        });
        expect(await base.fs.readUtf8('/repo/.git/packed-refs')).toBe(
          `${header}\n${idQ} refs/remotes/q\n${idZ} refs/remotes/q/z\n`,
        );
        expect(await base.fs.exists('/repo/.git/refs/remotes/q')).toBe(false);
      });
    });

    describe('When packRefs packs a packed refs/remotes/d with a loose refs/remotes/d/x', () => {
      it('Then both are packed and only the loose file under it is pruned', async () => {
        // Arrange
        const base = await buildSeededContext();
        const idD = await blob(base, 'd');
        const idX = await blob(base, 'd/x');
        await base.fs.writeUtf8('/repo/.git/refs/remotes/d/x', `${idX}\n`);
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${header}\n${idD} refs/remotes/d\n`);
        const sut = createRefStore(base);

        // Act
        const result = await sut.packRefs();

        // Assert
        expect(result).toEqual({
          packedRefCount: 2,
          prunedLooseRefCount: 1,
          removedOrphanCount: 0,
        });
        expect(await base.fs.readUtf8('/repo/.git/packed-refs')).toBe(
          `${header}\n${idD} refs/remotes/d\n${idX} refs/remotes/d/x\n`,
        );
        expect(await base.fs.exists('/repo/.git/refs/remotes/d/x')).toBe(false);
      });
    });

    describe('When the refs are listed and the one under a loose file is resolved', () => {
      it('Then both are listed, as git for-each-ref lists them, while the blocked name does not resolve', async () => {
        // Arrange
        const base = await buildSeededContext();
        const id = 'a'.repeat(40) as ObjectId;
        await base.fs.writeUtf8('/repo/.git/refs/remotes/q', `${id}\n`);
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${header}\n${id} refs/remotes/q/z\n`);
        const sut = createRefStore(base);

        // Act
        const names = await sut.listRefNames();
        const entries = await sut.listRefs();

        // Assert
        expect(names).toEqual(['refs/remotes/q', 'refs/remotes/q/z']);
        expect(entries).toEqual([
          { name: 'refs/remotes/q', value: { kind: 'direct', id } },
          { name: 'refs/remotes/q/z', value: { kind: 'direct', id } },
        ]);
        // git's own read stops at the regular file in the path and never
        // reaches `packed-refs`, so the name resolves to nothing at all.
        expect(await sut.resolveDirect('refs/remotes/q/z' as RefName)).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given more packable loose refs than the ioBound limit', () => {
    describe('When packRefs probes which packed entries still have a duplicate loose file', () => {
      it('Then the existence probe peaks at exactly the bound', async () => {
        // Arrange
        const ioBound = 3;
        const width = ioBound + 4;
        const base = await buildSeededContext();
        for (let i = 0; i < width; i++) {
          const id = await writeObject(base, {
            type: 'blob',
            content: new TextEncoder().encode(`prune-probe-${i}`),
            id: '' as ObjectId,
          });
          const name = `refs/heads/b${String(i).padStart(3, '0')}`;
          await base.fs.writeUtf8(`${base.layout.gitDir}/${name}`, `${id}\n`);
        }
        const ctx: Context = { ...base, concurrency: { cpuBound: 1, ioBound } };
        const looseHeadsDir = `${ctx.layout.gitDir}/refs/heads/`;
        let inFlight = 0;
        let maxInFlight = 0;
        const instrumented: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            tryLstat: async (path: string) => {
              if (!path.startsWith(looseHeadsDir)) return lstatIfPresent(base.fs, path);
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              await Promise.resolve();
              inFlight -= 1;
              return lstatIfPresent(base.fs, path);
            },
          },
        };
        const sut = createRefStore(instrumented);

        // Act
        const result = await sut.packRefs();

        // Assert
        expect(result.prunedLooseRefCount).toBe(width);
        expect(maxInFlight).toBe(ioBound);
      });
    });

    describe('When packRefs removes the loose files it just packed', () => {
      it('Then the removal peaks at exactly the bound', async () => {
        // Arrange
        const ioBound = 3;
        const width = ioBound + 4;
        const base = await buildSeededContext();
        for (let i = 0; i < width; i++) {
          const id = await writeObject(base, {
            type: 'blob',
            content: new TextEncoder().encode(`prune-rm-${i}`),
            id: '' as ObjectId,
          });
          const name = `refs/heads/b${String(i).padStart(3, '0')}`;
          await base.fs.writeUtf8(`${base.layout.gitDir}/${name}`, `${id}\n`);
        }
        const ctx: Context = { ...base, concurrency: { cpuBound: 1, ioBound } };
        const looseHeadsDir = `${ctx.layout.gitDir}/refs/heads/`;
        let inFlight = 0;
        let maxInFlight = 0;
        const originalRm = ctx.fs.rm.bind(ctx.fs);
        const instrumented: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            rm: async (path: string) => {
              if (!path.startsWith(looseHeadsDir)) return originalRm(path);
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              await Promise.resolve();
              inFlight -= 1;
              return originalRm(path);
            },
          },
        };
        const sut = createRefStore(instrumented);

        // Act
        const result = await sut.packRefs();

        // Assert
        expect(result.prunedLooseRefCount).toBe(width);
        expect(maxInFlight).toBe(ioBound);
      });
    });
  });

  describe('Given two branch names whose byte order and `<` order differ', () => {
    const WIDE_A = 'refs/heads/\uFF21' as RefName;
    const EMOJI = 'refs/heads/\u{1F600}' as RefName;
    const MAIN = 'refs/heads/main' as RefName;
    const Q = 'refs/heads/q' as RefName;
    const ID = 'a'.repeat(40) as ObjectId;
    const PACKED = '/repo/.git/packed-refs';
    const SORTED_HEADER = '# pack-refs with: peeled fully-peeled sorted ';
    const UNDER_WIDE_A = `${Q}/\uFF21`;
    const UNDER_EMOJI = `${Q}/\u{1F600}`;

    const seed = async (layout: {
      readonly loose?: ReadonlyArray<string>;
      readonly packed?: ReadonlyArray<string>;
      readonly header?: string;
    }): Promise<Context> => {
      const ctx = await buildSeededContext({
        refs: (layout.loose ?? []).map((name) => ({ name: name as RefName, id: ID })),
      });
      const lines = (layout.packed ?? []).map((name) => `${ID} ${name}`);
      const header = layout.header === undefined ? [] : [layout.header];
      await ctx.fs.writeUtf8(PACKED, `${[...header, ...lines].join('\n')}\n`);
      return ctx;
    };

    describe('When resolveDirect searches a packed-refs file sorted by byte', () => {
      it('Then it finds each of the three names', async () => {
        // Arrange
        const ctx = await seed({ packed: [MAIN, WIDE_A, EMOJI], header: SORTED_HEADER });
        const sut = createRefStore(ctx);

        // Act
        const result = [
          await sut.resolveDirect(MAIN),
          await sut.resolveDirect(WIDE_A),
          await sut.resolveDirect(EMOJI),
        ];

        // Assert
        const found = { kind: 'direct', id: ID };
        expect(result).toEqual([found, found, found]);
      });
    });

    describe('When listRefNames runs on the files store', () => {
      it('Then the names come in byte order', async () => {
        // Arrange
        const ctx = await seed({ loose: [EMOJI, WIDE_A] });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames();

        // Assert
        expect(result).toEqual([WIDE_A, EMOJI]);
      });
    });

    describe('When one call deletes both from a packed-refs file with no sorted header', () => {
      it('Then neither line is left in packed-refs', async () => {
        // Arrange
        const ctx = await seed({ packed: [EMOJI, WIDE_A] });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'delete', name: EMOJI },
          { kind: 'delete', name: WIDE_A },
        ]);

        // Assert
        expect(await ctx.fs.readUtf8(PACKED)).toBe(`${SORTED_HEADER}\n`);
      });
    });

    describe('When one applyRefUpdates call deletes each name twice', () => {
      it.each([
        { label: 'last', names: [EMOJI, EMOJI, WIDE_A, WIDE_A] },
        { label: 'first', names: [WIDE_A, WIDE_A, EMOJI, EMOJI] },
      ])('Then it refuses the byte-smallest duplicate, repeated $label', async ({ names }) => {
        // Arrange
        const ctx = await seed({ loose: [EMOJI, WIDE_A] });
        const sut = createRefStore(ctx);
        const updates = names.map((name): RefUpdate => ({ kind: 'delete', name }));

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates(updates);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'REF_CYCLE_DETECTED',
          chain: [WIDE_A, WIDE_A],
        });
      });
    });

    describe('When applyRefUpdates creates a ref that both sit under', () => {
      it.each([
        {
          label: 'the byte-smaller one loose beside a packed one',
          layout: { loose: [UNDER_WIDE_A], packed: [UNDER_EMOJI] },
        },
        {
          label: 'the byte-smaller one packed beside a loose one',
          layout: { loose: [UNDER_EMOJI], packed: [UNDER_WIDE_A] },
        },
        {
          label: 'both packed',
          layout: { packed: [UNDER_WIDE_A, UNDER_EMOJI] },
        },
      ])('Then $label refuses FILE_EXISTS naming the byte-smaller', async ({ layout }) => {
        // Arrange
        const ctx = await seed(layout);
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([{ kind: 'set', name: Q, id: ID }]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'FILE_EXISTS',
          path: `/repo/.git/${UNDER_WIDE_A}`,
        });
      });

      it('Then a file that claims an order it lacks names its first line under it', async () => {
        // Arrange
        const ctx = await seed({ packed: [UNDER_EMOJI, UNDER_WIDE_A], header: SORTED_HEADER });
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([{ kind: 'set', name: Q, id: ID }]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'FILE_EXISTS',
          path: `/repo/.git/${UNDER_EMOJI}`,
        });
      });
    });

    describe('When packRefs prunes the loose ref and a link to it', () => {
      it('Then the byte-larger link is pruned first, while it still reads', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: encode('packed'),
        });
        await ctx.fs.writeUtf8(`/repo/.git/${WIDE_A}`, `${blob}\n`);
        await ctx.fs.symlink('\uFF21', `/repo/.git/${EMOJI}`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.packRefs();

        // Assert
        expect(result).toEqual({
          packedRefCount: 2,
          prunedLooseRefCount: 2,
          removedOrphanCount: 0,
        });
      });
    });
  });

  describe('Given two getRefStore calls on the same Context', () => {
    describe('When invoked', () => {
      it('Then returns the same store instance (per-Context cache)', async () => {
        // Arrange
        // Kills any mutant that drops the WeakMap cache: a second call would
        // create a fresh store and the identity check would fail.
        const ctx = await buildSeededContext();

        // Act
        const a = getRefStore(ctx);
        const b = getRefStore(ctx);

        // Assert
        expect(a).toBe(b);
      });
    });
  });

  describe('Given getRefStore on two different Contexts', () => {
    describe('When invoked', () => {
      it('Then returns distinct store instances (cache is keyed by Context)', async () => {
        // Arrange
        // Kills the mutant where the cache key is shared across all contexts.
        const ctxA = await buildSeededContext();
        const ctxB = await buildSeededContext();

        // Act + Assert
        expect(getRefStore(ctxA)).not.toBe(getRefStore(ctxB));
      });
    });
  });

  describe('Given a ref with two reflog entries', () => {
    describe('When readReflog is called on the store', () => {
      it('Then both entries are returned newest last', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({ oldId: first.newId, message: 'second' });
        await appendReflog(ctx, 'refs/heads/main' as RefName, first);
        await appendReflog(ctx, 'refs/heads/main' as RefName, second);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.readReflog('refs/heads/main' as RefName);

        // Assert — files-backend reads attach `raw` (the on-disk byte
        // slices), so the entry is a superset of the appended fixture.
        expect(result).toEqual([expect.objectContaining(first), expect.objectContaining(second)]);
      });
    });
  });

  describe('Given a ref with no reflog', () => {
    describe('When readReflog is called on the store', () => {
      it('Then an empty array is returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.readReflog('refs/heads/absent' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a ref with a reflog', () => {
    describe('When hasReflog is called on the store', () => {
      it('Then it returns true', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/main' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.hasReflog('refs/heads/main' as RefName);

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a ref name that has no reflog file at all', () => {
    describe('When hasReflog is called on the store', () => {
      it('Then it returns false', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.hasReflog('refs/heads/absent' as RefName);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a reflog path that is a directory because a sibling ref nests under it', () => {
    describe('When hasReflog is called on the store', () => {
      it('Then it returns false, matching real git’s S_ISREG requirement', async () => {
        // Arrange — measured against git 2.55.0: `git reflog exists
        // refs/heads/feature` exits 1 (absent) once
        // `.git/logs/refs/heads/feature` is a directory holding
        // `feature/x`'s own reflog file, not `feature`'s own.
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/feature/x' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.hasReflog('refs/heads/feature' as RefName);

        // Assert
        expect(result).toBe(false);
      });
    });

    describe('When readReflogLenient is called on the store', () => {
      it('Then it answers no-reflog with an empty array, never a raw EISDIR', async () => {
        // Arrange — same D/F shape hasReflog handles; the read path must
        // give the same "absent" answer instead of surfacing an adapter
        // fault from reading a directory.
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/feature/x' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.readReflogLenient('refs/heads/feature' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a reflog stat fails for a reason other than FILE_NOT_FOUND', () => {
    describe('When readReflog is called on the store', () => {
      it('Then the fault propagates rather than reading as an empty reflog', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/main' as RefName, reflogEntry());
        const reflogFilePath = `${ctx.layout.gitDir}/logs/refs/heads/main`;
        const fault = permissionDenied(reflogFilePath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === reflogFilePath) throw fault;
          return originalStat(path);
        });
        const sut = createRefStore(ctx);

        // Act + Assert
        await expect(sut.readReflog('refs/heads/main' as RefName)).rejects.toBe(fault);
      });
    });

    describe('When hasReflog is called on the store', () => {
      it('Then the fault propagates rather than reading as no reflog', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/main' as RefName, reflogEntry());
        const reflogFilePath = `${ctx.layout.gitDir}/logs/refs/heads/main`;
        const fault = permissionDenied(reflogFilePath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === reflogFilePath) throw fault;
          return originalStat(path);
        });
        const sut = createRefStore(ctx);

        // Act + Assert
        await expect(sut.hasReflog('refs/heads/main' as RefName)).rejects.toBe(fault);
      });
    });
  });

  describe('Given many other reflogs but not the one being asked about', () => {
    describe('When hasReflog is called on the store', () => {
      it('Then it never walks the logs directory tree — a single existence probe', async () => {
        // Arrange
        const base = await buildSeededContext();
        for (let i = 0; i < 20; i += 1) {
          await appendReflog(base, `refs/heads/other${i}` as RefName, reflogEntry());
        }
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.hasReflog('refs/heads/absent' as RefName);

        // Assert
        expect(result).toBe(false);
        expect(calls().some((c) => c.method === 'readdir')).toBe(false);
      });
    });
  });

  describe('Given per-worktree and shared reflogs, including HEAD', () => {
    describe('When listReflogs is called on the store', () => {
      it('Then per-worktree and shared reflogs are returned merged and deduplicated', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'HEAD' as RefName, reflogEntry());
        await appendReflog(ctx, 'refs/heads/main' as RefName, reflogEntry());
        await appendReflog(ctx, 'refs/remotes/origin/main' as RefName, reflogEntry());
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listReflogs();

        // Assert
        expect([...result].sort()).toEqual(
          ['HEAD', 'refs/heads/main', 'refs/remotes/origin/main'].sort(),
        );
      });
    });
  });

  describe('Given a files-backed reflog with a garbage line between two valid entries', () => {
    describe('When readReflogLenient runs', () => {
      it('Then both valid entries are returned', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({ oldId: first.newId, message: 'second' });
        await appendReflog(ctx, 'refs/heads/main' as RefName, first);
        await ctx.fs.append(
          `${ctx.layout.gitDir}/logs/refs/heads/main`,
          encode('this is not a valid reflog line at all\n'),
        );
        await appendReflog(ctx, 'refs/heads/main' as RefName, second);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.readReflogLenient('refs/heads/main' as RefName);

        // Assert — files-backend reads attach `raw` (the on-disk byte
        // slices), so each entry is a superset of the appended fixture.
        expect(result).toEqual([expect.objectContaining(first), expect.objectContaining(second)]);
      });
    });
  });

  describe('Given a files-backed reflog file one byte past MAX_REFLOG_BYTES', () => {
    describe('When readReflogLenient runs', () => {
      it('Then it still throws INVALID_REFLOG_ENTRY — the cap is not tolerated', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/logs/refs/heads/main`,
          'x'.repeat(MAX_REFLOG_BYTES + 1),
        );
        const sut = createRefStore(ctx);

        // Act + Assert
        try {
          await sut.readReflogLenient('refs/heads/main' as RefName);
          expect.fail('expected INVALID_REFLOG_ENTRY');
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as TsgitError).data).toEqual({
            code: 'INVALID_REFLOG_ENTRY',
            reason: `reflog file exceeds ${MAX_REFLOG_BYTES} bytes`,
          });
        }
      });
    });
  });

  describe('Given no reflog file for the ref', () => {
    describe('When readReflogLenient runs', () => {
      it('Then it returns an empty array', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.readReflogLenient('refs/heads/absent' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a files-backed reflog containing a malformed line', () => {
    describe('When moveReflog moves it to a new ref name', () => {
      it('Then the destination text is byte-identical to the source and the source is gone', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({ oldId: first.newId, message: 'second' });
        await appendReflog(ctx, 'refs/heads/main' as RefName, first);
        await ctx.fs.append(
          `${ctx.layout.gitDir}/logs/refs/heads/main`,
          encode('this is not a valid reflog line at all\n'),
        );
        await appendReflog(ctx, 'refs/heads/main' as RefName, second);
        const before = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/main`);
        const sut = createRefStore(ctx);

        // Act
        await sut.moveReflog('refs/heads/main' as RefName, 'refs/heads/renamed' as RefName);

        // Assert
        const after = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/renamed`);
        expect(after).toBe(before);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/logs/refs/heads/main`)).toBe(false);
      });
    });
  });

  describe('Given a source ref with no reflog and a destination ref that has one', () => {
    describe('When moveReflog moves the source onto the destination', () => {
      it('Then the destination reflog is kept untouched', async () => {
        // Arrange — the move is pure: dropping the destination's log on a
        // forced rename is the caller's decision (git keeps an orphan log
        // and appends to it; measured, 2.55.0).
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/trunk' as RefName, reflogEntry());
        const before = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/trunk`);
        const sut = createRefStore(ctx);

        // Act
        await sut.moveReflog('refs/heads/main' as RefName, 'refs/heads/trunk' as RefName);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/trunk`)).toBe(before);
      });
    });
  });

  describe('Given a files-backed reflog with a malformed line between two valid ones', () => {
    describe('When copyReflog copies it to a new ref name', () => {
      it('Then the destination text is byte-identical to the source AND the source survives untouched', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({ oldId: first.newId, message: 'second' });
        await appendReflog(ctx, 'refs/heads/main' as RefName, first);
        await ctx.fs.append(
          `${ctx.layout.gitDir}/logs/refs/heads/main`,
          encode('this is not a valid reflog line at all\n'),
        );
        await appendReflog(ctx, 'refs/heads/main' as RefName, second);
        const before = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/main`);
        const sut = createRefStore(ctx);

        // Act
        await sut.copyReflog('refs/heads/main' as RefName, 'refs/heads/copied' as RefName);

        // Assert
        const after = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/copied`);
        expect(after).toBe(before);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/main`)).toBe(before);
      });
    });
  });

  describe('Given a source ref with no reflog', () => {
    describe('When copyReflog is called', () => {
      it('Then no destination reflog is created', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.copyReflog('refs/heads/absent' as RefName, 'refs/heads/copied' as RefName);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/logs/refs/heads/copied`)).toBe(false);
      });
    });
  });

  describe('Given a reflogReplace update with a shorter entries list', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the reflog is replaced with exactly the given entries', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({ oldId: first.newId, message: 'second' });
        await appendReflog(ctx, 'refs/heads/main' as RefName, first);
        await appendReflog(ctx, 'refs/heads/main' as RefName, second);
        const kept = reflogEntry({ message: 'kept' });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'reflogReplace', name: 'refs/heads/main' as RefName, entries: [kept] },
        ]);

        // Assert — reading back parses from disk, so the entry carries `raw`
        // (the on-disk byte slices) on top of the written fields.
        expect(await readReflog(ctx, 'refs/heads/main' as RefName)).toEqual([
          expect.objectContaining(kept),
        ]);
      });
    });
  });

  describe('Given a pre-existing logs/<ref>.lock file', () => {
    describe('When applyRefUpdates applies a reflogReplace update', () => {
      it('Then it refuses with REF_LOCKED', async () => {
        // Arrange — git locks and renames the rewrite; a bare writeUtf8 would
        // ignore the lock file entirely.
        const ctx = await buildSeededContext();
        await appendReflog(ctx, 'refs/heads/main' as RefName, reflogEntry());
        await ctx.fs.write(`${ctx.layout.gitDir}/logs/refs/heads/main.lock`, new Uint8Array([0]));
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([
            {
              kind: 'reflogReplace',
              name: 'refs/heads/main' as RefName,
              entries: [reflogEntry({ message: 'kept' })],
            },
          ]);
          expect.fail('expected REF_LOCKED');
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'REF_LOCKED',
          name: 'refs/heads/main',
        });
      });
    });
  });

  describe('Given a reflogReplace update with an entry whose message is empty', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the on-disk bytes end with a trailing TAB before the line feed', async () => {
        // Arrange — the rewrite serializer always emits the message TAB, unlike
        // the append writer, which omits it for an empty message.
        const ctx = await buildSeededContext();
        const empty = reflogEntry({ message: '' });
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          { kind: 'reflogReplace', name: 'refs/heads/main' as RefName, entries: [empty] },
        ]);

        // Assert
        const raw = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/logs/refs/heads/main`);
        expect(raw.endsWith('\t\n')).toBe(true);
      });
    });
  });

  describe('Given a reflogReplace update whose only survivor carries a non-UTF-8 byte', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the reflog is rewritten byte-identical to the original on-disk bytes', async () => {
        // Arrange — a latin1 0xE9 in the message; the files backend must
        // carry it through the read-then-rewrite round trip untouched
        // rather than mangling it through a decode/re-encode.
        const ctx = await buildSeededContext();
        const path = `${ctx.layout.gitDir}/logs/refs/heads/main`;
        const idA = 'a'.repeat(40) as ObjectId;
        const idB = 'b'.repeat(40) as ObjectId;
        const original = new Uint8Array([
          ...new TextEncoder().encode(
            `${idA} ${idB} Ada <ada@example.com> 1716240000 +0000\tmessage caf`,
          ),
          0xe9,
          ...new TextEncoder().encode('\n'),
        ]);
        await ctx.fs.write(path, original);
        const sut = createRefStore(ctx);
        const survivors = await sut.readReflog('refs/heads/main' as RefName);

        // Act
        await sut.applyRefUpdates([
          { kind: 'reflogReplace', name: 'refs/heads/main' as RefName, entries: survivors },
        ]);

        // Assert — file bytes identical, and the read attached the verbatim
        // raw slices the rewrite depends on (the display string carries the
        // U+FFFD the invalid byte decodes to; raw carries the byte itself).
        expect(await ctx.fs.read(path)).toEqual(original);
        expect(survivors[0]?.raw?.message).toEqual(
          Uint8Array.from([...new TextEncoder().encode('message caf'), 0xe9]),
        );
      });
    });
  });

  describe('Given a set update with an unconditional reflog entry, no reflog file, and autocreate disabled', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the reflog entry is appended anyway', async () => {
        // Arrange — refs/stash-shaped ref, outside the default-loggable set,
        // proves the isLoggable gate is bypassed rather than satisfied.
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[core]\n\tlogallrefupdates = false\n',
        );
        const name = 'refs/stash' as RefName;
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          {
            kind: 'set',
            name,
            id: 'c'.repeat(40) as ObjectId,
            reflog: {
              oldId: 'a'.repeat(40) as ObjectId,
              newId: 'c'.repeat(40) as ObjectId,
              message: 'stash entry',
              unconditional: true,
            },
          },
        ]);

        // Assert
        const entries = await readReflog(ctx, name);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.message).toBe('stash entry');
      });
    });
  });

  describe('Given a Context whose layout declares refStorage: reftable', () => {
    describe('When createRefStore builds the backend', () => {
      it('Then it produces the reftable backend', async () => {
        // Arrange — no loose/packed files exist at all; only a reftable stack.
        const ctx = withReftableStorage(createMemoryContext());
        await writeReftableFiles(ctx, commonReftableDir(ctx), [
          {
            name: 'table1.ref',
            bytes: buildSingleRefTable('refs/heads/main', new Uint8Array(20).fill(0xaa)),
          },
        ]);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/heads/main' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'aa'.repeat(20) });
      });
    });
  });

  describe('Given a packed snapshot holding several refs', () => {
    describe('When resolveDirect names the byte-smallest of them', () => {
      it('Then the bisection steps back and finds it', async () => {
        // Arrange — a lookup that only ever steps forward lands past every
        // record below the first midpoint, so the first name is the one that
        // proves the search narrows in both directions.
        const ctx = await buildSeededContext({
          packedRefs: [
            { name: 'refs/heads/a' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/b' as RefName, id: 'b'.repeat(40) as ObjectId },
            { name: 'refs/heads/c' as RefName, id: 'c'.repeat(40) as ObjectId },
          ],
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/heads/a' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'a'.repeat(40) });
      });
    });
  });

  describe('Given a packed-refs file whose lines are out of order under no sorted trait', () => {
    describe('When resolveDirect names one of them', () => {
      it('Then the snapshot is sorted before it is searched', async () => {
        // Arrange — git sorts a snapshot that does not claim the trait once,
        // at load, and every lookup bisects what that leaves; unsorted lines
        // left as they are would be stepped over instead.
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/packed-refs`,
          `${'c'.repeat(40)} refs/heads/c\n${'b'.repeat(40)} refs/heads/b\n${'a'.repeat(40)} refs/heads/a\n`,
        );
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/heads/a' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'a'.repeat(40) });
      });
    });
  });

  describe('Given an adapter without the no-follow open and a packed-only ref', () => {
    describe('When resolveDirect names it', () => {
      it('Then the absent loose file reads as no such loose ref and the packed value answers', async () => {
        // Arrange — the plain reader decides a refusal the no-follow open
        // cannot; an absent file there is git's `ENOENT`, not a failure.
        const base = await buildSeededContext({
          packedRefs: [{ name: 'refs/tags/v1' as RefName, id: 'b'.repeat(40) as ObjectId }],
        });
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            openWithNoFollow: async () => {
              throw unsupportedOperation('openWithNoFollow', 'not supported');
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/v1' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'b'.repeat(40) });
      });
    });
  });

  describe('Given a plain reader that refuses a directory with a code of its own', () => {
    describe('When resolveDirect names the directory', () => {
      it('Then a directory at the ref path reads as no such ref', async () => {
        // Arrange — an adapter may report reading a directory however it
        // likes; one `stat` settles it, and git's own `EISDIR` is no ref.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/dir/child' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const dirPath = `${base.layout.gitDir}/refs/heads/dir`;
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            openWithNoFollow: async () => {
              throw unsupportedOperation('openWithNoFollow', 'not supported');
            },
            readUtf8: async (path) => {
              if (path === dirPath) throw permissionDenied(path);
              return base.fs.readUtf8(path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/heads/dir' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given an lstat that refuses a loose ref for a reason no path fault explains', () => {
    describe('When packRefs probes that ref', () => {
      it('Then the refusal carries out rather than reading as an absent file', async () => {
        // Arrange — only "absent, or a regular file above it" reads as no
        // loose file; anything else is a fault the caller must see.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        // The listing's read of the ref goes through the cause-blind probe and
        // is answered; the cause-telling probe of it — the duplicate check
        // packRefs makes before pruning — refuses.
        const loosePath = `${base.layout.gitDir}/refs/heads/main`;
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            tryLstat: async (path) => {
              if (path === loosePath) throw permissionDenied(path);
              return lstatIfPresent(base.fs, path);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.packRefs();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: loosePath,
        });
      });
    });
  });

  describe('Given a lock refusal no path fault explains, over a ref blocked by a regular file', () => {
    describe('When a set writes the ref', () => {
      it('Then the lock refusal carries out untouched, with no file-in-the-way probe', async () => {
        // Arrange — a file at a prefix would make the probe refuse
        // NOT_A_DIRECTORY, so the reported code tells whether the probe ran;
        // only a lock that could not be created FOR A PATH REASON pays it.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/blocked' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const ctx: Context = {
          ...base,
          fs: {
            ...base.fs,
            writeExclusive: async (path, data) => {
              if (path.endsWith('.lock')) throw permissionDenied(path);
              return base.fs.writeExclusive(path, data);
            },
          },
        };
        const sut = createRefStore(ctx);

        // Act
        let caught: unknown;
        try {
          await sut.applyRefUpdates([
            {
              kind: 'set',
              name: 'refs/heads/blocked/deep' as RefName,
              id: 'b'.repeat(40) as ObjectId,
            },
          ]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: `${base.layout.gitDir}/refs/heads/blocked/deep.lock`,
        });
      });
    });
  });

  describe('Given a delete of the last ref in a directory the climb may never remove', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then that parent is never even stat-ed for the log tree', async () => {
        // Arrange — `logs/refs/heads` is an immediate child of the log climb's
        // root, so it can never be pruned; asking what sits there is work the
        // answer could not use.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const logParent = `${base.layout.gitDir}/logs/refs/heads`;
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/main' as RefName }]);

        // Assert
        expect(calls().filter((call) => call.path === logParent)).toEqual([]);
      });
    });
  });

  describe('Given a delete of a ref whose loose directory is already there', () => {
    describe('When applyRefUpdates deletes it', () => {
      it('Then availability above it is never probed — the directory answered that', async () => {
        // Arrange — the file-in-the-way search exists for a parent that is
        // NOT a directory; one that is has already answered the question, and
        // a repeat walk up the prefixes is pure cost.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const { ctx, calls } = instrumentedContext(base);
        const refParent = `${base.layout.gitDir}/refs/heads`;
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/main' as RefName }]);

        // Assert
        expect(calls().filter((call) => call.path === refParent)).toHaveLength(1);
      });
    });
  });

  describe('Given a trusted HEAD slot and a delete of another ref', () => {
    describe('When resolveDirect reads HEAD afterwards', () => {
      it('Then the slot still answers it with no I/O — only a HEAD write drops it', async () => {
        // Arrange — the slot is dropped by writes to `HEAD` itself; a delete
        // of any other name leaves the bytes it holds still current.
        const base = await buildSeededContext({
          refs: [
            { name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId },
            { name: 'refs/heads/other' as RefName, id: 'b'.repeat(40) as ObjectId },
          ],
        });
        await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        const { ctx, calls } = instrumentedContext(base);
        await validateHead(ctx);
        const sut = createRefStore(ctx);
        await sut.applyRefUpdates([{ kind: 'delete', name: 'refs/heads/other' as RefName }]);
        const before = calls().length;

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
        expect(calls()).toHaveLength(before);
      });
    });
  });

  describe('Given a trusted HEAD slot and a write of another ref', () => {
    describe('When resolveDirect reads HEAD afterwards', () => {
      it('Then the slot still answers it with no I/O — only a HEAD write drops it', async () => {
        // Arrange — writing any name but `HEAD` leaves the bytes the slot
        // holds still current.
        const base = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        const { ctx, calls } = instrumentedContext(base);
        await validateHead(ctx);
        const sut = createRefStore(ctx);
        await sut.applyRefUpdates([
          { kind: 'set', name: 'refs/heads/other' as RefName, id: 'b'.repeat(40) as ObjectId },
        ]);
        const before = calls().length;

        // Act
        const result = await sut.resolveDirect('HEAD' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
        expect(calls()).toHaveLength(before);
      });
    });
  });

  describe('Given a Context whose layout declares refStorage: files', () => {
    describe('When createRefStore builds the backend', () => {
      it('Then it produces the files backend, ignoring a reftable stack on disk', async () => {
        // Arrange — a reftable stack AND a loose ref disagree on the value;
        // the files backend must read the loose file, proving dispatch.
        const ctx = createMemoryContext();
        await writeReftableFiles(ctx, commonReftableDir(ctx), [
          {
            name: 'table1.ref',
            bytes: buildSingleRefTable('refs/heads/main', new Uint8Array(20).fill(0xaa)),
          },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, `${'bb'.repeat(20)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/heads/main' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: 'bb'.repeat(20) });
      });
    });
  });

  describe.each([
    {
      shape: 'a two-tag cycle through the ref target',
      links: [
        { from: 'a1', to: 'b2' },
        { from: 'b2', to: 'a1' },
      ],
      depth: 2,
    },
    {
      shape: 'a tail leading into a two-tag cycle',
      links: [
        { from: 'a1', to: 'b2' },
        { from: 'b2', to: 'c3' },
        { from: 'c3', to: 'b2' },
      ],
      depth: 3,
    },
  ])('Given a forged tag chain forming $shape', ({ links, depth }) => {
    describe('When packRefs peels the tag ref', () => {
      it('Then it refuses with REF_CHAIN_TOO_DEEP counting every tag it visited', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const idOf = (stem: string): ObjectId => stem.repeat(20) as ObjectId;
        for (const { from, to } of links) await writeForgedTag(ctx, idOf(from), idOf(to));
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/forged`, `${idOf('a1')}\n`);
        const sut = createRefStore(ctx);

        // Act
        const refusal = await sut.packRefs().catch((error: TsgitError) => error.data);

        // Assert
        expect(refusal).toEqual({ code: 'REF_CHAIN_TOO_DEEP', depth, chain: [] });
      });
    });
  });
});

describe('ref-store — what a loose miss costs', () => {
  const PACKED_ID = 'b'.repeat(40) as ObjectId;

  /** Every probe a loose miss can spend, recorded in order against `base`'s own fs. */
  const probing = (base: Context) => {
    const spies = {
      lstatIfReachable: vi.spyOn(base.fs, 'lstatIfReachable'),
      tryLstat: vi.spyOn(base.fs, 'tryLstat'),
      lstat: vi.spyOn(base.fs, 'lstat'),
      stat: vi.spyOn(base.fs, 'stat'),
    };
    const calls = (method: keyof typeof spies) => spies[method].mock.calls.map(([path]) => path);
    return { calls };
  };

  describe('Given a name with no loose file and no packed-refs', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the loose path and packed-refs are probed once each, and nothing tells the miss apart', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { calls } = probing(ctx);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/absent' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
        expect(calls('lstatIfReachable')).toEqual([
          '/repo/.git/refs/tags/absent',
          '/repo/.git/packed-refs',
        ]);
        expect([...calls('tryLstat'), ...calls('lstat'), ...calls('stat')]).toEqual([]);
      });
    });
  });

  describe('Given a name packed-refs holds and no loose file', () => {
    describe('When resolveDirect reads it', () => {
      it("Then it answers the packed id after one stat of the loose path's parent", async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir('/repo/.git/refs/tags');
        await ctx.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/tags/packed\n`);
        const { calls } = probing(ctx);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/packed' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: PACKED_ID });
        expect(calls('stat')).toEqual(['/repo/.git/refs/tags']);
        expect(calls('tryLstat')).toEqual([]);
      });
    });
  });

  describe('Given packed-refs holds a name whose parent directory is missing', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the packed id answers, as git reads packed-refs on a plain absence', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/remotes/o/main\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/remotes/o/main' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: PACKED_ID });
      });
    });
  });

  describe('Given a regular file two levels above a name packed-refs holds', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the name is missing, as git never reaches packed-refs past the file', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/remotes/q', `${PACKED_ID}\n`);
        await ctx.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/remotes/q/z/w\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/remotes/q/z/w' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a regular file in the path of a name, and a directory at packed-refs', () => {
    describe('When resolveDirect reads it', () => {
      it("Then the name is missing and packed-refs' fault never surfaces, as git never opens it", async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/remotes/q', `${PACKED_ID}\n`);
        await ctx.fs.mkdir('/repo/.git/packed-refs');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/remotes/q/z' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe("Given the stat of a missed name's parent faults for a reason no path fault explains", () => {
    describe('When resolveDirect reads a name packed-refs holds', () => {
      it('Then the fault propagates rather than choosing an answer', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/tags/packed\n`);
        const fault = permissionDenied('/repo/.git/refs/tags');
        vi.spyOn(ctx.fs, 'stat').mockRejectedValue(fault);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut
          .resolveDirect('refs/tags/packed' as RefName)
          .catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a linked worktree whose common dir is a regular file', () => {
    describe('When resolveDirect reads a per-worktree name with no loose file', () => {
      it("Then packed-refs' NOT_A_DIRECTORY propagates, as git dies opening it", async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/common', 'not a directory\n');
        const ctx: Context = { ...base, layout: { ...base.layout, commonDir: '/repo/common' } };
        const sut = createRefStore(ctx);

        // Act
        const result = await sut
          .resolveDirect('refs/bisect/bad' as RefName)
          .catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'NOT_A_DIRECTORY',
          path: '/repo/common/packed-refs',
        });
      });
    });
  });
});

describe('ref-store — names of a linked worktree', () => {
  describe('Given a name under the worktree gitdir that is not per-worktree, and one that is', () => {
    describe('When listRefNames is called', () => {
      it('Then only the per-worktree name is listed from the worktree gitdir', async () => {
        // Arrange
        const base = await buildSeededContext();
        const ctx: Context = {
          ...base,
          layout: { ...base.layout, gitDir: '/repo/wt', commonDir: base.layout.gitDir },
        };
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect-x', 'garbage\n');
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/bad', 'garbage\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/' as RefName);

        // Assert
        expect(result).toEqual(['refs/bisect/bad']);
      });
    });
  });
});

describe('ref-store — a prefixed listing below a directory git cannot read', () => {
  const LOOSE_ID = 'd'.repeat(40);

  const refusing = (ctx: Context, dir: string): void => {
    const readdir = ctx.fs.readdir.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
      if (path === dir) throw permissionDenied(dir);
      return readdir(path);
    });
  };

  describe('Given the common refs root is not readable', () => {
    describe('When refs/heads/ is listed', () => {
      it('Then nothing is listed, as git cannot reach refs/heads through it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        refusing(ctx, '/repo/.git/refs');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/heads/' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given refs/heads is not readable', () => {
    describe('When refs/heads/feature/ is listed', () => {
      it('Then nothing is listed, as git cannot reach refs/heads/feature through it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/feature/x', `${LOOSE_ID}\n`);
        refusing(ctx, '/repo/.git/refs/heads');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/heads/feature/' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a linked worktree whose bisect namespace is not readable', () => {
    describe('When refs/bisect/deep/ is listed', () => {
      it('Then nothing is listed, as git cannot reach refs/bisect/deep through it', async () => {
        // Arrange
        const base = await buildSeededContext();
        const ctx: Context = {
          ...base,
          layout: { ...base.layout, gitDir: '/repo/wt', commonDir: base.layout.gitDir },
        };
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/deep/x', 'garbage\n');
        refusing(ctx, '/repo/wt/refs/bisect');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/bisect/deep/' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe.each([
    {
      prefix: 'refs/',
      read: ['/repo/.git/refs', '/repo/.git/refs/heads', '/repo/.git/refs/heads/feature'],
    },
    {
      prefix: 'refs/heads/feature/',
      read: ['/repo/.git/refs', '/repo/.git/refs/heads', '/repo/.git/refs/heads/feature'],
    },
    {
      prefix: 'refs/heads/',
      read: ['/repo/.git/refs', '/repo/.git/refs/heads', '/repo/.git/refs/heads/feature'],
    },
  ])('Given a ref three directories below the common dir', ({ prefix, read }) => {
    describe(`When ${prefix} is listed`, () => {
      it('Then each directory on the way is read once', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/feature/x', `${LOOSE_ID}\n`);
        const reads: string[] = [];
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
          reads.push(path);
          return readdir(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        await sut(prefix as RefName);

        // Assert
        expect(reads).toEqual(read);
      });
    });
  });

  describe('Given a directory above the walked one faults for another reason', () => {
    describe('When refs/heads/feature/ is listed', () => {
      it('Then the fault propagates rather than hiding the refs below', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/feature/x', `${LOOSE_ID}\n`);
        const fault = new Error('readdir fault');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
          if (path === '/repo/.git/refs/heads') throw fault;
          return readdir(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/heads/feature/' as RefName).catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given no directory above the walked one is refused', () => {
    describe('When refs/heads/ is listed', () => {
      it('Then the refs below are listed', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/heads/' as RefName);

        // Assert
        expect(result).toEqual(['refs/heads/main']);
      });
    });
  });
});

describe('ref-store — loose refs listed from a linked worktree', () => {
  const LOOSE_ID = 'd'.repeat(40) as ObjectId;

  const linked = async (): Promise<Context> => {
    const base = await buildSeededContext();
    return {
      ...base,
      layout: { ...base.layout, gitDir: '/repo/wt', commonDir: base.layout.gitDir },
    };
  };

  describe('Given a shared ref in the common dir and a per-worktree ref in the worktree gitdir', () => {
    describe('When refs/ is listed', () => {
      it('Then both are listed', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/bad', `${LOOSE_ID}\n`);
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/' as RefName);

        // Assert
        expect(result).toEqual(['refs/bisect/bad', 'refs/heads/main']);
      });
    });
  });

  describe('Given a per-worktree ref and a shared ref written in the common dir', () => {
    describe('When refs/ is listed', () => {
      it('Then the common copy of the per-worktree namespace is no ref of this worktree', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        await ctx.fs.writeUtf8('/repo/.git/refs/bisect/other', `${LOOSE_ID}\n`);
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/' as RefName);

        // Assert
        expect(result).toEqual(['refs/heads/main']);
      });
    });
  });

  describe.each([
    'refs/bisect/',
    'refs/bisect/deep/',
    'refs/worktree/',
    'refs/worktree/deep/',
    'refs/rewritten/deep/',
  ])('Given a per-worktree ref below the worktree gitdir namespace', (prefix) => {
    describe(`When ${prefix} is listed`, () => {
      it('Then it is listed', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8(`/repo/wt/${prefix}x`, `${LOOSE_ID}\n`);
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut(prefix as RefName);

        // Assert
        expect(result).toEqual([`${prefix}x`]);
      });
    });
  });

  describe('Given a per-worktree ref two directories below the worktree gitdir', () => {
    describe('When refs/bisect/deep/ is listed', () => {
      it('Then only the directories from the namespace down are read in the worktree gitdir', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/deep/x', `${LOOSE_ID}\n`);
        const reads: string[] = [];
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
          reads.push(path);
          return readdir(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        await sut('refs/bisect/deep/' as RefName);

        // Assert
        expect(reads.filter((path) => !path.startsWith('/repo/.git'))).toEqual([
          '/repo/wt/refs/bisect',
          '/repo/wt/refs/bisect/deep',
        ]);
      });
    });
  });

  describe('Given a name outside the per-worktree namespaces', () => {
    describe('When refs/heads/ is listed', () => {
      it('Then the worktree gitdir copy is never opened', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        await ctx.fs.writeUtf8('/repo/wt/refs/heads/own', `${LOOSE_ID}\n`);
        const opened: string[] = [];
        const stat = ctx.fs.stat.bind(ctx.fs);
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path) => {
          opened.push(path);
          return stat(path);
        });
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
          opened.push(path);
          return readdir(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/heads/' as RefName);

        // Assert
        expect(result).toEqual(['refs/heads/main']);
        expect(opened.filter((path) => path.startsWith('/repo/wt'))).toEqual([]);
      });
    });
  });

  describe('Given a repository that is not a linked worktree', () => {
    describe('When listRefs reads a per-worktree ref', () => {
      it('Then the ref is listed once', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/bisect/bad', `${LOOSE_ID}\n`);
        const sut = createRefStore(ctx).listRefs;

        // Act
        const result = await sut('refs/bisect/' as RefName);

        // Assert
        expect(result.map((entry) => entry.name)).toEqual(['refs/bisect/bad']);
      });
    });
  });

  describe('Given the stat of a worktree namespace is refused', () => {
    describe('When refs/bisect/ is listed', () => {
      it('Then nothing is listed from it', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/bad', `${LOOSE_ID}\n`);
        const stat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path) => {
          if (path === '/repo/wt/refs/bisect') throw permissionDenied(path);
          return stat(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/bisect/' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given the stat of a worktree namespace faults for another reason', () => {
    describe('When refs/bisect/ is listed', () => {
      it('Then the fault propagates', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/wt/refs/bisect/bad', `${LOOSE_ID}\n`);
        const fault = new Error('stat fault');
        const stat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path) => {
          if (path === '/repo/wt/refs/bisect') throw fault;
          return stat(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/bisect/' as RefName).catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given the stat of a shared directory is refused', () => {
    describe('When refs/heads/ is listed', () => {
      it('Then the refusal propagates', async () => {
        // Arrange
        const ctx = await linked();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${LOOSE_ID}\n`);
        const stat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path) => {
          if (path === '/repo/.git/refs/heads') throw permissionDenied(path);
          return stat(path);
        });
        const sut = createRefStore(ctx).listRefNames;

        // Act
        const result = await sut('refs/heads/' as RefName).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'PERMISSION_DENIED',
          path: '/repo/.git/refs/heads',
        });
      });
    });
  });
});

describe('ref-store — the integrity walk of a linked worktree', () => {
  describe('Given a malformed ref in the shared refs and one in the worktree own namespace', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then the shared refs are reported before the own ones, as git checks them', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/worktrees/wt/gitdir', '/work/wt/.git\n');
        const ctx: Context = {
          ...base,
          layout: {
            ...base.layout,
            gitDir: '/repo/.git/worktrees/wt',
            commonDir: base.layout.gitDir,
          },
        };
        await ctx.fs.writeUtf8('/repo/.git/worktrees/wt/refs/bisect/bad', 'garbage\n');
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/zzz', 'garbage\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result.flatMap((finding) => ('ref' in finding ? [finding.ref] : []))).toEqual([
          'refs/heads/zzz',
          'worktrees/wt/refs/bisect/bad',
        ]);
      });
    });
  });
});

describe('ref-store — the integrity walk of a linked worktree that ends early', () => {
  describe('Given a link in the shared refs whose realpath dies and a malformed own ref', () => {
    describe('When verifyIntegrity is called', () => {
      it('Then the walk ends there and the own refs root is never opened', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/worktrees/wt/gitdir', '/work/wt/.git\n');
        const ctx: Context = {
          ...base,
          layout: {
            ...base.layout,
            gitDir: '/repo/.git/worktrees/wt',
            commonDir: base.layout.gitDir,
          },
        };
        await ctx.fs.symlink('missing/x', '/repo/.git/refs/heads/z');
        await ctx.fs.writeUtf8('/repo/.git/worktrees/wt/refs/bisect/bad', 'garbage\n');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path) => {
          if (path === '/repo/.git/worktrees/wt/refs') throw permissionDenied(path);
          return readdir(path);
        });
        const sut = createRefStore(ctx).verifyIntegrity;

        // Act
        const result = await sut();

        // Assert
        expect(result.map((finding) => finding.msgId)).toEqual(['symlinkRef', 'refsVerifyEnded']);
      });
    });
  });
});

describe('ref-store — an adapter with tryLstat alone', () => {
  describe('Given a name with no loose file, read through the browser-shaped probe set', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the miss is answered by the probe, never by an open of the loose path', async () => {
        // Arrange
        const base = await buildSeededContext();
        const { lstatIfReachable: _cheap, ...fs } = base.fs;
        const ctx: Context = { ...base, fs };
        const open = vi.spyOn(fs, 'openWithNoFollow');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect('refs/tags/absent' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
        expect(open).not.toHaveBeenCalled();
      });
    });
  });
});

describe('ref-store — a loose miss under a Windows-shaped file system', () => {
  const PACKED_ID = 'c'.repeat(40) as ObjectId;

  /** Every refusal a regular file in the path raises reported as FILE_NOT_FOUND, as Windows reports it. */
  const windowsShaped = (base: Context): Context => {
    const fs = new Proxy(base.fs, {
      get(target, prop, receiver) {
        const member = Reflect.get(target, prop, receiver);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]) => {
          try {
            return await member.apply(target, args);
          } catch (err) {
            if (err instanceof TsgitError && err.data.code === 'NOT_A_DIRECTORY') {
              throw fileNotFound(String(args[0]));
            }
            throw err;
          }
        };
      },
    });
    return { ...base, fs };
  };

  describe.each([
    { depth: 'directly', name: 'refs/remotes/q/z' },
    { depth: 'two levels', name: 'refs/remotes/q/z/w' },
  ])('Given a regular file $depth above a name packed-refs holds', ({ name }) => {
    describe('When resolveDirect reads it', () => {
      it('Then the name is missing, as git reports the file in the path at any depth', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/refs/remotes/q', `${PACKED_ID}\n`);
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} ${name}\n`);
        const sut = createRefStore(windowsShaped(base));

        // Act
        const result = await sut.resolveDirect(name as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a regular file two levels above a name, and a directory at packed-refs', () => {
    describe('When resolveDirect reads it', () => {
      it("Then the name is missing and packed-refs' fault never surfaces", async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/refs/remotes/q', `${PACKED_ID}\n`);
        await base.fs.mkdir('/repo/.git/packed-refs');
        const sut = createRefStore(windowsShaped(base));

        // Act
        const result = await sut.resolveDirect('refs/remotes/q/z/w' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given packed-refs holds a name under two missing directories', () => {
    describe('When resolveDirect reads it', () => {
      it('Then the climb stops at the first directory and the packed id answers', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.mkdir('/repo/.git/refs/remotes');
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/remotes/o/x/main\n`);
        const stat = vi.spyOn(base.fs, 'stat');
        const sut = createRefStore(windowsShaped(base));

        // Act
        const result = await sut.resolveDirect('refs/remotes/o/x/main' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: PACKED_ID });
        expect(stat.mock.calls.map(([path]) => path)).toEqual([
          '/repo/.git/refs/remotes/o/x',
          '/repo/.git/refs/remotes/o',
          '/repo/.git/refs/remotes',
        ]);
      });
    });
  });

  describe('Given a store whose every ancestor of a missed name reads as absent', () => {
    describe('When resolveDirect reads a name packed-refs holds', () => {
      it('Then the climb stops at the ref directory and the packed id answers', async () => {
        // Arrange
        const base = await buildSeededContext();
        await base.fs.writeUtf8('/repo/.git/packed-refs', `${PACKED_ID} refs/tags/t\n`);
        const stat = vi.spyOn(base.fs, 'stat').mockImplementation(async (path) => {
          throw fileNotFound(path);
        });
        const sut = createRefStore(base);

        // Act
        const result = await sut.resolveDirect('refs/tags/t' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: PACKED_ID });
        expect(stat.mock.calls.map(([path]) => path)).toEqual([
          '/repo/.git/refs/tags',
          '/repo/.git/refs',
          '/repo/.git',
        ]);
      });
    });
  });
});

describe('Given loose ref directories one of which cannot be read', () => {
  const ID = 'a'.repeat(40) as ObjectId;
  const deniedDirs = async (
    dirs: ReadonlyArray<string>,
    refs: ReadonlyArray<string>,
    packedRefs: ReadonlyArray<string> = [],
  ): Promise<Context> => {
    const base = await buildSeededContext({
      refs: refs.map((name) => ({ name: name as RefName, id: ID })),
      packedRefs: packedRefs.map((name) => ({ name: name as RefName, id: ID })),
    });
    return {
      ...base,
      fs: {
        ...base.fs,
        readdir: async (path: string) => {
          if (dirs.includes(path)) throw permissionDenied(path);
          return base.fs.readdir(path);
        },
      },
    };
  };

  describe.each([
    { label: 'first', dir: 'a', refs: ['a/x', 'b/y', 'z/w'], expected: ['b/y', 'z/w'] },
    { label: 'last', dir: 'z', refs: ['a/x', 'b/y', 'z/w'], expected: ['a/x', 'b/y'] },
    { label: 'nested', dir: 'd/e', refs: ['d/e/x', 'd/f'], expected: ['d/f'] },
  ])('When listing names with the $label directory unreadable', (row) => {
    it('Then its refs are absent and the rest listed', async () => {
      // Arrange
      const ctx = await deniedDirs(
        [`/repo/.git/refs/heads/${row.dir}`],
        row.refs.map((name) => `refs/heads/${name}`),
      );
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.listRefNames();

      // Assert
      expect(result).toEqual(row.expected.map((name) => `refs/heads/${name}`));
    });
  });

  describe('When listing names with refs/heads itself unreadable', () => {
    it('Then the other roots are still listed', async () => {
      // Arrange
      const ctx = await deniedDirs(['/repo/.git/refs/heads'], ['refs/heads/a', 'refs/tags/t']);
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.listRefNames();

      // Assert
      expect(result).toEqual(['refs/tags/t']);
    });
  });

  describe('When listing names with the refs root itself unreadable', () => {
    it('Then the walk skips it and lists nothing, as git does', async () => {
      // Arrange
      const ctx = await deniedDirs(['/repo/.git/refs'], ['refs/heads/a']);
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.listRefNames();

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('When listing with a packed ref under the unreadable directory', () => {
    it('Then the packed ref is returned and the loose sibling is not', async () => {
      // Arrange
      const ctx = await deniedDirs(
        ['/repo/.git/refs/heads/d'],
        ['refs/heads/d/y'],
        ['refs/heads/d/x'],
      );
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.listRefs();

      // Assert
      expect(result.map((entry) => entry.name)).toEqual(['refs/heads/d/x']);
    });
  });

  describe('When listing names through a symlinked directory that cannot be read', () => {
    it('Then the link contributes nothing and the rest listed', async () => {
      // Arrange
      const ctx = await deniedDirs(['/repo/.git/refs/heads/d'], ['refs/heads/a']);
      await ctx.fs.mkdir('/repo/.git/refs/heads/d');
      await ctx.fs.symlink('/repo/.git/refs/heads/d', '/repo/.git/refs/heads/link');
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.listRefNames();

      // Assert
      expect(result).toEqual(['refs/heads/a']);
    });
  });

  describe('When a directory read fails for any other reason', () => {
    it('Then that failure propagates unchanged', async () => {
      // Arrange
      const fault = new Error('EIO');
      const base = await buildSeededContext({
        refs: [{ name: 'refs/heads/a' as RefName, id: ID }],
      });
      const ctx: Context = {
        ...base,
        fs: {
          ...base.fs,
          readdir: async (path: string) => {
            if (path === '/repo/.git/refs/heads') throw fault;
            return base.fs.readdir(path);
          },
        },
      };
      const sut = createRefStore(ctx);

      // Act
      const outcome = sut.listRefNames();

      // Assert
      await expect(outcome).rejects.toBe(fault);
    });
  });
});

describe('ref-store — the integrity walk reads each file where it found it', () => {
  const OID = 'a'.repeat(40);
  const linkedWorktree = async (): Promise<Context> => {
    const base = await buildSeededContext();
    await base.fs.writeUtf8('/repo/.git/worktrees/wt/gitdir', '/work/wt/.git\n');
    return {
      ...base,
      layout: { ...base.layout, gitDir: '/repo/.git/worktrees/wt', commonDir: base.layout.gitDir },
    };
  };

  describe("Given garbage at the main worktree's refs/bisect/bad and a clean own refs/bisect/bad", () => {
    describe('When verifyIntegrity runs from the linked worktree', () => {
      it("Then the main file's garbage is reported", async () => {
        // Arrange
        const ctx = await linkedWorktree();
        await ctx.fs.writeUtf8('/repo/.git/refs/bisect/bad', 'garbage\n');
        await ctx.fs.writeUtf8('/repo/.git/worktrees/wt/refs/bisect/bad', `${OID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({ ref: 'refs/bisect/bad', msgId: 'badRefContent' });
      });
    });
  });

  describe("Given garbage at the own gitdir's refs/heads/stray", () => {
    describe('When verifyIntegrity runs from the linked worktree', () => {
      it('Then it is reported', async () => {
        // Arrange
        const ctx = await linkedWorktree();
        await ctx.fs.writeUtf8('/repo/.git/worktrees/wt/refs/heads/stray', 'garbage\n');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({
          ref: 'worktrees/wt/refs/heads/stray',
          msgId: 'badRefContent',
        });
      });
    });
  });

  describe('Given garbage in the main refs/bisect/bad and a valid oid without newline in the own one', () => {
    describe('When verifyIntegrity runs from the linked worktree', () => {
      it('Then each file is judged once', async () => {
        // Arrange
        const ctx = await linkedWorktree();
        await ctx.fs.writeUtf8('/repo/.git/refs/bisect/bad', 'garbage\n');
        await ctx.fs.writeUtf8('/repo/.git/worktrees/wt/refs/bisect/bad', OID);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(
          result.filter(
            (finding) =>
              'ref' in finding &&
              finding.ref.endsWith('refs/bisect/bad') &&
              finding.msgId !== 'badRefOid',
          ),
        ).toEqual([
          { ref: 'refs/bisect/bad', msgId: 'badRefContent' },
          { ref: 'worktrees/wt/refs/bisect/bad', msgId: 'refMissingNewline' },
        ]);
      });
    });
  });
});

describe("ref-store — the integrity walk of every worktree's ref store", () => {
  const OID = 'a'.repeat(40);
  const ADMIN = '/repo/.git/worktrees';
  const GARBAGE = 'garbage\n';

  const writeAdmins = async (ctx: Context, ids: ReadonlyArray<string>): Promise<void> => {
    for (const id of ids) {
      await ctx.fs.writeUtf8(`${ADMIN}/${id}/HEAD`, 'ref: refs/heads/main\n');
      await ctx.fs.writeUtf8(`${ADMIN}/${id}/gitdir`, `/work/${id}/.git\n`);
      await ctx.fs.writeUtf8(`${ADMIN}/${id}/commondir`, '../..\n');
    }
  };

  const fromMain = async (ids: ReadonlyArray<string> = ['wt']): Promise<Context> => {
    const ctx = await buildSeededContext();
    await writeAdmins(ctx, ids);
    return ctx;
  };

  const fromLinked = async (ids: ReadonlyArray<string> = ['wt']): Promise<Context> => {
    const base = await fromMain(ids);
    return {
      ...base,
      layout: { ...base.layout, gitDir: `${ADMIN}/wt`, commonDir: base.layout.gitDir },
    };
  };

  const worktreeViews = [
    { label: 'main', build: fromMain },
    { label: 'linked', build: fromLinked },
  ];

  const refsOf = (findings: ReadonlyArray<{ readonly msgId: string }>): ReadonlyArray<unknown> =>
    findings.map((finding) => ('ref' in finding ? finding.ref : undefined));

  const refuseOpening = (ctx: Context, refused: string): void => {
    const openWithNoFollow = ctx.fs.openWithNoFollow.bind(ctx.fs);
    const readUtf8 = ctx.fs.readUtf8.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'openWithNoFollow').mockImplementation(async (path, mode) => {
      if (path === refused) throw permissionDenied(path);
      return openWithNoFollow(path, mode);
    });
    vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
      if (path === refused) throw permissionDenied(path);
      return readUtf8(path);
    });
  };

  describe("Given garbage in a linked worktree's refs/bisect/bad and refs/heads/stray", () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then each is reported under worktrees/wt/', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/heads/stray`, GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/bisect/bad',
            msgId: 'badRefContent',
          });
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/heads/stray',
            msgId: 'badRefContent',
          });
        });
      },
    );
  });

  describe('Given garbage at refs/bisect/bad in the main store and in the wt and vt stores', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then the three are reported, the main one bare', async () => {
          // Arrange
          const ctx = await build(['wt', 'vt']);
          await ctx.fs.writeUtf8('/repo/.git/refs/bisect/bad', GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/vt/refs/bisect/bad`, GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect([...refsOf(result)].sort()).toEqual([
            'refs/bisect/bad',
            'worktrees/vt/refs/bisect/bad',
            'worktrees/wt/refs/bisect/bad',
          ]);
        });
      },
    );
  });

  describe("Given a link in the wt store's refs/bisect/bad to the main refs/heads/main", () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ label, build }) => {
        it('Then the referent is judged against the cwd gitdir', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${OID}\n`);
          await ctx.fs.symlink('../../../../refs/heads/main', `${ADMIN}/wt/refs/bisect/bad`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          const ref = 'worktrees/wt/refs/bisect/bad';
          const absolute =
            label === 'linked'
              ? [
                  { ref, msgId: 'badReferentName', referent: '/repo/.git/refs/heads/main' },
                  { ref, msgId: 'symrefTargetIsNotARef', referent: '/repo/.git/refs/heads/main' },
                ]
              : [];
          expect(result.filter((finding) => 'ref' in finding && finding.ref === ref)).toEqual([
            { ref, msgId: 'symlinkRef' },
            ...absolute,
          ]);
        });
      },
    );
  });

  describe("Given a link in the wt store's refs/bisect/bad to the wt HEAD", () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then only the symlinkRef is reported', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.symlink('../../HEAD', `${ADMIN}/wt/refs/bisect/bad`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([{ ref: 'worktrees/wt/refs/bisect/bad', msgId: 'symlinkRef' }]);
        });
      },
    );
  });

  describe("Given a link in the wt store's refs/bisect/bad to a path outside the repository", () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then the referent is that absolute path', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.mkdir('/repo/outside');
          await ctx.fs.symlink('/repo/outside/place', `${ADMIN}/wt/refs/bisect/bad`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/bisect/bad',
            msgId: 'badReferentName',
            referent: '/repo/outside/place',
          });
        });
      },
    );
  });

  describe.each([['refs/worktree/x'], ['refs/rewritten/x']])(
    'Given garbage at the wt store %s',
    (name) => {
      describe.each(worktreeViews)(
        'When verifyIntegrity runs from the $label worktree',
        ({ build }) => {
          it('Then it is reported under worktrees/wt/', async () => {
            // Arrange
            const ctx = await build();
            await ctx.fs.writeUtf8(`${ADMIN}/wt/${name}`, GARBAGE);
            const sut = createRefStore(ctx);

            // Act
            const result = await sut.verifyIntegrity();

            // Assert
            expect(result).toEqual([{ ref: `worktrees/wt/${name}`, msgId: 'badRefContent' }]);
          });
        },
      );
    },
  );

  describe('Given the main refs/worktree/x a link to ../heads/main', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then every finding is named bare', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.symlink('../heads/main', '/repo/.git/refs/worktree/x');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({ ref: 'refs/worktree/x', msgId: 'symlinkRef' });
          expect(new Set(refsOf(result))).toEqual(new Set(['refs/worktree/x']));
        });
      },
    );
  });

  describe("Given the wt store's refs/bisect/bad refused for reading", () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then cannotReadRef carries the prefixed name and the admin path', async () => {
          // Arrange
          const ctx = await build();
          const path = `${ADMIN}/wt/refs/bisect/bad`;
          await ctx.fs.writeUtf8(path, `${OID}\n`);
          refuseOpening(ctx, path);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            {
              ref: 'worktrees/wt/refs/bisect/bad',
              msgId: 'cannotReadRef',
              path,
              reason: 'PERMISSION_DENIED',
            },
          ]);
        });
      },
    );
  });

  describe('Given an own oid without newline and a ref: foo in the wt store', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then each is reported on its prefixed name', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, OID);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/good`, 'ref: foo\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/bisect/bad',
            msgId: 'refMissingNewline',
          });
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/bisect/good',
            msgId: 'badReferentName',
            referent: 'foo',
          });
        });
      },
    );
  });

  describe('Given the current worktree gitdir file emptied', () => {
    describe('When verifyIntegrity runs from that worktree', () => {
      it('Then its store is not walked', async () => {
        // Arrange
        const ctx = await fromLinked();
        await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, GARBAGE);
        await ctx.fs.writeUtf8(`${ADMIN}/wt/gitdir`, '');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given garbage root refs in the main gitdir and in the wt admin dir', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it("Then each store's root refs are read from its own gitdir under its own prefix", async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/ORIG_HEAD', GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/CHERRY_PICK_HEAD`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/REBASE_HEAD`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/AUTO_MERGE`, OID);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          const named = result.filter(
            (finding) => 'ref' in finding && finding.msgId !== 'badRefOid',
          );
          expect(named).toEqual(
            expect.arrayContaining([
              { ref: 'ORIG_HEAD', msgId: 'badRefContent' },
              { ref: 'worktrees/wt/AUTO_MERGE', msgId: 'refMissingNewline' },
              { ref: 'worktrees/wt/CHERRY_PICK_HEAD', msgId: 'badRefContent' },
              { ref: 'worktrees/wt/REBASE_HEAD', msgId: 'badRefContent' },
            ]),
          );
          expect(named).toHaveLength(4);
        });
      },
    );
  });

  describe('Given the wt HEAD as ref: refs/heads/side without newline', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then refMissingNewline names worktrees/wt/HEAD', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/HEAD`, 'ref: refs/heads/side');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([{ ref: 'worktrees/wt/HEAD', msgId: 'refMissingNewline' }]);
        });
      },
    );
  });

  describe('Given the main ORIG_HEAD refused for reading', () => {
    describe('When verifyIntegrity runs from the linked worktree', () => {
      it('Then cannotReadRef names ORIG_HEAD at the main path', async () => {
        // Arrange
        const ctx = await fromLinked();
        const path = '/repo/.git/ORIG_HEAD';
        await ctx.fs.writeUtf8(path, `${OID}\n`);
        refuseOpening(ctx, path);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { ref: 'ORIG_HEAD', msgId: 'cannotReadRef', path, reason: 'PERMISSION_DENIED' },
        ]);
      });
    });
  });

  describe('Given a main link whose realpath dies and garbage in the wt store', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then the walk ends at the link and the wt store is never read', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.symlink('missing/x', '/repo/.git/refs/heads/z');
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/wt/ORIG_HEAD`, GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.map((finding) => finding.msgId)).toEqual(['symlinkRef', 'refsVerifyEnded']);
          expect(refsOf(result)).toEqual(['refs/heads/z', 'refs/heads/z']);
        });
      },
    );
  });

  describe('Given main garbage and a wt link that dies', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then the main finding, the wt symlinkRef and the end are reported, in that order', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/refs/heads/stray', GARBAGE);
          await ctx.fs.symlink('missing/x', `${ADMIN}/wt/refs/heads/z`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.map((finding) => finding.msgId)).toEqual([
            'badRefContent',
            'symlinkRef',
            'refsVerifyEnded',
          ]);
          expect(refsOf(result)).toEqual([
            'refs/heads/stray',
            'worktrees/wt/refs/heads/z',
            'worktrees/wt/refs/heads/z',
          ]);
        });
      },
    );
  });

  describe('Given linked stores zz, aa and mm, each with garbage, and a reversed OS order', () => {
    describe('When verifyIntegrity runs from the main worktree', () => {
      it("Then their findings follow the adapter's listing order", async () => {
        // Arrange
        const ctx = await fromMain(['zz', 'aa', 'mm']);
        for (const id of ['zz', 'aa', 'mm']) {
          await ctx.fs.writeUtf8(`${ADMIN}/${id}/refs/bisect/bad`, GARBAGE);
        }
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        const readdirInOsOrder = async (p: string) => [...(await readdir(p))].reverse();
        Object.assign(ctx.fs, { readdirInOsOrder });
        const expected = (await readdirInOsOrder(ADMIN)).map(
          (entry) => `worktrees/${entry.name}/refs/bisect/bad`,
        );
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(refsOf(result)).toEqual(expected);
      });
    });
  });

  describe('Given a linked store whose refs is a regular file', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the walk fails on it as not a directory', async () => {
        // Arrange
        const ctx = await fromMain();
        await ctx.fs.writeUtf8(`${ADMIN}/wt/refs`, GARBAGE);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { msgId: 'refsWalkFailed', path: `${ADMIN}/wt/refs`, reason: 'NOT_A_DIRECTORY' },
        ]);
      });
    });
  });

  describe('Given a linked store whose refs is a symbolic link to a directory holding garbage', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the walk fails on it as not a directory and reads nothing beneath it', async () => {
        // Arrange
        const ctx = await fromMain();
        await ctx.fs.writeUtf8('/repo/elsewhere/bisect/bad', GARBAGE);
        await ctx.fs.symlink('/repo/elsewhere', `${ADMIN}/wt/refs`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { msgId: 'refsWalkFailed', path: `${ADMIN}/wt/refs`, reason: 'NOT_A_DIRECTORY' },
        ]);
      });
    });
  });

  describe('Given the main refs a symbolic link to a directory', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the walk fails on the main refs as not a directory', async () => {
        // Arrange
        const ctx = await fromMain([]);
        await ctx.fs.writeUtf8('/repo/elsewhere/heads/x', `${OID}\n`);
        await ctx.fs.symlink('/repo/elsewhere', '/repo/.git/refs');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { msgId: 'refsWalkFailed', path: '/repo/.git/refs', reason: 'NOT_A_DIRECTORY' },
        ]);
      });
    });
  });

  describe('Given a linked store with no refs', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = await fromMain();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given the lstat of a store refs root faulting for another reason than absence', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the fault propagates', async () => {
        // Arrange
        const ctx = await fromMain();
        const fault = new Error('EIO');
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p: string) => {
          if (p === `${ADMIN}/wt/refs`) throw fault;
          return lstat(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a linked store gitdir whose listing faults for another reason than permission', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the fault propagates', async () => {
        // Arrange
        const ctx = await fromMain();
        const fault = new Error('EIO');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (p: string) => {
          if (p === `${ADMIN}/wt`) throw fault;
          return readdir(p);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity().catch((e: unknown) => e);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given a linked store gitdir whose listing is refused', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then rootRefsUnreadable names that gitdir', async () => {
        // Arrange
        const ctx = await fromMain();
        refuseListing(ctx, [`${ADMIN}/wt`]);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([{ msgId: 'rootRefsUnreadable', path: `${ADMIN}/wt` }]);
      });
    });

    describe('When the store also holds garbage in its refs/bisect/bad', () => {
      it('Then the badRefContent is still reported', async () => {
        // Arrange
        const ctx = await fromMain();
        await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/bad`, GARBAGE);
        refuseListing(ctx, [`${ADMIN}/wt`]);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { ref: 'worktrees/wt/refs/bisect/bad', msgId: 'badRefContent' },
          { msgId: 'rootRefsUnreadable', path: `${ADMIN}/wt` },
        ]);
      });
    });
  });

  describe('Given a ref whose name git refuses', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then badRefName is reported on a main ref holding a valid oid', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/refs/heads/a..b', `${OID}\n`);
          await ctx.fs.writeUtf8(`/repo/.git/objects/${OID.slice(0, 2)}/${OID.slice(2)}`, 'x');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({ ref: 'refs/heads/a..b', msgId: 'badRefName' });
        });

        it('Then badRefName names the prefixed name of a linked store ref', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/a..b`, `${OID}\n`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({
            ref: 'worktrees/wt/refs/bisect/a..b',
            msgId: 'badRefName',
          });
        });

        it('Then badRefName comes before badRefContent on a garbage dot-lock ref', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/refs/bisect/.x.lock`, GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: 'worktrees/wt/refs/bisect/.x.lock', msgId: 'badRefName' },
            { ref: 'worktrees/wt/refs/bisect/.x.lock', msgId: 'badRefContent' },
          ]);
        });

        it('Then badRefName comes before symlinkRef on a link named refs/heads/a..b', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.symlink('main', '/repo/.git/refs/heads/a..b');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          const ids = result.filter((f) => 'ref' in f && f.ref === 'refs/heads/a..b');
          expect(ids.slice(0, 2).map((f) => f.msgId)).toEqual(['badRefName', 'symlinkRef']);
        });
      },
    );
  });

  describe('Given a HEAD whose symbolic target is not a branch', () => {
    describe.each(worktreeViews)(
      'When verifyIntegrity runs from the $label worktree',
      ({ build }) => {
        it('Then badHeadTarget names the main HEAD referent ahead of the referent facts', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/tags/x\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: 'HEAD', msgId: 'badHeadTarget', referent: 'refs/tags/x' },
          ]);
        });

        it('Then badHeadTarget names the linked HEAD under its worktree prefix', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8(`${ADMIN}/wt/HEAD`, 'ref: refs/tags/x\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: 'worktrees/wt/HEAD', msgId: 'badHeadTarget', referent: 'refs/tags/x' },
          ]);
        });

        it('Then badHeadTarget precedes the referent facts of a target outside refs/', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: elsewhere\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.map((f) => f.msgId)).toEqual([
            'badHeadTarget',
            'badReferentName',
            'symrefTargetIsNotARef',
          ]);
        });

        it('Then a HEAD targeting a branch reports nothing', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/HEAD', 'ref: refs/heads/main\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([]);
        });

        it('Then a detached HEAD reports nothing', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/HEAD', `${OID}\n`);
          await ctx.fs.writeUtf8(`/repo/.git/objects/${OID.slice(0, 2)}/${OID.slice(2)}`, 'x');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.filter((f) => f.msgId === 'badHeadTarget')).toEqual([]);
        });

        it('Then a non-HEAD symbolic ref to a tag reports no badHeadTarget', async () => {
          // Arrange
          const ctx = await build();
          await ctx.fs.writeUtf8('/repo/.git/refs/heads/x', 'ref: refs/tags/y\n');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.filter((f) => f.msgId === 'badHeadTarget')).toEqual([]);
        });
      },
    );
  });

  describe('non-regular entries and root refs', () => {
    const FIFO: Omit<DirEntry, 'name'> = {
      isFile: false,
      isDirectory: false,
      isSymbolicLink: false,
    };

    const listWithExtra = (ctx: Context, dir: string, extra: DirEntry): void => {
      const readdir = ctx.fs.readdir.bind(ctx.fs);
      vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path: string) => {
        const real = await readdir(path);
        return path === dir ? [...real, extra] : real;
      });
      // The walk stats the extra entry before judging it; it has no file behind it, so its
      // stat answers with the directory's own, re-typed to the entry's kind.
      const lstat = ctx.fs.lstat.bind(ctx.fs);
      vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path: string) => {
        if (path !== `${dir}/${extra.name}`) return lstat(path);
        const { isFile, isDirectory, isSymbolicLink } = extra;
        return { ...(await lstat(dir)), isFile, isDirectory, isSymbolicLink };
      });
    };

    const opened = (ctx: Context): ReadonlyArray<string> =>
      [
        ...vi.mocked(ctx.fs.readUtf8).mock.calls,
        ...vi.mocked(ctx.fs.openWithNoFollow).mock.calls,
      ].map(([path]) => path);

    const watchOpens = (ctx: Context): void => {
      vi.spyOn(ctx.fs, 'readUtf8');
      vi.spyOn(ctx.fs, 'openWithNoFollow');
    };

    describe.each([
      {
        label: 'linked store',
        dir: `${ADMIN}/wt/refs/bisect`,
        ref: 'worktrees/wt/refs/bisect/bad',
      },
      { label: 'main store', dir: '/repo/.git/refs/bisect', ref: 'refs/bisect/bad' },
    ])('Given a non-regular entry under the $label refs/bisect/', ({ dir, ref }) => {
      describe('When verifyIntegrity runs', () => {
        it('Then it is badRefFiletype and never opened', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.mkdir(dir);
          listWithExtra(ctx, dir, { name: 'bad', ...FIFO });
          watchOpens(ctx);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([{ ref, msgId: 'badRefFiletype' }]);
          expect(opened(ctx).filter((path) => path.startsWith(dir))).toEqual([]);
        });
      });
    });

    describe('Given a non-regular entry under the linked store refs/bisect/', () => {
      describe('When listRefNames runs from it', () => {
        it('Then the entry is not listed and never opened', async () => {
          // Arrange
          const ctx = await fromLinked();
          const dir = `${ADMIN}/wt/refs/bisect`;
          await ctx.fs.mkdir(dir);
          await ctx.fs.writeUtf8(`${dir}/good`, `${OID}\n`);
          listWithExtra(ctx, dir, { name: 'bad', ...FIFO });
          watchOpens(ctx);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.listRefNames('refs/bisect/' as RefName);

          // Assert
          expect(result).toEqual(['refs/bisect/good']);
          expect(opened(ctx).filter((path) => path.endsWith('/bad'))).toEqual([]);
        });
      });
    });

    describe('Given a lock file in refs/heads/', () => {
      const lock = '/repo/.git/refs/heads/x.lock';
      const refuseLstat = (ctx: Context): void => {
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation((path: string) =>
          path === lock ? Promise.reject(permissionDenied(path)) : lstat(path),
        );
      };
      const lstatCallsOnLock = (ctx: Context) =>
        vi.mocked(ctx.fs.lstat).mock.calls.filter(([path]) => path === lock);

      describe('When its lstat is refused', () => {
        it('Then unreadableRefPath names it and no content is judged', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.writeUtf8(lock, GARBAGE);
          refuseLstat(ctx);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            {
              msgId: 'unreadableRefPath',
              operation: 'stat',
              path: lock,
              reason: 'PERMISSION_DENIED',
            },
          ]);
        });
      });

      describe('When it is a link whose lstat is refused', () => {
        it('Then unreadableRefPath is reported once', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.symlink('main', lock);
          refuseLstat(ctx);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            {
              msgId: 'unreadableRefPath',
              operation: 'stat',
              path: lock,
              reason: 'PERMISSION_DENIED',
            },
          ]);
        });
      });

      describe('When it is readable', () => {
        it('Then nothing is reported after one lstat of it', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.writeUtf8(lock, GARBAGE);
          vi.spyOn(ctx.fs, 'lstat');
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([]);
          expect(lstatCallsOnLock(ctx)).toHaveLength(1);
        });
      });

      describe('When a directory of that name holds garbage', () => {
        it('Then the directory is still walked', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.writeUtf8('/repo/.git/refs/heads/d.lock/inner', GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toContainEqual({ ref: 'refs/heads/d.lock/inner', msgId: 'badRefContent' });
        });
      });
    });

    describe('Given a non-regular entry whose name is also invalid', () => {
      describe('When verifyIntegrity runs', () => {
        it('Then only badRefFiletype is reported', async () => {
          // Arrange
          const ctx = await fromMain();
          const dir = `${ADMIN}/wt/refs/bisect`;
          await ctx.fs.mkdir(dir);
          listWithExtra(ctx, dir, { name: 'a..b', ...FIFO });
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([
            { ref: 'worktrees/wt/refs/bisect/a..b', msgId: 'badRefFiletype' },
          ]);
        });
      });
    });

    describe.each([
      { label: 'main gitdir', dir: '/repo/.git' },
      { label: 'linked admin dir', dir: `${ADMIN}/wt` },
    ])('Given a non-regular BISECT_HEAD in the $label', ({ dir }) => {
      describe('When verifyIntegrity runs', () => {
        it('Then it is passed over and never opened', async () => {
          // Arrange
          const ctx = await fromMain();
          listWithExtra(ctx, dir, { name: 'BISECT_HEAD', ...FIFO });
          watchOpens(ctx);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result).toEqual([]);
          expect(opened(ctx).filter((path) => path.endsWith('BISECT_HEAD'))).toEqual([]);
        });
      });
    });

    describe('Given a symlinked root ref', () => {
      const path = '/repo/.git/BISECT_HEAD';
      const linkedTo = async (): Promise<Context> => {
        const ctx = await fromMain();
        await ctx.fs.writeUtf8('/repo/.git/target', 'garbage\n');
        await ctx.fs.symlink('target', path);
        return ctx;
      };
      const statReports = (ctx: Context, outcome: () => Promise<FileStat>): void => {
        const stat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation((p: string) =>
          p === path ? outcome() : stat(p),
        );
      };
      const refFindings = (result: ReadonlyArray<{ readonly msgId: string }>) =>
        result.filter((finding) => 'ref' in finding && finding.ref === 'BISECT_HEAD');

      describe('When its target is a regular file', () => {
        it('Then the target is judged', async () => {
          // Arrange
          const ctx = await linkedTo();
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(refFindings(result)).toEqual([{ ref: 'BISECT_HEAD', msgId: 'badRefContent' }]);
        });
      });

      describe('When its target is not a regular file', () => {
        it('Then it is passed over', async () => {
          // Arrange
          const ctx = await linkedTo();
          const real = await ctx.fs.stat('/repo/.git/target');
          statReports(ctx, async () => ({ ...real, isFile: false }));
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(refFindings(result)).toEqual([]);
        });
      });

      describe.each([
        ['FILE_NOT_FOUND', () => fileNotFound(path)],
        ['PERMISSION_DENIED', () => permissionDenied(path)],
        ['NOT_A_DIRECTORY', () => notADirectory(path)],
      ])('When its stat fails with %s', (_code, fault) => {
        it('Then it is passed over', async () => {
          // Arrange
          const ctx = await linkedTo();
          statReports(ctx, () => Promise.reject(fault()));
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(refFindings(result)).toEqual([]);
        });
      });

      describe('When its stat fails with another fault', () => {
        it('Then the fault propagates', async () => {
          // Arrange
          const ctx = await linkedTo();
          statReports(ctx, () => Promise.reject(unsupportedOperation('stat', 'broken')));
          const sut = createRefStore(ctx);

          // Act
          const outcome = await sut.verifyIntegrity().catch((err: unknown) => err);

          // Assert
          expect(outcome).toBeInstanceOf(TsgitError);
          expect((outcome as TsgitError).data).toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
        });
      });
    });

    describe('Given a linked store whose admin dir is w:t holding ORIG_HEAD and refs/bisect/good', () => {
      describe('When verifyIntegrity runs', () => {
        it('Then both carry badRefName on the prefixed name, the root ref before its body facts', async () => {
          // Arrange
          const ctx = await fromMain(['w:t']);
          await ctx.fs.writeUtf8(`${ADMIN}/w:t/ORIG_HEAD`, GARBAGE);
          await ctx.fs.writeUtf8(`${ADMIN}/w:t/refs/bisect/good`, `${OID}\n`);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          const named = (ref: string) =>
            result.filter((finding) => 'ref' in finding && finding.ref === ref);
          expect(named('worktrees/w:t/ORIG_HEAD')).toEqual([
            { ref: 'worktrees/w:t/ORIG_HEAD', msgId: 'badRefName' },
            { ref: 'worktrees/w:t/ORIG_HEAD', msgId: 'badRefContent' },
          ]);
          expect(result).toContainEqual({
            ref: 'worktrees/w:t/refs/bisect/good',
            msgId: 'badRefName',
          });
        });
      });
    });

    describe('Given a main -_HEAD holding garbage, a root name the ref grammar rejects', () => {
      describe('When verifyIntegrity runs', () => {
        it('Then it carries no name fact', async () => {
          // Arrange
          const ctx = await fromMain();
          await ctx.fs.writeUtf8('/repo/.git/-_HEAD', GARBAGE);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut.verifyIntegrity();

          // Assert
          expect(result.filter((finding) => 'ref' in finding && finding.ref === '-_HEAD')).toEqual([
            { ref: '-_HEAD', msgId: 'badRefContent' },
          ]);
        });
      });
    });
  });
});

describe('ref-store — lock files and dot-led names', () => {
  const OID = 'a'.repeat(40);
  const ADMIN = '/repo/.git/worktrees/wt';
  const GARBAGE = 'garbage\n';

  const fromLinked = async (): Promise<Context> => {
    const base = await buildSeededContext();
    await base.fs.writeUtf8(`${ADMIN}/HEAD`, 'ref: refs/heads/main\n');
    await base.fs.writeUtf8(`${ADMIN}/gitdir`, '/work/wt/.git\n');
    await base.fs.writeUtf8(`${ADMIN}/commondir`, '../..\n');
    return { ...base, layout: { ...base.layout, gitDir: ADMIN, commonDir: base.layout.gitDir } };
  };

  describe('Given a linked store holding refs/bisect/bad.lock with garbage', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then nothing is reported for it', async () => {
        // Arrange
        const ctx = await fromLinked();
        await ctx.fs.writeUtf8(`${ADMIN}/refs/bisect/bad.lock`, GARBAGE);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result.filter((f) => 'ref' in f && f.ref.endsWith('bad.lock'))).toEqual([]);
      });
    });
  });

  describe('Given a main refs/heads/x.lock with garbage', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then nothing is reported for it', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/x.lock', GARBAGE);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result.filter((f) => 'ref' in f && f.ref.endsWith('x.lock'))).toEqual([]);
      });
    });
  });

  describe('Given a directory refs/heads/d.lock holding a garbage ref', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the ref inside it is still walked', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/d.lock/inner', GARBAGE);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toContainEqual({ ref: 'refs/heads/d.lock/inner', msgId: 'badRefContent' });
      });
    });
  });

  describe('Given main refs/heads/x.lock (garbage) and refs/heads/y.lock (a valid oid)', () => {
    describe('When listRefNames and listRefs run', () => {
      it('Then neither is listed', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/x.lock', GARBAGE);
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/y.lock', `${OID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const names = await sut.listRefNames('refs/heads/' as RefName);
        const refs = await sut.listRefs('refs/heads/' as RefName);

        // Assert
        expect(names.filter((n) => n.endsWith('.lock'))).toEqual([]);
        expect(refs.map((r) => r.name).filter((n) => n.endsWith('.lock'))).toEqual([]);
      });
    });
  });

  describe("Given a linked worktree's refs/bisect/.x.lock", () => {
    describe('When listRefNames runs from it', () => {
      it('Then it is not listed', async () => {
        // Arrange
        const ctx = await fromLinked();
        await ctx.fs.writeUtf8(`${ADMIN}/refs/bisect/.x.lock`, `${OID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/bisect/' as RefName);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a directory refs/heads/.hidden holding a ref', () => {
    describe('When listRefNames runs', () => {
      it('Then nothing under it is listed', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/.hidden/inner', `${OID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames('refs/heads/' as RefName);

        // Assert
        expect(result.filter((n) => n.includes('.hidden'))).toEqual([]);
      });
    });
  });

  describe('Given refs/heads/x a regular file', () => {
    describe('When listRefNames runs with the prefix refs/heads/x/y/ from the main worktree', () => {
      it('Then the NOT_A_DIRECTORY of the shared target propagates', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/x', `${OID}\n`);
        const sut = createRefStore(ctx);

        // Act
        const outcome = await sut
          .listRefNames('refs/heads/x/y/' as RefName)
          .then(() => undefined)
          .catch((err: unknown) => err);

        // Assert
        expect(outcome).toBeInstanceOf(TsgitError);
        expect((outcome as TsgitError).data).toMatchObject({ code: 'NOT_A_DIRECTORY' });
      });
    });
  });
});

describe('ref-store — a symbolic link under refs whose target is neither a file nor a directory', () => {
  describe('Given a link under refs/heads whose followed stat is a pipe', () => {
    describe('When listRefNames runs', () => {
      it('Then the link is not listed', async () => {
        // Arrange
        const ctx = await buildSeededContext({
          refs: [{ name: 'refs/heads/main' as RefName, id: 'a'.repeat(40) as ObjectId }],
        });
        const linkPath = `${ctx.layout.gitDir}/refs/heads/pipe`;
        await ctx.fs.symlink('main', linkPath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          const stat = await originalStat(path);
          return path === linkPath ? { ...stat, isFile: false, isDirectory: false } : stat;
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames();

        // Assert
        expect(result).toEqual(['refs/heads/main']);
      });
    });
  });
});

describe('ref-store — the walk stats a doubtful entry before judging it', () => {
  const OID = 'a'.repeat(40);
  const ADMIN = '/repo/.git/worktrees/wt';
  const seeded = async (): Promise<Context> => {
    const ctx = await buildSeededContext();
    await ctx.fs.mkdir(`${ADMIN}/refs/bisect`);
    await ctx.fs.writeUtf8(`${ADMIN}/HEAD`, 'ref: refs/heads/main\n');
    await ctx.fs.writeUtf8(`${ADMIN}/gitdir`, '/work/wt/.git\n');
    await ctx.fs.writeUtf8(`${ADMIN}/commondir`, '../..\n');
    return ctx;
  };
  const refuseLstatOf = (ctx: Context, refused: string): void => {
    const original = ctx.fs.lstat.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path: string) => {
      if (path === refused) throw permissionDenied(refused);
      return original(path);
    });
  };

  describe('Given a non-regular entry under a linked store whose lstat is refused', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then only the stat refusal is reported and the entry is never judged', async () => {
        // Arrange
        const ctx = await seeded();
        const pipePath = `${ADMIN}/refs/bisect/pipe`;
        const originalReaddir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (dir: string) => {
          const entries = await originalReaddir(dir);
          const pipe = { name: 'pipe', isFile: false, isDirectory: false, isSymbolicLink: false };
          return dir === `${ADMIN}/refs/bisect` ? [...entries, pipe] : entries;
        });
        refuseLstatOf(ctx, pipePath);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'stat',
            path: pipePath,
            reason: 'PERMISSION_DENIED',
          },
        ]);
      });
    });
  });

  describe('Given a regular file with a name the ref grammar rejects whose lstat is refused', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then only the stat refusal is reported, before any name fact', async () => {
        // Arrange
        const ctx = await seeded();
        const badPath = '/repo/.git/refs/heads/b@{';
        await ctx.fs.writeUtf8(badPath, `${OID}\n`);
        refuseLstatOf(ctx, badPath);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'stat',
            path: badPath,
            reason: 'PERMISSION_DENIED',
          },
        ]);
      });
    });
  });

  describe('Given a root ref link whose resolution is too long for the file system', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the link is passed over without a read', async () => {
        // Arrange
        const ctx = await seeded();
        const linkPath = '/repo/.git/LONG_HEAD';
        await ctx.fs.symlink('refs/heads/main', linkPath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === linkPath) throw pathTooLong(linkPath);
          return originalStat(path);
        });
        const read = vi.spyOn(ctx.fs, 'readUtf8');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
        expect(read).not.toHaveBeenCalledWith(linkPath);
      });
    });
  });

  describe('Given a link under refs whose resolution is too long for the file system', () => {
    describe('When listRefNames runs', () => {
      it('Then the link is not listed', async () => {
        // Arrange
        const ctx = await seeded();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/main', `${OID}\n`);
        const linkPath = '/repo/.git/refs/heads/long';
        await ctx.fs.symlink('main', linkPath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === linkPath) throw pathTooLong(linkPath);
          return originalStat(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefNames();

        // Assert
        expect(result).toEqual(['refs/heads/main']);
      });
    });
  });
});

describe('ref-store — an entry gone by the time the walk stats it', () => {
  const OID = 'a'.repeat(40);
  const vanishedAt = (ctx: Context, gone: string): void => {
    const lstat = ctx.fs.lstat.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path: string) => {
      if (path === gone) throw fileNotFound(gone);
      return lstat(path);
    });
  };

  describe.each([
    { kind: 'lock file', name: 'main.lock', body: `${OID}\n` },
    { kind: 'file whose name the ref grammar rejects', name: 'b@{', body: `${OID}\n` },
  ])('Given a $kind that vanishes between the listing and its stat', ({ name, body }) => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word and the walk carries on', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const gone = `/repo/.git/refs/heads/${name}`;
        await ctx.fs.writeUtf8(gone, body);
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/zzz', 'garbage\n');
        vanishedAt(ctx, gone);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([{ ref: 'refs/heads/zzz', msgId: 'badRefContent' }]);
      });
    });
  });

  describe('Given a directory that vanishes between the listing and its stat', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/gone/x', `${OID}\n`);
        vanishedAt(ctx, '/repo/.git/refs/heads/gone');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a link that vanishes between the listing and its stat', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.symlink('nowhere', '/repo/.git/refs/heads/gone');
        vanishedAt(ctx, '/repo/.git/refs/heads/gone');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a non-regular entry that vanishes between the listing and its stat', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await ctx.fs.mkdir('/repo/.git/refs/bisect');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path: string) => {
          const real = await readdir(path);
          const pipe = { name: 'gone', isFile: false, isDirectory: false, isSymbolicLink: false };
          return path === '/repo/.git/refs/bisect' ? [...real, pipe] : real;
        });
        vanishedAt(ctx, '/repo/.git/refs/bisect/gone');
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('ref-store — the walk meets a path that changed under it', () => {
  const OID = 'a'.repeat(40);

  describe('Given a directory gone between its stat and its listing', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word and the walk carries on', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const gone = '/repo/.git/refs/heads/gone';
        await ctx.fs.writeUtf8(`${gone}/x`, `${OID}\n`);
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/zzz', 'garbage\n');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path: string) => {
          if (path === gone) throw fileNotFound(gone);
          return readdir(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([{ ref: 'refs/heads/zzz', msgId: 'badRefContent' }]);
      });
    });
  });

  describe('Given an entry whose parent became a file before its stat', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the stat refusal is reported with its reason and the entry skipped', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const entry = '/repo/.git/refs/heads/sub/x.lock';
        await ctx.fs.writeUtf8(entry, `${OID}\n`);
        const lstat = ctx.fs.lstat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path: string) => {
          if (path === entry) throw notADirectory(entry);
          return lstat(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { msgId: 'unreadableRefPath', operation: 'stat', path: entry, reason: 'NOT_A_DIRECTORY' },
        ]);
      });
    });
  });

  describe('Given a directory that became a file before its listing', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the opening is warned with its reason and the walk carries on', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const dir = '/repo/.git/refs/heads/sub';
        await ctx.fs.writeUtf8(`${dir}/x`, `${OID}\n`);
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/zzz', 'garbage\n');
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path: string) => {
          if (path === dir) throw notADirectory(dir);
          return readdir(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          {
            msgId: 'unreadableRefPath',
            operation: 'open-directory',
            path: dir,
            reason: 'NOT_A_DIRECTORY',
          },
          { ref: 'refs/heads/zzz', msgId: 'badRefContent' },
        ]);
      });
    });
  });

  describe('Given a ref file gone between the listing and its read', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it is passed over without a word and the walk carries on', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const gone = '/repo/.git/refs/heads/gone';
        await ctx.fs.writeUtf8(gone, `${OID}\n`);
        await ctx.fs.writeUtf8('/repo/.git/refs/heads/zzz', 'garbage\n');
        const readUtf8 = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === gone) throw fileNotFound(gone);
          return readUtf8(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([{ ref: 'refs/heads/zzz', msgId: 'badRefContent' }]);
      });
    });
  });

  describe('Given a ref file whose parent became a file before its read', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then the stat refusal git would have met is reported with its reason', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const entry = '/repo/.git/refs/heads/sub/x';
        await ctx.fs.writeUtf8(entry, `${OID}\n`);
        const readUtf8 = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === entry) throw notADirectory(entry);
          return readUtf8(path);
        });
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([
          { msgId: 'unreadableRefPath', operation: 'stat', path: entry, reason: 'NOT_A_DIRECTORY' },
        ]);
      });
    });
  });
});

describe('Given a file system that says whether its paths hold raw bytes', () => {
  describe('When its calls are recorded', () => {
    it.each([
      { label: 'one that holds them', contextOf: (base: Context) => base, expected: true },
      { label: 'one that does not', contextOf: withoutRawBytes, expected: false },
    ])('Then $label still says so', async ({ contextOf, expected }) => {
      // Arrange
      const base = contextOf(await buildSeededContext());
      const sut = instrumentedContext;

      // Act
      const result = sut(base).ctx.fs.holdsRawBytes;

      // Assert
      expect(result).toBe(expected);
    });
  });
});

describe('ref-store — a name the files backend has no path for', () => {
  const RAW = 'refs/heads/caf\uDCE9' as RefName;
  const OK = 'refs/heads/ok' as RefName;
  const OLD = 'a'.repeat(40) as ObjectId;
  const NEW = 'b'.repeat(40) as ObjectId;
  const REFUSAL = {
    code: 'UNSUPPORTED_OPERATION',
    operation: 'write a loose ref',
    reason: 'the ref name holds a byte that is not UTF-8',
  };
  const LOG = `${OLD} ${NEW} Ada <ada@example.com> 1716240000 +0000\tseed\n`;
  const APPEND = { oldId: OLD, newId: NEW, message: 'seed' };

  const seededWithoutRawBytes = async (): Promise<Context> =>
    withoutRawBytes(await buildSeededContext());

  /** The escaped spelling, and the one Node would write it as. */
  const spellings = (ctx: Context, tree: string): ReadonlyArray<string> =>
    ['caf\uDCE9', 'caf\uFFFD'].map((leaf) => `${ctx.layout.gitDir}/${tree}/${leaf}`);

  const seed = async (ctx: Context, paths: ReadonlyArray<string>, content: string) => {
    for (const path of paths) await ctx.fs.writeUtf8(path, content);
  };

  const contentsOf = (ctx: Context, paths: ReadonlyArray<string>) =>
    Promise.all(paths.map((path) => ctx.fs.readUtf8(path)));

  const rawCalls = (calls: ReadonlyArray<{ readonly path: string }>) =>
    calls.filter(({ path }) => path.includes('caf'));

  const refusalOf = async (action: () => Promise<unknown>): Promise<unknown> => {
    try {
      await action();
    } catch (err) {
      return (err as TsgitError).data;
    }
    return expect.unreachable();
  };

  const seedPacked = async (
    ctx: Context,
    names: ReadonlyArray<string>,
    id: ObjectId = OLD,
  ): Promise<void> => {
    const content = names.map((name) => `${id} ${name}\n`).join('');
    await ctx.fs.write(`${ctx.layout.gitDir}/packed-refs`, encodeEscaped(content));
  };

  /** Node writes a lone surrogate in a path as U+FFFD: the path of another name. */
  const asNodeSpells = (path: string): string =>
    new TextDecoder().decode(new TextEncoder().encode(path));

  const spellingPathsAsNode = (base: Context): Context => ({
    ...base,
    fs: new Proxy(base.fs, {
      get: (fs, key) => {
        const member: unknown = Reflect.get(fs, key);
        if (typeof member !== 'function') return member;
        return (...args: ReadonlyArray<unknown>) =>
          member.apply(
            fs,
            args.map((arg) => (typeof arg === 'string' ? asNodeSpells(arg) : arg)),
          );
      },
    }),
  });

  describe('Given a checked-out branch whose name Node would spell the same way', () => {
    const OTHER = 'refs/heads/caf\uFFFD' as RefName;

    const seeded = async () => {
      const base = await seededWithoutRawBytes();
      const paths = [`${base.layout.gitDir}/${OTHER}`, `${base.layout.gitDir}/logs/${OTHER}`];
      await seed(base, [paths[0] as string], `${OLD}\n`);
      await seed(base, [paths[1] as string], LOG);
      await base.fs.writeUtf8(`${base.layout.gitDir}/HEAD`, `ref: ${OTHER}\n`);
      await base.fs.writeUtf8(`${base.layout.gitDir}/logs/${OK}`, LOG);
      const sut = createRefStore(spellingPathsAsNode(base));
      return { base, sut, paths };
    };

    const outcomeOf = async (action: () => Promise<unknown>): Promise<unknown> => {
      try {
        return await action();
      } catch (err) {
        return (err as TsgitError).data;
      }
    };

    describe('When the name without a path is used', () => {
      it.each<{
        readonly label: string;
        readonly action: (sut: ReturnType<typeof createRefStore>) => Promise<unknown>;
        readonly expected: unknown;
      }>([
        {
          label: 'resolving it finds nothing',
          action: (sut) => sut.resolveDirect(RAW),
          expected: { kind: 'missing' },
        },
        {
          label: 'deleting it is refused',
          action: (sut) => sut.applyRefUpdates([{ kind: 'delete', name: RAW }]),
          expected: REFUSAL,
        },
        {
          label: 'renaming its reflog away is refused',
          action: (sut) => sut.moveReflog(RAW, OK),
          expected: REFUSAL,
        },
        {
          label: 'renaming a reflog onto it is refused',
          action: (sut) => sut.moveReflog(OK, RAW),
          expected: REFUSAL,
        },
        {
          label: 'reading its reflog gives no entry',
          action: (sut) => sut.readReflog(RAW),
          expected: [],
        },
      ])('Then $label and the other branch is untouched', async ({ action, expected }) => {
        // Arrange
        const { base, sut, paths } = await seeded();

        // Act
        const result = await outcomeOf(() => action(sut));

        // Assert
        expect(result).toEqual(expected);
        expect(await contentsOf(base, paths)).toEqual([`${OLD}\n`, LOG]);
      });
    });
  });

  describe('Given a loose file and a log at both spellings of the name', () => {
    describe('When applyRefUpdates names it', () => {
      it.each<{ readonly kind: string; readonly update: RefUpdate }>([
        { kind: 'set', update: { kind: 'set', name: RAW, id: NEW } },
        { kind: 'setSymbolic', update: { kind: 'setSymbolic', name: RAW, target: OK } },
        { kind: 'delete', update: { kind: 'delete', name: RAW } },
        { kind: 'reflogOnly', update: { kind: 'reflogOnly', name: RAW, reflog: APPEND } },
        { kind: 'reflogReplace', update: { kind: 'reflogReplace', name: RAW, entries: [] } },
      ])('Then $kind is refused and neither spelling is touched', async ({ update }) => {
        // Arrange
        const base = await seededWithoutRawBytes();
        const refs = spellings(base, 'refs/heads');
        const logs = spellings(base, 'logs/refs/heads');
        await seed(base, refs, `${OLD}\n`);
        await seed(base, logs, LOG);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await refusalOf(() => sut.applyRefUpdates([update]));

        // Assert
        expect(result).toEqual(REFUSAL);
        expect(rawCalls(calls())).toEqual([]);
        expect(await contentsOf(base, refs)).toEqual([`${OLD}\n`, `${OLD}\n`]);
        expect(await contentsOf(base, logs)).toEqual([LOG, LOG]);
      });
    });
  });

  describe('Given a run that writes a ref with a path, then one without', () => {
    describe('When applyRefUpdates', () => {
      it('Then the run is refused and the first ref is not written', async () => {
        // Arrange
        const ctx = await seededWithoutRawBytes();
        const sut = createRefStore(ctx);

        // Act
        const result = await refusalOf(() =>
          sut.applyRefUpdates([
            { kind: 'set', name: OK, id: NEW },
            { kind: 'set', name: RAW, id: NEW },
          ]),
        );

        // Assert
        expect(result).toEqual(REFUSAL);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${OK}`)).toBe(false);
      });
    });
  });

  describe('Given a loose file at the escaped path and no packed entry', () => {
    describe('When resolveDirect', () => {
      it('Then the ref is missing and nothing under refs/heads/ is read', async () => {
        // Arrange
        const base = await seededWithoutRawBytes();
        await seed(base, spellings(base, 'refs/heads'), `${OLD}\n`);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(RAW);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
        expect(calls().filter(({ path }) => path.includes('refs/heads/'))).toEqual([]);
      });
    });
  });

  describe('Given packed-refs holding the name', () => {
    describe('When resolveDirect', () => {
      it('Then the packed id answers and the loose path is not asked about', async () => {
        // Arrange
        const base = await seededWithoutRawBytes();
        await seedPacked(base, [RAW]);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(RAW);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: OLD });
        expect(rawCalls(calls())).toEqual([]);
      });

      it.each([
        { label: 'directly above the name', name: 'refs/heads/dir/caf\uDCE9' },
        { label: 'above a directory with no path', name: 'refs/heads/dir/caf\uDCE9/x' },
      ])('Then a regular file $label hides it', async ({ name }) => {
        // Arrange
        const base = await seededWithoutRawBytes();
        await base.fs.writeUtf8(`${base.layout.gitDir}/refs/heads/dir`, `${NEW}\n`);
        await seedPacked(base, [name]);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(name as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
        expect(rawCalls(calls())).toEqual([]);
      });
    });
  });

  describe('Given a packed entry for the name and a loose file at the escaped spelling', () => {
    describe('When packRefs', () => {
      it('Then the loose file is neither probed nor removed', async () => {
        // Arrange
        const base = await seededWithoutRawBytes();
        const id = await writeObject(base, {
          type: 'blob',
          id: '' as ObjectId,
          content: encode('x'),
        });
        const refs = spellings(base, 'refs/heads');
        await seed(base, [refs[0] as string], `${id}\n`);
        await seedPacked(base, [RAW], id);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        await sut.packRefs();

        // Assert
        expect(calls().filter(({ path }) => path.endsWith('caf\uDCE9'))).toEqual([]);
        expect(await base.fs.exists(refs[0] as string)).toBe(true);
      });
    });
  });

  describe('Given a log file at the escaped path', () => {
    describe('When the log is asked for', () => {
      it.each([
        { method: 'readReflog', expected: [] },
        { method: 'readReflogLenient', expected: [] },
        { method: 'hasReflog', expected: false },
      ] as const)('Then $method finds none and reads no path', async ({ method, expected }) => {
        // Arrange
        const base = await seededWithoutRawBytes();
        await seed(base, spellings(base, 'logs/refs/heads'), LOG);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut[method](RAW);

        // Assert
        expect(result).toEqual(expected);
        expect(calls()).toEqual([]);
      });
    });
  });

  describe('Given a log at each end that exists', () => {
    describe('When a log is moved or copied from or to the name', () => {
      it.each([
        { method: 'moveReflog', from: RAW, to: OK },
        { method: 'moveReflog', from: OK, to: RAW },
        { method: 'copyReflog', from: RAW, to: OK },
        { method: 'copyReflog', from: OK, to: RAW },
      ] as const)('Then $method from $from to $to is refused', async ({ method, from, to }) => {
        // Arrange
        const base = await seededWithoutRawBytes();
        const logs = spellings(base, 'logs/refs/heads');
        await seed(base, [...logs, `${base.layout.gitDir}/logs/${OK}`], LOG);
        const { ctx, calls } = instrumentedContext(base);
        const sut = createRefStore(ctx);

        // Act
        const result = await refusalOf(() => sut[method](from, to));

        // Assert
        expect(result).toEqual(REFUSAL);
        expect(calls()).toEqual([]);
      });
    });
  });

  describe('Given a loose ref under a directory at the escaped path', () => {
    describe('When listing under a prefix that names that directory', () => {
      it.each([{ method: 'listRefs' }, { method: 'listRefNames' }] as const)(
        'Then $method finds nothing and asks about no such path',
        async ({ method }) => {
          // Arrange
          const base = await seededWithoutRawBytes();
          const files = spellings(base, 'refs/heads').map((dir) => `${dir}/x`);
          await seed(base, files, `${OLD}\n`);
          const { ctx, calls } = instrumentedContext(base);
          const sut = createRefStore(ctx);

          // Act
          const result = await sut[method](`${RAW}/` as RefName);

          // Assert
          expect(result).toEqual([]);
          expect(rawCalls(calls())).toEqual([]);
        },
      );
    });
  });

  describe('Given a symbolic ref whose target has no path', () => {
    describe('When applyRefUpdates sets it', () => {
      it('Then the target is written as content, not refused', async () => {
        // Arrange
        const ctx = await seededWithoutRawBytes();
        const sym = 'refs/heads/sym' as RefName;
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'setSymbolic', name: sym, target: RAW }]);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${sym}`)).toBe(true);
      });
    });
  });
});

describe('ref-store — the bytes of a name outside UTF-8', () => {
  const E8 = 'refs/heads/caf\uDCE8' as RefName;
  const E9 = 'refs/heads/caf\uDCE9' as RefName;
  const OTHER = 'refs/heads/other' as RefName;
  const SYM = 'refs/heads/sym' as RefName;
  const HEADER = '# pack-refs with: peeled fully-peeled sorted \n';
  const RAW_SYMREF = `ref: ${E9}\n`;

  const packedPathOf = (ctx: Context): string => `${ctx.layout.gitDir}/packed-refs`;

  const writeBytes = (ctx: Context, path: string, text: string): Promise<unknown> =>
    ctx.fs.write(path, encodeEscaped(text));

  /** Two names a lossy read makes one, and a third, each at its own blob. */
  const seeded = async () => {
    const ctx = await buildSeededContext();
    const idFor = (text: string): Promise<ObjectId> =>
      writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: encode(text) });
    const low = await idFor('low');
    const high = await idFor('high');
    const rawLines = `${low} ${E8}\n${high} ${E9}\n`;
    const content = `${HEADER}${rawLines}${high} ${OTHER}\n`;
    await writeBytes(ctx, packedPathOf(ctx), content);
    return { ctx, low, high, rawLines, content };
  };

  describe('Given packed-refs naming two refs that differ only by a byte outside UTF-8', () => {
    describe('When the refs are listed', () => {
      it('Then each name keeps its byte and its own id', async () => {
        // Arrange
        const { ctx, low, high } = await seeded();
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.listRefs();

        // Assert
        expect(result).toEqual([
          { name: E8, value: { kind: 'direct', id: low } },
          { name: E9, value: { kind: 'direct', id: high } },
          { name: OTHER, value: { kind: 'direct', id: high } },
        ]);
      });
    });

    describe('When each is resolved', () => {
      it('Then it answers its own id', async () => {
        // Arrange
        const { ctx, low, high } = await seeded();
        const sut = createRefStore(ctx);

        // Act
        const result = [await sut.resolveDirect(E8), await sut.resolveDirect(E9)];

        // Assert
        expect(result).toEqual([
          { kind: 'direct', id: low },
          { kind: 'direct', id: high },
        ]);
      });
    });

    describe('When packRefs', () => {
      it('Then packed-refs holds the same bytes', async () => {
        // Arrange
        const { ctx, content } = await seeded();
        const sut = createRefStore(ctx);

        // Act
        await sut.packRefs();

        // Assert
        expect(await ctx.fs.read(packedPathOf(ctx))).toEqual(encodeEscaped(content));
      });
    });

    describe('When another packed ref is deleted', () => {
      it('Then its line goes and the two raw lines keep their bytes', async () => {
        // Arrange
        const { ctx, rawLines } = await seeded();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: OTHER }]);

        // Assert
        expect(await ctx.fs.read(packedPathOf(ctx))).toEqual(encodeEscaped(`${HEADER}${rawLines}`));
      });
    });
  });

  describe('Given a symbolic ref to set on a raw target', () => {
    describe('When applyRefUpdates sets it', () => {
      it('Then the file holds the byte and resolves to the target', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([{ kind: 'setSymbolic', name: SYM, target: E9 }]);

        // Assert
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/${SYM}`)).toEqual(encodeEscaped(RAW_SYMREF));
        expect(await sut.resolveDirect(SYM)).toEqual({ kind: 'symbolic', target: E9 });
      });
    });
  });

  describe('Given a loose symbolic ref whose target holds a raw byte', () => {
    describe('When it is read through the no-follow handle', () => {
      it('Then the target keeps the byte', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeBytes(ctx, `${ctx.layout.gitDir}/${SYM}`, RAW_SYMREF);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(SYM);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: E9 });
      });
    });

    describe('When the adapter has no no-follow open and it is read whole', () => {
      it('Then the target keeps the byte', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        await writeBytes(ctx, `${ctx.layout.gitDir}/${SYM}`, RAW_SYMREF);
        vi.spyOn(ctx.fs, 'openWithNoFollow').mockRejectedValue(
          unsupportedOperation('openWithNoFollow', 'no handle'),
        );
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(SYM);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: E9 });
      });
    });

    describe('When it is read behind a symbolic link', () => {
      it('Then the target keeps the byte', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const followed = `${ctx.layout.gitDir}/elsewhere`;
        await writeBytes(ctx, followed, RAW_SYMREF);
        await ctx.fs.symlink(followed, `${ctx.layout.gitDir}/${SYM}`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(SYM);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: E9 });
      });
    });

    describe('When the integrity walk reports its referent', () => {
      it('Then the referent keeps the byte', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const referent = `${E9}..x`;
        await writeBytes(ctx, `${ctx.layout.gitDir}/${SYM}`, `ref: ${referent}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.verifyIntegrity();

        // Assert
        expect(result).toEqual([{ ref: SYM, msgId: 'badReferentName', referent }]);
      });
    });
  });

  describe('Given the files backend', () => {
    describe('When assertStorable is given a name that has no path', () => {
      it('Then it refuses', async () => {
        // Arrange
        const sut = createRefStore(withoutRawBytes(await buildSeededContext()));

        // Act
        let result: unknown;
        try {
          sut.assertStorable([OTHER, E9]);
          expect.unreachable();
        } catch (err) {
          result = (err as TsgitError).data;
        }

        // Assert
        expect(result).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'write a loose ref',
          reason: 'the ref name holds a byte that is not UTF-8',
        });
      });
    });

    describe('When assertStorable is given names that have a path', () => {
      it('Then it answers nothing', async () => {
        // Arrange
        const sut = createRefStore(await buildSeededContext());

        // Act
        const result = sut.assertStorable([OTHER, SYM]);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given the reftable backend', () => {
    describe('When assertStorable is given a raw name', () => {
      it('Then it answers nothing', async () => {
        // Arrange
        const sut = createRefStore(withReftableStorage(await buildSeededContext()));

        // Act
        const result = sut.assertStorable([E9]);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });
});

describe('ref-store — a raw name on a file system that holds raw bytes', () => {
  const RAW = 'refs/heads/caf\uDCE9' as RefName;
  const REPLACED = 'refs/heads/caf\uFFFD' as RefName;
  const OK = 'refs/heads/ok' as RefName;
  const SYM = 'refs/heads/sym' as RefName;
  const HEADER = '# pack-refs with: peeled fully-peeled sorted \n';

  const pathOf = (ctx: Context, file: string): string => `${ctx.layout.gitDir}/${file}`;

  const logOf = (id: ObjectId, message: string): string =>
    `${id} ${id} Ada <ada@example.com> 1716240000 +0000\t${message}\n`;

  const messagesOf = async (sut: ReturnType<typeof createRefStore>, name: RefName) =>
    (await sut.readReflog(name)).map(({ message }) => message);

  /** A raw branch and a branch named U+FFFD itself, each with its own blob and log. */
  const seeded = async () => {
    const ctx = await buildSeededContext();
    const idFor = (text: string): Promise<ObjectId> =>
      writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: encode(text) });
    const raw = await idFor('raw');
    const replaced = await idFor('replaced');
    await ctx.fs.writeUtf8(pathOf(ctx, RAW), `${raw}\n`);
    await ctx.fs.writeUtf8(pathOf(ctx, REPLACED), `${replaced}\n`);
    await ctx.fs.writeUtf8(pathOf(ctx, `logs/${RAW}`), logOf(raw, 'raw'));
    await ctx.fs.writeUtf8(pathOf(ctx, `logs/${REPLACED}`), logOf(replaced, 'replaced'));
    return { ctx, sut: createRefStore(ctx), raw, replaced };
  };

  describe('Given a loose raw branch beside one named U+FFFD', () => {
    describe('When the refs are listed', () => {
      it('Then each name answers its own id', async () => {
        // Arrange
        const { sut, raw, replaced } = await seeded();

        // Act
        const result = await sut.listRefs('refs/heads/caf' as RefName);

        // Assert
        expect(result).toEqual([
          { name: RAW, value: { kind: 'direct', id: raw } },
          { name: REPLACED, value: { kind: 'direct', id: replaced } },
        ]);
      });
    });

    describe('When the names are listed under a raw directory', () => {
      it('Then the ref below it is found', async () => {
        // Arrange
        const { ctx, sut, raw } = await seeded();
        const nested = 'refs/heads/d\uDCE9/x' as RefName;
        await ctx.fs.writeUtf8(pathOf(ctx, nested), `${raw}\n`);

        // Act
        const result = await sut.listRefNames('refs/heads/d\uDCE9/' as RefName);

        // Assert
        expect(result).toEqual([nested]);
      });
    });

    describe('When the raw one is set', () => {
      it('Then it moves and the other keeps its value', async () => {
        // Arrange
        const { ctx, sut, replaced } = await seeded();

        // Act
        await sut.applyRefUpdates([{ kind: 'set', name: RAW, id: replaced }]);

        // Assert
        expect(await ctx.fs.readUtf8(pathOf(ctx, RAW))).toBe(`${replaced}\n`);
        expect(await ctx.fs.readUtf8(pathOf(ctx, REPLACED))).toBe(`${replaced}\n`);
        expect(await sut.resolveDirect(RAW)).toEqual({ kind: 'direct', id: replaced });
      });
    });

    describe('When packRefs', () => {
      it('Then packed-refs holds both in byte order and neither loose file stays', async () => {
        // Arrange
        const { ctx, sut, raw, replaced } = await seeded();

        // Act
        await sut.packRefs();

        // Assert
        expect(await ctx.fs.read(pathOf(ctx, 'packed-refs'))).toEqual(
          encodeEscaped(`${HEADER}${raw} ${RAW}\n${replaced} ${REPLACED}\n`),
        );
        expect(await ctx.fs.exists(pathOf(ctx, RAW))).toBe(false);
        expect(await ctx.fs.exists(pathOf(ctx, REPLACED))).toBe(false);
      });
    });

    describe('When the raw one is deleted', () => {
      it('Then its file and log go and those of the other stay', async () => {
        // Arrange
        const { ctx, sut, replaced } = await seeded();

        // Act
        await sut.applyRefUpdates([{ kind: 'delete', name: RAW }]);

        // Assert
        expect(await sut.resolveDirect(RAW)).toEqual({ kind: 'missing' });
        expect(await sut.hasReflog(RAW)).toBe(false);
        expect(await sut.resolveDirect(REPLACED)).toEqual({ kind: 'direct', id: replaced });
        expect(await ctx.fs.readUtf8(pathOf(ctx, `logs/${REPLACED}`))).toBe(
          logOf(replaced, 'replaced'),
        );
      });
    });

    describe('When an entry is added to the log of the raw one', () => {
      it('Then that log alone holds it', async () => {
        // Arrange
        const { ctx, sut, raw } = await seeded();

        // Act
        await appendReflog(ctx, RAW, {
          oldId: raw,
          newId: raw,
          identity: IDENTITY,
          message: 'next',
        });

        // Assert
        expect(await messagesOf(sut, RAW)).toEqual(['raw', 'next']);
        expect(await messagesOf(sut, REPLACED)).toEqual(['replaced']);
      });
    });

    describe('When the log of the raw one is moved', () => {
      it('Then it is at the new name alone', async () => {
        // Arrange
        const { sut } = await seeded();

        // Act
        await sut.moveReflog(RAW, OK);

        // Assert
        expect(await messagesOf(sut, OK)).toEqual(['raw']);
        expect(await sut.hasReflog(RAW)).toBe(false);
        expect(await messagesOf(sut, REPLACED)).toEqual(['replaced']);
      });
    });

    describe('When the log of the other one is copied to a raw name', () => {
      it('Then both names have it and the raw branch keeps its own', async () => {
        // Arrange
        const { sut } = await seeded();
        const copy = 'refs/heads/copy\uDCE8' as RefName;

        // Act
        await sut.copyReflog(REPLACED, copy);

        // Assert
        expect(await messagesOf(sut, copy)).toEqual(['replaced']);
        expect(await messagesOf(sut, REPLACED)).toEqual(['replaced']);
        expect(await messagesOf(sut, RAW)).toEqual(['raw']);
      });
    });
  });

  describe('Given a loose file that is a link to the raw branch', () => {
    describe('When it is resolved', () => {
      it('Then it is symbolic, and names the raw branch', async () => {
        // Arrange
        const { ctx, sut } = await seeded();
        await ctx.fs.symlink(RAW, pathOf(ctx, SYM));

        // Act
        const result = await sut.resolveDirect(SYM);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: RAW });
      });
    });
  });

  describe('Given a raw name whose file is a symref', () => {
    const RAW_SYM = 'refs/heads/sym\uDCE8' as RefName;

    describe('When it is resolved', () => {
      it('Then it is symbolic, and names the raw branch', async () => {
        // Arrange
        const { ctx, sut } = await seeded();
        await ctx.fs.write(pathOf(ctx, RAW_SYM), encodeEscaped(`ref: ${RAW}\n`));

        // Act
        const result = await sut.resolveDirect(RAW_SYM);

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: RAW });
      });
    });

    describe('When its target is no ref name and the refs are listed', () => {
      it('Then it is left out, and the raw branch is listed', async () => {
        // Arrange
        const { ctx, sut, raw } = await seeded();
        await ctx.fs.writeUtf8(pathOf(ctx, RAW_SYM), 'ref: refs/heads/a..b\n');

        // Act
        const result = await sut.listRefs();

        // Assert
        expect(result.map(({ name }) => name)).not.toContain(RAW_SYM);
        expect(result).toContainEqual({ name: RAW, value: { kind: 'direct', id: raw } });
      });
    });
  });

  describe('Given a branch spelled `é`', () => {
    describe('When the two escapes of its bytes name a ref', () => {
      it('Then that name does not resolve to it', async () => {
        // Arrange
        const { ctx, sut, raw } = await seeded();
        await ctx.fs.writeUtf8(pathOf(ctx, 'refs/heads/\u00E9'), `${raw}\n`);

        // Act
        const result = await sut.resolveDirect('refs/heads/\uDCC3\uDCA9' as RefName);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });
});

describe('ref-store — the refs of a new repository taken in one update', () => {
  const MAIN = 'refs/remotes/origin/main' as RefName;
  const RAW_BRANCH = 'refs/remotes/origin/caf\uDCE9' as RefName;
  const RAW_TAG = 'refs/tags/v\uDCE9' as RefName;
  const HEADER = '# pack-refs with: peeled fully-peeled sorted \n';
  const ZERO = '0'.repeat(40) as ObjectId;

  const packedPathOf = (ctx: Context): string => `${ctx.layout.gitDir}/packed-refs`;

  const importOf = (name: RefName, id: ObjectId): RefUpdate => ({
    kind: 'import',
    name,
    id,
    reflog: { oldId: ZERO, newId: id, message: 'clone: from elsewhere' },
  });

  /** A blob, and an annotated tag naming it. */
  const seeded = async () => {
    const ctx = await buildSeededContext();
    const blob = await writeObject(ctx, {
      type: 'blob',
      id: '' as ObjectId,
      content: encode('x'),
    });
    const tag = await writeObject(ctx, {
      type: 'tag',
      id: '' as ObjectId,
      data: {
        object: blob,
        objectType: 'blob',
        tagName: 'v',
        tagger: IDENTITY,
        message: 'v\n',
        extraHeaders: [],
      },
    });
    return { ctx, blob, tag };
  };

  describe('Given imports of names with and without a loose path', () => {
    const imported = async () => {
      const { ctx, blob, tag } = await seeded();
      const sut = createRefStore(ctx);
      await sut.applyRefUpdates([
        importOf(RAW_TAG, tag),
        importOf(MAIN, blob),
        importOf(RAW_BRANCH, blob),
      ]);
      return { ctx, sut, blob, tag };
    };

    describe('When applyRefUpdates is called', () => {
      it('Then the name with a path is written loose with its log', async () => {
        // Arrange + Act
        const { ctx, blob } = await imported();

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/${MAIN}`)).toBe(`${blob}\n`);
        expect((await readReflog(ctx, MAIN)).map(({ message }) => message)).toEqual([
          'clone: from elsewhere',
        ]);
      });

      it('Then packed-refs holds the two others, sorted by byte, the tag peeled', async () => {
        // Arrange + Act
        const { ctx, blob, tag } = await imported();

        // Assert
        expect(await ctx.fs.read(packedPathOf(ctx))).toEqual(
          encodeEscaped(`${HEADER}${blob} ${RAW_BRANCH}\n${tag} ${RAW_TAG}\n^${blob}\n`),
        );
      });

      it('Then neither of the two others has a log', async () => {
        // Arrange + Act
        const { ctx } = await imported();

        // Assert
        const logs = `${ctx.layout.gitDir}/logs`;
        expect(await ctx.fs.exists(`${logs}/${RAW_BRANCH}`)).toBe(false);
        expect(await ctx.fs.exists(`${logs}/${RAW_TAG}`)).toBe(false);
      });

      it('Then each name resolves', async () => {
        // Arrange
        const { sut, blob, tag } = await imported();

        // Act
        const result = await Promise.all([MAIN, RAW_BRANCH, RAW_TAG].map(sut.resolveDirect));

        // Assert
        expect(result).toEqual([
          { kind: 'direct', id: blob },
          { kind: 'direct', id: blob },
          { kind: 'direct', id: tag },
        ]);
      });
    });
  });

  describe('Given packed-refs holding a ref and the name to import', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the other ref is kept and the imported one is replaced', async () => {
        // Arrange
        const { ctx, blob, tag } = await seeded();
        const kept = `${blob} refs/heads/a\n`;
        await ctx.fs.write(
          packedPathOf(ctx),
          encodeEscaped(`${HEADER}${kept}${blob} ${RAW_TAG}\n`),
        );
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([importOf(RAW_TAG, tag)]);

        // Assert
        expect(await ctx.fs.read(packedPathOf(ctx))).toEqual(
          encodeEscaped(`${HEADER}${kept}${tag} ${RAW_TAG}\n^${blob}\n`),
        );
      });
    });
  });

  describe('Given imports of a name and of a raw name under it', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then it refuses the conflict and writes nothing', async () => {
        // Arrange
        const { ctx, blob } = await seeded();
        const above = 'refs/heads/a' as RefName;
        const under = 'refs/heads/a/\uDCE9' as RefName;
        const sut = createRefStore(ctx);

        // Act
        let result: unknown;
        try {
          await sut.applyRefUpdates([importOf(above, blob), importOf(under, blob)]);
          expect.unreachable();
        } catch (err) {
          result = (err as TsgitError).data;
        }

        // Assert
        expect(result).toEqual(fileExists(`${ctx.layout.gitDir}/${under}`).data);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${above}`)).toBe(false);
        expect(await ctx.fs.exists(packedPathOf(ctx))).toBe(false);
      });
    });
  });

  describe('Given imports of two raw names, checked as one transaction', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then no path is built from either name', async () => {
        // Arrange
        const { ctx: base, blob } = await seeded();
        const { ctx, calls } = instrumentedContext(withoutRawBytes(base));
        const sut = createRefStore(ctx);

        // Act
        await sut.applyRefUpdates([
          importOf(RAW_TAG, blob),
          importOf('refs/tags/w\uDCE9/\uDCE8' as RefName, blob),
        ]);

        // Assert
        expect(calls().filter(({ path }) => hasEscapedBytes(path))).toEqual([]);
      });
    });
  });

  describe('Given a packed-refs.lock already held', () => {
    describe('When imports of names with and without a loose path are applied', () => {
      it('Then it refuses RESOURCE_LOCKED and no loose ref is written', async () => {
        // Arrange
        const { ctx, blob } = await seeded();
        const lock = `${packedPathOf(ctx)}.lock`;
        await ctx.fs.write(lock, new Uint8Array(0));
        const sut = createRefStore(ctx);

        // Act
        let result: unknown;
        try {
          await sut.applyRefUpdates([importOf(MAIN, blob), importOf(RAW_BRANCH, blob)]);
          expect.unreachable();
        } catch (err) {
          result = (err as TsgitError).data;
        }

        // Assert
        expect(result).toEqual({ code: 'RESOURCE_LOCKED', resource: 'ref', path: lock });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${MAIN}`)).toBe(false);
      });
    });
  });
});
