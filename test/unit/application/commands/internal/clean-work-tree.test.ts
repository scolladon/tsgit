import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../../src/application/commands/add.js';
import { commit } from '../../../../../src/application/commands/commit.js';
import { init } from '../../../../../src/application/commands/init.js';
import {
  assertCleanIndex,
  assertCleanWorkTree,
  assertNoUnmergedEntries,
  cleanWorkTreePreflight,
  indexDifferences,
  stagedChangePaths,
  stagedGitlinkChanges,
  submoduleIgnoreModes,
  unstagedChangePaths,
} from '../../../../../src/application/commands/internal/clean-work-tree.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import * as trust from '../../../../../src/application/primitives/read-executable-bit-trust.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../../src/application/primitives/read-index.js';
import { MAX_GITMODULES_BYTES } from '../../../../../src/application/primitives/types.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../../src/application/primitives/write-tree.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { GitIndex, IndexEntry } from '../../../../../src/domain/git-index/index.js';
import { STAGE0_FLAGS, serializeIndex } from '../../../../../src/domain/git-index/index.js';
import { hexToBytes } from '../../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
} from '../../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../../src/ports/context.js';
import { withExecutableWorkFile } from '../../../support/executable-work-file.js';

const AUTHOR: AuthorIdentity = { name: 'T', email: 't@x', timestamp: 1, timezoneOffset: '+0000' };
const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

/** A clean repo with one committed file; returns ctx + the HEAD tree oid. */
const seedClean = async (
  name: string,
  content: string,
): Promise<{ ctx: Context; headTree: ObjectId }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(work(ctx, name), content);
  await add(ctx, [name]);
  const { tree } = await commit(ctx, { message: 'init', author: AUTHOR });
  return { ctx, headTree: tree };
};

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (err) {
    return (err as TsgitError).data.code;
  }
};

const stageEntry = (path: string, id: ObjectId, stage: 0 | 1 | 2 | 3): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: { ...STAGE0_FLAGS, stage },
  path: path as FilePath,
});

const writeFramedIndex = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  const index: GitIndex = { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) };
  const body = serializeIndex(index, ctx.hashConfig.digestLength);
  const trailer = hexToBytes(await ctx.hash.hashHex(body));
  const framed = new Uint8Array(body.length + 20);
  framed.set(body);
  framed.set(trailer, body.length);
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, framed);
};

const INDEX_HEADER_BYTES = 12;
const INDEX_COUNT_OFFSET = 8;

/** Writes `entries` in the order given: serializeIndex re-sorts, so each entry is serialized alone and spliced. */
const writeFramedIndexInGivenOrder = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  const bodies = entries.map((entry) =>
    serializeIndex(
      { version: 2, entries: [entry], extensions: [], trailerSha: new Uint8Array(0) },
      ctx.hashConfig.digestLength,
    ),
  );
  const records = bodies.map((body) => body.subarray(INDEX_HEADER_BYTES));
  const header = bodies[0]?.slice(0, INDEX_HEADER_BYTES) ?? new Uint8Array(INDEX_HEADER_BYTES);
  new DataView(header.buffer).setUint32(INDEX_COUNT_OFFSET, entries.length);
  const body = new Uint8Array(header.length + records.reduce((n, r) => n + r.length, 0));
  body.set(header);
  let at = header.length;
  for (const record of records) {
    body.set(record, at);
    at += record.length;
  }
  const trailer = hexToBytes(await ctx.hash.hashHex(body));
  const framed = new Uint8Array(body.length + trailer.length);
  framed.set(body);
  framed.set(trailer, body.length);
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, framed);
};

const A_COMMIT = 'a'.repeat(40) as ObjectId;
const C_COMMIT = 'c'.repeat(40) as ObjectId;
const MOVED_HEAD = 'b'.repeat(40);

/** A tree whose only entry is the gitlink `sub` pinned at `commit`. */
const gitlinkTree = (ctx: Context, commit: ObjectId): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'tree',
    id: '' as ObjectId,
    entries: [treeEntry(FILE_MODE.GITLINK, new TextEncoder().encode('sub'), commit)],
  });

