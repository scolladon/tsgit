import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { tablesListLockPath } from '../../../../src/application/primitives/path-layout.js';
import { createRefStore } from '../../../../src/application/primitives/ref-store.js';
import { createReftableRefStore } from '../../../../src/application/primitives/reftable-ref-store.js';
import { updateRef } from '../../../../src/application/primitives/update-ref.js';
import { fileNotFound, permissionDenied } from '../../../../src/domain/error.js';
import { errorDataCode } from '../../../../src/domain/error-data-code.js';
import type { AuthorIdentity } from '../../../../src/domain/objects/index.js';
import { ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/index.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  buildRefBlock,
  buildReftable,
  buildReftableHeader,
  buildReftableLogBlock,
} from '../../../fixtures/refs/reftable-writers.js';
import { withoutRawBytes } from './fixtures.js';
import { commonReftableDir, withReftableStorage, writeReftableFiles } from './reftable-fixtures.js';

const oid = (fill: number): Uint8Array => new Uint8Array(20).fill(fill);
const hexOid = (fill: number): string => fill.toString(16).padStart(2, '0').repeat(20);
const ref = (name: string): RefName => RefName.from(name);

const ID_MAIN = oid(0x01);
const ID_GONE = oid(0x02);
const ID_TAG = oid(0x03);
const ID_TAG_PEELED = oid(0x04);

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const reflogEntry = (overrides: Partial<ReflogEntry> = {}): ReflogEntry => ({
  oldId: ObjectId.fromRaw(oid(0x00)),
  newId: ObjectId.fromRaw(oid(0x01)),
  identity: IDENTITY,
  message: 'commit: seed',
  ...overrides,
});

/**
 * A two-table stack: table 1 (older) carries `HEAD` (symbolic → main),
 * `refs/heads/gone` (live) and `refs/heads/main`; table 2 (newer) tombstones
 * `refs/heads/gone` and adds the annotated `refs/tags/v1`. Every record is
 * in ascending byte order within its block, as the block codec requires.
 */
function buildTwoTableStack(): { readonly table1: Uint8Array; readonly table2: Uint8Array } {
  const header1Spec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 3n };
  const header1 = buildReftableHeader(header1Spec);
  const block1 = buildRefBlock({
    records: [
      { name: 'HEAD', value: { kind: 'symbolic', target: 'refs/heads/main' } },
      { name: 'refs/heads/gone', updateIndexDelta: 1, value: { kind: 'direct', id: ID_GONE } },
      { name: 'refs/heads/main', updateIndexDelta: 2, value: { kind: 'direct', id: ID_MAIN } },
    ],
    restartIndices: [0],
    isFirstBlock: true,
    headerLength: header1.length,
  });
  const table1 = buildReftable({ ...header1Spec, blocks: [block1] });

  const header2Spec = { version: 1 as const, minUpdateIndex: 4n, maxUpdateIndex: 5n };
  const header2 = buildReftableHeader(header2Spec);
  const block2 = buildRefBlock({
    records: [
      { name: 'refs/heads/gone', value: { kind: 'deletion' } },
      {
        name: 'refs/tags/v1',
        updateIndexDelta: 1,
        value: { kind: 'peeled', id: ID_TAG, peeled: ID_TAG_PEELED },
      },
    ],
    restartIndices: [0],
    isFirstBlock: true,
    headerLength: header2.length,
  });
  const table2 = buildReftable({ ...header2Spec, blocks: [block2] });

  return { table1, table2 };
}

/** One raw `'g'`-type log block declaring `block_len =
 *  LOG_BLOCK_HEADER_LENGTH` (4) with a genuinely EMPTY inflated payload — no
 *  room for its own trailing `restart_count`, the exact shape a read-path
 *  `RangeError` regression was found in. `loadReftable` alone only inflates
 *  a log block; it never walks the records inside one, so this is what
 *  `verifyIntegrity` must consume its log iterator to catch. */
