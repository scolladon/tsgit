import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { loadReftableStack } from '../../../../src/application/primitives/load-reftable-stack.js';
import {
  reftableDir,
  reftableTableLockPath,
  tablesListLockPath,
  tablesListPath,
} from '../../../../src/application/primitives/path-layout.js';
import { createReftableRefStore } from '../../../../src/application/primitives/reftable-ref-store.js';
import {
  applyReftableUpdates,
  packReftableStack,
} from '../../../../src/application/primitives/reftable-transaction.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { AuthorIdentity } from '../../../../src/domain/objects/index.js';
import { ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { ReflogEntry } from '../../../../src/domain/reflog/reflog-entry.js';
import {
  iterateReftableLogs,
  iterateReftableRefs,
  type ReftableLogRecord,
  type ReftableRefRecord,
  serializeReftable,
} from '../../../../src/domain/refs/index.js';
import {
  DEFAULT_BLOCK_SIZE,
  DEFAULT_RESTART_INTERVAL,
  type ReftableWriteOptions,
} from '../../../../src/domain/refs/reftable/reftable-writer.js';
import type { Context } from '../../../../src/ports/context.js';
import type { FileSystem } from '../../../../src/ports/file-system.js';
import { wrapFsValidator } from '../../../../src/repository/wrap-fs-validator.js';
import { withoutRawBytes } from './fixtures.js';
import { commonReftableDir, withReftableStorage, writeReftableFiles } from './reftable-fixtures.js';

const oid = (fill: number): ObjectId => ObjectId.fromRaw(new Uint8Array(20).fill(fill));
const ref = (name: string): RefName => RefName.from(name);

const liveRef = (name: string, id: number, updateIndex: number): ReftableRefRecord => ({
  name: ref(name),
  updateIndex: BigInt(updateIndex),
  value: { kind: 'direct', id: oid(id) },
});

const symbolicRef = (name: string, updateIndex: number): ReftableRefRecord => ({
  name: ref(name),
  updateIndex: BigInt(updateIndex),
  value: { kind: 'symbolic', target: ref('refs/heads/main') },
});

const tombstoneRef = (name: string, updateIndex: number): ReftableRefRecord => ({
  name: ref(name),
  updateIndex: BigInt(updateIndex),
  value: { kind: 'deletion' },
});

const tombstoneLog = (name: string, updateIndex: number): ReftableLogRecord => ({
  name: ref(name),
  updateIndex: BigInt(updateIndex),
  entry: { kind: 'deletion' },
});

const liveLog = (name: string, updateIndex: number, message: string): ReftableLogRecord => ({
  name: ref(name),
  updateIndex: BigInt(updateIndex),
  entry: {
    kind: 'entry',
    oldId: oid(0),
    newId: oid(1),
    identity: {
      name: 'Ada',
      email: 'ada@example.com',
      timestamp: 1_700_000_000,
      timezoneOffset: '+0000',
    },
    message,
  },
});

/** `count` filler live refs at `updateIndex` — zero-padded names, already
 *  name-sorted, so a fixture table can be inflated far past the size of a
 *  1-ref table without touching `serializeReftable`'s sort contract. */
const fillerRefs = (count: number, updateIndex: number): ReftableRefRecord[] =>
  Array.from({ length: count }, (_, i) =>
    liveRef(`refs/heads/filler${String(i).padStart(4, '0')}`, (i % 250) + 1, updateIndex),
  );

/** Builds one hand-placed reftable table's bytes — the same codec
 *  `applyReftableUpdates` itself writes through, so a fixture built here
 *  round-trips through the real reader/writer, never a parallel format. */
async function buildFixtureTable(
  ctx: Context,
  refs: readonly ReftableRefRecord[],
  logs: readonly ReftableLogRecord[],
  minUpdateIndex: bigint,
  maxUpdateIndex: bigint,
): Promise<Uint8Array> {
  const options: ReftableWriteOptions = {
    hashId: 'sha1',
    blockSize: DEFAULT_BLOCK_SIZE,
    restartInterval: DEFAULT_RESTART_INTERVAL,
    indexObjects: true,
    minUpdateIndex,
    maxUpdateIndex,
  };
  return serializeReftable(refs, logs, options, ctx.compressor.deflate);
}

/** Reframes a Context onto a `fs` that omits `atomicRename` — the browser
 *  adapter's own shape — while sharing the SAME underlying memory
 *  filesystem instance, so a degraded-path Context and its atomic sibling
 *  observe each other's writes. */
function withoutAtomicRename(ctx: Context): Context {
  const { atomicRename: _atomicRename, ...rest } = ctx.fs as FileSystem & {
    readonly atomicRename?: unknown;
  };
  return { ...ctx, fs: rest as FileSystem };
}

const LOGGING_OFF_CONFIG = '[core]\n  logallrefupdates = false\n';

const adminDir = (ctx: Context): string => `${ctx.layout.gitDir}/worktrees/wt`;
const asWorktreeChild = (ctx: Context): Context => ({
  ...ctx,
  layout: { ...ctx.layout, gitDir: adminDir(ctx), commonDir: ctx.layout.gitDir },
});

/** The data of the refusal `act` rejects with; `undefined` when it resolves. */
async function refusalOf(act: () => Promise<void>): Promise<unknown> {
  try {
    await act();
  } catch (err) {
    return err instanceof TsgitError ? err.data : err;
  }
  return undefined;
}

async function expectReftableLocked(
  act: () => Promise<void>,
): Promise<{ readonly stack: string; readonly reason: string }> {
  // The rejection is captured rather than asserted inside the `catch`: a
  // `catch` that also has to recognise the assertion library's OWN failure
  // (thrown when `act` unexpectedly resolves) reads that failure back as a
  // `TsgitError`, and reports a `TypeError` on undefined `.data` instead of
  // the mismatch it was meant to describe.
  let caught: unknown;
  try {
    await act();
  } catch (err) {
    caught = err;
  }

  if (!(caught instanceof TsgitError)) {
    expect.fail(
      `expected REFTABLE_LOCKED, got ${caught === undefined ? 'no rejection' : String(caught)}`,
    );
  }
  const { data } = caught;
  if (data.code !== 'REFTABLE_LOCKED') {
    expect.fail(`expected REFTABLE_LOCKED, got ${data.code}`);
  }
  return data;
}

const PROBE_CALLS = ['stat', 'readSlice'] as const;
type ProbeCall = (typeof PROBE_CALLS)[number];

const PROBE_SPIES: Record<ProbeCall, (ctx: Context, refuse: (path: string) => void) => void> = {
  stat: (ctx, refuse) => {
    const original = ctx.fs.stat.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
      refuse(path);
      return original(path);
    });
  },
  readSlice: (ctx, refuse) => {
    const original = ctx.fs.readSlice.bind(ctx.fs);
    vi.spyOn(ctx.fs, 'readSlice').mockImplementation(async (path, offset, length) => {
      refuse(path);
      return original(path, offset, length);
    });
  },
};

/** One committed table, then `call` rejects for it from the next commit on: the write path
 *  reads every table before that commit, and only the compaction probe reads it after. */
async function stackWhoseProbeFails(
  call: ProbeCall,
  faultFor: (path: string) => TsgitError,
): Promise<{ readonly ctx: Context; readonly olderName: string; readonly olderPath: string }> {
  const ctx = withReftableStorage(createMemoryContext());
  await applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]);
  const listPath = tablesListPath(ctx.layout.gitDir);
  const olderName = (await ctx.fs.readUtf8(listPath)).trim();
  const olderPath = `${reftableDir(ctx.layout.gitDir)}/${olderName}`;
  let committed = false;
  const rename = ctx.fs.atomicRename?.bind(ctx.fs);
  vi.spyOn(ctx.fs, 'atomicRename').mockImplementation(async (from: string, to: string) => {
    await rename?.(from, to);
    if (to === listPath) committed = true;
  });
  PROBE_SPIES[call](ctx, (path) => {
    if (committed && path === olderPath) throw faultFor(path);
  });
  return { ctx, olderName, olderPath };
}

const commitSecondRef = (ctx: Context): Promise<void> =>
  applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) }]);