/** An absorbed submodule checkout at `sub` whose HEAD is `MOVED_HEAD`. */
const layOutMovedSubmodule = async (ctx: Context): Promise<void> => {
  const sub = work(ctx, 'sub');
  const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
  await ctx.fs.mkdir(sub);
  await ctx.fs.writeUtf8(`${sub}/.git`, 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.writeUtf8(`${moduleDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${moduleDir}/objects`);
  await ctx.fs.writeUtf8(`${moduleDir}/refs/heads/main`, `${MOVED_HEAD}\n`);
};

const gitlinkEntry = (id: ObjectId): IndexEntry => ({
  ...stageEntry('sub', id, 0),
  mode: FILE_MODE.GITLINK,
});

describe('assertCleanWorkTree', () => {
  describe('Given a committed file, no gitlink, and a working .gitmodules past the bound tsgit reads', () => {
    describe('When asserted', () => {
      it('Then it passes: .gitmodules is read only when a gitlink exists', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'a'), 'a\n');
        await add(ctx, ['a']);
        const { tree } = await commit(ctx, { message: 'init', author: AUTHOR });
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), 'x'.repeat(MAX_GITMODULES_BYTES + 1));
        const sut = assertCleanWorkTree;

        // Act
        const outcome = await codeOf(() => sut(ctx, tree));

        // Assert
        expect(outcome).toBeUndefined();
      });
    });
  });

  describe('Given three committed files sharing a directory', () => {
    describe('When asserted', () => {
      it('Then the directory is lstat-ed once for the whole pass', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        for (const name of ['d/a', 'd/b', 'd/c'])
          await ctx.fs.writeUtf8(work(ctx, name), `${name}\n`);
        await add(ctx, ['d/a', 'd/b', 'd/c']);
        const { tree } = await commit(ctx, { message: 'init', author: AUTHOR });
        const lstat = vi.spyOn(ctx.fs, 'lstat');
        const sut = assertCleanWorkTree;

        // Act
        await sut(ctx, tree);

        // Assert
        expect(lstat.mock.calls.filter(([path]) => path === work(ctx, 'd'))).toHaveLength(1);
      });
    });
  });

  describe('Given one and then three committed files with unstaged edits', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    describe('When asserted', () => {
      it('Then core.fileMode reads do not grow with the entry count', async () => {
        // Arrange
        // An index written in its files' second costs one more read: both counts need one clock.
        vi.useFakeTimers({ toFake: ['Date'] });
        const countReads = async (names: ReadonlyArray<string>): Promise<number> => {
          const ctx = createMemoryContext();
          await init(ctx);
          for (const name of names) await ctx.fs.writeUtf8(work(ctx, name), `${name}\n`);
          await add(ctx, [...names]);
          const { tree } = await commit(ctx, { message: 'init', author: AUTHOR });
          for (const name of names) await ctx.fs.writeUtf8(work(ctx, name), 'edited\n');
          const reads = vi.spyOn(trust, 'readExecutableBitTrust');
          await codeOf(() => assertCleanWorkTree(ctx, tree));
          const count = reads.mock.calls.length;
          reads.mockRestore();
          return count;
        };
        const sut = countReads;

        // Act
        const one = await sut(['a']);
        const three = await sut(['a', 'b', 'c']);

        // Assert
        expect(three).toBe(one);
      });
    });
  });

  describe('Given a clean working tree and index matching HEAD', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');

        // Act + Assert (does not throw)
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a staged change (index differs from HEAD)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY listing the path', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'changed\n');
        await add(ctx, ['a.txt']);

        // Act
        let caught: TsgitError | undefined;
        try {
          await assertCleanWorkTree(ctx, headTree);
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data.code).toBe('WORKING_TREE_DIRTY');
        if (caught?.data.code === 'WORKING_TREE_DIRTY') {
          expect(caught.data.localChanges).toContain('a.txt');
        }
      });
    });
  });

  describe('Given a staged addition (path absent from HEAD)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY', async () => {
        // Arrange — a second file staged but not committed
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'b.txt'), 'new\n');
        await add(ctx, ['b.txt']);

        // Act
        const code = await codeOf(() => assertCleanWorkTree(ctx, headTree));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a staged mode change (same content, different mode)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY on the mode difference alone', async () => {
        // Arrange — index entry keeps the committed blob id but flips to
        // executable; skip-worktree so the on-disk (unstaged) check is bypassed,
        // isolating the staged mode comparison.
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        const index = await readIndex(ctx);
        const id = index.entries.find((e) => e.path === 'a.txt')?.id as ObjectId;
        const entry: IndexEntry = {
          ...stageEntry('a.txt', id, 0),
          mode: FILE_MODE.EXECUTABLE,
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await writeFramedIndex(ctx, [entry]);

        // Act
        const code = await codeOf(() => assertCleanWorkTree(ctx, headTree));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a staged deletion (path in HEAD, removed from index)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY', async () => {
        // Arrange — committed file, then unstage it (drop from index)
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await writeFramedIndex(ctx, []);

        // Act
        const code = await codeOf(() => assertCleanWorkTree(ctx, headTree));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given an unstaged change (working tree differs from index)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'dirty\n');

        // Act
        const code = await codeOf(() => assertCleanWorkTree(ctx, headTree));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given an exec-bit-only change on a committed file', () => {
    const seedExecutable = async (
      fileMode?: string,
    ): Promise<{ ctx: Context; headTree: ObjectId }> => {
      const seeded = await seedClean('a.sh', 'run\n');
      if (fileMode !== undefined) {
        await seeded.ctx.fs.writeUtf8(
          `${seeded.ctx.layout.gitDir}/config`,
          `[core]\n\tfileMode = ${fileMode}\n`,
        );
        invalidateConfigCache(seeded.ctx);
      }
      withExecutableWorkFile(seeded.ctx);
      return seeded;
    };

    describe('When asserted with core.filemode = false', () => {
      it('Then it resolves', async () => {
        // Arrange
        const { ctx, headTree } = await seedExecutable('false');
        const sut = assertCleanWorkTree;

        // Act
        const run = sut(ctx, headTree);

        // Assert
        await expect(run).resolves.toBeUndefined();
      });
    });

    describe('When asserted with the default config', () => {
      it('Then it refuses with WORKING_TREE_DIRTY naming the path', async () => {
        // Arrange
        const { ctx, headTree } = await seedExecutable();
        const sut = assertCleanWorkTree;

        // Act
        const error = await sut(ctx, headTree).then(
          () => undefined,
          (err: TsgitError) => err,
        );

        // Assert
        expect(error?.data.code).toBe('WORKING_TREE_DIRTY');
        if (error?.data.code !== 'WORKING_TREE_DIRTY') throw error;
        expect(error.data.localChanges).toEqual(['a.sh']);
      });
    });
  });

  describe('Given an index file at a path whose HEAD entry is a gitlink', () => {
    describe('When asserted', () => {
      it('Then the type change is refused as a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await ctx.fs.writeUtf8(work(ctx, 'sub'), 'now a file\n');
        const fileId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('now a file\n'),
          id: '' as ObjectId,
        });
        await writeFramedIndex(ctx, [stageEntry('sub', fileId, 0)]);

        // Act
        const data = await dataOf(() => assertCleanWorkTree(ctx, headTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a gitlink whose checkout HEAD moved and an index equal to HEAD', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await layOutMovedSubmodule(ctx);
        await writeFramedIndex(ctx, [gitlinkEntry(A_COMMIT)]);

        // Act + Assert
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a staged gitlink moved from the one HEAD records', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);

        // Act + Assert
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a staged gitlink and a .gitmodules key without a value', () => {
    describe('When asserted', () => {
      it('Then it refuses the key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), '[submodule "b"]\n\turl\n');
        const sut = assertCleanWorkTree;

        // Act
        const result = await sut(ctx, headTree).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.b.url',
          source: '.gitmodules',
          line: 2,
        });
      });
    });
  });

  describe('Given a gitlink staged at a path HEAD does not have', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await writeTree(ctx, []);
        await writeFramedIndex(ctx, [gitlinkEntry(A_COMMIT)]);

        // Act + Assert
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a gitlink in HEAD that the index no longer has', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, []);

        // Act + Assert
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given an unmerged index entry (stage > 0)', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY', async () => {
        // Arrange — empty HEAD tree + a stage-1 entry
        const ctx = createMemoryContext();
        await init(ctx);
        const emptyTree = await writeTree(ctx, []);
        await writeFramedIndex(ctx, [stageEntry('c.txt', 'c'.repeat(40) as ObjectId, 1)]);

        // Act
        const code = await codeOf(() => assertCleanWorkTree(ctx, emptyTree));

        // Assert
        expect(code).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a lone unmerged entry whose id and mode match HEAD', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY on the unmerged partition alone', async () => {
        // Arrange — replace a.txt's index entry with a single stage-2
        // (unmerged) entry carrying HEAD's blob id and mode, marked
        // skip-worktree so neither the staged nor the unstaged comparison flags
        // it: only the stage partition can make the tree dirty.
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        const index = await readIndex(ctx);
        const id = index.entries.find((entry) => entry.path === 'a.txt')?.id as ObjectId;
        const unmerged: IndexEntry = {
          ...stageEntry('a.txt', id, 2),
          flags: { ...STAGE0_FLAGS, stage: 2, skipWorktree: true },
        };
        await writeFramedIndex(ctx, [unmerged]);

        // Act
        let caught: TsgitError | undefined;
        try {
          await assertCleanWorkTree(ctx, headTree);
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert
        expect(caught?.data.code).toBe('WORKING_TREE_DIRTY');
        if (caught?.data.code === 'WORKING_TREE_DIRTY') {
          expect(caught.data.localChanges).toContain('a.txt');
        }
      });
    });
  });

  describe('Given multiple non-ASCII staged-dirty paths whose byte order differs from UTF-16 order', () => {
    describe('When asserted', () => {
      it('Then localChanges is sorted by raw path bytes, not the index entry order', async () => {
        // Arrange — empty HEAD tree so every index entry reads as a staged
        // addition (path absent from HEAD). The three names are supplied to the
        // index in UTF-16 ascending order; the supplementary-plane emoji sorts
        // BEFORE the high-BMP private-use char by UTF-16 code units but AFTER it
        // by raw UTF-8 bytes, so a byte sort is observable.
        const cjk = 'f-\u{4E2D}.txt';
        const emoji = 'f-\u{1F600}.txt';
        const bmp = 'f-\u{F8FF}.txt';
        const ctx = createMemoryContext();
        await init(ctx);
        const emptyTree = await writeTree(ctx, []);
        await writeFramedIndex(ctx, [
          stageEntry(cjk, 'a'.repeat(40) as ObjectId, 0),
          stageEntry(emoji, 'b'.repeat(40) as ObjectId, 0),
          stageEntry(bmp, 'c'.repeat(40) as ObjectId, 0),
        ]);

        // Act
        let caught: TsgitError | undefined;
        try {
          await assertCleanWorkTree(ctx, emptyTree);
        } catch (err) {
          caught = err as TsgitError;
        }

        // Assert — byte order swaps emoji and bmp relative to the index order.
        expect(caught?.data.code).toBe('WORKING_TREE_DIRTY');
        if (caught?.data.code === 'WORKING_TREE_DIRTY') {
          expect(caught.data.localChanges).toEqual([cjk, bmp, emoji]);
        }
      });
    });
  });

  describe('Given a skip-worktree entry whose file is absent', () => {
    describe('When asserted', () => {
      it('Then it passes (the sparse-excluded path is not compared on disk)', async () => {
        // Arrange — commit a file, mark its entry skip-worktree, remove the file
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        const { entries } = await readIndex(ctx);
        await writeFramedIndex(
          ctx,
          entries.map((entry) =>
            entry.path === ('a.txt' as FilePath)
              ? { ...entry, flags: { ...entry.flags, skipWorktree: true } }
              : entry,
          ),
        );
        await ctx.fs.rm(work(ctx, 'a.txt'));

        // Act + Assert (does not throw — id still matches HEAD, disk skipped)
        await expect(assertCleanWorkTree(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });
});

describe('stagedChangePaths', () => {
  describe('Given an addition and a deletion, the deleted path sorting first', () => {
    describe('When listed', () => {
      it('Then the paths come in byte order, not additions before deletions', async () => {
        // Arrange — b.txt is staged in place of the committed a.txt
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await writeFramedIndex(ctx, [stageEntry('b.txt', 'b'.repeat(40) as ObjectId, 0)]);
        const sut = stagedChangePaths;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual(['a.txt', 'b.txt']);
      });
    });
  });
});

describe('unstagedChangePaths', () => {
  describe('Given non-ASCII paths whose byte order differs from UTF-16 order', () => {
    describe('When listed', () => {
      it('Then the paths come in raw byte order, not the index entry order', async () => {
        // Arrange — the index holds the names in UTF-16 order; none is on disk
        const cjk = 'f-\u{4E2D}.txt';
        const emoji = 'f-\u{1F600}.txt';
        const bmp = 'f-\u{F8FF}.txt';
        const ctx = createMemoryContext();
        await init(ctx);
        await writeFramedIndexInGivenOrder(ctx, [
          stageEntry(cjk, 'a'.repeat(40) as ObjectId, 0),
          stageEntry(emoji, 'b'.repeat(40) as ObjectId, 0),
          stageEntry(bmp, 'c'.repeat(40) as ObjectId, 0),
        ]);
        const sut = unstagedChangePaths;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual([cjk, bmp, emoji]);
      });
    });
  });
});

describe('unstagedChangePaths stat cache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const SEED_MS = 1_700_000_000_000;

  describe('Given a stat-clean, non-racy tracked file', () => {
    describe('When unstagedChangePaths classifies it', () => {
      it('Then the file is never read', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(SEED_MS);
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'v1\n');
        vi.setSystemTime(SEED_MS + 2_000);
        await add(ctx, ['a.txt']);
        const reads: string[] = [];
        const originalRead = ctx.fs.read.bind(ctx.fs);
        const spiedCtx: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            read: (p, ...rest) => {
              reads.push(p);
              return originalRead(p, ...rest);
            },
          },
        };
        const sut = unstagedChangePaths;

        // Act
        const result = await sut(spiedCtx);

        // Assert
        expect(result).toEqual([]);
        expect(reads).not.toContain(work(ctx, 'a.txt'));
      });
    });
  });
});

