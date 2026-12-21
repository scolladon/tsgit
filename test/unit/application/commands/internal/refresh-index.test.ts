import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  commitIfRefreshed,
  refreshAndWriteIndex,
  refreshedIndex,
  refreshIndexIfChanged,
  updateIndexIfAble,
} from '../../../../../src/application/commands/internal/refresh-index.js';
import { acquireIndexLock } from '../../../../../src/application/primitives/internal/index-lock.js';
import { readIndex } from '../../../../../src/application/primitives/read-index.js';
import type { IndexEntry, IndexEntryFlags } from '../../../../../src/domain/git-index/index.js';
import type { AuthorIdentity, FilePath } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};
const T0 = 1_700_000_000_000;
const LATER_MS = 10_000;
const CLOCK = { toFake: ['Date' as const] };

afterEach(() => {
  vi.useRealTimers();
});

const write = (ctx: Context, path: string, content: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

const committedRepo = async (): Promise<Context> => {
  vi.useFakeTimers(CLOCK);
  vi.setSystemTime(T0);
  const ctx = createMemoryContext();
  await init(ctx);
  await write(ctx, 'f', 'v1\n');
  await add(ctx, ['f']);
  await commit(ctx, { message: 'base', author: AUTHOR, committer: AUTHOR });
  return ctx;
};

const entryF = async (ctx: Context): Promise<IndexEntry> => {
  const found = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
  if (found === undefined) throw new Error('f is not tracked');
  return found;
};

const flagF = async (ctx: Context, flags: Partial<IndexEntryFlags>): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const entries = (await readIndex(ctx)).entries.map((e) =>
      e.path === 'f' ? { ...e, flags: { ...e.flags, ...flags } } : e,
    );
    await lock.commit(entries, 'update');
  } finally {
    await lock.release();
  }
};

const touchF = async (ctx: Context, content = 'v1\n'): Promise<void> => {
  vi.setSystemTime(T0 + LATER_MS);
  await write(ctx, 'f', content);
};

describe('Given a tracked file rewritten with the same bytes later', () => {
  describe('When the index is refreshed', () => {
    it('Then the index records its new stat', async () => {
      // Arrange
      const ctx = await committedRepo();
      const before = await entryF(ctx);
      await touchF(ctx);

      // Act
      const sut = refreshAndWriteIndex;
      await sut(ctx);

      // Assert
      const after = await entryF(ctx);
      expect(after.mtimeSeconds).toBeGreaterThan(before.mtimeSeconds);
      expect(after.id).toBe(before.id);
    });
  });
});

describe('Given nothing drifted', () => {
  describe('When the index is refreshed', () => {
    it('Then the index file is rewritten with the same bytes as git does', async () => {
      // Arrange
      const ctx = await committedRepo();
      vi.setSystemTime(T0 + LATER_MS);
      const indexPath = `${ctx.layout.gitDir}/index`;
      const bytes = await ctx.fs.read(indexPath);
      const mtime = (await ctx.fs.stat(indexPath)).mtimeMs;

      // Act
      const sut = refreshAndWriteIndex;
      await sut(ctx);

      // Assert
      expect(await ctx.fs.read(indexPath)).toEqual(bytes);
      expect((await ctx.fs.stat(indexPath)).mtimeMs).toBeGreaterThan(mtime);
    });
  });
});

describe('Given a tracked file whose index stat stays stale', () => {
  describe.each([
    ['a content-dirty file', async (ctx: Context) => touchF(ctx, 'edited\n'), {}],
    ['an assume-unchanged file', async (ctx: Context) => touchF(ctx), { assumeValid: true }],
    ['a skip-worktree file', async (ctx: Context) => touchF(ctx), { skipWorktree: true }],
  ])('When the index is refreshed over %s', (_name, drift, flags) => {
    it('Then the entry keeps its recorded stat', async () => {
      // Arrange
      const ctx = await committedRepo();
      await flagF(ctx, flags);
      const before = await entryF(ctx);
      await drift(ctx);

      // Act
      const sut = refreshAndWriteIndex;
      await sut(ctx);

      // Assert
      expect(await entryF(ctx)).toEqual(before);
    });
  });
});

const entryFIn = (index: { readonly entries: ReadonlyArray<IndexEntry> }): IndexEntry => {
  const found = index.entries.find((e) => e.path === 'f');
  if (found === undefined) throw new Error('f is not tracked');
  return found;
};