async function buildCorruptLogBlock(ctx: Context): Promise<Uint8Array> {
  const compressed = await ctx.compressor.deflate(new Uint8Array(0));
  const bytes = new Uint8Array(4 + compressed.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 'g'.charCodeAt(0);
  view.setUint8(1, 0);
  view.setUint16(2, 4);
  bytes.set(compressed, 4);
  return bytes;
}

async function seedTwoTableStack(ctx: Context, dir: string): Promise<void> {
  const { table1, table2 } = buildTwoTableStack();
  await writeReftableFiles(ctx, dir, [
    { name: 'table1.ref', bytes: table1 },
    { name: 'table2.ref', bytes: table2 },
  ]);
}

/** Seeds the reftable spec's compatibility stub files a real
 *  `--ref-format=reftable` repository leaves under `.git`: a `ref:
 *  refs/heads/.invalid` `HEAD` stub, and a `refs/heads` REGULAR FILE (not a
 *  directory) under `refs/`. Neither is a legitimate ref source. */
async function seedCompatibilityStubs(ctx: Context): Promise<void> {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/.invalid\n');
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/refs/heads`,
    'this repository uses the reftable format\n',
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reftable-ref-store', () => {
  describe('Given a two-table stack with a live direct ref', () => {
    describe('When resolveDirect resolves it', () => {
      it('Then it returns the direct id', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('refs/heads/main'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x01) });
      });
    });
  });

  describe('Given a two-table stack with a symbolic ref', () => {
    describe('When resolveDirect resolves HEAD', () => {
      it('Then it returns the symbolic target, one hop, unfollowed', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('HEAD'));

        // Assert
        expect(result).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      });
    });
  });

  describe('Given a two-table stack with an annotated (peeled) tag', () => {
    describe('When resolveDirect resolves it', () => {
      it('Then it returns the tag object id, not the peeled value', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('refs/tags/v1'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x03) });
      });
    });
  });

  describe('Given a ref tombstoned by a newer table', () => {
    describe('When resolveDirect resolves it', () => {
      it('Then it reads as missing, not deleted', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('refs/heads/gone'));

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a name absent from every table', () => {
    describe('When resolveDirect resolves it', () => {
      it('Then it reads as missing', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('refs/heads/nope'));

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a stack with the reftable compatibility stub files present', () => {
    describe('When listRefs and resolveDirect(HEAD) run', () => {
      it('Then no phantom refs/heads entry appears and HEAD never reads as .invalid', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        await seedCompatibilityStubs(ctx);
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.listRefs();
        const head = await sut.resolveDirect(ref('HEAD'));

        // Assert
        expect(entries.map((entry) => entry.name)).not.toContain('refs/heads');
        expect(head).toEqual({ kind: 'symbolic', target: 'refs/heads/main' });
      });
    });
  });

  describe('Given a two-table stack', () => {
    describe('When listRefs runs with no prefix', () => {
      it('Then it returns every live ref, sorted, tombstones excluded', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.listRefs();

        // Assert
        expect(entries.map((entry) => entry.name)).toEqual([
          'HEAD',
          'refs/heads/main',
          'refs/tags/v1',
        ]);
      });
    });

    describe('When listRefs runs with a refs/heads/ prefix', () => {
      it('Then only matching names come back', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.listRefs(ref('refs/heads/'));

        // Assert
        expect(entries.map((entry) => entry.name)).toEqual(['refs/heads/main']);
      });
    });

    describe('When listRefNames runs with no prefix', () => {
      it('Then it returns the exact same names listRefs resolves, without a prefix restriction', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const names = await sut.listRefNames();

        // Assert
        expect(names).toEqual((await sut.listRefs()).map((entry) => entry.name));
      });
    });

    describe('When listRefNames runs with a refs/heads/ prefix', () => {
      it('Then only matching names come back', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const names = await sut.listRefNames(ref('refs/heads/'));

        // Assert
        expect(names).toEqual(['refs/heads/main']);
      });
    });
  });

  describe('Given a stack with a reflog for refs/heads/main', () => {
    describe('When readReflog runs', () => {
      it('Then entries come back oldest-first, tombstones excluded', async () => {
        // Arrange — an older table with two log records for the same ref
        // (key-sorted newest-update_index-first, the reverse-int64 log key
        // order, so a correct reader must reverse before returning), plus a
        // newer table that tombstones the update_index=2 entry — a correct
        // reader must SHADOW that entry, not merely skip the tombstone
        // record itself and leave the shadowed entry visible.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 2n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/main',
                updateIndex: 2n,
                entry: {
                  kind: 'entry',
                  oldId: ID_MAIN,
                  newId: ID_GONE,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_001_000,
                  tzOffset: '+0000',
                  message: 'commit: second',
                },
              },
              {
                refName: 'refs/heads/main',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        const tombstoneHeaderSpec = { version: 1 as const, minUpdateIndex: 3n, maxUpdateIndex: 3n };
        const tombstoneHeader = buildReftableHeader(tombstoneHeaderSpec);
        const tombstoneBlock = await buildReftableLogBlock(
          {
            records: [{ refName: 'refs/heads/main', updateIndex: 2n, entry: { kind: 'deletion' } }],
          },
          ctx.compressor.deflate,
        );
        const tombstoneBytes = buildReftable({
          ...tombstoneHeaderSpec,
          blocks: [tombstoneBlock],
          logPosition: tombstoneHeader.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [
          { name: 'table1.ref', bytes },
          { name: 'table2.ref', bytes: tombstoneBytes },
        ]);
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.readReflog(ref('refs/heads/main'));

        // Assert — the update_index=2 entry ("commit: second") is shadowed
        // by table2's tombstone; only the unshadowed update_index=1 entry
        // survives.
        expect(entries).toHaveLength(1);
        expect(entries[0]?.message).toBe('commit (initial): first');
      });
    });

    describe('When listReflogs runs', () => {
      it('Then the logged ref name is returned', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/main',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [{ name: 'table1.ref', bytes }]);
        const sut = createReftableRefStore(ctx);

        // Act
        const names = await sut.listReflogs();

        // Assert
        expect(names).toEqual(['refs/heads/main']);
      });
    });

    describe('When hasReflog runs for that ref', () => {
      it('Then it returns true', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/main',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [{ name: 'table1.ref', bytes }]);
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.hasReflog(ref('refs/heads/main'));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe('Given a stack with ref records but no log records at all', () => {
    describe('When hasReflog runs', () => {
      it('Then it returns false', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.hasReflog(ref('refs/heads/main'));

        // Assert
        expect(result).toBe(false);
      });
    });

    describe('When copyReflog copies that ref while another writer holds the stack lock', () => {
      it('Then it returns — with nothing to copy there is no transaction to contend for', async () => {
        // Arrange — every stack write takes `tables.list.lock` first, and a
        // held one whose body does not match `tables.list` is refused rather
        // than broken. A copy whose source carries no records writes
        // nothing, so it must never reach for that lock: an unrelated
        // writer's lock cannot be what makes a no-op call fail.
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const sut = createReftableRefStore(ctx);

        // Act
        await sut.copyReflog(ref('refs/heads/main'), ref('refs/heads/copied'));

        // Assert
        expect(await ctx.fs.exists(lockPath)).toBe(true);
        expect(await sut.hasReflog(ref('refs/heads/copied'))).toBe(false);
      });
    });
  });

  describe('Given a ref whose entire reflog is tombstoned by a newer table', () => {
    describe('When readReflog and listReflogs run', () => {
      it('Then the ref reads as having no history at all — not the deleted entries', async () => {
        // Arrange — table1 carries one live log record for
        // refs/heads/topic; table2 tombstones it at the same update_index,
        // mirroring what a ref delete leaves behind on disk.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/topic',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        const tombstoneHeaderSpec = { version: 1 as const, minUpdateIndex: 2n, maxUpdateIndex: 2n };
        const tombstoneHeader = buildReftableHeader(tombstoneHeaderSpec);
        const tombstoneBlock = await buildReftableLogBlock(
          {
            records: [
              { refName: 'refs/heads/topic', updateIndex: 1n, entry: { kind: 'deletion' } },
            ],
          },
          ctx.compressor.deflate,
        );
        const tombstoneBytes = buildReftable({
          ...tombstoneHeaderSpec,
          blocks: [tombstoneBlock],
          logPosition: tombstoneHeader.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [
          { name: 'table1.ref', bytes },
          { name: 'table2.ref', bytes: tombstoneBytes },
        ]);
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.readReflog(ref('refs/heads/topic'));
        const names = await sut.listReflogs();

        // Assert — matches the files backend's own behaviour for a deleted
        // ref: no entries, and the name absent from the reflog listing.
        expect(entries).toEqual([]);
        expect(names).toEqual([]);
      });
    });
  });

  describe('Given a ref absent from every table', () => {
    describe('When readReflog runs', () => {
      it('Then it returns an empty reflog', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.readReflog(ref('refs/heads/nope'));

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a stack with a reflog for refs/heads/main', () => {
    describe('When readReflogLenient runs', () => {
      it('Then it returns the same entries as readReflog, oldest-first', async () => {
        // Arrange — a length-prefixed binary log record has no malformed-line
        // analogue, so the lenient verb is a structural alias of readReflog
        // rather than an independently tolerant reader.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 2n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/main',
                updateIndex: 2n,
                entry: {
                  kind: 'entry',
                  oldId: ID_MAIN,
                  newId: ID_GONE,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_001_000,
                  tzOffset: '+0000',
                  message: 'commit: second',
                },
              },
              {
                refName: 'refs/heads/main',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [{ name: 'table1.ref', bytes }]);
        const sut = createReftableRefStore(ctx);

        // Act
        const lenient = await sut.readReflogLenient(ref('refs/heads/main'));
        const strict = await sut.readReflog(ref('refs/heads/main'));

        // Assert
        expect(lenient).toEqual(strict);
        expect(lenient.map((entry) => entry.message)).toEqual([
          'commit (initial): first',
          'commit: second',
        ]);
      });
    });
  });

  describe('Given a ref whose entire reflog is tombstoned by a newer table', () => {
    describe('When readReflogLenient runs', () => {
      it('Then it returns an empty array, matching readReflog over the tombstone-shadowing path', async () => {
        // Arrange — table1 carries one live log record for refs/heads/topic;
        // table2 tombstones it at the same update_index.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const logBlock = await buildReftableLogBlock(
          {
            records: [
              {
                refName: 'refs/heads/topic',
                updateIndex: 1n,
                entry: {
                  kind: 'entry',
                  oldId: oid(0x00),
                  newId: ID_MAIN,
                  name: 'Ada',
                  email: 'ada@example.com',
                  timestamp: 1_700_000_000,
                  tzOffset: '+0000',
                  message: 'commit (initial): first',
                },
              },
            ],
          },
          ctx.compressor.deflate,
        );
        const bytes = buildReftable({
          ...headerSpec,
          blocks: [logBlock],
          logPosition: header.length,
          logIndexPosition: 0,
        });
        const tombstoneHeaderSpec = { version: 1 as const, minUpdateIndex: 2n, maxUpdateIndex: 2n };
        const tombstoneHeader = buildReftableHeader(tombstoneHeaderSpec);
        const tombstoneBlock = await buildReftableLogBlock(
          {
            records: [
              { refName: 'refs/heads/topic', updateIndex: 1n, entry: { kind: 'deletion' } },
            ],
          },
          ctx.compressor.deflate,
        );
        const tombstoneBytes = buildReftable({
          ...tombstoneHeaderSpec,
          blocks: [tombstoneBlock],
          logPosition: tombstoneHeader.length,
          logIndexPosition: 0,
        });
        await writeReftableFiles(ctx, dir, [
          { name: 'table1.ref', bytes },
          { name: 'table2.ref', bytes: tombstoneBytes },
        ]);
        const sut = createReftableRefStore(ctx);

        // Act
        const entries = await sut.readReflogLenient(ref('refs/heads/topic'));

        // Assert
        expect(entries).toEqual([]);
      });
    });
  });

  describe('Given a stack with a two-entry reflog for refs/heads/main', () => {
    describe('When moveReflog moves it to refs/heads/renamed', () => {
      it('Then the destination gets the source entries oldest-first and the source reflog is gone', async () => {
        // Arrange — seeded through the real write path (reflogReplace), never
        // hand-built binary tables: a length-prefixed log record has no
        // malformed-line analogue, so re-keying the decoded entries IS the
        // byte-preserving move for this backend.
        const ctx = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(ctx);
        const first = reflogEntry({ message: 'first' });
        const second = reflogEntry({
          oldId: first.newId,
          newId: ObjectId.fromRaw(oid(0x02)),
          message: 'second',
        });
        await sut.applyRefUpdates([
          { kind: 'reflogReplace', name: ref('refs/heads/main'), entries: [first, second] },
        ]);

        // Act
        await sut.moveReflog(ref('refs/heads/main'), ref('refs/heads/renamed'));

        // Assert
        expect(await sut.readReflog(ref('refs/heads/renamed'))).toEqual([first, second]);
        expect(await sut.readReflog(ref('refs/heads/main'))).toEqual([]);
      });
    });
  });

  describe('Given a log-less source and a destination that has a reflog', () => {
    describe('When moveReflog moves the source onto the destination', () => {
      it('Then the destination reflog is kept untouched — the move is pure, as on the files backend', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(ctx);
        const kept = reflogEntry({ message: 'kept' });
        await sut.applyRefUpdates([
          { kind: 'reflogReplace', name: ref('refs/heads/trunk'), entries: [kept] },
        ]);

        // Act
        await sut.moveReflog(ref('refs/heads/main'), ref('refs/heads/trunk'));

        // Assert
        expect(await sut.readReflog(ref('refs/heads/trunk'))).toEqual([kept]);
      });
    });
  });

  describe('Given a source with two live entries and a destination whose own record was written BETWEEN them', () => {
    describe('When moveReflog moves the source onto the destination', () => {
      it('Then the merge orders by update index — the destination record lands between the two source ones', async () => {
        // Arrange — three separate applyRefUpdates calls, each its own
        // update index: source c1, then destination's own record, then
        // source c2 — so a naive "append source after destination" merge
        // would reorder them incorrectly.
        const ctx = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(ctx);
        const sourceFirst = reflogEntry({ message: 'source c1' });
        await sut.applyRefUpdates([
          { kind: 'set', name: ref('refs/heads/main'), id: sourceFirst.newId, reflog: sourceFirst },
        ]);
        const destinationOwn = reflogEntry({ message: 'destination created' });
        await sut.applyRefUpdates([
          {
            kind: 'set',
            name: ref('refs/heads/other'),
            id: destinationOwn.newId,
            reflog: destinationOwn,
          },
        ]);
        const sourceSecond = reflogEntry({
          oldId: sourceFirst.newId,
          newId: ObjectId.fromRaw(oid(0x03)),
          message: 'source c2',
        });
        await sut.applyRefUpdates([
          {
            kind: 'set',
            name: ref('refs/heads/main'),
            id: sourceSecond.newId,
            reflog: sourceSecond,
          },
        ]);

        // Act
        await sut.moveReflog(ref('refs/heads/main'), ref('refs/heads/other'));

        // Assert — destination's own history stays where it was created
        // (by update index), never with the whole source history dumped
        // ahead of or behind it in creation order.
        const merged = await sut.readReflog(ref('refs/heads/other'));
        expect(merged.map((e) => e.message)).toEqual([
          'source c1',
          'destination created',
          'source c2',
        ]);
        expect(await sut.readReflog(ref('refs/heads/main'))).toEqual([]);
      });
    });
  });

  describe('Given the reftable backend', () => {
    describe('When verifyIntegrity runs', () => {
      it('Then it reports no findings', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([]);
      });
    });

    describe('When verifyIntegrity runs over a stack with one structurally corrupt table', () => {
      it('Then it returns one finding naming that table and its failed check', async () => {
        // Arrange — a healthy one-record table alongside a second table
        // whose magic bytes were corrupted after the fact.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const block = buildRefBlock({
          records: [{ name: 'refs/heads/main', value: { kind: 'direct', id: ID_MAIN } }],
          restartIndices: [0],
          isFirstBlock: true,
          headerLength: header.length,
        });
        const healthyTable = buildReftable({ ...headerSpec, blocks: [block] });
        const corruptTable = healthyTable.slice();
        corruptTable.set([0x58, 0x58, 0x58, 0x58], 0); // 'XXXX'
        await writeReftableFiles(ctx, dir, [
          { name: 'a.ref', bytes: healthyTable },
          { name: 'b.ref', bytes: corruptTable },
        ]);
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert — never badRefContent: there is no raw per-ref text in a
        // reftable, so that loose-grammar fault class cannot exist here.
        expect(findings).toEqual([{ table: 'b.ref', msgId: 'badReftableTable', check: 'magic' }]);
      });
    });

    describe('When verifyIntegrity runs over a stack whose only table has a structurally corrupt log block', () => {
      it('Then it returns a finding for that table instead of reporting the stack healthy', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const header = buildReftableHeader({ version: 1 });
        const logBlock = await buildCorruptLogBlock(ctx);
        const corruptTable = buildReftable({
          version: 1,
          blocks: [logBlock],
          logPosition: header.length,
        });
        await writeReftableFiles(ctx, dir, [{ name: 'corrupt.ref', bytes: corruptTable }]);
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([
          { table: 'corrupt.ref', msgId: 'badReftableTable', check: 'block-bounds' },
        ]);
      });
    });

    describe('When verifyIntegrity runs over a stack whose table stat-reports past the per-table size ceiling', () => {
      it('Then it returns a tables-list finding instead of reading the oversized table into memory', async () => {
        // Arrange — `verifyOneTable` used to call `ctx.fs.read` directly,
        // with no size gate at all. Only `stat`'s REPORTED size is inflated
        // here, so this never actually allocates a 64MB+ buffer.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await seedTwoTableStack(ctx, dir);
        const oversizedPath = `${dir}/table1.ref`;
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          const stat = await originalStat(path);
          return path === oversizedPath ? { ...stat, size: 64 * 1024 * 1024 + 1 } : stat;
        });
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([
          { table: 'table1.ref', msgId: 'badReftableTable', check: 'tables-list' },
        ]);
      });
    });

    describe('When verifyIntegrity runs and tables.list cannot be read for a reason other than FILE_NOT_FOUND', () => {
      it('Then the fault propagates rather than reading as an empty stack', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await seedTwoTableStack(ctx, dir);
        const listPath = `${dir}/tables.list`;
        const fault = permissionDenied(listPath);
        const originalReadUtf8 = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === listPath) throw fault;
          return originalReadUtf8(path);
        });
        const sut = createReftableRefStore(ctx);

        // Act + Assert
        await expect(sut.verifyIntegrity()).rejects.toBe(fault);
      });
    });

    describe('When verifyIntegrity runs and a table named by tables.list vanishes before it is read', () => {
      it('Then it reports a tables-list finding for that table instead of throwing', async () => {
        // Arrange — the same compaction race `load-reftable-stack.ts`
        // retries once for, but `verifyOneTable` degrades it to a finding
        // instead, so one vanished table does not deny the whole audit.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await seedTwoTableStack(ctx, dir);
        const vanishedPath = `${dir}/table1.ref`;
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          if (path === vanishedPath) throw fileNotFound(path);
          return originalStat(path);
        });
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toContainEqual({
          table: 'table1.ref',
          msgId: 'badReftableTable',
          check: 'tables-list',
        });
      });
    });

    describe('When verifyIntegrity runs over a stack whose tables.list is itself malformed', () => {
      it('Then it returns a finding naming tables.list rather than throwing', async () => {
        // Arrange — no trailing newline, isolating `parseTablesList`'s own
        // grammar refusal from the per-table structural checks above.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await ctx.fs.writeUtf8(`${dir}/tables.list`, 'a.ref');
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([
          { table: 'tables.list', msgId: 'badReftableTable', check: 'tables-list' },
        ]);
      });
    });

    describe('When verifyIntegrity runs over a stack whose tables.list is absent', () => {
      it('Then it reports no findings — a legitimately empty stack', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(ctx);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([]);
      });
    });

    describe('When applyRefUpdates commits a new ref through the store', () => {
      it('Then the ref resolves — the write path routes through reftable-transaction.ts', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);
        const newId = ObjectId.fromRaw(oid(0x09));

        // Act
        await sut.applyRefUpdates([{ kind: 'set', name: ref('refs/heads/fresh'), id: newId }]);
        const result = await sut.resolveDirect(ref('refs/heads/fresh'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: newId });
      });
    });
  });

  describe('Given an import of a name outside UTF-8', () => {
    describe('When applyRefUpdates is called', () => {
      it('Then the ref and its log are written, as a set writes them', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        const sut = createReftableRefStore(ctx);
        const name = ref('refs/remotes/origin/caf\uDCE9');
        const newId = ObjectId.fromRaw(oid(0x09));
        const reflog = { oldId: ObjectId.fromRaw(oid(0x00)), newId, message: 'clone: from x' };

        // Act
        await sut.applyRefUpdates([{ kind: 'import', name, id: newId, reflog }]);

        // Assert
        expect(await sut.resolveDirect(name)).toEqual({ kind: 'direct', id: newId });
        expect((await sut.readReflog(name)).map(({ message }) => message)).toEqual([
          'clone: from x',
        ]);
      });
    });
  });

  describe('Given a linked-worktree child Context with distinct common and own stacks', () => {
    const adminDir = (ctx: Context): string => `${ctx.layout.gitDir}/worktrees/wt`;
    const asWorktreeChild = (ctx: Context): Context => ({
      ...ctx,
      layout: { ...ctx.layout, gitDir: adminDir(ctx), commonDir: ctx.layout.gitDir },
    });

    /** Plants a single direct-ref table in `dir` — the shared one-record
     *  fixture shape every test below that only cares about a name/id pair
     *  (not the two-table merge `seedTwoTableStack` exercises) reuses. */
    const writeSingleRefTable = async (
      ctx: Context,
      dir: string,
      name: string,
      id: Uint8Array,
    ): Promise<void> => {
      const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
      const header = buildReftableHeader(headerSpec);
      const block = buildRefBlock({
        records: [{ name, value: { kind: 'direct', id } }],
        restartIndices: [0],
        isFirstBlock: true,
        headerLength: header.length,
      });
      const bytes = buildReftable({ ...headerSpec, blocks: [block] });
      await writeReftableFiles(ctx, dir, [{ name: 'table1.ref', bytes }]);
    };

    /** Plants a single log-only table in `dir` naming one reflog entry for
     *  `refName` — the shared fixture shape the per-stack `listReflogs` test
     *  below reuses. */
    const writeSingleLogTable = async (
      ctx: Context,
      dir: string,
      refName: string,
      newId: Uint8Array,
    ): Promise<void> => {
      const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
      const header = buildReftableHeader(headerSpec);
      const logBlock = await buildReftableLogBlock(
        {
          records: [
            {
              refName,
              updateIndex: 1n,
              entry: {
                kind: 'entry',
                oldId: oid(0x00),
                newId,
                name: 'Ada',
                email: 'ada@example.com',
                timestamp: 1_700_000_000,
                tzOffset: '+0000',
                message: 'commit (initial): first',
              },
            },
          ],
        },
        ctx.compressor.deflate,
      );
      const bytes = buildReftable({
        ...headerSpec,
        blocks: [logBlock],
        logPosition: header.length,
        logIndexPosition: 0,
      });
      await writeReftableFiles(ctx, dir, [{ name: 'table1.ref', bytes }]);
    };

    describe('When resolveDirect resolves a shared ref name', () => {
      it('Then it reads from the common stack, not the worktree own stack', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await seedTwoTableStack(base, common);
        const sut = createReftableRefStore(asWorktreeChild(base));

        // Act
        const result = await sut.resolveDirect(ref('refs/heads/main'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x01) });
      });
    });

    describe('When resolveDirect resolves a per-worktree ref name', () => {
      it('Then it reads from the worktree own stack, not the common stack', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const block = buildRefBlock({
          records: [{ name: 'refs/bisect/bad', value: { kind: 'direct', id: ID_TAG } }],
          restartIndices: [0],
          isFirstBlock: true,
          headerLength: header.length,
        });
        const bytes = buildReftable({ ...headerSpec, blocks: [block] });
        await writeReftableFiles(base, ownDir, [{ name: 'table1.ref', bytes }]);

        // Act
        const result = await sut.resolveDirect(ref('refs/bisect/bad'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x03) });
      });
    });

    describe('When resolveDirect resolves main-worktree/HEAD from the child', () => {
      it("Then it answers the common stack's HEAD record", async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleRefTable(base, commonReftableDir(base), 'HEAD', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));

        // Act
        const result = await sut.resolveDirect(ref('main-worktree/HEAD'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x01) });
      });
    });

    describe('When resolveDirect resolves worktrees/wt/HEAD from the main Context', () => {
      it("Then it answers wt's stack HEAD record", async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleRefTable(base, `${adminDir(base)}/reftable`, 'HEAD', ID_TAG);
        const sut = createReftableRefStore(base);

        // Act
        const result = await sut.resolveDirect(ref('worktrees/wt/HEAD'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x03) });
      });
    });

    describe('When resolveDirect resolves worktrees/wt/refs/bisect/y from the main Context', () => {
      it("Then it answers wt's stack record of refs/bisect/y", async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleRefTable(base, `${adminDir(base)}/reftable`, 'refs/bisect/y', ID_TAG);
        const sut = createReftableRefStore(base);

        // Act
        const result = await sut.resolveDirect(ref('worktrees/wt/refs/bisect/y'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x03) });
      });
    });

    describe('When a ref of a worktree whose id has no path is read from the main Context', () => {
      const NAME = ref('worktrees/\uDCFF/HEAD');
      const admin = (ctx: Context): string => `${ctx.layout.gitDir}/worktrees/\uDCFF/reftable`;

      it('Then its value is missing, whatever sits at the escaped spelling', async () => {
        // Arrange
        const base = withoutRawBytes(withReftableStorage(createMemoryContext()));
        await writeSingleRefTable(base, admin(base), 'HEAD', ID_TAG);
        const sut = createReftableRefStore(base);

        // Act
        const result = await sut.resolveDirect(NAME);

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });

      it('Then its log is absent, whatever sits at the escaped spelling', async () => {
        // Arrange
        const base = withoutRawBytes(withReftableStorage(createMemoryContext()));
        await writeSingleLogTable(base, admin(base), 'HEAD', oid(0x03));
        const sut = createReftableRefStore(base);

        // Act
        const result = [await sut.hasReflog(NAME), await sut.readReflog(NAME)];

        // Assert
        expect(result).toEqual([false, []]);
      });
    });

    describe('When a ref of a worktree with a raw id is read where the id has a path', () => {
      const NAME = ref('worktrees/w\uDCE9/HEAD');
      const admin = (ctx: Context): string => `${ctx.layout.gitDir}/worktrees/w\uDCE9/reftable`;

      it('Then its value is the record of its own stack', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleRefTable(base, admin(base), 'HEAD', ID_TAG);
        const sut = createReftableRefStore(base);

        // Act
        const result = await sut.resolveDirect(NAME);

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x03) });
      });

      it('Then its log is the log of its own stack', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleLogTable(base, admin(base), 'HEAD', oid(0x03));
        const sut = createReftableRefStore(base);

        // Act
        const result = await sut.readReflog(NAME);

        // Assert
        expect(result.map(({ newId }) => newId)).toEqual([hexOid(0x03)]);
      });
    });

    describe('When assertStorable is asked about a worktree with a raw id that has a path', () => {
      it('Then it answers nothing', () => {
        // Arrange
        const sut = createReftableRefStore(withReftableStorage(createMemoryContext()));

        // Act
        const result = sut.assertStorable([ref('worktrees/w\uDCE9/HEAD')]);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When assertStorable is asked about a worktree whose id has no path', () => {
      it.each([
        { names: ['worktrees/\uDCFF/HEAD'], refused: true },
        { names: ['refs/heads/a', 'worktrees/\uDCFF'], refused: true },
        { names: ['worktrees/wt/refs/bisect/\uDCFF', 'refs/heads/\uDCFF', 'HEAD'], refused: false },
      ])('Then $names is refused: $refused', ({ names, refused }) => {
        // Arrange
        const sut = createReftableRefStore(
          withoutRawBytes(withReftableStorage(createMemoryContext())),
        );

        // Act
        let result = false;
        try {
          sut.assertStorable(names.map((name) => name as RefName));
        } catch (error) {
          result = errorDataCode(error) === 'UNSUPPORTED_OPERATION';
        }

        // Assert
        expect(result).toBe(refused);
      });
    });

    describe('When readReflog reads main-worktree/HEAD from the child', () => {
      it("Then it returns the common stack's HEAD log", async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleLogTable(base, commonReftableDir(base), 'HEAD', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));

        // Act
        const entries = await sut.readReflog(ref('main-worktree/HEAD'));

        // Assert
        expect(entries.map((entry) => entry.newId)).toEqual([hexOid(0x01)]);
      });
    });

    describe('When hasReflog asks for main-worktree/HEAD from the child', () => {
      it("Then it answers true for the common stack's HEAD log", async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        await writeSingleLogTable(base, commonReftableDir(base), 'HEAD', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));

        // Act
        const result = await sut.hasReflog(ref('main-worktree/HEAD'));

        // Assert
        expect(result).toBe(true);
      });
    });

    describe('When listRefs runs and a per-worktree name exists in both the common and the own stack', () => {
      it('Then it resolves the name through its own stack, not whichever stack it was seen in first', async () => {
        // Arrange — the common stack holds the MAIN worktree's own HEAD
        // (symbolic to refs/heads/main), which `listRefs` must not surface
        // to a linked-worktree caller; the worktree's own stack holds a
        // DIFFERENT HEAD, symbolic to refs/heads/topic.
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await seedTwoTableStack(base, common);
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const block = buildRefBlock({
          records: [{ name: 'HEAD', value: { kind: 'symbolic', target: 'refs/heads/topic' } }],
          restartIndices: [0],
          isFirstBlock: true,
          headerLength: header.length,
        });
        const bytes = buildReftable({ ...headerSpec, blocks: [block] });
        await writeReftableFiles(base, ownDir, [{ name: 'table1.ref', bytes }]);

        // Act
        const entries = await sut.listRefs();
        const head = entries.find((entry) => entry.name === 'HEAD');

        // Assert — the worktree's own HEAD, matching resolveDirect(HEAD);
        // the main worktree's own HEAD (refs/heads/main) never appears.
        expect(head?.value).toEqual({ kind: 'symbolic', target: 'refs/heads/topic' });
        expect(entries.map((entry) => entry.name)).toContain('refs/heads/main');
      });
    });

    describe('When listRefNames runs and the common stack holds the main worktree HEAD', () => {
      it('Then the linked worktree listing excludes the main worktree HEAD name', async () => {
        // Arrange — `HEAD` here belongs to the MAIN worktree (it lives only
        // in the common stack); this linked worktree has none of its own.
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await seedTwoTableStack(base, common);
        const sut = createReftableRefStore(asWorktreeChild(base));

        // Act
        const names = await sut.listRefNames();

        // Assert
        expect(names).toContain('refs/heads/main');
        expect(names).not.toContain('HEAD');
      });
    });

    describe('When listRefs runs and the common and own stacks combine out of name order', () => {
      it('Then the merged result is still sorted ascending by name', async () => {
        // Arrange — `gitDirs()` visits the common stack BEFORE the
        // worktree's own, and the common name here sorts AFTER the
        // worktree-own name, so only an actual re-sort (not the k-way
        // merge's own per-stack order) produces the correct final order.
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await writeSingleRefTable(base, common, 'refs/heads/zzz', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        await writeSingleRefTable(base, ownDir, 'refs/bisect/aaa', ID_TAG);

        // Act
        const entries = await sut.listRefs();

        // Assert
        expect(entries.map((entry) => entry.name)).toEqual(['refs/bisect/aaa', 'refs/heads/zzz']);
      });
    });

    describe('When listRefNames runs and the common and own stacks combine out of name order', () => {
      it('Then the merged result is still sorted ascending by name', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await writeSingleRefTable(base, common, 'refs/heads/zzz', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        await writeSingleRefTable(base, ownDir, 'refs/bisect/aaa', ID_TAG);

        // Act
        const names = await sut.listRefNames();

        // Assert
        expect(names).toEqual(['refs/bisect/aaa', 'refs/heads/zzz']);
      });
    });

    describe('When listReflogs runs and each stack owns a distinct log record', () => {
      it('Then both are returned merged — the worktree own reflog is not lost', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await writeSingleLogTable(base, common, 'refs/heads/main', ID_MAIN);
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        await writeSingleLogTable(base, ownDir, 'refs/bisect/bad', ID_TAG);

        // Act
        const names = await sut.listReflogs();

        // Assert
        expect([...names].sort()).toEqual(['refs/bisect/bad', 'refs/heads/main']);
      });
    });

    describe('When verifyIntegrity runs and only the worktree own stack has a corrupt table', () => {
      it('Then the finding still surfaces — the own stack is not skipped', async () => {
        // Arrange — the common stack is entirely healthy; only the linked
        // worktree's own table is structurally corrupt.
        const base = withReftableStorage(createMemoryContext());
        const common = commonReftableDir(base);
        await seedTwoTableStack(base, common);
        const sut = createReftableRefStore(asWorktreeChild(base));
        const ownDir = `${adminDir(base)}/reftable`;
        const headerSpec = { version: 1 as const, minUpdateIndex: 1n, maxUpdateIndex: 1n };
        const header = buildReftableHeader(headerSpec);
        const block = buildRefBlock({
          records: [{ name: 'refs/bisect/bad', value: { kind: 'direct', id: ID_TAG } }],
          restartIndices: [0],
          isFirstBlock: true,
          headerLength: header.length,
        });
        const healthy = buildReftable({ ...headerSpec, blocks: [block] });
        const corrupt = healthy.slice();
        corrupt.set([0x58, 0x58, 0x58, 0x58], 0); // 'XXXX'
        await writeReftableFiles(base, ownDir, [{ name: 'table1.ref', bytes: corrupt }]);

        // Act
        const findings = await sut.verifyIntegrity();

        // Assert
        expect(findings).toEqual([
          { table: 'table1.ref', msgId: 'badReftableTable', check: 'magic' },
        ]);
      });
    });
  });

  describe('Given an existing ref with a reflog on a reftable Context', () => {
    describe('When updateRef is called with the null object id', () => {
      it('Then the ref resolves as missing and has no reflog', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = createReftableRefStore(ctx);
        const zero = ObjectId.fromRaw(new Uint8Array(20));
        await sut.applyRefUpdates([
          {
            kind: 'set',
            name: ref('refs/heads/main'),
            id: ObjectId.fromRaw(oid(0x01)),
            reflog: {
              oldId: zero,
              newId: ObjectId.fromRaw(oid(0x01)),
              message: 'commit (initial): seed',
              unconditional: true,
            },
          },
        ]);

        // Act
        await updateRef(ctx, ref('refs/heads/main'), zero, { reflogMessage: 'delete: main' });

        // Assert
        expect(await sut.resolveDirect(ref('refs/heads/main'))).toEqual({ kind: 'missing' });
        expect(await sut.hasReflog(ref('refs/heads/main'))).toBe(false);
      });
    });
  });

  describe('Given a reftable repository with MERGE_HEAD and CHERRY_PICK_HEAD files in the git dir', () => {
    describe('When the repository ref store resolves MERGE_HEAD', () => {
      it('Then it reads the file, as git reads a pseudoref', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${hexOid(0x05)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('MERGE_HEAD'));

        // Assert
        expect(result).toEqual({ kind: 'direct', id: hexOid(0x05) });
      });
    });

    describe('When the repository ref store resolves CHERRY_PICK_HEAD', () => {
      it('Then it ignores the file, since the stack holds that ref', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await seedTwoTableStack(ctx, commonReftableDir(ctx));
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, `${hexOid(0x05)}\n`);
        const sut = createRefStore(ctx);

        // Act
        const result = await sut.resolveDirect(ref('CHERRY_PICK_HEAD'));

        // Assert
        expect(result).toEqual({ kind: 'missing' });
      });
    });
  });
});