const dataOf = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
    throw new Error('expected a throw');
  } catch (err) {
    return (err as TsgitError).data as unknown as Record<string, unknown>;
  }
};

describe('assertCleanIndex', () => {
  describe('Given an unstaged change and an index matching HEAD', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'dirty\n');

        // Act + Assert
        await expect(assertCleanIndex(ctx, headTree)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a staged change', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY listing the staged path only', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'staged\n');
        await add(ctx, ['a.txt']);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, headTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt'],
          untracked: [],
        });
      });
    });
  });

  describe('Given an unmerged index entry', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY listing the unmerged path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const emptyTree = await writeTree(ctx, []);
        await writeFramedIndex(ctx, [stageEntry('c.txt', 'c'.repeat(40) as ObjectId, 1)]);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, emptyTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['c.txt'],
          untracked: [],
        });
      });
    });
  });
});

describe('assertCleanIndex ordering and lossy views', () => {
  const emptyBlob = (ctx: Context): Promise<ObjectId> =>
    writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: new Uint8Array(0) });

  describe('Given an unmerged path sorting after a staged-new path', () => {
    describe('When asserted', () => {
      it('Then the refusal lists both in byte order, not discovery order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const emptyTree = await writeTree(ctx, []);
        const id = await emptyBlob(ctx);
        await writeFramedIndex(ctx, [stageEntry('z.txt', id, 1), stageEntry('a.txt', id, 0)]);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, emptyTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt', 'z.txt'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a lossy path in HEAD only, deleted from the index', () => {
    describe('When asserted', () => {
      it('Then the refusal lists its U+FFFD view, not the escaped key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = await emptyBlob(ctx);
        const headTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [treeEntry(FILE_MODE.REGULAR, Uint8Array.of(0xff, 0x2e, 0x74), id)],
        });
        await writeFramedIndex(ctx, []);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, headTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['\uFFFD.t'],
          untracked: [],
        });
      });
    });
  });
});