describe('Given a touched clean tracked file', () => {
  describe('When the refreshed index is computed', () => {
    it('Then the returned index carries the new stat, the file is verified and the disk index is untouched', async () => {
      // Arrange
      const ctx = await committedRepo();
      const read = await readIndex(ctx);
      await touchF(ctx);

      // Act
      const result = await refreshedIndex(ctx, read);

      // Assert
      expect(entryFIn(result.currentIndex).mtimeSeconds).toBeGreaterThan(
        entryFIn(read).mtimeSeconds,
      );
      expect(result.refreshed.map((e) => e.path)).toEqual(['f']);
      expect(result.verified('f' as FilePath)).toBe(true);
      expect(await entryF(ctx)).toEqual(entryFIn(read));
    });
  });
});

describe('Given a tracked file whose stat stays stale in the refreshed index', () => {
  describe.each([
    ['a content-dirty file', async (ctx: Context) => touchF(ctx, 'edited\n'), {}],
    ['an assume-unchanged file', async (ctx: Context) => touchF(ctx), { assumeValid: true }],
    ['a skip-worktree file', async (ctx: Context) => touchF(ctx), { skipWorktree: true }],
  ])('When the refreshed index is computed over %s', (_name, drift, flags) => {
    it('Then the entry keeps its recorded stat and nothing is refreshed', async () => {
      // Arrange
      const ctx = await committedRepo();
      await flagF(ctx, flags);
      const read = await readIndex(ctx);
      await drift(ctx);

      // Act
      const result = await refreshedIndex(ctx, read);

      // Assert
      expect(entryFIn(result.currentIndex)).toEqual(entryFIn(read));
      expect(result.refreshed).toEqual([]);
    });
  });
});

const indexMtimeMs = async (ctx: Context): Promise<number> =>
  (await ctx.fs.lstat(`${ctx.layout.gitDir}/index`)).mtimeMs;