describe('reftable-transaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('Given a stack and a two-ref update list', () => {
    describe('When the transaction commits', () => {
      it('Then both refs appear at one update index', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const idA = oid(0x01);
        const idB = oid(0x02);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: idA },
          { kind: 'set', name: ref('refs/heads/b'), id: idB },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/a'))).toEqual({ kind: 'direct', id: idA });
        expect(await store.resolveDirect(ref('refs/heads/b'))).toEqual({ kind: 'direct', id: idB });
        const stack = await loadReftableStack(ctx, dir);
        const records = [...iterateReftableRefs(stack.tables[0]!)];
        expect(records.every((r) => r.updateIndex === 1n)).toBe(true);
      });
    });

    describe('When the transaction commits, and tables.list is inspected', () => {
      it('Then tables.list gains exactly one entry, LF-terminated including the last', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert
        const body = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));
        expect(body.endsWith('\n')).toBe(true);
        const lines = body.slice(0, -1).split('\n');
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^0x[0-9a-f]{12}-0x[0-9a-f]{12}-[0-9a-f]{8}\.ref$/);
      });
    });

    describe('When the transaction commits, and the lock path is observed', () => {
      it('Then the lock is created empty and removed on commit', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const writeExclusiveSpy = vi.spyOn(ctx.fs, 'writeExclusive');

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert
        const lockCall = writeExclusiveSpy.mock.calls.find(([path]) => path === lockPath);
        expect(lockCall?.[1]).toEqual(new Uint8Array(0));
        expect(await ctx.fs.exists(lockPath)).toBe(false);
      });
    });

    describe('When the transaction commits, and the fs calls themselves are observed', () => {
      it('Then the commit takes the atomicRename branch, not the degraded write-then-rm pair', async () => {
        // Arrange — the on-disk END STATE is identical either way (both
        // branches leave the same bytes at tables.list), so no assertion on
        // ref/reflog content can tell the branches apart. Only observing
        // the fs calls themselves can: kills a mutant that always takes the
        // degraded path even though `ctx.fs.atomicRename` is available.
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const atomicRenameSpy = vi.spyOn(ctx.fs, 'atomicRename');

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert
        expect(atomicRenameSpy).toHaveBeenCalledWith(lockPath, listPath);
      });
    });

    describe('When the transaction commits through the validating wrapper a repository opens', () => {
      it('Then the wrapper forwards atomicRename, so the commit still takes the atomic branch', async () => {
        // Arrange
        const base = withReftableStorage(createMemoryContext());
        const atomicRenameSpy = vi.spyOn(base.fs, 'atomicRename');
        const rmSpy = vi.spyOn(base.fs, 'rm');
        const ctx: Context = { ...base, fs: wrapFsValidator(base.fs, base.layout.gitDir) };
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const listPath = tablesListPath(ctx.layout.gitDir);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert
        expect(atomicRenameSpy).toHaveBeenCalledWith(lockPath, listPath);
        expect(rmSpy).not.toHaveBeenCalledWith(lockPath);
      });
    });
  });

  describe('Given an existing ref and an update carrying a mismatched expected', () => {
    describe('When the transaction is applied', () => {
      it('Then an expected mismatch refuses before any table is written', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const before = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));
        const entriesBefore = (await ctx.fs.readdir(dir)).map((e) => e.name).sort();

        // Act — captured OUTSIDE the try: an `expect.unreachable()`/`expect.fail()`
        // thrown inside it would be swallowed by this same `catch` and
        // resurface as a confusing downstream TypeError instead of the
        // intended message.
        let caught: unknown;
        try {
          await applyReftableUpdates(ctx, [
            { kind: 'set', name: ref('refs/heads/a'), id: oid(0x02), expected: oid(0x99) },
          ]);
        } catch (err) {
          caught = err;
        }
        if (caught === undefined) expect.unreachable('expected REF_UPDATE_CONFLICT');

        // Assert
        const conflictData = (caught as TsgitError).data;
        if (conflictData.code !== 'REF_UPDATE_CONFLICT')
          expect.fail(`expected REF_UPDATE_CONFLICT, got ${conflictData.code}`);
        expect(conflictData.expected).toBe(oid(0x99));
        expect(conflictData.actual).toBe(oid(0x01));
        const after = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));
        const entriesAfter = (await ctx.fs.readdir(dir)).map((e) => e.name).sort();
        expect(after).toBe(before);
        expect(entriesAfter).toEqual(entriesBefore);
        expect(entriesAfter.some((name) => name.includes('.temp.'))).toBe(false);
      });
    });
  });

  describe('Given a held tables.list.lock on the atomic path', () => {
    describe('When a transaction is attempted', () => {
      it('Then a held lock refuses with REFTABLE_LOCKED naming the lock path', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));

        // Act
        const data = await expectReftableLocked(() =>
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
        );

        // Assert
        expect(data.stack).toBe(dir);
        expect(data.reason).toContain(lockPath);
      });

      it('Then a stale lock whose body matches tables.list is still never broken on the atomic path', async () => {
        // Arrange — commit once so tables.list exists, then stage a lock
        // whose body is byte-identical to tables.list: exactly the
        // condition the degraded path (see below) breaks a lock under.
        // Without this, `tables.list` would never exist and the lock body
        // would never match it, so `breakStaleLockIfProvable` would return
        // false via its unrelated catch/bytesEqual arms regardless of the
        // atomic-path guard actually under test.
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const listBody = await ctx.fs.read(tablesListPath(ctx.layout.gitDir));
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, listBody);

        // Act
        await expectReftableLocked(() =>
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) }]),
        );

        // Assert
        expect(await ctx.fs.exists(lockPath)).toBe(true);
      });
    });
  });

  describe('Given the degraded path (no atomicRename) with a stranded lock', () => {
    describe('When the lock body equals the on-disk tables.list', () => {
      it('Then the lock is broken and the write proceeds', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const listBody = await ctx.fs.read(tablesListPath(ctx.layout.gitDir));
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, listBody);
        const degraded = withoutAtomicRename(ctx);

        // Act
        await applyReftableUpdates(degraded, [
          { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/b'))).toEqual({
          kind: 'direct',
          id: oid(0x02),
        });
        expect(await ctx.fs.exists(lockPath)).toBe(false);
      });
    });

    describe('When the lock body differs from the on-disk tables.list', () => {
      it('Then it refuses REFTABLE_LOCKED', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const degraded = withoutAtomicRename(ctx);

        // Act + Assert
        await expectReftableLocked(() =>
          applyReftableUpdates(degraded, [
            { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
          ]),
        );
      });
    });
  });

  describe('Given a transaction whose own lock rename just committed', () => {
    describe('When another writer legitimately acquires a lock at that same path before this transaction’s cleanup runs', () => {
      it('Then the cleanup does not delete the concurrent writer’s lock', async () => {
        // Arrange — stage the exact interleaving sec-5 describes: this
        // transaction's own commit (the atomic rename that consumes
        // `lockPath`) succeeds, and ONLY THEN does a second writer legitimately
        // acquire a fresh lock at the now-free path.
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const originalAtomicRename = ctx.fs.atomicRename?.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'atomicRename').mockImplementation(async (from: string, to: string) => {
          await originalAtomicRename?.(from, to);
          if (from === lockPath) {
            await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
          }
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert — a `finally` that unlinks `lockPath` unconditionally would
        // delete the concurrent writer's lock here; a correct one must not,
        // because this transaction no longer owns anything at that path.
        expect(await ctx.fs.exists(lockPath)).toBe(true);
      });
    });
  });

  describe('Given a compacting transaction whose own list-lock rename just committed', () => {
    describe('When another writer legitimately acquires a lock at that same path before compaction’s cleanup runs', () => {
      it('Then compaction’s cleanup does not delete the concurrent writer’s lock', async () => {
        // Arrange — one small pre-existing table qualifies for auto-compaction
        // against the upcoming write, so this transaction's own step-11 pass
        // reaches `commitMergedList`'s SECOND list-lock rename (the first is
        // the main write's own commit).
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const originalAtomicRename = ctx.fs.atomicRename?.bind(ctx.fs);
        let renameCount = 0;
        vi.spyOn(ctx.fs, 'atomicRename').mockImplementation(async (from: string, to: string) => {
          await originalAtomicRename?.(from, to);
          if (from === lockPath) {
            renameCount += 1;
            if (renameCount === 2) {
              await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
            }
          }
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert
        expect(await ctx.fs.exists(lockPath)).toBe(true);
      });
    });
  });

  describe('Given a ref that exists in neither an empty nor a populated stack', () => {
    describe('When applyReftableUpdates applies a delete update', () => {
      it('Then it resolves and writes no table for the no-op', async () => {
        // Arrange — every other delete test in this file deletes a LIVE
        // ref; `applyDeleteRecords`'s own `stack.lookup(name) === undefined`
        // guard is otherwise never exercised on the reftable path.
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/present'), id: oid(0x01) },
        ]);
        const listingBefore = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'delete', name: ref('refs/heads/never') }]);

        // Assert — the absent-ref delete never staged a table: tables.list is
        // byte-unchanged.
        const listingAfter = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));
        expect(listingAfter).toBe(listingBefore);
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/never'))).toEqual({ kind: 'missing' });
      });
    });
  });

  describe('Given a ref updated three times, each carrying a reflog entry', () => {
    describe('When the ref is deleted', () => {
      it('Then one ref tombstone lands at the new index and three log tombstones at indexes 1, 2 and 3', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const name = ref('refs/heads/zzz');
        for (let step = 0; step < 3; step += 1) {
          await applyReftableUpdates(ctx, [
            {
              kind: 'set',
              name,
              id: oid(step + 1),
              reflog: {
                oldId: oid(step),
                newId: oid(step + 1),
                message: `step ${step}`,
                unconditional: true,
              },
            },
          ]);
        }

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'delete', name }]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        const newest = stack.tables[stack.tables.length - 1]!;
        const refRecords = [...iterateReftableRefs(newest)].filter((r) => r.name === name);
        const logRecords = [...iterateReftableLogs(newest)].filter((r) => r.name === name);
        expect(refRecords).toHaveLength(1);
        expect(refRecords[0]?.updateIndex).toBe(4n);
        expect(refRecords[0]?.value).toEqual({ kind: 'deletion' });
        // Unsorted on purpose — `sortLogRecords` guarantees DESCENDING
        // update_index within a name; re-sorting here would erase a
        // sign-flip mutant in that comparator (tsgit's own reader is
        // linear and wouldn't notice, but git's restart-point binary
        // search would).
        expect(logRecords.map((r) => r.updateIndex)).toEqual([3n, 2n, 1n]);
        expect(logRecords.every((r) => r.entry.kind === 'deletion')).toBe(true);
      });
    });
  });

  describe('Given a symbolic ref with a live reflog entry', () => {
    describe('When the ref is deleted', () => {
      it('Then the log survives — a symbolic delete keeps its log', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/remotes/origin/HEAD');
        await applyReftableUpdates(ctx, [
          {
            kind: 'setSymbolic',
            name,
            target: ref('refs/remotes/origin/main'),
            reflog: {
              oldId: oid(0),
              newId: oid(0),
              message: 'clone',
              unconditional: true,
            },
          },
        ]);

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'delete', name }]);

        // Assert — the ref itself is gone, but its reflog is not: reading it
        // through the store's own reflog API (never the raw tables, which
        // may legitimately compact away an all-tombstone log section).
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(name)).toEqual({ kind: 'missing' });
        const entries = await store.readReflog(name);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.message).toBe('clone');
      });
    });
  });

  describe('Given a direct ref with a live reflog entry', () => {
    describe('When the ref is deleted', () => {
      it('Then the log is gone — unaffected by the symbolic-keep rule', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/direct');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'created', unconditional: true },
          },
        ]);

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'delete', name }]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(name)).toEqual([]);
      });
    });
  });

  describe('Given a reflogOnly update with no ref-set anywhere in the transaction', () => {
    describe('When applyReftableUpdates is called', () => {
      it('Then a table is still written, carrying the log record and no ref record', async () => {
        // Arrange — isolates `isActiveWrite`'s `logs.length > 0` disjunct:
        // `reflogOnly` (see `applyOneUpdate`) pushes ONLY a log record, so a
        // prepared write with zero ref changes must still be committed, not
        // skipped as if there were nothing to write.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const name = ref('refs/heads/untouched');

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'reflogOnly',
            name,
            reflog: { oldId: oid(0), newId: oid(1), message: 'reflog only', unconditional: true },
          },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(name)).toEqual({ kind: 'missing' });
        const entries = await store.readReflog(name);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.message).toBe('reflog only');
      });
    });
  });

  describe('Given a reflog message whose folded space is byte 2,048', () => {
    describe('When applyReftableUpdates records it', () => {
      it('Then the message is folded first and then cut', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/long');
        const message = `${'x'.repeat(2047)}  yy`;
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          {
            kind: 'reflogOnly',
            name,
            reflog: { oldId: oid(0), newId: oid(1), message, unconditional: true },
          },
        ]);

        // Assert
        const entries = await createReftableRefStore(ctx).readReflog(name);
        expect(entries[0]?.message).toBe(`${'x'.repeat(2047)} `);
      });
    });
  });

  describe('Given a copied entry whose message is 2,049 bytes long', () => {
    describe('When reflogReplace writes it', () => {
      it('Then the message is kept whole', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/long');
        const message = 'x'.repeat(2049);
        const identity: AuthorIdentity = {
          name: 'Ada',
          email: 'ada@example.com',
          timestamp: 1_700_000_000,
          timezoneOffset: '+0000',
        };
        const entry: ReflogEntry = { oldId: oid(0), newId: oid(1), identity, message };
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [{ kind: 'reflogReplace', name, entries: [entry] }]);

        // Assert
        const entries = await createReftableRefStore(ctx).readReflog(name);
        expect(entries[0]?.message).toBe(message);
      });
    });
  });

  describe('Given a ref updated twice, each carrying a reflog entry', () => {
    describe('When reflogReplace rewrites its history to a single entry', () => {
      it('Then only the replacement entry is readable — the old entries are shadowed, not resurrected', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/topic');
        for (let step = 0; step < 2; step += 1) {
          await applyReftableUpdates(ctx, [
            {
              kind: 'set',
              name,
              id: oid(step + 1),
              reflog: {
                oldId: oid(step),
                newId: oid(step + 1),
                message: `step ${step}`,
                unconditional: true,
              },
            },
          ]);
        }
        const identity: AuthorIdentity = {
          name: 'Ada',
          email: 'ada@example.com',
          timestamp: 1_700_000_000,
          timezoneOffset: '+0000',
        };
        const replacement: ReflogEntry = {
          oldId: oid(0),
          newId: oid(2),
          identity,
          message: 'squashed',
        };

        // Act — this throws UNSUPPORTED_OPERATION before the reftable
        // reflogReplace decomposition was implemented.
        await applyReftableUpdates(ctx, [{ kind: 'reflogReplace', name, entries: [replacement] }]);

        // Assert
        const store = createReftableRefStore(ctx);
        const entries = await store.readReflog(name);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.message).toBe('squashed');
      });
    });
  });

  describe('Given entries whose messages hold white space tsgit would not write', () => {
    const name = ref('refs/heads/topic');
    const entryWith = (message: string): ReflogEntry => ({
      oldId: oid(0),
      newId: oid(1),
      identity: {
        name: 'Ada',
        email: 'ada@example.com',
        timestamp: 1_700_000_000,
        timezoneOffset: '+0000',
      },
      message,
    });

    describe('When reflogReplace copies them', () => {
      it('Then each message is read back unchanged', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const messages = ['n\u00A0', '\uFEFFb', 'a  b\tc'];
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [{ kind: 'reflogReplace', name, entries: messages.map(entryWith) }]);

        // Assert
        const entries = await createReftableRefStore(ctx).readReflog(name);
        expect(entries.map((entry) => entry.message)).toEqual(messages);
      });
    });

    describe('When reflogReplace is given a message holding a line feed', () => {
      it('Then it refuses the embedded newline instead of folding it', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = applyReftableUpdates;

        // Act
        const result = await refusalOf(() =>
          sut(ctx, [{ kind: 'reflogReplace', name, entries: [entryWith('a\nb')] }]),
        );

        // Assert
        expect(result).toEqual({
          code: 'INVALID_REFTABLE',
          check: 'record-overrun',
          reason: 'log message contains an embedded newline: "a\\nb"',
        });
      });
    });
  });

  describe('Given a ref with one live reflog entry', () => {
    describe('When reflogReplace rewrites its history to zero entries', () => {
      it('Then the reflog reads as empty and the ref itself stays live', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/topic');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'created', unconditional: true },
          },
        ]);

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'reflogReplace', name, entries: [] }]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(name)).toEqual([]);
        expect(await store.resolveDirect(name)).toEqual({ kind: 'direct', id: oid(1) });
      });
    });
  });

  describe('Given a source ref with two live reflog entries and a target with one of its own', () => {
    describe('When reflogMerge moves the source under the target', () => {
      it("Then each source record lands under the target at its OWN update index, the source's are tombstoned, and the target's own record stays live", async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const from = ref('refs/heads/main');
        const to = ref('refs/heads/renamed');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: to,
            id: oid(9),
            reflog: {
              oldId: oid(0),
              newId: oid(9),
              message: 'target created',
              unconditional: true,
            },
          },
        ]);
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: from,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'source c1', unconditional: true },
          },
        ]);
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: from,
            id: oid(2),
            reflog: { oldId: oid(1), newId: oid(2), message: 'source c2', unconditional: true },
          },
        ]);
        const store = createReftableRefStore(ctx);
        const sourceBefore = await store.readReflog(from);
        expect(sourceBefore).toHaveLength(2);

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'reflogMerge', name: to, from }]);

        // Assert — the target's log is its own history followed by the
        // source's two entries, in the source's own order; the source has
        // no reflog left.
        const targetAfter = await store.readReflog(to);
        expect(targetAfter.map((e) => e.message)).toEqual([
          'target created',
          'source c1',
          'source c2',
        ]);
        expect(await store.readReflog(from)).toEqual([]);
        // The ref VALUES are untouched — only log records moved.
        expect(await store.resolveDirect(to)).toEqual({ kind: 'direct', id: oid(9) });
        expect(await store.resolveDirect(from)).toEqual({ kind: 'direct', id: oid(2) });
      });
    });
  });

  describe('Given a source ref with two live reflog entries and a target with one of its own', () => {
    describe('When reflogCopy copies the source onto the target', () => {
      it("Then the source's records land under the target too, AND the source's own log survives untouched", async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const from = ref('refs/heads/main');
        const to = ref('refs/heads/renamed');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: to,
            id: oid(9),
            reflog: {
              oldId: oid(0),
              newId: oid(9),
              message: 'target created',
              unconditional: true,
            },
          },
        ]);
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: from,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'source c1', unconditional: true },
          },
        ]);
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: from,
            id: oid(2),
            reflog: { oldId: oid(1), newId: oid(2), message: 'source c2', unconditional: true },
          },
        ]);
        const store = createReftableRefStore(ctx);

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'reflogCopy', name: to, from }]);

        // Assert — the target's log is its own history followed by the
        // source's two entries; the source keeps its full history too.
        const targetAfter = await store.readReflog(to);
        expect(targetAfter.map((e) => e.message)).toEqual([
          'target created',
          'source c1',
          'source c2',
        ]);
        expect((await store.readReflog(from)).map((e) => e.message)).toEqual([
          'source c1',
          'source c2',
        ]);
        // The ref VALUES are untouched — only log records copied.
        expect(await store.resolveDirect(to)).toEqual({ kind: 'direct', id: oid(9) });
        expect(await store.resolveDirect(from)).toEqual({ kind: 'direct', id: oid(2) });
      });
    });
  });

  describe('Given a ref with two live reflog entries', () => {
    describe('When one applyReftableUpdates call both repoints the ref and replaces its reflog', () => {
      it('Then the ref moves to the new tip and the reflog carries only the survivor', async () => {
        // Arrange — mirrors `dropStashEntry`'s own shape: a `set` and a
        // `reflogReplace` for the SAME name in ONE update list.
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/heads/topic');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'stash 0', unconditional: true },
          },
        ]);
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(2),
            reflog: { oldId: oid(1), newId: oid(2), message: 'stash 1', unconditional: true },
          },
        ]);
        const store = createReftableRefStore(ctx);
        const before = await store.readReflog(name);
        expect(before).toHaveLength(2);
        const survivor = before[0] as ReflogEntry;

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name, id: survivor.newId },
          { kind: 'reflogReplace', name, entries: [survivor] },
        ]);

        // Assert
        expect(await store.resolveDirect(name)).toEqual({ kind: 'direct', id: survivor.newId });
        expect(await store.readReflog(name)).toEqual([survivor]);
      });
    });
  });

  describe('Given a non-default-loggable ref with prior reflog history, updated alongside a sibling with none', () => {
    describe('When one transaction updates both refs without unconditional reflog entries', () => {
      it('Then only the ref with prior history gains a new entry', async () => {
        // Arrange — `refs/tags/*` is not in git's default-loggable prefix
        // set, so a non-unconditional reflog append is gated purely by
        // whether the ref ALREADY has log history anywhere in the stack.
        // Both refs are updated in ONE transaction, so both share the same
        // hoisted loggable-names set `prepareStackWrite` computes once.
        const ctx = withReftableStorage(createMemoryContext());
        const withHistory = ref('refs/tags/v1');
        const withoutHistory = ref('refs/tags/v2');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: withHistory,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'created', unconditional: true },
          },
        ]);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: withHistory,
            id: oid(2),
            reflog: { oldId: oid(1), newId: oid(2), message: 'moved' },
          },
          {
            kind: 'set',
            name: withoutHistory,
            id: oid(3),
            reflog: { oldId: oid(0), newId: oid(3), message: 'moved too' },
          },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(withHistory)).toHaveLength(2);
        expect(await store.readReflog(withoutHistory)).toEqual([]);
      });
    });
  });

  describe('Given a stack holding many refs, and a single-update batch for a brand-new name', () => {
    describe('When the transaction commits', () => {
      it('Then the availability check seeks past the ref space instead of decoding it', async () => {
        // Arrange — every live ref record decodes one object id, so the
        // `fromRaw` count is the record-decode count. The name created sorts
        // after every existing one, which is exactly where a full sorted-names
        // pass would be most expensive and a seek cheapest.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const priorRefs = Array.from({ length: 400 }, (_, index) =>
          liveRef(`refs/heads/b${String(index).padStart(5, '0')}`, (index % 250) + 1, index + 1),
        );
        const bytes = await buildFixtureTable(ctx, priorRefs, [], 1n, BigInt(priorRefs.length));
        await writeReftableFiles(ctx, dir, [{ name: 'many.ref', bytes }]);
        const fromRawSpy = vi.spyOn(ObjectId, 'fromRaw');
        fromRawSpy.mockClear();

        // Act
        try {
          await applyReftableUpdates(ctx, [
            { kind: 'set', name: ref('refs/heads/zzz'), id: oid(9) },
          ]);

          // Assert
          expect(fromRawSpy.mock.calls.length).toBeLessThan(priorRefs.length);
        } finally {
          fromRawSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a stack with reflog history under several OTHER ref names, and a single-update batch for a brand-new ref', () => {
    describe('When the transaction commits', () => {
      it('Then only the checked name would ever be decoded — none of the other names’ log records are', async () => {
        // Arrange — five unrelated ref names each carry a live log entry;
        // the checked name (a sixth, brand-new ref, so it has no history of
        // its own) is the ONLY candidate in this batch. `decodeLogData`
        // (two `ObjectId.fromRaw` calls per record) is the eager
        // full-stack-materialisation cost a single-candidate write must not
        // pay: the loggability check must use the name-filtered scan, which
        // skips every non-matching record instead of decoding it.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const priorNames = [
          'refs/tags/a',
          'refs/tags/b',
          'refs/tags/c',
          'refs/tags/d',
          'refs/tags/e',
        ];
        const priorLogs = priorNames.map((name, i) => liveLog(name, i + 1, `history for ${name}`));
        // Symbolic, so reading the ref space never decodes an `ObjectId`
        // either: any `fromRaw` call can then only have come from a log
        // record, which is what this row is about.
        const priorRefs = priorNames.map((name, i) => symbolicRef(name, i + 1));
        const bytes = await buildFixtureTable(
          ctx,
          priorRefs,
          priorLogs,
          1n,
          BigInt(priorNames.length),
        );
        await writeReftableFiles(ctx, dir, [{ name: 'history.ref', bytes }]);
        const newId = oid(9);
        const zeroId = oid(0);
        const fromRawSpy = vi.spyOn(ObjectId, 'fromRaw');
        fromRawSpy.mockClear();

        // Act
        try {
          await applyReftableUpdates(ctx, [
            {
              kind: 'set',
              name: ref('refs/tags/new'),
              id: newId,
              reflog: { oldId: zeroId, newId, message: 'created' },
            },
          ]);

          // Assert
          expect(fromRawSpy).not.toHaveBeenCalled();
        } finally {
          fromRawSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a stack with reflog history under several ref names, and a delete-only batch', () => {
    describe('When the transaction commits', () => {
      it('Then no log record anywhere in the stack is decoded — a delete never consults loggability', async () => {
        // Arrange — a delete tombstones ITS OWN name's existing log records
        // via `stack.logs(name)` (already name-filtered), but never calls
        // `isReftableLoggable` at all. The eager, unconditional
        // `collectLoggableNames` hoist used to run regardless, decoding
        // every OTHER name's records too, even though nothing in a
        // delete-only batch ever consults the result. The delete target is
        // symbolic (never decodes an `ObjectId` on lookup either), so any
        // `fromRaw` call here can only have come from the loggable-names
        // scan under test.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const priorNames = ['refs/tags/a', 'refs/tags/b', 'refs/tags/c'];
        const priorLogs = priorNames.map((name, i) => liveLog(name, i + 1, `history for ${name}`));
        const targetName = ref('refs/heads/doomed');
        const doomedRecord: ReftableRefRecord = {
          name: targetName,
          updateIndex: BigInt(priorNames.length + 1),
          value: { kind: 'symbolic', target: ref('refs/heads/main') },
        };
        const priorRefs = [
          doomedRecord,
          ...priorNames.map((name, i) => liveRef(name, i + 1, i + 1)),
        ];
        const bytes = await buildFixtureTable(
          ctx,
          priorRefs,
          priorLogs,
          1n,
          BigInt(priorNames.length + 1),
        );
        await writeReftableFiles(ctx, dir, [{ name: 'history.ref', bytes }]);
        const fromRawSpy = vi.spyOn(ObjectId, 'fromRaw');
        fromRawSpy.mockClear();

        // Act
        try {
          await applyReftableUpdates(ctx, [{ kind: 'delete', name: targetName }]);

          // Assert
          expect(fromRawSpy).not.toHaveBeenCalled();
        } finally {
          fromRawSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a non-default-loggable ref whose entire reflog was tombstoned by a deletion', () => {
    describe('When it is re-created without an unconditional reflog entry', () => {
      it('Then no reflog entry is appended — a shadowed (deleted) history does not count as loggable', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/tags/v1');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'created', unconditional: true },
          },
        ]);
        await applyReftableUpdates(ctx, [{ kind: 'delete', name }]);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(2),
            reflog: { oldId: oid(0), newId: oid(2), message: 'recreated' },
          },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(name)).toEqual([]);
        expect(await store.resolveDirect(name)).toEqual({ kind: 'direct', id: oid(2) });
      });
    });
  });

  describe('Given an update list spanning a shared ref and a per-worktree ref', () => {
    describe('When the transaction commits', () => {
      it('Then the common lock is acquired before the worktree lock, and both stacks commit', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const worktreeCtx = asWorktreeChild(mainCtx);
        const writeExclusiveSpy = vi.spyOn(mainCtx.fs, 'writeExclusive');
        const sut = applyReftableUpdates;

        // Act
        await sut(worktreeCtx, [
          { kind: 'set', name: ref('refs/heads/shared'), id: oid(0x01) },
          { kind: 'set', name: ref('refs/bisect/bad'), id: oid(0x02) },
        ]);

        // Assert
        const lockCalls = writeExclusiveSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path.endsWith('tables.list.lock'));
        expect(lockCalls).toEqual([
          tablesListLockPath(mainCtx.layout.gitDir),
          tablesListLockPath(worktreeCtx.layout.gitDir),
        ]);
        const commonStore = createReftableRefStore(mainCtx);
        const worktreeStore = createReftableRefStore(worktreeCtx);
        expect(await commonStore.resolveDirect(ref('refs/heads/shared'))).toEqual({
          kind: 'direct',
          id: oid(0x01),
        });
        expect(await worktreeStore.resolveDirect(ref('refs/bisect/bad'))).toEqual({
          kind: 'direct',
          id: oid(0x02),
        });
      });
    });
  });

  describe("Given a linked worktree's stack", () => {
    describe('When applyReftableUpdates sets worktrees/wt/refs/bisect/y from the main Context', () => {
      it("Then wt's stack holds a record named worktrees/wt/refs/bisect/y and the common stack none, and the common lock is taken first", async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        await mainCtx.fs.writeUtf8(tablesListPath(adminDir(mainCtx)), '');
        const writeExclusiveSpy = vi.spyOn(mainCtx.fs, 'writeExclusive');
        const name = ref('worktrees/wt/refs/bisect/y');
        const sut = applyReftableUpdates;

        // Act
        await sut(mainCtx, [
          { kind: 'set', name: ref('refs/heads/shared'), id: oid(0x01) },
          { kind: 'set', name, id: oid(0x02) },
        ]);

        // Assert
        const lockCalls = writeExclusiveSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path.endsWith('tables.list.lock'));
        expect(lockCalls).toEqual([
          tablesListLockPath(mainCtx.layout.gitDir),
          tablesListLockPath(adminDir(mainCtx)),
        ]);
        const worktreeStack = await loadReftableStack(mainCtx, reftableDir(adminDir(mainCtx)));
        const commonStack = await loadReftableStack(mainCtx, commonReftableDir(mainCtx));
        expect([...worktreeStack.names()]).toEqual([name]);
        expect([...commonStack.names()]).toEqual([ref('refs/heads/shared')]);
      });
    });

    describe('When applyReftableUpdates sets worktrees/wt/refs/bisect/y before refs/heads/shared from the main Context', () => {
      it('Then the common lock is still taken first', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        await mainCtx.fs.writeUtf8(tablesListPath(adminDir(mainCtx)), '');
        const writeExclusiveSpy = vi.spyOn(mainCtx.fs, 'writeExclusive');
        const sut = applyReftableUpdates;

        // Act
        await sut(mainCtx, [
          { kind: 'set', name: ref('worktrees/wt/refs/bisect/y'), id: oid(0x02) },
          { kind: 'set', name: ref('refs/heads/shared'), id: oid(0x01) },
        ]);

        // Assert
        const lockCalls = writeExclusiveSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path.endsWith('tables.list.lock'));
        expect(lockCalls).toEqual([
          tablesListLockPath(mainCtx.layout.gitDir),
          tablesListLockPath(adminDir(mainCtx)),
        ]);
      });
    });

    describe('When the linked worktree sets worktrees/other/refs/bisect/z, then refs/bisect/bad, then refs/heads/shared', () => {
      it("Then the locks go common first, its own stack second and the other worktree's last", async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const otherDir = `${mainCtx.layout.gitDir}/worktrees/other`;
        await mainCtx.fs.writeUtf8(tablesListPath(otherDir), '');
        const worktreeCtx = asWorktreeChild(mainCtx);
        const writeExclusiveSpy = vi.spyOn(mainCtx.fs, 'writeExclusive');
        const sut = applyReftableUpdates;

        // Act
        await sut(worktreeCtx, [
          { kind: 'set', name: ref('worktrees/other/refs/bisect/z'), id: oid(0x03) },
          { kind: 'set', name: ref('refs/bisect/bad'), id: oid(0x02) },
          { kind: 'set', name: ref('refs/heads/shared'), id: oid(0x01) },
        ]);

        // Assert
        const lockCalls = writeExclusiveSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path.endsWith('tables.list.lock'));
        expect(lockCalls).toEqual([
          tablesListLockPath(mainCtx.layout.gitDir),
          tablesListLockPath(worktreeCtx.layout.gitDir),
          tablesListLockPath(otherDir),
        ]);
      });
    });

    describe('When applyReftableUpdates sets main-worktree/refs/bisect/x from the main Context', () => {
      it('Then the common stack holds a record named main-worktree/refs/bisect/x', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const name = ref('main-worktree/refs/bisect/x');
        const sut = applyReftableUpdates;

        // Act
        await sut(mainCtx, [{ kind: 'set', name, id: oid(0x02) }]);

        // Assert
        const commonStack = await loadReftableStack(mainCtx, commonReftableDir(mainCtx));
        expect([...commonStack.names()]).toEqual([name]);
      });
    });
  });

  describe('Given a stack at the escaped spelling of a worktree id', () => {
    describe('When applyReftableUpdates writes a ref of that worktree', () => {
      it.each([
        { kind: 'set', id: oid(1) },
        { kind: 'delete' },
        { kind: 'reflogReplace', entries: [] },
      ] as const)('Then the $kind is refused and no stack is locked', async (change) => {
        // Arrange
        const ctx = withoutRawBytes(withReftableStorage(createMemoryContext()));
        await ctx.fs.writeUtf8(tablesListPath(`${ctx.layout.gitDir}/worktrees/\uDCFF`), '');
        const writeExclusive = vi.spyOn(ctx.fs, 'writeExclusive');
        const sut = applyReftableUpdates;

        // Act
        const refusal = await refusalOf(() =>
          sut(ctx, [
            { kind: 'set', name: ref('refs/heads/shared'), id: oid(1) },
            { ...change, name: ref('worktrees/\uDCFF/refs/bisect/bad') },
          ]),
        );

        // Assert
        expect(refusal).toEqual({
          code: 'UNSUPPORTED_OPERATION',
          operation: 'write a ref of another worktree',
          reason: 'the worktree id holds a byte that is not UTF-8',
        });
        expect(writeExclusive).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a worktree with a raw id, on a file system that holds the byte', () => {
    describe('When applyReftableUpdates writes a ref of that worktree', () => {
      it('Then the record is in its own stack, and the common stack has none', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const admin = `${ctx.layout.gitDir}/worktrees/w\uDCE9`;
        const name = ref('worktrees/w\uDCE9/refs/bisect/bad');
        await ctx.fs.writeUtf8(tablesListPath(admin), '');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [{ kind: 'set', name, id: oid(1) }]);

        // Assert
        const own = await loadReftableStack(ctx, reftableDir(admin));
        const common = await loadReftableStack(ctx, commonReftableDir(ctx));
        expect([...own.names()]).toEqual([name]);
        expect([...common.names()]).toEqual([]);
      });
    });
  });

  describe('Given a ref below a name that holds a byte outside UTF-8', () => {
    describe('When applyReftableUpdates sets that name', () => {
      it('Then it is refused for the ref below it', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = applyReftableUpdates;
        await sut(ctx, [{ kind: 'set', name: ref('refs/heads/caf\uDCE9/x'), id: oid(1) }]);

        // Act
        const refusal = await refusalOf(() =>
          sut(ctx, [{ kind: 'set', name: ref('refs/heads/caf\uDCE9'), id: oid(1) }]),
        );

        // Assert
        expect(refusal).toEqual({
          code: 'FILE_EXISTS',
          path: `${ctx.layout.gitDir}/refs/heads/caf\uDCE9/x`,
        });
      });
    });
  });

  describe('Given a reftable repository with no worktrees/nope admin dir', () => {
    describe('When applyReftableUpdates sets worktrees/nope/HEAD from the main Context', () => {
      it('Then it refuses FILE_NOT_FOUND on worktrees/nope/reftable and creates no worktrees/nope', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = applyReftableUpdates;

        // Act
        const refusal = await refusalOf(() =>
          sut(ctx, [{ kind: 'set', name: ref('worktrees/nope/HEAD'), id: oid(1) }]),
        );

        // Assert
        expect(refusal).toEqual({
          code: 'FILE_NOT_FOUND',
          path: reftableDir(`${ctx.layout.gitDir}/worktrees/nope`),
        });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/worktrees/nope`)).toBe(false);
      });
    });
  });

  describe('Given a reftable repository whose worktrees/nope admin dir holds no reftable dir', () => {
    describe('When applyReftableUpdates sets worktrees/nope/refs/bisect/z and a shared ref from the main Context', () => {
      it('Then it refuses FILE_NOT_FOUND on worktrees/nope/reftable and writes neither stack', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const admin = `${ctx.layout.gitDir}/worktrees/nope`;
        await ctx.fs.writeUtf8(`${admin}/gitdir`, '/elsewhere/.git\n');
        const sut = applyReftableUpdates;

        // Act
        const refusal = await refusalOf(() =>
          sut(ctx, [
            { kind: 'set', name: ref('refs/heads/shared'), id: oid(1) },
            { kind: 'set', name: ref('worktrees/nope/refs/bisect/z'), id: oid(1) },
          ]),
        );

        // Assert
        expect(refusal).toEqual({ code: 'FILE_NOT_FOUND', path: reftableDir(admin) });
        expect(await ctx.fs.exists(reftableDir(admin))).toBe(false);
        expect(await ctx.fs.exists(tablesListPath(ctx.layout.gitDir))).toBe(false);
      });
    });
  });

  describe('Given a reftable repository with default logging and no log records', () => {
    describe('When applyReftableUpdates sets main-worktree/HEAD with a conditional reflog', () => {
      it('Then the common stack holds no log record, the full name being no name git auto-creates a log for', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('main-worktree/HEAD');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          { kind: 'set', name, id: oid(1), reflog: { oldId: oid(0), newId: oid(1), message: 'm' } },
        ]);

        // Assert
        const commonStack = await loadReftableStack(ctx, commonReftableDir(ctx));
        expect([...commonStack.logs(name)]).toEqual([]);
      });
    });
  });

  describe('Given a reftable repository with default logging and a HEAD log record in the common stack', () => {
    describe('When applyReftableUpdates sets main-worktree/HEAD with a conditional reflog', () => {
      it('Then the common stack holds one log record named main-worktree/HEAD', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const headLog = { oldId: oid(0), newId: oid(1), message: 'm', unconditional: true };
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('HEAD'), id: oid(1), reflog: headLog },
        ]);
        const name = ref('main-worktree/HEAD');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          { kind: 'set', name, id: oid(2), reflog: { oldId: oid(1), newId: oid(2), message: 'm' } },
        ]);

        // Assert
        const commonStack = await loadReftableStack(ctx, commonReftableDir(ctx));
        expect([...commonStack.logs(name)]).toHaveLength(1);
      });
    });
  });

  describe('Given a reftable repository with default logging and an empty stack for wt', () => {
    describe('When applyReftableUpdates sets worktrees/wt/HEAD from the main Context with a conditional reflog', () => {
      it("Then wt's stack holds no log record", async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await ctx.fs.writeUtf8(tablesListPath(adminDir(ctx)), '');
        const name = ref('worktrees/wt/HEAD');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          { kind: 'set', name, id: oid(1), reflog: { oldId: oid(0), newId: oid(1), message: 'm' } },
        ]);

        // Assert
        const worktreeStack = await loadReftableStack(ctx, reftableDir(adminDir(ctx)));
        expect([...worktreeStack.logs(name)]).toEqual([]);
      });
    });
  });

  describe('Given a reftable repository with logAllRefUpdates false and no log records', () => {
    describe('When applyReftableUpdates sets main-worktree/HEAD with a conditional reflog', () => {
      it('Then the common stack holds no log record', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, LOGGING_OFF_CONFIG);
        const name = ref('main-worktree/HEAD');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          { kind: 'set', name, id: oid(1), reflog: { oldId: oid(0), newId: oid(1), message: 'm' } },
        ]);

        // Assert
        const commonStack = await loadReftableStack(ctx, commonReftableDir(ctx));
        expect([...commonStack.logs(name)]).toEqual([]);
      });
    });
  });

  describe("Given a reftable repository with logAllRefUpdates false and a HEAD log record in wt's stack", () => {
    describe('When applyReftableUpdates sets worktrees/wt/HEAD from the main Context with a conditional reflog', () => {
      it("Then wt's stack holds one log record named worktrees/wt/HEAD", async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, LOGGING_OFF_CONFIG);
        const headLog = { oldId: oid(0), newId: oid(1), message: 'm', unconditional: true };
        await applyReftableUpdates(asWorktreeChild(ctx), [
          { kind: 'set', name: ref('HEAD'), id: oid(1), reflog: headLog },
        ]);
        const name = ref('worktrees/wt/HEAD');
        const sut = applyReftableUpdates;

        // Act
        await sut(ctx, [
          { kind: 'set', name, id: oid(2), reflog: { oldId: oid(1), newId: oid(2), message: 'm' } },
        ]);

        // Assert
        const worktreeStack = await loadReftableStack(ctx, reftableDir(adminDir(ctx)));
        expect([...worktreeStack.logs(name)]).toHaveLength(1);
      });
    });
  });

  describe('Given a Context whose stack memo was primed before a commit', () => {
    describe('When the transaction commits and a same-key mtime collision is forced', () => {
      it('Then the per-Context stack memo is invalidated at commit', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const fixedStat = await ctx.fs.stat(listPath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) =>
          path === listPath ? fixedStat : originalStat(path),
        );
        const primed = await loadReftableStack(ctx, dir);
        expect(primed.maxUpdateIndex).toBe(1n);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
        ]);
        const reloaded = await loadReftableStack(ctx, dir);

        // Assert — despite the identical (stubbed) mtime key, the reload
        // reflects the post-commit stack: the memo was dropped at commit,
        // not merely luck-of-the-clock.
        expect(reloaded.maxUpdateIndex).toBe(2n);
      });
    });
  });

  describe('Given a stack whose newest tables qualify for a merge', () => {
    describe('When a transaction commits', () => {
      it('Then the qualifying segment is merged into one table', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        // Unsorted on purpose — `sortRefRecords` writes refs in ascending
        // name order; re-sorting here would erase a `compareRefNames`
        // sign-flip mutant that reverses it.
        const names = [...iterateReftableRefs(stack.tables[0]!)].map((r) => r.name);
        expect(names).toEqual(['refs/heads/newRef', 'refs/heads/old']);
      });

      it('Then the merged table carries the oldest min and the newest max update index', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        expect(stack.tables[0]!.header.minUpdateIndex).toBe(1n);
        expect(stack.tables[0]!.header.maxUpdateIndex).toBe(2n);
      });
    });
  });

  describe('Given a merge segment that starts at the oldest table in the stack', () => {
    describe('When a transaction commits', () => {
      it('Then a tombstone is elided entirely — no ref record and no log record', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const goneBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/keep', 1, 1), tombstoneRef('refs/heads/gone', 1)],
          [tombstoneLog('refs/heads/gone', 1)],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'gone.ref', bytes: goneBytes }]);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert — the whole (2-table) stack merged into one table starting
        // at index 0, so the tombstone for `gone` is dropped outright.
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        const merged = stack.tables[0]!;
        expect(
          [...iterateReftableRefs(merged)].some((r) => r.name === ref('refs/heads/gone')),
        ).toBe(false);
        expect(
          [...iterateReftableLogs(merged)].some((l) => l.name === ref('refs/heads/gone')),
        ).toBe(false);
        expect(
          [...iterateReftableRefs(merged)].some((r) => r.name === ref('refs/heads/keep')),
        ).toBe(true);
      });
    });
  });

  describe('Given a merge segment that starts mid-stack, behind an untouched older table', () => {
    describe('When a transaction commits', () => {
      it('Then the tombstone survives in the merged table and the older table is untouched', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bigBytes = await buildFixtureTable(ctx, fillerRefs(50, 1), [], 1n, 1n);
        const goneBytes = await buildFixtureTable(
          ctx,
          [tombstoneRef('refs/heads/gone2', 2)],
          [],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'big.ref', bytes: bigBytes },
          { name: 'gone2.ref', bytes: goneBytes },
        ]);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(3) },
        ]);

        // Assert — the oldest (big) table stays byte-identical and named
        // `big.ref`; the other two merge into a new table that still
        // carries `gone2`'s tombstone, because the segment did not start
        // at table 0.
        const namesAfter = (await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir)))
          .trim()
          .split('\n');
        expect(namesAfter).toContain('big.ref');
        expect(await ctx.fs.read(`${dir}/big.ref`)).toEqual(bigBytes);
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(2);
        const merged = stack.tables.find((t) => t !== stack.tables[0]) ?? stack.tables[1]!;
        const goneRecord = [...iterateReftableRefs(merged)].find(
          (r) => r.name === ref('refs/heads/gone2'),
        );
        expect(goneRecord?.value).toEqual({ kind: 'deletion' });
        expect(stack.lookup(ref('refs/heads/gone2'))).toBeUndefined();
      });
    });

    describe('When a transaction commits', () => {
      it('Then auto-compaction sizes the untouched older table without a second full read of it', async () => {
        // Arrange — same 3-table stack shape as the sibling test above: the
        // write's own CAS/merge pass (`prepareStackWrite`) legitimately
        // reads `big.ref` once; step 11's compaction-planning pass must size
        // it (stat + a 5-byte prefix) without reading its bytes a second time.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bigBytes = await buildFixtureTable(ctx, fillerRefs(50, 1), [], 1n, 1n);
        const goneBytes = await buildFixtureTable(
          ctx,
          [tombstoneRef('refs/heads/gone2', 2)],
          [],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'big.ref', bytes: bigBytes },
          { name: 'gone2.ref', bytes: goneBytes },
        ]);
        const readSpy = vi.spyOn(ctx.fs, 'read');

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(3) },
        ]);

        // Assert
        const bigReadCount = readSpy.mock.calls.filter(
          (call) => call[0] === `${dir}/big.ref`,
        ).length;
        expect(bigReadCount).toBe(1);
      });
    });
  });

  describe('Given an existing table whose stat-reported size exceeds the per-table ceiling', () => {
    describe('When a transaction reads the fresh stack before committing', () => {
      it('Then it refuses with tables-list instead of reading the oversized table into memory', async () => {
        // Arrange — `readFreshStack` used to call `ctx.fs.read` directly,
        // with no size gate at all. Only `stat`'s REPORTED size is inflated
        // here, so this never actually allocates a 64MB+ buffer.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const oversizedPath = `${dir}/old.ref`;
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          const stat = await originalStat(path);
          return path === oversizedPath ? { ...stat, size: 64 * 1024 * 1024 + 1 } : stat;
        });

        // Act
        let caught: unknown;
        try {
          await applyReftableUpdates(ctx, [
            { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
          ]);
        } catch (err) {
          caught = err;
        }

        // Assert
        if (!(caught instanceof TsgitError)) {
          expect.fail(`expected INVALID_REFTABLE, got ${String(caught)}`);
        }
        expect(caught.data.code).toBe('INVALID_REFTABLE');
        expect((caught.data as { check: string }).check).toBe('tables-list');
      });
    });
  });

  describe('Given two lockable tables where the OLDER one’s stat-reported size exceeds the per-table ceiling', () => {
    describe('When packRefs compacts the whole stack', () => {
      it('Then it refuses with tables-list instead of merging the oversized table into memory', async () => {
        // Arrange — `mergeSegment` used to call `ctx.fs.read` directly too;
        // `packReftableStack` forces the FULL segment (no geometric
        // planning, so no `probeStackSizes` call to confound with this
        // mocked size), reaching `mergeSegment` directly.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(ctx, [liveRef('refs/heads/a', 1, 1)], [], 1n, 1n);
        const newBytes = await buildFixtureTable(ctx, [liveRef('refs/heads/b', 2, 2)], [], 2n, 2n);
        await writeReftableFiles(ctx, dir, [
          { name: 'a.ref', bytes: oldBytes },
          { name: 'b.ref', bytes: newBytes },
        ]);
        const oversizedPath = `${dir}/a.ref`;
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) => {
          const stat = await originalStat(path);
          return path === oversizedPath ? { ...stat, size: 64 * 1024 * 1024 + 1 } : stat;
        });

        // Act
        let caught: unknown;
        try {
          await packReftableStack(ctx, ctx.layout.gitDir);
        } catch (err) {
          caught = err;
        }

        // Assert
        if (!(caught instanceof TsgitError)) {
          expect.fail(`expected INVALID_REFTABLE, got ${String(caught)}`);
        }
        expect(caught.data.code).toBe('INVALID_REFTABLE');
        expect((caught.data as { check: string }).check).toBe('tables-list');
      });
    });
  });

  describe('Given an all-tombstone segment starting at table 0', () => {
    describe('When a transaction commits', () => {
      it('Then an empty merge result is omitted from tables.list', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const onlyBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/only', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'only.ref', bytes: onlyBytes }]);

        // Act — deleting the sole live ref produces a tombstone-only new
        // table; merging it against the tombstone-only original leaves
        // nothing, since the segment starts at 0.
        await applyReftableUpdates(ctx, [
          { kind: 'delete', name: ref('refs/heads/only'), expected: oid(1) },
        ]);

        // Assert
        const namesAfter = (await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir))).trim();
        expect(namesAfter).toBe('');
        const entries = (await ctx.fs.readdir(dir)).map((e) => e.name);
        expect(entries.filter((name) => name.endsWith('.ref'))).toEqual([]);
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toEqual([]);
      });
    });
  });

  describe('Given a log tombstone shadowing a live entry at the same update_index, across two tables', () => {
    describe('When packRefs merges the whole stack from table 0', () => {
      it('Then the merged result carries neither the entry nor the tombstone — deleted, not resurrected', async () => {
        // Arrange — table1 carries refs/heads/target's live creation entry;
        // table2 carries its ref tombstone (new index) and a log tombstone
        // at the ORIGINAL entry's own index (1), the exact shape a real
        // delete produces (see `applyDeleteRecords`).
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const liveBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/target', 1, 1)],
          [liveLog('refs/heads/target', 1, 'created')],
          1n,
          1n,
        );
        const deleteBytes = await buildFixtureTable(
          ctx,
          [tombstoneRef('refs/heads/target', 2)],
          [tombstoneLog('refs/heads/target', 1)],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'live.ref', bytes: liveBytes },
          { name: 'delete.ref', bytes: deleteBytes },
        ]);

        // Act — a full compaction always covers segment [0, n), so the
        // tombstone-drop rule applies to both the ref and the log side.
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — a plain concatenation would drop only the tombstone
        // record (kind === 'deletion') and leave the shadowed live entry
        // resurrected in a freshly-written table; a correct by-key merge
        // leaves nothing at all, so the stack goes empty.
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toEqual([]);
      });
    });
  });

  describe('Given a log tombstone and its shadowed entry sit in a segment that does not start at table 0', () => {
    describe('When auto-compaction merges the segment', () => {
      it('Then exactly the tombstone survives at that key — never both, never neither', async () => {
        // Arrange — a big filler table keeps the compaction segment from
        // starting at 0 (mirroring the existing mid-stack fixture), a
        // second small table carries refs/heads/target's live creation
        // entry, and the upcoming delete tombstones it at the SAME
        // update_index the live entry already occupies.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bigBytes = await buildFixtureTable(ctx, fillerRefs(50, 1), [], 1n, 1n);
        const targetBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/target', 1, 2)],
          [liveLog('refs/heads/target', 2, 'created')],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'big.ref', bytes: bigBytes },
          { name: 'target.ref', bytes: targetBytes },
        ]);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'delete', name: ref('refs/heads/target'), expected: oid(1) },
        ]);

        // Assert — big.ref stays untouched (segment starts mid-stack, so
        // dropTombstones is false); the merged table carries exactly ONE
        // record at (refs/heads/target, update_index=2) — a plain
        // concatenation would instead carry two records at that identical
        // key (the live entry AND the tombstone), which corrupts git's
        // restart-point binary search.
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(2);
        const merged = stack.tables.find((t) => t !== stack.tables[0]) ?? stack.tables[1]!;
        const atKey = [...iterateReftableLogs(merged)].filter(
          (l) => l.name === ref('refs/heads/target') && l.updateIndex === 2n,
        );
        expect(atKey).toHaveLength(1);
        expect(atKey[0]?.entry.kind).toBe('deletion');
      });
    });
  });

  describe('Given a table lock already held on the oldest table of a 3-table segment', () => {
    describe('When a transaction commits', () => {
      it('Then a held table lock shrinks the range, leaving the locked table untouched', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bigBytes = await buildFixtureTable(ctx, fillerRefs(50, 1), [], 1n, 1n);
        const midABytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/midA', 2, 2)],
          [],
          2n,
          2n,
        );
        const midBBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/midB', 3, 3)],
          [],
          3n,
          3n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'big.ref', bytes: bigBytes },
          { name: 'midA.ref', bytes: midABytes },
          { name: 'midB.ref', bytes: midBBytes },
        ]);
        await ctx.fs.writeExclusive(
          reftableTableLockPath(ctx.layout.gitDir, 'midA.ref'),
          new Uint8Array(0),
        );

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(4) },
        ]);

        // Assert — big.ref and midA.ref (locked) both survive untouched;
        // midB.ref and the new table merge into a fresh table instead.
        const namesAfter = (await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir)))
          .trim()
          .split('\n');
        expect(namesAfter).toContain('big.ref');
        expect(namesAfter).toContain('midA.ref');
        expect(await ctx.fs.read(`${dir}/midA.ref`)).toEqual(midABytes);
        expect(namesAfter).not.toContain('midB.ref');
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/midB'))).toEqual({
          kind: 'direct',
          id: oid(3),
        });
        expect(await store.resolveDirect(ref('refs/heads/newRef'))).toEqual({
          kind: 'direct',
          id: oid(4),
        });
      });
    });
  });

  describe('Given a table lock already held on the sole other table in a 2-table segment', () => {
    describe('When a transaction commits', () => {
      it('Then fewer than two lockable tables gives up silently, leaving the stack unmerged', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        await ctx.fs.writeExclusive(
          reftableTableLockPath(ctx.layout.gitDir, 'old.ref'),
          new Uint8Array(0),
        );

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert — both tables remain, unmerged; the write itself still
        // succeeded.
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(2);
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/newRef'))).toEqual({
          kind: 'direct',
          id: oid(2),
        });
      });
    });
  });

  describe('Given tables.list.lock is contended for every re-acquisition attempt compaction makes', () => {
    describe('When a transaction commits', () => {
      it('Then a lock conflict during compaction leaves the ref update committed', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const listLockPath = tablesListLockPath(ctx.layout.gitDir);
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        let listLockAttempts = 0;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          if (path === listLockPath) {
            listLockAttempts += 1;
            if (listLockAttempts > 1) throw new TsgitError({ code: 'FILE_EXISTS', path });
          }
          return original(path, data);
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert — the ref committed; the stack merely grew by one, because
        // compaction's own list-lock re-acquisition kept failing.
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(2);
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/newRef'))).toEqual({
          kind: 'direct',
          id: oid(2),
        });
      }, 2000);
    });
  });

  describe('Given a table read fails with a non-lock error during the merge step', () => {
    describe('When a transaction commits', () => {
      it('Then a non-lock error during compaction propagates', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const original = ctx.fs.read.bind(ctx.fs);
        const originalWriteExclusive = ctx.fs.writeExclusive.bind(ctx.fs);
        const listLockPath = tablesListLockPath(ctx.layout.gitDir);
        const fault = new Error('synthetic merge fault');
        // Keyed on the call's IDENTITY, not a raw read count: the write's
        // own commit acquires `tables.list.lock` once (before `prepareStackWrite`
        // reads `old.ref` for its CAS pass), then RELEASES it; compaction's
        // `acquireCompactionLocks` re-acquires that same lock a second time
        // for its own steps 1-3, then releases it again right before
        // `mergeSegment` runs. Arming on that second acquisition — rather
        // than counting `.ref` reads — means a future extra `.ref` read
        // added anywhere else in the write or probe path leaves this
        // unaffected; only a change to the locking protocol itself would.
        let listLockAcquisitions = 0;
        let armed = false;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(
          async (path: string, data: Uint8Array) => {
            if (path === listLockPath) {
              listLockAcquisitions += 1;
              if (listLockAcquisitions === 2) armed = true;
            }
            return originalWriteExclusive(path, data);
          },
        );
        vi.spyOn(ctx.fs, 'read').mockImplementation(async (path: string) => {
          if (armed && path.endsWith('.ref')) {
            armed = false;
            throw fault;
          }
          return original(path);
        });

        // Act + Assert
        await expect(
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) }]),
        ).rejects.toBe(fault);
      });
    });
  });

  describe('Given a compacting transaction that reaches the unlink step', () => {
    describe('When one of the merged tables fails to unlink', () => {
      it('Then merged tables are unlinked and an unlink failure is ignored', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const original = ctx.fs.rm.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'rm').mockImplementation(async (path: string) => {
          if (path.endsWith('old.ref')) {
            throw new TsgitError({ code: 'FILE_NOT_FOUND', path });
          }
          return original(path);
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert — the merge still completed: one merged table, both
        // originals gone from tables.list despite the injected unlink fault.
        const namesAfter = (await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir)))
          .trim()
          .split('\n');
        expect(namesAfter).toHaveLength(1);
        expect(namesAfter).not.toContain('old.ref');
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        // Unsorted on purpose — `sortRefRecords` writes refs in ascending
        // name order; re-sorting here would erase a `compareRefNames`
        // sign-flip mutant that reverses it.
        const names = [...iterateReftableRefs(stack.tables[0]!)].map((r) => r.name);
        expect(names).toEqual(['refs/heads/newRef', 'refs/heads/old']);
      });
    });
  });

  describe('Given a compaction mid-merge, and a concurrent packRefs sweep observing its in-flight temp file', () => {
    describe('When the sweep runs before the compaction renames its temp table in', () => {
      it('Then the sweep does not unlink the live temp file — the compaction still commits', async () => {
        // Arrange — two tables qualify `compactWholeStack`'s forced
        // whole-stack segment. Spying on `writeExclusive` fires a
        // CONCURRENT `packReftableStack` call the instant the compaction's
        // own temp file lands, but before its rename — `acquireCompactionLocks`
        // releases `tables.list.lock` after step 3 (so concurrent writers
        // aren't blocked during the merge), which is exactly the window a
        // concurrent sweep's own list-lock acquisition can land in. The
        // per-table `*.ref.lock`s the outer compaction still holds are what
        // must keep the sweep from treating the temp file as orphaned.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bytesA = await buildFixtureTable(ctx, [liveRef('refs/heads/a', 1, 1)], [], 1n, 1n);
        const bytesB = await buildFixtureTable(ctx, [liveRef('refs/heads/b', 2, 2)], [], 2n, 2n);
        await writeReftableFiles(ctx, dir, [
          { name: 'a.ref', bytes: bytesA },
          { name: 'b.ref', bytes: bytesB },
        ]);
        const originalWriteExclusive = ctx.fs.writeExclusive.bind(ctx.fs);
        let interleaved = false;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(
          async (path: string, data: Uint8Array) => {
            const result = await originalWriteExclusive(path, data);
            if (!interleaved && path.endsWith('.temp')) {
              interleaved = true;
              await packReftableStack(ctx, ctx.layout.gitDir);
            }
            return result;
          },
        );

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — the outer compaction still merged both tables into one;
        // a deleted-out-from-under-it temp file would have made
        // `commitMergedList`'s rename throw instead.
        expect(interleaved).toBe(true);
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables).toHaveLength(1);
        expect(stack.lookup(ref('refs/heads/a'))).toBeDefined();
        expect(stack.lookup(ref('refs/heads/b'))).toBeDefined();
      });
    });
  });

  describe('Given tables.list changes between compaction planning its merge and re-verifying it', () => {
    describe('When a transaction commits', () => {
      it('Then the stack is outdated between the two lock acquisitions and the compaction aborts', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        let tempWrites = 0;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          const result = await original(path, data);
          if (path.endsWith('.temp')) {
            tempWrites += 1;
            // The second `.temp` write is compaction's own merge output
            // (the first is the main transaction's new table) — simulate a
            // concurrent writer reordering tables.list right after it, so
            // step 5's re-verification finds the segment no longer intact.
            if (tempWrites === 2) {
              const names = (await ctx.fs.readUtf8(listPath)).trim().split('\n');
              await ctx.fs.writeUtf8(
                listPath,
                [...names]
                  .reverse()
                  .map((n) => `${n}\n`)
                  .join(''),
              );
            }
          }
          return result;
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert — compaction aborted silently: both tables are still
        // individually present (never merged), and no temp file is left
        // behind.
        const namesAfter = (await ctx.fs.readUtf8(listPath)).trim().split('\n');
        expect(namesAfter).toHaveLength(2);
        expect(namesAfter).toContain('old.ref');
        const entries = (await ctx.fs.readdir(dir)).map((e) => e.name);
        expect(entries.some((name) => name.includes('.temp'))).toBe(false);
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/newRef'))).toEqual({
          kind: 'direct',
          id: oid(2),
        });
      });
    });
  });

  describe('Given two tables, the older one with a log message holding an escape', () => {
    describe('When packRefs merges them', () => {
      it('Then the one table left still reads that message', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [],
          [liveLog('refs/heads/old', 1, 'caf\uDCE9')],
          1n,
          1n,
        );
        const newBytes = await buildFixtureTable(
          ctx,
          [],
          [liveLog('refs/heads/other', 2, 'm')],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'old.ref', bytes: oldBytes },
          { name: 'other.ref', bytes: newBytes },
        ]);
        const sut = packReftableStack;

        // Act
        await sut(ctx, ctx.layout.gitDir);

        // Assert
        const { tables } = await loadReftableStack(ctx, dir);
        expect(tables).toHaveLength(1);
        const messages = tables
          .flatMap((table) => [...iterateReftableLogs(table, ref('refs/heads/old'))])
          .map((record) => (record.entry.kind === 'entry' ? record.entry.message : undefined));
        expect(messages).toEqual(['caf\uDCE9\n']);
      });
    });
  });

  describe('Given a reftable stack with two tables', () => {
    describe('When packRefs forces a whole-stack compaction', () => {
      it('Then each table is read at most once (no discarded existingNames probe)', async () => {
        // Arrange — `compactWholeStack` only ever needs `existingNames` to
        // decide the segment is the whole stack; it must not pay for a full
        // `readFreshStack` (every table's bytes, log blocks inflated) just to
        // discard the merge view and keep the name list.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        const newBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/other', 2, 2)],
          [],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'old.ref', bytes: oldBytes },
          { name: 'other.ref', bytes: newBytes },
        ]);
        const readSpy = vi.spyOn(ctx.fs, 'read');

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert
        const paths = readSpy.mock.calls.map((call) => call[0]);
        expect(paths.filter((p) => p === `${dir}/old.ref`)).toHaveLength(1);
        expect(paths.filter((p) => p === `${dir}/other.ref`)).toHaveLength(1);
      });
    });
  });

  describe('Given a reftable stack with one table', () => {
    describe('When another writer attempts to stage a new table while packRefs is mid-sweep', () => {
      it('Then the concurrent write is blocked by the still-held lock — never exposed to the sweep to be lost', async () => {
        // Arrange — the sweep reads tables.list, then (under the bug) frees
        // the lock before its readdir + unlink loop; a second writer racing
        // into that window can stage and commit a table the sweep's
        // already-fixed keep set doesn't know about, then have it deleted
        // out from under it. Hooking the sweep's own readdir call is the
        // earliest point at which a correct implementation must STILL hold
        // the lock.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const originalReaddir = ctx.fs.readdir.bind(ctx.fs);
        let concurrentWriteOutcome: 'blocked' | 'succeeded' | undefined;
        vi.spyOn(ctx.fs, 'readdir').mockImplementation(async (path: string) => {
          if (path === dir && concurrentWriteOutcome === undefined) {
            try {
              await applyReftableUpdates(ctx, [
                { kind: 'set', name: ref('refs/heads/concurrent'), id: oid(9) },
              ]);
              concurrentWriteOutcome = 'succeeded';
            } catch (err) {
              concurrentWriteOutcome =
                (err as TsgitError).data.code === 'REFTABLE_LOCKED' ? 'blocked' : 'succeeded';
            }
          }
          return originalReaddir(path);
        });

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — a concurrent write that raced into the sweep's window
        // must be refused, not silently allowed to stage a table the sweep
        // then deletes.
        expect(concurrentWriteOutcome).toBe('blocked');
      }, 2000);
    });
  });

  describe('Given the lock path write fails with a fault unrelated to name collision', () => {
    describe('When a transaction is attempted', () => {
      it('Then the fault propagates rather than being treated as a held lock', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const fault = new Error('synthetic disk fault acquiring the lock');
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          if (path === lockPath) throw fault;
          return original(path, data);
        });

        // Act + Assert
        await expect(
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
        ).rejects.toBe(fault);
      });
    });
  });

  describe('Given a merged table fails to unlink with a fault unrelated to absence', () => {
    describe('When a transaction commits', () => {
      it('Then the fault propagates rather than being swallowed as an already-gone file', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const fault = new Error('synthetic unlink fault');
        const original = ctx.fs.rm.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'rm').mockImplementation(async (path: string) => {
          if (path.endsWith('old.ref')) throw fault;
          return original(path);
        });

        // Act + Assert
        await expect(
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) }]),
        ).rejects.toBe(fault);
      });
    });
  });

  describe('Given a held tables.list.lock and a mocked backoff jitter', () => {
    describe('When the retry loop sleeps between attempts', () => {
      it('Then the backoff delay is base + jitter*base, not base - jitter*base nor jitter/base', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(1);
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

        try {
          // Act
          await expectReftableLocked(() =>
            applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
          );

          // Assert — LOCK_RETRY_BASE_MS(10) + jitter(1)*LOCK_RETRY_BASE_MS(10) = 20,
          // not 10-1*10=0 (subtraction) nor 1/10=0.1 (division).
          const delays = setTimeoutSpy.mock.calls
            .map(([, ms]) => ms)
            .filter((ms): ms is number => typeof ms === 'number' && ms > 0);
          expect(delays.length).toBeGreaterThan(0);
          expect(delays.every((ms) => ms === 20)).toBe(true);
        } finally {
          randomSpy.mockRestore();
          setTimeoutSpy.mockRestore();
        }
      }, 2000);
    });
  });

  describe('Given a transaction whose random suffix draws the smallest possible value', () => {
    describe('When the table name is generated', () => {
      it('Then the hex suffix stays zero-padded to 8 characters', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);

        try {
          // Act
          await applyReftableUpdates(ctx, [
            { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
          ]);

          // Assert
          const body = await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir));
          const [line] = body.trim().split('\n');
          expect(line).toMatch(/^0x[0-9a-f]{12}-0x[0-9a-f]{12}-00000000\.ref$/);
        } finally {
          randomSpy.mockRestore();
        }
      });
    });
  });

  describe('Given the degraded path with a stranded lock whose body cannot be read', () => {
    describe('When a transaction is attempted', () => {
      it('Then an unreadable lock body refuses REFTABLE_LOCKED rather than hanging or crashing', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const degraded = withoutAtomicRename(ctx);
        const fault = new Error('synthetic read fault on the lock body');
        const original = degraded.fs.read.bind(degraded.fs);
        vi.spyOn(degraded.fs, 'read').mockImplementation(async (path: string) => {
          if (path === lockPath) throw fault;
          return original(path);
        });

        // Act + Assert
        await expectReftableLocked(() =>
          applyReftableUpdates(degraded, [
            { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
          ]),
        );
      }, 2000);
    });
  });

  describe('Given a stale lock on the degraded path whose body matches tables.list, with the backoff sleep observed', () => {
    describe('When the lock is broken', () => {
      it('Then it is broken and retried on the same loop iteration, with no jittered sleep first', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const listBody = await ctx.fs.read(tablesListPath(ctx.layout.gitDir));
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, listBody);
        const degraded = withoutAtomicRename(ctx);
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

        try {
          // Act
          await applyReftableUpdates(degraded, [
            { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
          ]);

          // Assert — a false "not broken" verdict would fall through to the
          // jittered backoff sleep before retrying.
          const backoffSleeps = setTimeoutSpy.mock.calls.filter(
            ([, ms]) => typeof ms === 'number' && ms > 0,
          );
          expect(backoffSleeps).toHaveLength(0);
        } finally {
          setTimeoutSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a held lock with no stale-lock signal at all', () => {
    describe('When a transaction is attempted', () => {
      it('Then the deadline allows more than one retry before refusing', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const writeExclusiveSpy = vi.spyOn(ctx.fs, 'writeExclusive');

        // Act
        await expectReftableLocked(() =>
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
        );

        // Assert — a deadline computed as `now MINUS the budget` would expire
        // before the very first retry.
        const lockAttempts = writeExclusiveSpy.mock.calls.filter(([path]) => path === lockPath);
        expect(lockAttempts.length).toBeGreaterThan(1);
      }, 2000);
    });
  });

  describe('Given a held lock whose deadline lands on an exact millisecond match', () => {
    describe('When a transaction is attempted', () => {
      it('Then an exact match refuses on the spot, not only once time has strictly passed it', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        await ctx.fs.writeExclusive(lockPath, new Uint8Array(0));
        const base = Date.now();
        const lockRetryBudgetMs = 100; // git's own `reftable.lockTimeout` default
        // Pinned to `base` until the first lock attempt fires (covers any
        // Date.now() calls made before the retry loop, e.g. identity
        // resolution), THEN pinned to exactly the deadline — an exact
        // millisecond match on every subsequent check.
        let lockAttempted = false;
        const dateNowSpy = vi
          .spyOn(Date, 'now')
          .mockImplementation(() => (lockAttempted ? base + lockRetryBudgetMs : base));
        const originalWriteExclusive = ctx.fs.writeExclusive.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          if (path === lockPath) lockAttempted = true;
          return originalWriteExclusive(path, data);
        });
        const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

        try {
          // Act
          await expectReftableLocked(() =>
            applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
          );

          // Assert — a strictly-greater-than check would not fire on an exact
          // match, falling through to a jittered sleep first.
          expect(setTimeoutSpy).not.toHaveBeenCalled();
        } finally {
          dateNowSpy.mockRestore();
          setTimeoutSpy.mockRestore();
        }
      }, 2000);
    });
  });

  describe('Given a non-FILE_NOT_FOUND fault reading tables.list before a write', () => {
    describe('When a transaction reads the fresh stack', () => {
      it('Then the fault propagates rather than degrading to an empty stack', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const listPath = tablesListPath(ctx.layout.gitDir);
        const fault = new Error('synthetic tables.list read fault');
        const original = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === listPath) throw fault;
          return original(path);
        });

        // Act + Assert
        await expect(
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
        ).rejects.toBe(fault);
      });
    });
  });

  describe('Given a non-FILE_NOT_FOUND fault reading tables.list during packRefs', () => {
    describe('When packRefs compacts the whole stack', () => {
      it('Then the fault propagates rather than degrading to an empty table list', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bytes = await buildFixtureTable(ctx, [liveRef('refs/heads/a', 1, 1)], [], 1n, 1n);
        await writeReftableFiles(ctx, dir, [{ name: 'a.ref', bytes }]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const fault = new Error('synthetic tables.list read fault');
        let callCount = 0;
        const original = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === listPath) {
            callCount += 1;
            if (callCount === 1) throw fault;
          }
          return original(path);
        });

        // Act + Assert
        await expect(packReftableStack(ctx, ctx.layout.gitDir)).rejects.toBe(fault);
      });
    });
  });

  describe('Given a FILE_NOT_FOUND reading tables.list during auto-compaction sizing, after the write itself already committed', () => {
    describe('When a second transaction commits', () => {
      it('Then it degrades to an empty table list rather than refusing the whole write', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        let callCount = 0;
        const original = ctx.fs.readUtf8.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === listPath) {
            callCount += 1;
            if (callCount === 2) throw new TsgitError({ code: 'FILE_NOT_FOUND', path: listPath });
          }
          return original(path);
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/b'), id: oid(0x02) },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/b'))).toEqual({
          kind: 'direct',
          id: oid(0x02),
        });
      });
    });
  });

  describe.each(PROBE_CALLS)(
    'Given a table another writer removed before the compaction probe calls %s on it',
    (call) => {
      describe('When a second transaction commits', () => {
        it('Then the call resolves and the pass leaves the stack as it is', async () => {
          // Arrange
          const { ctx, olderName } = await stackWhoseProbeFails(
            call,
            (path) => new TsgitError({ code: 'FILE_NOT_FOUND', path }),
          );

          // Act
          await commitSecondRef(ctx);

          // Assert
          vi.restoreAllMocks();
          const store = createReftableRefStore(ctx);
          expect(await store.resolveDirect(ref('refs/heads/b'))).toEqual({
            kind: 'direct',
            id: oid(0x02),
          });
          const names = (await ctx.fs.readUtf8(tablesListPath(ctx.layout.gitDir)))
            .trim()
            .split('\n');
          expect(names).toHaveLength(2);
          expect(names[0]).toBe(olderName);
        });
      });
    },
  );

  describe.each(PROBE_CALLS)(
    'Given a table the compaction probe may not read when it calls %s on it',
    (call) => {
      describe('When a second transaction commits', () => {
        it('Then the fault rejects the call', async () => {
          // Arrange
          const { ctx, olderPath } = await stackWhoseProbeFails(
            call,
            (path) => new TsgitError({ code: 'PERMISSION_DENIED', path }),
          );

          // Act
          const result = await refusalOf(() => commitSecondRef(ctx));

          // Assert
          expect(result).toEqual({ code: 'PERMISSION_DENIED', path: olderPath });
        });
      });
    },
  );

  describe('Given a stack with a peeled (annotated-tag) ref record', () => {
    describe('When an update carries a mismatched expected id', () => {
      it('Then the CAS check reads the peeled record’s own id as the actual value, not absent', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const tagId = oid(0x01);
        const peeledId = oid(0x02);
        const peeledRecord: ReftableRefRecord = {
          name: ref('refs/tags/v1'),
          updateIndex: 1n,
          value: { kind: 'peeled', id: tagId, peeled: peeledId },
        };
        const bytes = await buildFixtureTable(ctx, [peeledRecord], [], 1n, 1n);
        await writeReftableFiles(ctx, dir, [{ name: 'tags.ref', bytes }]);

        // Act
        let caught: unknown;
        try {
          await applyReftableUpdates(ctx, [
            { kind: 'set', name: ref('refs/tags/v1'), id: oid(0x03), expected: oid(0x99) },
          ]);
        } catch (err) {
          caught = err;
        }
        if (caught === undefined) expect.unreachable('expected REF_UPDATE_CONFLICT');

        // Assert
        const data = (caught as TsgitError).data;
        if (data.code !== 'REF_UPDATE_CONFLICT')
          expect.fail(`expected REF_UPDATE_CONFLICT, got ${data.code}`);
        expect(data.actual).toBe(tagId);
      });
    });
  });

  describe('Given an existing ref and a delete update carrying a mismatched expected', () => {
    describe('When the transaction is applied', () => {
      it('Then a delete also refuses on an expected mismatch, not only a set', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Act
        let caught: unknown;
        try {
          await applyReftableUpdates(ctx, [
            { kind: 'delete', name: ref('refs/heads/a'), expected: oid(0x99) },
          ]);
        } catch (err) {
          caught = err;
        }
        if (caught === undefined) expect.unreachable('expected REF_UPDATE_CONFLICT');

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('REF_UPDATE_CONFLICT');
      });
    });
  });

  describe('Given an existing ref and a setSymbolic update carrying a mismatched expected', () => {
    describe('When the transaction is applied', () => {
      it('Then a setSymbolic also refuses on an expected mismatch', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Act
        let caught: unknown;
        try {
          await applyReftableUpdates(ctx, [
            {
              kind: 'setSymbolic',
              name: ref('refs/heads/a'),
              target: ref('refs/heads/main'),
              expected: oid(0x99),
            },
          ]);
        } catch (err) {
          caught = err;
        }
        if (caught === undefined) expect.unreachable('expected REF_UPDATE_CONFLICT');

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('REF_UPDATE_CONFLICT');
      });
    });
  });

  describe('Given three refs committed in reverse alphabetical order', () => {
    describe('When the transaction commits', () => {
      it('Then the written table lists them in ascending byte order', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/c'), id: oid(3) },
          { kind: 'set', name: ref('refs/heads/a'), id: oid(1) },
          { kind: 'set', name: ref('refs/heads/b'), id: oid(2) },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        const names = [...iterateReftableRefs(stack.tables[0]!)].map((r) => r.name);
        expect(names).toEqual(['refs/heads/a', 'refs/heads/b', 'refs/heads/c']);
      });
    });
  });

  describe('Given a reflogReplace with three entries submitted oldest-to-newest', () => {
    describe('When the transaction commits', () => {
      it('Then the table lists them index-DESCENDING, reversing the submission order', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const name = ref('refs/heads/topic');
        const identity: AuthorIdentity = {
          name: 'Ada',
          email: 'ada@example.com',
          timestamp: 1_700_000_000,
          timezoneOffset: '+0000',
        };
        const entries: ReflogEntry[] = [0, 1, 2].map((i) => ({
          oldId: oid(i),
          newId: oid(i + 1),
          identity,
          message: `e${i}`,
        }));

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'reflogReplace', name, entries }]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        const logs = [...iterateReftableLogs(stack.tables[0]!)].filter((l) => l.name === name);
        const messages = logs.map((l) => (l.entry.kind === 'entry' ? l.entry.message.trim() : 'x'));
        expect(messages).toEqual(['e2', 'e1', 'e0']);
      });
    });
  });

  describe('Given one transaction logging two ref names submitted in descending order', () => {
    describe('When the transaction commits', () => {
      it('Then the table lists their log records in ascending name order', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: ref('refs/heads/b'),
            id: oid(2),
            reflog: { oldId: oid(0), newId: oid(2), message: 'b', unconditional: true },
          },
          {
            kind: 'set',
            name: ref('refs/heads/a'),
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'a', unconditional: true },
          },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        const logs = [...iterateReftableLogs(stack.tables[0]!)];
        expect(logs.map((l) => l.name)).toEqual([ref('refs/heads/a'), ref('refs/heads/b')]);
      });
    });
  });

  describe('Given the same (name, update_index) log key recurring in an older and a newer table', () => {
    describe('When a multi-name batch queries loggability', () => {
      it('Then the newest table’s record decides the verdict, not iteration order', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const dup = ref('refs/tags/dup');
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/tags/dup', 1, 1)],
          [liveLog('refs/tags/dup', 1, 'stale duplicate')],
          1n,
          1n,
        );
        const newBytes = await buildFixtureTable(
          ctx,
          [tombstoneRef('refs/tags/dup', 2)],
          [tombstoneLog('refs/tags/dup', 1)],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'old.ref', bytes: oldBytes },
          { name: 'new.ref', bytes: newBytes },
        ]);

        // Act — re-create `dup` without an unconditional reflog, alongside an
        // unrelated fresh name so the batch's candidate set has size > 1.
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: dup,
            id: oid(3),
            reflog: { oldId: oid(0), newId: oid(3), message: 'recreated' },
          },
          {
            kind: 'set',
            name: ref('refs/tags/fresh'),
            id: oid(9),
            reflog: { oldId: oid(0), newId: oid(9), message: 'fresh' },
          },
        ]);

        // Assert — the newest table's record at that key is a tombstone, so
        // `dup` must NOT be treated as loggable from stale history.
        const stack = await loadReftableStack(ctx, dir);
        const allLogs = stack.tables.flatMap((t) => [...iterateReftableLogs(t)]);
        const recreated = allLogs.filter(
          (l) => l.name === dup && l.entry.kind === 'entry' && l.entry.message === 'recreated',
        );
        expect(recreated).toHaveLength(0);
      });
    });
  });

  describe('Given two ref names with prior reflog history in different tables', () => {
    describe('When one transaction batches non-unconditional reflog entries for both', () => {
      it('Then both names — not only the newest table’s — are recognised as loggable', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/tags/old', 1, 1)],
          [liveLog('refs/tags/old', 1, 'old created')],
          1n,
          1n,
        );
        const newBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/tags/new', 2, 2)],
          [liveLog('refs/tags/new', 2, 'new created')],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'old.ref', bytes: oldBytes },
          { name: 'new.ref', bytes: newBytes },
        ]);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: ref('refs/tags/old'),
            id: oid(3),
            reflog: { oldId: oid(1), newId: oid(3), message: 'old moved' },
          },
          {
            kind: 'set',
            name: ref('refs/tags/new'),
            id: oid(4),
            reflog: { oldId: oid(2), newId: oid(4), message: 'new moved' },
          },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(ref('refs/tags/old'))).toHaveLength(2);
        expect(await store.readReflog(ref('refs/tags/new'))).toHaveLength(2);
      });
    });
  });

  describe('Given a name whose only log history anywhere in the stack is a tombstone, batched with a second candidate', () => {
    describe('When the transaction commits with a non-unconditional reflog', () => {
      it('Then a deletion is never counted as live — no new entry is appended for it', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const doomed = ref('refs/tags/doomed');
        const bytes = await buildFixtureTable(
          ctx,
          [tombstoneRef('refs/tags/doomed', 1)],
          [tombstoneLog('refs/tags/doomed', 1)],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'doomed.ref', bytes }]);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name: doomed,
            id: oid(2),
            reflog: { oldId: oid(0), newId: oid(2), message: 'recreated' },
          },
          {
            kind: 'set',
            name: ref('refs/tags/fresh'),
            id: oid(9),
            reflog: { oldId: oid(0), newId: oid(9), message: 'fresh with no history either' },
          },
        ]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        const allLogs = stack.tables.flatMap((t) => [...iterateReftableLogs(t)]);
        const recreated = allLogs.filter((l) => l.name === doomed && l.entry.kind === 'entry');
        expect(recreated).toHaveLength(0);
      });
    });
  });

  describe('Given a single ref with live reflog history, updated alone with a non-unconditional reflog', () => {
    describe('When the transaction commits', () => {
      it('Then the single-candidate lookup finds the live history and appends a new entry', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const name = ref('refs/tags/solo');
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(1),
            reflog: { oldId: oid(0), newId: oid(1), message: 'created', unconditional: true },
          },
        ]);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'set',
            name,
            id: oid(2),
            reflog: { oldId: oid(1), newId: oid(2), message: 'moved' },
          },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.readReflog(name)).toHaveLength(2);
      });
    });
  });

  describe('Given a ref with two prior reflog entries, replaced by two new entries in one transaction', () => {
    describe('When the transaction commits', () => {
      it('Then the table header bounds span from the oldest tombstoned index to the newest replacement index', async () => {
        // Arrange — the prior history is seeded as a fixture (not through two
        // separate `applyReftableUpdates` calls) alongside a large filler
        // table: both keep this write's own new table from qualifying for
        // an immediate auto-compaction merge, which would otherwise recompute
        // the header bounds via `mergeSegment`'s own path instead of
        // `boundingIndices`.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const name = ref('refs/heads/topic');
        // The prior history sits INSIDE the large filler table (not a
        // second small table of its own) — a small sibling would qualify
        // for an immediate merge with the write's own new table, and a
        // merged table's bounds come from `mergeSegment`'s own header
        // extraction, not from `boundingIndices` at all.
        const bigBytes = await buildFixtureTable(
          ctx,
          [...fillerRefs(50, 1), liveRef('refs/heads/topic', 1, 1)],
          [liveLog('refs/heads/topic', 1, 'a')],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'big.ref', bytes: bigBytes }]);
        const identity: AuthorIdentity = {
          name: 'Ada',
          email: 'ada@example.com',
          timestamp: 1_700_000_000,
          timezoneOffset: '+0000',
        };
        const entries: ReflogEntry[] = [
          { oldId: oid(1), newId: oid(2), identity, message: 'r0' },
          { oldId: oid(2), newId: oid(3), identity, message: 'r1' },
        ];

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'reflogReplace', name, entries }]);

        // Assert — the reflogReplace's own new base index is 2 (the batch's
        // updateIndex); the one tombstoned prior entry sits at index 1,
        // below it.
        const stack = await loadReftableStack(ctx, dir);
        const newest = stack.tables[stack.tables.length - 1]!;
        expect(newest.header.minUpdateIndex).toBe(1n);
        expect(newest.header.maxUpdateIndex).toBe(3n);
      });
    });
  });

  describe('Given the temp table write fails with a non-collision fault', () => {
    describe('When a transaction commits', () => {
      it('Then the fault propagates rather than being retried as a name collision', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const fault = new Error('synthetic disk fault writing the temp table');
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(
          async (path: string, data: Uint8Array) => {
            if (path.endsWith('.temp')) throw fault;
            return original(path, data);
          },
        );

        // Act + Assert
        await expect(
          applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) }]),
        ).rejects.toBe(fault);
      }, 2000);
    });
  });

  describe('Given a genuine temp table name collision on the very first attempt', () => {
    describe('When a transaction commits', () => {
      it('Then it retries with a freshly-drawn random suffix rather than refusing', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        let collided = false;
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(
          async (path: string, data: Uint8Array) => {
            if (!collided && path.endsWith('.temp')) {
              collided = true;
              throw new TsgitError({ code: 'FILE_EXISTS', path });
            }
            return original(path, data);
          },
        );

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/a'), id: oid(0x01) },
        ]);

        // Assert
        const store = createReftableRefStore(ctx);
        expect(await store.resolveDirect(ref('refs/heads/a'))).toEqual({
          kind: 'direct',
          id: oid(0x01),
        });
      });
    });
  });

  describe('Given a context configured for the SHA-256 object format', () => {
    describe('When a transaction commits', () => {
      it('Then the written table header encodes hashId s256, not the sha1 default', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext({ algorithm: 'sha256' }));
        const dir = commonReftableDir(ctx);
        const sha256Id = ObjectId.fromRaw(new Uint8Array(32).fill(7));

        // Act
        await applyReftableUpdates(ctx, [{ kind: 'set', name: ref('refs/heads/a'), id: sha256Id }]);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables[0]!.header.hashId).toBe('s256');
      });
    });
  });

  describe('Given a transaction with enough refs to warrant a ref index', () => {
    describe('When the table is written', () => {
      it('Then the ref index is present — indexObjects stays enabled', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const updates = Array.from({ length: 2000 }, (_, i) => ({
          kind: 'set' as const,
          name: ref(`refs/heads/filler${String(i).padStart(4, '0')}`),
          id: oid((i % 250) + 1),
        }));

        // Act
        await applyReftableUpdates(ctx, updates);

        // Assert
        const stack = await loadReftableStack(ctx, dir);
        expect(stack.tables[0]!.footer.refIndexPosition).toBeGreaterThan(0);
      });
    });
  });

  describe('Given a reflogOnly update whose target has no history and no unconditional flag', () => {
    describe('When the transaction commits', () => {
      it('Then no table is written at all — an inactive write is skipped entirely', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);

        // Act
        await applyReftableUpdates(ctx, [
          {
            kind: 'reflogOnly',
            name: ref('refs/tags/never-logged'),
            reflog: { oldId: oid(0), newId: oid(1), message: 'ignored' },
          },
        ]);

        // Assert
        const entries = await ctx.fs.readdir(dir).catch(() => []);
        expect(entries.filter((e) => e.name.endsWith('.ref'))).toEqual([]);
      });
    });
  });

  describe('Given one transaction spanning an inactive common-stack write and an active worktree write', () => {
    describe('When the transaction commits', () => {
      it('Then only the active worktree stack gets a table — the inactive common write is not written empty', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const worktreeCtx = asWorktreeChild(mainCtx);
        const commonDir = commonReftableDir(mainCtx);

        // Act
        await applyReftableUpdates(worktreeCtx, [
          {
            kind: 'reflogOnly',
            name: ref('refs/tags/never-logged'),
            reflog: { oldId: oid(0), newId: oid(1), message: 'ignored' },
          },
          { kind: 'set', name: ref('refs/bisect/bad'), id: oid(2) },
        ]);

        // Assert
        const commonEntries = await mainCtx.fs.readdir(commonDir);
        expect(commonEntries.filter((e) => e.name.endsWith('.ref'))).toEqual([]);
        const store = createReftableRefStore(worktreeCtx);
        expect(await store.resolveDirect(ref('refs/bisect/bad'))).toEqual({
          kind: 'direct',
          id: oid(2),
        });
      });
    });
  });

  describe('Given a compaction whose probed stack sees a same-length name list changed at only its middle position', () => {
    describe('When packRefs re-verifies before merging', () => {
      it('Then the compaction still aborts — a match at the other two positions is not mistaken for the whole list matching', async () => {
        // Arrange — `packReftableStack` always targets segment [0, n) (the
        // whole stack), unlike auto-compaction's own geometric pick, so the
        // set of tables being merged is deterministic here.
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const t1 = await buildFixtureTable(ctx, [liveRef('refs/heads/t1', 1, 1)], [], 1n, 1n);
        const t2 = await buildFixtureTable(ctx, [liveRef('refs/heads/t2', 2, 2)], [], 2n, 2n);
        const t3 = await buildFixtureTable(ctx, [liveRef('refs/heads/t3', 3, 3)], [], 3n, 3n);
        await writeReftableFiles(ctx, dir, [
          { name: 't1.ref', bytes: t1 },
          { name: 't2.ref', bytes: t2 },
          { name: 't3.ref', bytes: t3 },
        ]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        let tempWritten = false;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          const result = await original(path, data);
          if (!tempWritten && path.endsWith('.temp')) {
            tempWritten = true;
            // Only the MIDDLE name changes; the first and last still match
            // at their own positions — a `.some` match at either of those
            // would wrongly read as "the whole list still matches".
            await ctx.fs.writeUtf8(listPath, 't1.ref\nintruder.ref\nt3.ref\n');
          }
          return result;
        });

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — the injected list is left untouched; a merged table would
        // have been spliced in had the re-verification wrongly passed.
        const namesAfter = (await ctx.fs.readUtf8(listPath)).trim().split('\n');
        expect(namesAfter).toEqual(['t1.ref', 'intruder.ref', 't3.ref']);
      });
    });
  });

  describe('Given two tables that both qualify for a whole-stack pack, with the table-lock removals observed', () => {
    describe('When packRefs compacts the stack', () => {
      it('Then every locked table’s own lock is released by the end', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const t1 = await buildFixtureTable(ctx, [liveRef('refs/heads/t1', 1, 1)], [], 1n, 1n);
        const t2 = await buildFixtureTable(ctx, [liveRef('refs/heads/t2', 2, 2)], [], 2n, 2n);
        await writeReftableFiles(ctx, dir, [
          { name: 't1.ref', bytes: t1 },
          { name: 't2.ref', bytes: t2 },
        ]);
        const rmSpy = vi.spyOn(ctx.fs, 'rm');

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — both original tables' own lock paths must have been
        // acquired (implied by removal) and released; a dropped push or an
        // emptied lock-path array would leave one, or both, still present.
        const lockRemovals = rmSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path.endsWith('.ref.lock'));
        expect(new Set(lockRemovals)).toEqual(
          new Set([
            reftableTableLockPath(ctx.layout.gitDir, 't1.ref'),
            reftableTableLockPath(ctx.layout.gitDir, 't2.ref'),
          ]),
        );
        expect(await ctx.fs.exists(reftableTableLockPath(ctx.layout.gitDir, 't1.ref'))).toBe(false);
        expect(await ctx.fs.exists(reftableTableLockPath(ctx.layout.gitDir, 't2.ref'))).toBe(false);
      });
    });
  });

  describe('Given the locked table’s own name entirely disappears from tables.list before compaction re-verifies', () => {
    describe('When a transaction commits', () => {
      it('Then the compaction aborts instead of splicing at a not-found index', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const t1 = await buildFixtureTable(ctx, [liveRef('refs/heads/t1', 1, 1)], [], 1n, 1n);
        const t2 = await buildFixtureTable(ctx, [liveRef('refs/heads/t2', 2, 2)], [], 2n, 2n);
        await writeReftableFiles(ctx, dir, [
          { name: 't1.ref', bytes: t1 },
          { name: 't2.ref', bytes: t2 },
        ]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        let tempWrites = 0;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          const result = await original(path, data);
          if (path.endsWith('.temp')) {
            tempWrites += 1;
            if (tempWrites === 2) {
              await ctx.fs.writeUtf8(listPath, 'unrelated.ref\n');
            }
          }
          return result;
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(3) },
        ]);

        // Assert — a concurrent writer's own rewrite (simulated here by the
        // injected `unrelated.ref` marker) must be left exactly as it was:
        // the merged temp table must not have been spliced into a list that
        // no longer names any of the tables it merged.
        const namesAfter = (await ctx.fs.readUtf8(listPath)).trim().split('\n');
        expect(namesAfter).toEqual(['unrelated.ref']);
      });
    });
  });

  describe('Given tables.list changes between compaction planning and re-verifying, with the lock path observed', () => {
    describe('When a transaction commits', () => {
      it('Then the aborted compaction still releases its own list-lock', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'old.ref', bytes: oldBytes }]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const lockPath = tablesListLockPath(ctx.layout.gitDir);
        const original = ctx.fs.writeExclusive.bind(ctx.fs);
        let tempWrites = 0;
        vi.spyOn(ctx.fs, 'writeExclusive').mockImplementation(async (path: string, data) => {
          const result = await original(path, data);
          if (path.endsWith('.temp')) {
            tempWrites += 1;
            if (tempWrites === 2) {
              const names = (await ctx.fs.readUtf8(listPath)).trim().split('\n');
              await ctx.fs.writeUtf8(
                listPath,
                [...names]
                  .reverse()
                  .map((n) => `${n}\n`)
                  .join(''),
              );
            }
          }
          return result;
        });

        // Act
        await applyReftableUpdates(ctx, [
          { kind: 'set', name: ref('refs/heads/newRef'), id: oid(2) },
        ]);

        // Assert
        expect(await ctx.fs.exists(lockPath)).toBe(false);
      });
    });
  });

  describe('Given a reftable stack with a single table', () => {
    describe('When packRefs compacts the whole stack', () => {
      it('Then it never acquires the list lock for compaction — fewer than two tables has nothing to compact', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const bytes = await buildFixtureTable(ctx, [liveRef('refs/heads/only', 1, 1)], [], 1n, 1n);
        await writeReftableFiles(ctx, dir, [{ name: 'only.ref', bytes }]);
        const listLockPath = tablesListLockPath(ctx.layout.gitDir);
        const writeExclusiveSpy = vi.spyOn(ctx.fs, 'writeExclusive');

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert — `sweepOrphanTables` legitimately acquires this lock once
        // of its own; compaction planning must not add a second, wasted
        // acquisition for a stack too small to compact.
        const listLockAttempts = writeExclusiveSpy.mock.calls.filter(
          ([path]) => path === listLockPath,
        );
        expect(listLockAttempts).toHaveLength(1);
      });
    });
  });

  describe('Given a Context whose stack memo was primed before packRefs compacts', () => {
    describe('When packRefs runs and a same-key mtime collision is forced', () => {
      it('Then the per-Context stack memo is invalidated after packRefs, not only after a plain write', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const oldBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/old', 1, 1)],
          [],
          1n,
          1n,
        );
        const newBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/other', 2, 2)],
          [],
          2n,
          2n,
        );
        await writeReftableFiles(ctx, dir, [
          { name: 'old.ref', bytes: oldBytes },
          { name: 'other.ref', bytes: newBytes },
        ]);
        const listPath = tablesListPath(ctx.layout.gitDir);
        const fixedStat = await ctx.fs.stat(listPath);
        const originalStat = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path: string) =>
          path === listPath ? fixedStat : originalStat(path),
        );
        const primed = await loadReftableStack(ctx, dir);
        expect(primed.tables).toHaveLength(2);

        // Act
        await packReftableStack(ctx, ctx.layout.gitDir);
        const reloaded = await loadReftableStack(ctx, dir);

        // Assert
        expect(reloaded.tables).toHaveLength(1);
      });
    });
  });

  describe('Given an orphan .ref file and a held table lock, simulating a possible mid-flight compaction', () => {
    describe('When packRefs sweeps orphans', () => {
      it('Then the orphan .ref is still removed — only .temp files are held back', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const dir = commonReftableDir(ctx);
        const keptBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/kept', 1, 1)],
          [],
          1n,
          1n,
        );
        await writeReftableFiles(ctx, dir, [{ name: 'kept.ref', bytes: keptBytes }]);
        const orphanBytes = await buildFixtureTable(
          ctx,
          [liveRef('refs/heads/orphan', 2, 2)],
          [],
          2n,
          2n,
        );
        await ctx.fs.write(`${dir}/orphan.ref`, orphanBytes);
        await ctx.fs.writeExclusive(
          reftableTableLockPath(ctx.layout.gitDir, 'somewhere.ref'),
          new Uint8Array(0),
        );

        // Act
        const result = await packReftableStack(ctx, ctx.layout.gitDir);

        // Assert
        const entries = (await ctx.fs.readdir(dir)).map((e) => e.name);
        expect(entries).not.toContain('orphan.ref');
        expect(result.removedOrphanCount).toBe(1);
      });
    });
  });

  describe('Given a transaction with updates for a linked worktree only, none for the common stack', () => {
    describe('When the transaction commits', () => {
      it('Then the common stack is never locked at all — an empty bucket is filtered before acquiring anything', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const worktreeCtx = asWorktreeChild(mainCtx);
        const commonLockPath = tablesListLockPath(mainCtx.layout.gitDir);
        const writeExclusiveSpy = vi.spyOn(mainCtx.fs, 'writeExclusive');

        // Act
        await applyReftableUpdates(worktreeCtx, [
          { kind: 'set', name: ref('refs/bisect/bad'), id: oid(0x02) },
        ]);

        // Assert
        const commonLockAttempts = writeExclusiveSpy.mock.calls.filter(
          ([path]) => path === commonLockPath,
        );
        expect(commonLockAttempts).toEqual([]);
      });
    });
  });

  describe('Given a two-stack transaction that fails after acquiring both locks, with lock removals observed', () => {
    describe('When the transaction fails before committing', () => {
      it('Then both locks release in reverse acquisition order — worktree first, then common', async () => {
        // Arrange
        const mainCtx = withReftableStorage(createMemoryContext());
        const worktreeCtx = asWorktreeChild(mainCtx);
        const commonLockPath = tablesListLockPath(mainCtx.layout.gitDir);
        const worktreeLockPath = tablesListLockPath(worktreeCtx.layout.gitDir);
        const fault = new Error('synthetic failure after both locks acquired');
        const originalRead = mainCtx.fs.readUtf8.bind(mainCtx.fs);
        vi.spyOn(mainCtx.fs, 'readUtf8').mockImplementation(async (path: string) => {
          if (path === tablesListPath(worktreeCtx.layout.gitDir)) throw fault;
          return originalRead(path);
        });
        const rmSpy = vi.spyOn(mainCtx.fs, 'rm');

        // Act
        await expect(
          applyReftableUpdates(worktreeCtx, [
            { kind: 'set', name: ref('refs/heads/shared'), id: oid(1) },
            { kind: 'set', name: ref('refs/bisect/bad'), id: oid(2) },
          ]),
        ).rejects.toBe(fault);

        // Assert
        const lockRemovals = rmSpy.mock.calls
          .map(([path]) => path as string)
          .filter((path) => path === commonLockPath || path === worktreeLockPath);
        expect(lockRemovals).toEqual([worktreeLockPath, commonLockPath]);
      });
    });
  });

  describe('Given two branch names whose byte order and `<` order differ', () => {
    const wideA = ref('refs/heads/\uFF21');
    const emoji = ref('refs/heads/\u{1F600}');
    const setBoth = async (ctx: Context): Promise<void> => {
      await applyReftableUpdates(ctx, [
        { kind: 'set', name: emoji, id: oid(0x02) },
        { kind: 'set', name: wideA, id: oid(0x01) },
      ]);
    };

    describe('When one transaction sets both', () => {
      it('Then the table it writes iterates them in byte order and answers each', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const sut = setBoth;

        // Act
        await sut(ctx);

        // Assert
        const stack = await loadReftableStack(ctx, commonReftableDir(ctx));
        const names = [...iterateReftableRefs(stack.tables[0]!)].map((record) => record.name);
        const store = createReftableRefStore(ctx);
        expect(names).toEqual([wideA, emoji]);
        expect(await store.resolveDirect(wideA)).toEqual({ kind: 'direct', id: oid(0x01) });
        expect(await store.resolveDirect(emoji)).toEqual({ kind: 'direct', id: oid(0x02) });
      });
    });

    describe('When listRefNames runs on the reftable store', () => {
      it('Then the names come in byte order', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        await setBoth(ctx);
        const sut = createReftableRefStore(ctx);

        // Act
        const result = await sut.listRefNames();

        // Assert
        expect(result).toEqual([wideA, emoji]);
      });
    });
  });

  describe('Given an empty update list', () => {
    describe('When applyReftableUpdates is called', () => {
      it('Then it returns immediately without resolving reflog identity or touching the filesystem', async () => {
        // Arrange
        const ctx = withReftableStorage(createMemoryContext());
        const readUtf8Spy = vi.spyOn(ctx.fs, 'readUtf8');

        // Act
        await applyReftableUpdates(ctx, []);

        // Assert
        expect(readUtf8Spy).not.toHaveBeenCalled();
      });
    });
  });
});