describe('assertNoUnmergedEntries', () => {
  describe('Given a staged change and no unmerged entry', () => {
    describe('When asserted', () => {
      it('Then it passes', async () => {
        // Arrange
        const { ctx } = await seedClean('a.txt', 'hello\n');
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'staged\n');
        await add(ctx, ['a.txt']);

        // Act + Assert
        await expect(assertNoUnmergedEntries(ctx)).resolves.toBeUndefined();
      });
    });
  });

  describe('Given a path unmerged at all three stages and another unmerged path sorting before it', () => {
    describe('When asserted', () => {
      it('Then throws WORKING_TREE_DIRTY naming each path once, in byte order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const id = 'c'.repeat(40) as ObjectId;
        await writeFramedIndex(ctx, [
          stageEntry('z.txt', id, 1),
          stageEntry('z.txt', id, 2),
          stageEntry('z.txt', id, 3),
          stageEntry('a.txt', id, 3),
        ]);

        // Act
        const data = await dataOf(() => assertNoUnmergedEntries(ctx));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a.txt', 'z.txt'],
          untracked: [],
        });
      });
    });
  });
});

describe('stagedChangePaths on escaped paths', () => {
  const LOSSY_BYTES = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
  const TWIN_BYTES = Uint8Array.of(0xef, 0xbf, 0xbd, 0x2e, 0x74, 0x78, 0x74);
  const VIEW = '\uFFFD.txt' as FilePath;

  describe('Given HEAD and the index holding a lossy path and its U+FFFD twin, both unchanged', () => {
    describe('When the staged check runs', () => {
      it('Then no path is staged-dirty', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const blob = (text: string): Promise<ObjectId> =>
          writeObject(ctx, {
            type: 'blob',
            id: '' as ObjectId,
            content: new TextEncoder().encode(text),
          });
        const lossyId = await blob('l');
        const twinId = await blob('u');
        const headTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [
            treeEntry(FILE_MODE.REGULAR, LOSSY_BYTES, lossyId),
            treeEntry(FILE_MODE.REGULAR, TWIN_BYTES, twinId),
          ],
        });
        await writeFramedIndex(ctx, [
          { ...stageEntry(VIEW, lossyId, 0), pathBytes: LOSSY_BYTES },
          stageEntry(VIEW, twinId, 0),
        ]);
        const sut = stagedChangePaths;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('assertCleanIndex over gitlinks', () => {
  describe('Given a staged gitlink moved from the one HEAD records', () => {
    describe('When asserted', () => {
      it('Then the refusal lists it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, headTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a gitlink in HEAD that the index no longer has', () => {
    describe('When asserted', () => {
      it('Then the refusal lists it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, []);

        // Act
        const data = await dataOf(() => assertCleanIndex(ctx, headTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['sub'],
          untracked: [],
        });
      });
    });
  });
});

describe('stagedGitlinkChanges', () => {
  const emptyTree = (ctx: Context): Promise<ObjectId> =>
    writeObject(ctx, { type: 'tree', id: '' as ObjectId, entries: [] });

  describe('Given a staged gitlink whose id differs from HEAD gitlink', () => {
    describe('When queried', () => {
      it('Then the path is listed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual(['sub']);
      });
    });
  });

  describe('Given a gitlink staged where HEAD holds a regular file', () => {
    describe('When queried', () => {
      it('Then the path is not listed: the pre-flight itself refuses a type change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('file\n'),
        });
        const headTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [treeEntry(FILE_MODE.REGULAR, new TextEncoder().encode('sub'), blob)],
        });
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual([]);
        expect(await codeOf(() => assertCleanWorkTree(ctx, headTree))).toBe('WORKING_TREE_DIRTY');
      });
    });
  });

  describe('Given a gitlink staged where HEAD has nothing', () => {
    describe('When queried', () => {
      it('Then the path is listed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await emptyTree(ctx);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual(['sub']);
      });
    });
  });

  describe('Given a HEAD gitlink the index no longer has', () => {
    describe('When queried', () => {
      it('Then the path is listed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, []);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual(['sub']);
      });
    });
  });

  describe('Given a staged regular file change', () => {
    describe('When queried', () => {
      it('Then the path is not listed', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('f', 'one\n');
        await ctx.fs.writeUtf8(work(ctx, 'f'), 'two\n');
        await add(ctx, ['f']);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a gitlink replaced by a staged file', () => {
    describe('When queried', () => {
      it('Then the path is not listed, as the pre-flight already counts it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [stageEntry('sub', C_COMMIT, 0)]);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('refusal and carried-gitlink ordering', () => {
  const gitlinksTree = (ctx: Context, names: ReadonlyArray<string>): Promise<ObjectId> =>
    writeObject(ctx, {
      type: 'tree',
      id: '' as ObjectId,
      entries: names.map((name) =>
        treeEntry(FILE_MODE.GITLINK, new TextEncoder().encode(name), A_COMMIT),
      ),
    });

  const gitlinkAt = (path: string, id: ObjectId): IndexEntry => ({
    ...stageEntry(path, id, 0),
    mode: FILE_MODE.GITLINK,
  });

  describe('Given an unmerged path sorting after a staged-dirty path', () => {
    describe('When the work tree is asserted clean', () => {
      it('Then the refusal lists both in byte order, not unmerged first', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const emptyTree = await writeTree(ctx, []);
        const id = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new Uint8Array(0),
        });
        await writeFramedIndexInGivenOrder(ctx, [stageEntry('a', id, 0), stageEntry('b', id, 1)]);
        const sut = assertCleanWorkTree;

        // Act
        const data = await dataOf(() => sut(ctx, emptyTree));

        // Assert
        expect(data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: ['a', 'b'],
          untracked: [],
        });
      });
    });
  });

  describe('Given a staged gitlink sorting after a HEAD gitlink the index dropped', () => {
    describe('When the staged gitlink changes are queried', () => {
      it('Then they come in byte order, not index entries before removals', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinksTree(ctx, ['a', 'z']);
        await writeFramedIndex(ctx, [gitlinkAt('z', C_COMMIT)]);
        const sut = stagedGitlinkChanges;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual(['a', 'z']);
      });
    });
  });

  describe('Given two gitlinks configured to be ignored, one moved and one dropped from the index', () => {
    describe('When the index differences are read', () => {
      it('Then the carried gitlinks come in byte order, not index entries before removals', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinksTree(ctx, ['a', 'z']);
        await ctx.fs.writeUtf8(
          work(ctx, '.gitmodules'),
          ['a', 'z']
            .map(
              (name) =>
                `[submodule "${name}"]\n\tpath = ${name}\n\turl = ../${name}\n\tignore = all\n`,
            )
            .join(''),
        );
        await writeFramedIndex(ctx, [gitlinkAt('z', C_COMMIT)]);
        const sut = indexDifferences;

        // Act
        const result = await sut(ctx, headTree);

        // Assert
        expect(result).toEqual({ refused: [], carried: ['a', 'z'] });
      });
    });
  });
});

describe('cleanWorkTreePreflight write-back', () => {
  const T0 = 1_700_000_000_000;
  const LATER_MS = 10_000;
  const CLOCK = { toFake: ['Date' as const] };

  afterEach(() => {
    vi.useRealTimers();
  });

  const seedAt = async (): Promise<{ ctx: Context; headTree: ObjectId }> => {
    vi.useFakeTimers(CLOCK);
    vi.setSystemTime(T0);
    return seedClean('a', 'one\n');
  };

  const entryOf = async (ctx: Context, name: string): Promise<IndexEntry> => {
    invalidateIndexCache(ctx);
    const found = (await readIndex(ctx)).entries.find((e) => e.path === name);
    if (found === undefined) throw new Error(`${name} is not tracked`);
    return found;
  };

  const indexPath = (ctx: Context): string => `${ctx.layout.gitDir}/index`;

  const rewriteLater = async (ctx: Context, content: string): Promise<void> => {
    vi.setSystemTime(T0 + LATER_MS);
    await ctx.fs.writeUtf8(work(ctx, 'a'), content);
  };

  describe('Given a committed file rewritten with the same bytes after the index', () => {
    describe('When the check runs', () => {
      it('Then it returns and the index gives that entry the file new mtime', async () => {
        // Arrange
        const { ctx, headTree } = await seedAt();
        await rewriteLater(ctx, 'one\n');
        const fileMtimeSeconds = Math.floor((await ctx.fs.lstat(work(ctx, 'a'))).mtimeMs / 1000);
        const sut = cleanWorkTreePreflight;

        // Act
        await sut(ctx, headTree);

        // Assert
        expect((await entryOf(ctx, 'a')).mtimeSeconds).toBe(fileMtimeSeconds);
      });
    });
  });

  describe('Given that drift plus an unstaged edit of another file', () => {
    describe('When the check runs', () => {
      it('Then it refuses naming that file and the index on disk already carries the refreshed entry', async () => {
        // Arrange
        const { ctx } = await seedAt();
        await ctx.fs.writeUtf8(work(ctx, 'b'), 'two\n');
        await add(ctx, ['b']);
        const second = await commit(ctx, { message: 'two', author: AUTHOR });
        await rewriteLater(ctx, 'one\n');
        await ctx.fs.writeUtf8(work(ctx, 'b'), 'edited\n');
        const fileMtimeSeconds = Math.floor((await ctx.fs.lstat(work(ctx, 'a'))).mtimeMs / 1000);
        const sut = cleanWorkTreePreflight;

        // Act
        let data: unknown;
        try {
          await sut(ctx, second.tree);
        } catch (err) {
          data = (err as TsgitError).data;
        }

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['b'], untracked: [] });
        expect((await entryOf(ctx, 'a')).mtimeSeconds).toBe(fileMtimeSeconds);
      });
    });
  });

  describe('Given an entry racy against the index mtime and unchanged content', () => {
    describe('When the check runs', () => {
      it('Then the index file is rewritten', async () => {
        // Arrange
        const { ctx, headTree } = await seedAt();
        vi.setSystemTime(T0 + 3_000);
        const sut = cleanWorkTreePreflight;

        // Act
        await sut(ctx, headTree);

        // Assert
        expect((await ctx.fs.lstat(indexPath(ctx))).mtimeMs).toBe(T0 + 3_000);
      });
    });
  });

  describe('Given index.lock present and a drifted file', () => {
    describe('When the check runs', () => {
      it('Then it returns, the index bytes are unchanged and the lock file is still there', async () => {
        // Arrange
        const { ctx, headTree } = await seedAt();
        await rewriteLater(ctx, 'one\n');
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeUtf8(lockPath, '');
        const before = await ctx.fs.read(indexPath(ctx));
        const sut = cleanWorkTreePreflight;

        // Act
        await sut(ctx, headTree);

        // Assert
        expect(await ctx.fs.read(indexPath(ctx))).toEqual(before);
        expect(await ctx.fs.exists(lockPath)).toBe(true);
      });
    });
  });

  describe('Given no drift and no racy entry', () => {
    describe('When the check runs', () => {
      it('Then the index bytes are unchanged', async () => {
        // Arrange
        const { ctx, headTree } = await seedAt();
        vi.setSystemTime(T0 + LATER_MS);
        const before = await ctx.fs.read(indexPath(ctx));
        const sut = cleanWorkTreePreflight;

        // Act
        await sut(ctx, headTree);

        // Assert
        expect(await ctx.fs.read(indexPath(ctx))).toEqual(before);
      });
    });
  });

  describe('Given a drifted file and no edit', () => {
    describe('When unstagedChangePaths runs', () => {
      it('Then it returns [] and the index bytes are unchanged', async () => {
        // Arrange
        const { ctx } = await seedAt();
        await rewriteLater(ctx, 'one\n');
        const before = await ctx.fs.read(indexPath(ctx));
        const sut = unstagedChangePaths;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual([]);
        expect(await ctx.fs.read(indexPath(ctx))).toEqual(before);
      });
    });
  });
});