const lockExists = (ctx: Context): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`);

describe('Given f rewritten with the same bytes later', () => {
  describe('When the index is written if able with the lock and the refreshed entries', () => {
    it('Then f carries its new mtime and the lock is gone', async () => {
      // Arrange
      const ctx = await committedRepo();
      const before = await entryF(ctx);
      await touchF(ctx);
      const index = await readIndex(ctx);
      const { refreshed, verified } = await refreshedIndex(ctx, index);
      const lock = await acquireIndexLock(ctx);

      // Act
      const sut = updateIndexIfAble;
      await sut(lock, index, refreshed, verified);

      // Assert
      expect((await entryF(ctx)).mtimeSeconds).toBeGreaterThan(before.mtimeSeconds);
      expect(await lockExists(ctx)).toBe(false);
    });
  });
});

describe('Given f rewritten with the same bytes later and no racy entry', () => {
  describe('When the index is written if able with the lock and the refreshed entries', () => {
    it('Then f carries its new mtime', async () => {
      // Arrange — an index written after f leaves no entry racy
      const ctx = await committedRepo();
      vi.setSystemTime(T0 + 5_000);
      await flagF(ctx, {});
      const before = await entryF(ctx);
      await touchF(ctx);
      const index = await readIndex(ctx);
      const { refreshed, verified } = await refreshedIndex(ctx, index);
      const lock = await acquireIndexLock(ctx);

      // Act
      const sut = updateIndexIfAble;
      await sut(lock, index, refreshed, verified);

      // Assert
      expect((await entryF(ctx)).mtimeSeconds).toBeGreaterThan(before.mtimeSeconds);
    });
  });
});

describe('Given an entry racy against the index mtime and nothing refreshed', () => {
  describe('When the index is written if able', () => {
    it('Then the index file is rewritten', async () => {
      // Arrange
      vi.useFakeTimers(CLOCK);
      vi.setSystemTime(T0);
      const ctx = createMemoryContext();
      await init(ctx);
      await write(ctx, 'f', 'v1\n');
      await add(ctx, ['f']);
      const index = await readIndex(ctx);
      const { verified } = await refreshedIndex(ctx, index);
      const lock = await acquireIndexLock(ctx);
      vi.setSystemTime(T0 + 3_000);

      // Act
      const sut = updateIndexIfAble;
      await sut(lock, index, [], verified);

      // Assert
      expect(await indexMtimeMs(ctx)).toBe(T0 + 3_000);
      expect(await lockExists(ctx)).toBe(false);
    });
  });
});

describe('Given nothing drifted and no racy entry', () => {
  describe('When the index is written if able', () => {
    it('Then the index file keeps its mtime and the lock is gone', async () => {
      // Arrange
      const ctx = await committedRepo();
      vi.setSystemTime(T0 + 5_000);
      await flagF(ctx, {});
      const before = await indexMtimeMs(ctx);
      const index = await readIndex(ctx);
      const { verified } = await refreshedIndex(ctx, index);
      const lock = await acquireIndexLock(ctx);
      vi.setSystemTime(T0 + 9_000);

      // Act
      const sut = updateIndexIfAble;
      await sut(lock, index, [], verified);

      // Assert
      expect(await indexMtimeMs(ctx)).toBe(before);
      expect(await lockExists(ctx)).toBe(false);
    });
  });
});

describe('Given no lock and a refreshed entry', () => {
  describe('When the index is written if able', () => {
    it('Then the index is unchanged', async () => {
      // Arrange
      const ctx = await committedRepo();
      await touchF(ctx);
      const before = await entryF(ctx);
      const mtimeBefore = await indexMtimeMs(ctx);
      const index = await readIndex(ctx);
      const { refreshed, verified } = await refreshedIndex(ctx, index);

      // Act
      const sut = updateIndexIfAble;
      await sut(undefined, index, refreshed, verified);

      // Assert
      expect(refreshed).not.toHaveLength(0);
      expect(await entryF(ctx)).toEqual(before);
      expect(await indexMtimeMs(ctx)).toBe(mtimeBefore);
    });
  });
});

const INDEX_FILE = (ctx: Context): string => `${ctx.layout.gitDir}/index`;

describe('Given f drifted by a rewrite with the same bytes', () => {
  describe('When the index is refreshed if changed', () => {
    it('Then the index on disk carries the new mtime of f', async () => {
      // Arrange
      const ctx = await committedRepo();
      const before = await entryF(ctx);
      await touchF(ctx);

      // Act
      const sut = refreshIndexIfChanged;
      await sut(ctx);

      // Assert
      expect((await entryF(ctx)).mtimeSeconds).toBeGreaterThan(before.mtimeSeconds);
      expect(await lockExists(ctx)).toBe(false);
    });
  });
});

describe('Given nothing drifted but an entry racy against the index mtime', () => {
  describe('When the index is refreshed if changed', () => {
    it('Then the index file is not rewritten', async () => {
      // Arrange
      vi.useFakeTimers(CLOCK);
      vi.setSystemTime(T0);
      const ctx = createMemoryContext();
      await init(ctx);
      await write(ctx, 'f2', 'v1\n');
      await add(ctx, ['f2']);
      const bytes = await ctx.fs.read(INDEX_FILE(ctx));
      const mtime = await indexMtimeMs(ctx);
      vi.setSystemTime(T0 + 3_000);

      // Act
      const sut = refreshIndexIfChanged;
      await sut(ctx);

      // Assert
      expect(await ctx.fs.read(INDEX_FILE(ctx))).toEqual(bytes);
      expect(await indexMtimeMs(ctx)).toBe(mtime);
    });
  });
});

describe('Given the index lock held and f drifted', () => {
  describe('When the index is refreshed if changed', () => {
    it('Then it resolves, the index bytes are unchanged and the lock still exists', async () => {
      // Arrange
      const ctx = await committedRepo();
      await touchF(ctx);
      const bytes = await ctx.fs.read(INDEX_FILE(ctx));
      await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());

      // Act
      const sut = refreshIndexIfChanged;
      await sut(ctx);

      // Assert
      expect(await ctx.fs.read(INDEX_FILE(ctx))).toEqual(bytes);
      expect(await lockExists(ctx)).toBe(true);
    });
  });
});

describe('Given an unmerged index and f drifted', () => {
  describe('When the index is refreshed if changed', () => {
    it('Then f carries its new stat and x keeps its three stages', async () => {
      // Arrange
      const ctx = await committedRepo();
      const base = await entryF(ctx);
      const lock = await acquireIndexLock(ctx);
      const stages = ([1, 2, 3] as const).map(
        (stage): IndexEntry => ({
          ...base,
          path: 'x' as FilePath,
          flags: { ...base.flags, stage },
        }),
      );
      await lock.commit([...(await readIndex(ctx)).entries, ...stages], 'update');
      await lock.release();
      await touchF(ctx);

      // Act
      const sut = refreshIndexIfChanged;
      await sut(ctx);

      // Assert
      const entries = (await readIndex(ctx)).entries;
      expect((await entryF(ctx)).mtimeSeconds).toBeGreaterThan(base.mtimeSeconds);
      expect(entries.filter((e) => e.path === 'x').map((e) => e.flags.stage)).toEqual([1, 2, 3]);
    });
  });
});

describe('Given an empty refreshed list', () => {
  describe('When committed if refreshed with a held lock', () => {
    it('Then index.lock still exists until the caller releases it', async () => {
      // Arrange
      const ctx = await committedRepo();
      const index = await readIndex(ctx);
      const { verified } = await refreshedIndex(ctx, index);
      const lock = await acquireIndexLock(ctx);

      // Act
      const sut = commitIfRefreshed;
      await sut(lock, index, { refreshed: [], verified });

      // Assert
      expect(await lockExists(ctx)).toBe(true);
      await lock.release();
      expect(await lockExists(ctx)).toBe(false);
    });
  });
});