describe('cleanWorkTreePreflight racy write', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const SEED_MS = 1_700_000_000_000;

  describe('Given a racy skip-worktree entry over a present file of other content and matching stat', () => {
    describe('When the pre-flight writes the refreshed index', () => {
      it('Then the flagged entry keeps its size, as git marks it up to date', async () => {
        // Arrange — one clock tick for every write, so the entry is not older than the index
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(SEED_MS);
        const { ctx, headTree } = await seedClean('a.txt', 'v1\n');
        const { entries } = await readIndex(ctx);
        await writeFramedIndex(
          ctx,
          entries.map((entry) => ({ ...entry, flags: { ...entry.flags, skipWorktree: true } })),
        );
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'v2\n');
        const sut = cleanWorkTreePreflight;

        // Act
        await sut(ctx, headTree);

        // Assert
        const after = (await readIndex(ctx)).entries.find((e) => e.path === 'a.txt');
        expect(after?.fileSize).toBe(3);
      });
    });
  });
});

describe('cleanWorkTreePreflight lock', () => {
  describe('Given an index that cannot be read', () => {
    describe('When the pre-flight fails', () => {
      it('Then it leaves no index.lock behind', async () => {
        // Arrange
        const { ctx, headTree } = await seedClean('a.txt', 'v1\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index`, 'not an index');
        const sut = cleanWorkTreePreflight;

        // Act
        const code = await codeOf(() => sut(ctx, headTree));

        // Assert
        expect(code).toBe('INVALID_INDEX_HEADER');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });
});

const moduleRow = (path: string, ignore?: string): string =>
  `[submodule "n-${path}"]\n\tpath = ${path}\n\turl = ./x\n${
    ignore === undefined ? '' : `\tignore = ${ignore}\n`
  }`;

describe('the ignore modes a run keeps', () => {
  describe('Given .gitmodules naming a path the pre-flight never met, changed on disk since', () => {
    describe('When that path is asked for its mode', () => {
      it('Then the value read at the pre-flight answers', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(C_COMMIT)]);
        const rows = (ignore: string): string => moduleRow('sub') + moduleRow('late', ignore);
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), rows('all'));
        const sut = (await cleanWorkTreePreflight(ctx, headTree)).modes;
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), rows('none'));

        // Act
        const result = await sut.ignoreOf('late' as FilePath);

        // Assert
        expect(result).toBe('all');
      });
    });
  });

  describe('Given a gitlink the index holds as HEAD does and .gitmodules changed since', () => {
    describe('When that gitlink is asked for its mode after the pre-flight', () => {
      it('Then the changed value answers: the pre-flight had no need of it', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        const headTree = await gitlinkTree(ctx, A_COMMIT);
        await writeFramedIndex(ctx, [gitlinkEntry(A_COMMIT)]);
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), moduleRow('sub', 'all'));
        const sut = (await cleanWorkTreePreflight(ctx, headTree)).modes;
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), moduleRow('sub', 'none'));

        // Act
        const result = await sut.ignoreOf('sub' as FilePath);

        // Assert
        expect(result).toBe('none');
      });
    });
  });
});

/** A context holding the given `.gitmodules`, repository config lines and index. */
const hiding = async (setup: {
  readonly gitmodules?: string;
  readonly config?: string;
  readonly index?: ReadonlyArray<IndexEntry>;
}): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  if (setup.gitmodules !== undefined) {
    await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), setup.gitmodules);
  }
  if (setup.config !== undefined) {
    const path = `${ctx.layout.gitDir}/config`;
    await ctx.fs.writeUtf8(path, `${await ctx.fs.readUtf8(path)}${setup.config}`);
    invalidateConfigCache(ctx);
  }
  if (setup.index !== undefined) await writeFramedIndex(ctx, setup.index);
  return ctx;
};

const BAD_IGNORE = {
  code: 'CONFIG_INVALID_ENUM_VALUE',
  key: 'submodule.n-sub.ignore',
  value: 'bogus',
};

const INDEX_CHECKS = [
  { check: 'the pre-flight', run: cleanWorkTreePreflight },
  { check: 'the sequencer check', run: assertCleanIndex },
  { check: 'the staged paths', run: stagedChangePaths },
  { check: 'the staged gitlinks', run: stagedGitlinkChanges },
];

const dataOrNone = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as TsgitError).data;
  }
};

describe('a repository ignore value git cannot read', () => {
  const badValueOver = async (index: ReadonlyArray<IndexEntry>) => {
    const ctx = await hiding({
      gitmodules: moduleRow('sub'),
      config: '[submodule "n-sub"]\n\tignore = bogus\n',
      index,
    });
    return { ctx, headTree: await gitlinkTree(ctx, A_COMMIT) };
  };

  describe('Given a gitlink the index holds as HEAD does', () => {
    describe.each(INDEX_CHECKS)('When $check runs', ({ run }) => {
      it('Then the value is not read', async () => {
        // Arrange
        const { ctx, headTree } = await badValueOver([gitlinkEntry(A_COMMIT)]);
        const sut = run;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When a merge asks for the index differences', () => {
      it('Then the value refuses, as git reads every gitlink there', async () => {
        // Arrange
        const { ctx, headTree } = await badValueOver([gitlinkEntry(A_COMMIT)]);
        const sut = indexDifferences;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toMatchObject(BAD_IGNORE);
      });
    });
  });

  describe('Given a gitlink unstaged from the index whose name is not UTF-8', () => {
    describe('When the pre-flight runs', () => {
      it('Then the value of the path a reader sees refuses', async () => {
        // Arrange
        const ctx = await hiding({
          gitmodules: '[submodule "n-sub"]\n\tpath = sub\ufffd\n\turl = ./x\n',
          config: '[submodule "n-sub"]\n\tignore = bogus\n',
          index: [],
        });
        const name = Uint8Array.of(...new TextEncoder().encode('sub'), 0xe9);
        const headTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [treeEntry(FILE_MODE.GITLINK, name, A_COMMIT)],
        });
        const sut = cleanWorkTreePreflight;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toMatchObject(BAD_IGNORE);
      });
    });
  });

  describe('Given a gitlink the index holds unmerged', () => {
    describe('When the pre-flight runs', () => {
      it('Then the unmerged path refuses and the value is not read', async () => {
        // Arrange
        const { ctx, headTree } = await badValueOver([
          { ...stageEntry('sub', C_COMMIT, 2), mode: FILE_MODE.GITLINK },
        ]);
        const sut = cleanWorkTreePreflight;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
      });
    });
  });

  describe.each([
    { change: 'staged as a gitlink', index: [gitlinkEntry(A_COMMIT)] },
    { change: 'unstaged from the index', index: [] },
  ])('Given a file $change', ({ index }) => {
    describe('When the pre-flight runs', () => {
      it('Then the change refuses and the value is not read', async () => {
        // Arrange
        const { ctx } = await badValueOver(index);
        const id = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new Uint8Array(),
        });
        const headTree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'sub', id)]);
        const sut = cleanWorkTreePreflight;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toMatchObject({ code: 'WORKING_TREE_DIRTY' });
      });
    });
  });

  describe.each([
    { change: 'moved', index: [gitlinkEntry(C_COMMIT)] },
    { change: 'unstaged from the index', index: [] },
  ])('Given a gitlink $change', ({ index }) => {
    describe.each(INDEX_CHECKS)('When $check runs', ({ run }) => {
      it('Then the value refuses', async () => {
        // Arrange
        const { ctx, headTree } = await badValueOver(index);
        const sut = run;

        // Act
        const result = await dataOrNone(() => sut(ctx, headTree));

        // Assert
        expect(result).toMatchObject(BAD_IGNORE);
      });
    });
  });
});

const ownIgnore = (value: string): string => `[submodule "n-sub"]\n\tignore = ${value}\n`;

const UNMERGED_GITMODULES = [stageEntry('.gitmodules', A_COMMIT, 2)];

describe('hidesGitlink', () => {
  describe.each([
    { row: 'all', hidden: true },
    { row: 'none', hidden: false },
    { row: 'dirty', hidden: false },
    { row: 'untracked', hidden: false },
    { row: 'All', hidden: false },
    { row: 'bogus', hidden: false },
    { row: undefined, hidden: false },
  ])('Given a .gitmodules row whose ignore value is $row', ({ row, hidden }) => {
    describe('When asked whether the gitlink is hidden', () => {
      it(`Then it answers ${hidden}`, async () => {
        // Arrange
        const ctx = await hiding({ gitmodules: moduleRow('sub', row) });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(hidden);
      });
    });
  });

  describe.each([
    { own: 'all', row: 'none', hidden: true },
    { own: 'none', row: 'all', hidden: false },
  ])('Given a repository value $own over a row value $row', ({ own, row, hidden }) => {
    describe('When asked whether the gitlink is hidden', () => {
      it(`Then the repository value answers ${hidden}`, async () => {
        // Arrange
        const gitmodules = moduleRow('sub', row);
        const ctx = await hiding({ gitmodules, config: ownIgnore(own) });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(hidden);
      });
    });
  });

  describe('Given a repository value for a path no row names', () => {
    describe('When asked whether the gitlink is hidden', () => {
      it('Then it is not', async () => {
        // Arrange
        const gitmodules = moduleRow('other', 'all');
        const ctx = await hiding({ gitmodules, config: ownIgnore('all') });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe.each([
    { title: 'a row without a value', row: undefined, hidden: true },
    { title: 'a row with an unknown value', row: 'bogus', hidden: true },
    { title: 'a row saying none', row: 'none', hidden: false },
  ])('Given $title and .gitmodules unmerged after the first read', ({ row, hidden }) => {
    describe('When asked whether the gitlink is hidden', () => {
      it(`Then it answers ${hidden}`, async () => {
        // Arrange
        const ctx = await hiding({ gitmodules: moduleRow('sub', row) });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;
        await modes.ignoreOf('sub' as FilePath);
        await writeFramedIndex(ctx, UNMERGED_GITMODULES);
        invalidateIndexCache(ctx);

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(hidden);
      });
    });
  });

  describe('Given .gitmodules unmerged and no row for the path', () => {
    describe('When asked whether the gitlink is hidden', () => {
      it('Then it is not', async () => {
        // Arrange
        const ctx = await hiding({ gitmodules: moduleRow('other') });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;
        await modes.ignoreOf('sub' as FilePath);
        await writeFramedIndex(ctx, UNMERGED_GITMODULES);
        invalidateIndexCache(ctx);

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given .gitmodules already unmerged at the first read', () => {
    describe('When asked whether the gitlink is hidden', () => {
      it('Then it is not: no row was read', async () => {
        // Arrange
        const gitmodules = moduleRow('sub', 'all');
        const ctx = await hiding({ gitmodules, index: UNMERGED_GITMODULES });
        const modes = submoduleIgnoreModes(ctx);
        const sut = modes.hidesGitlink;

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a repository without a work tree', () => {
    describe('When asked whether the gitlink is hidden', () => {
      it('Then it is not', async () => {
        // Arrange
        const ctx = await hiding({ gitmodules: moduleRow('sub', 'all') });
        const { workDir: _, ...layout } = ctx.layout;
        const modes = submoduleIgnoreModes({ ...ctx, layout: { ...layout, bare: true } });
        const sut = modes.hidesGitlink;

        // Act
        const result = await sut('sub' as FilePath);

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});
