import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { applySparseCheckout } from '../../../../../src/application/commands/internal/apply-sparse-checkout.js';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import * as gitattributesMod from '../../../../../src/application/primitives/internal/read-gitattributes.js';
import { readIndex, readRawIndex } from '../../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
  serializeIndex,
} from '../../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/object-id.js';
import { coneDirectoryMatcher } from '../../../../../src/domain/sparse/cone.js';
import {
  buildConeSpec,
  buildSparseMatcher,
  coneMatcher,
  parseSparseCheckout,
  type SparseMatcher,
} from '../../../../../src/domain/sparse/index.js';
import type { Context } from '../../../../../src/ports/context.js';
import { recordedStatOf } from '../../primitives/fixtures.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Write a blob object; its loose-object id is the entry id we seed. */
const writeBlob = async (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', content: encoder.encode(content), id: '' as ObjectId });

/** A stage-0 index entry with a deterministic stat snapshot. */
const makeEntry = (path: string, id: ObjectId): IndexEntry => ({
  ctimeSeconds: 1,
  ctimeNanoseconds: 0,
  mtimeSeconds: 1,
  mtimeNanoseconds: 0,
  dev: 1,
  ino: 1,
  mode: FILE_MODE.REGULAR,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: STAGE0_FLAGS,
  path: path as FilePath,
});

/** A clean entry: the stat data its seeded work file has recorded. */
const cleanEntry = async (ctx: Context, path: string, id: ObjectId): Promise<IndexEntry> => ({
  ...makeEntry(path, id),
  ...recordedStatOf(await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`)),
});

/** `entry` as an earlier narrowing left it: outside the work tree, skip-worktree. */
const skipWorktreeOf = (entry: IndexEntry): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, skipWorktree: true },
});

/** Seed `.git/index` with a SHA-1-trailer so `readIndex` accepts it. */
const seedIndex = async (ctx: Context, entries: ReadonlyArray<IndexEntry>): Promise<void> => {
  const index: GitIndex = {
    version: 2,
    entries: [...entries],
    extensions: [],
    trailerSha: new Uint8Array(0),
  };
  const body = serializeIndex(index, ctx.hashConfig.digestLength);
  const checksum = await ctx.hash.hash(body);
  const bytes = new Uint8Array(body.length + checksum.length);
  bytes.set(body, 0);
  bytes.set(checksum, body.length);
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, bytes);
};

/** Write a working-tree file at `path` under the repo root. */
const seedWorkFile = async (ctx: Context, path: string, content: string): Promise<void> => {
  await ctx.fs.write(`${ctx.layout.workDir}/${path}`, encoder.encode(content));
};

/** Re-read the committed index and project entries by path. */
const readBackIndex = async (ctx: Context): Promise<Map<FilePath, IndexEntry>> => {
  const index = await readIndex(ctx);
  const byPath = new Map<FilePath, IndexEntry>();
  for (const entry of index.entries) byPath.set(entry.path, entry);
  return byPath;
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Matcher selecting everything directly under `src/`. */
const srcOnly: SparseMatcher = (path) => path.startsWith('src/');

/** The cone of `dirs`, as the engine takes it: the file matcher and the directory matcher. */
const coneOf = (dirs: ReadonlyArray<string>) => {
  const spec = buildConeSpec(dirs);
  return { matcher: coneMatcher(spec), inConeDirectory: coneDirectoryMatcher(spec) };
};

const writeExclude = async (ctx: Context, patterns: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, patterns);
};

/** `src/a` (kept) and `docs/b` (clean, leaves the cone) seeded in the index and on disk. */
const seedNarrowing = async (ctx: Context): Promise<void> => {
  const srcId = await writeBlob(ctx, 'aaa');
  const docId = await writeBlob(ctx, 'bbb');
  await seedWorkFile(ctx, 'src/a', 'aaa');
  await seedWorkFile(ctx, 'docs/b', 'bbb');
  await seedIndex(ctx, [makeEntry('src/a', srcId), await cleanEntry(ctx, 'docs/b', docId)]);
};

const existsAt = (ctx: Context, path: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.workDir}/${path}`);

/** Narrow the base seed to the cone of `src` after `arrange` stood extra paths on disk. */
const narrowAfter = async (
  arrange: (ctx: Context) => Promise<void>,
  exclude = '*.log\nig/\nnr/\n',
) => {
  const ctx = createMemoryContext();
  await seedNarrowing(ctx);
  await writeExclude(ctx, exclude);
  await arrange(ctx);
  const result = await applySparseCheckout(ctx, coneOf(['src']));
  return { ctx, result };
};

describe('commands/internal/apply-sparse-checkout', () => {
  describe('Given an excluded clean file', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the file is removed and skip-worktree is set', async () => {
        // Arrange — `src/a` stays, `docs/b` is excluded and clean.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), await cleanEntry(ctx, 'docs/b', docId)]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — docs/b deleted, its index entry skip-worktree; src/a kept.
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(true);
        expect(byPath.get('src/a' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a clean assume-unchanged file leaving the patterns', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then it is removed and its entry keeps assumeValid and its recorded stat with skipWorktree set', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        const recorded = {
          ...(await cleanEntry(ctx, 'docs/b', docId)),
          flags: { ...STAGE0_FLAGS, assumeValid: true },
        };
        await seedIndex(ctx, [makeEntry('src/a', srcId), recorded]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        const sut = (await readBackIndex(ctx)).get('docs/b' as FilePath);
        expect(sut?.ctimeSeconds).toBe(recorded.ctimeSeconds);
        expect(sut?.mtimeSeconds).toBe(recorded.mtimeSeconds);
        expect(sut?.ino).toBe(recorded.ino);
        expect(sut?.fileSize).toBe(recorded.fileSize);
        expect(sut?.flags.assumeValid).toBe(true);
        expect(sut?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an absent intent-to-add entry leaving the patterns', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then its entry keeps intentToAdd', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedIndex(ctx, [
          makeEntry('src/a', srcId),
          { ...makeEntry('docs/n', docId), flags: { ...STAGE0_FLAGS, intentToAdd: true } },
        ]);

        // Act
        await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        const sut = (await readBackIndex(ctx)).get('docs/n' as FilePath);
        expect(sut?.flags.intentToAdd).toBe(true);
        expect(sut?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a clean file leaving the patterns whose recorded mtime is a second older than the file', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then it stays on disk without the bit and is listed in retained', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        const clean = await cleanEntry(ctx, 'docs/b', docId);
        const drifted = { ...clean, mtimeSeconds: clean.mtimeSeconds - 1 };
        await seedIndex(ctx, [makeEntry('src/a', srcId), drifted]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: ['docs/b'] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a settled stat-clean file whose bytes differ from its blob under the same size', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then it is removed and flagged', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'BBB');
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        const clean = await cleanEntry(ctx, 'docs/b', docId);
        vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));
        await seedIndex(ctx, [makeEntry('src/a', srcId), clean]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(false);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a settled stat-clean file whose read would fail', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then it is removed', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        const clean = await cleanEntry(ctx, 'docs/b', docId);
        vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));
        await seedIndex(ctx, [makeEntry('src/a', srcId), clean]);
        const original = ctx.fs.read.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'read').mockImplementation(async (path) => {
          if (path.endsWith('/docs/b')) throw new Error('read docs/b');
          return original(path);
        });

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
      });
    });
  });

  describe('Given a gitlink whose directory is present', () => {
    const gitlinkEntry = (): IndexEntry => ({
      ...makeEntry('sub', '1111111111111111111111111111111111111111' as ObjectId),
      mode: FILE_MODE.GITLINK,
    });

    describe('When a directory-only pattern includes it', () => {
      it('Then it is judged as a directory and stays without skip-worktree', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedIndex(ctx, [gitlinkEntry()]);
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
        const matcher = buildSparseMatcher(parseSparseCheckout('sub/\n', false).spec);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect((await readBackIndex(ctx)).get('sub' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });

    describe('When a negated directory-only pattern excludes it', () => {
      it('Then the directory is removed without being read as a file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedIndex(ctx, [gitlinkEntry()]);
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
        const matcher = buildSparseMatcher(parseSparseCheckout('/*\n!sub/\n', false).spec);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/sub`)).toBe(false);
        expect((await readBackIndex(ctx)).get('sub' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe.each([
    ['dangling', 'nowhere'],
    ['live', 'src/a'],
  ])('Given an excluded tracked %s symlink', (_shape, target) => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the link is removed and skip-worktree is set', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const linkId = await writeBlob(ctx, target);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.symlink(target, `${ctx.layout.workDir}/l`);
        const link: IndexEntry = {
          ...(await cleanEntry(ctx, 'l', linkId)),
          mode: FILE_MODE.SYMLINK,
        };
        await seedIndex(ctx, [makeEntry('src/a', srcId), link]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(
          await ctx.fs.lstat(`${ctx.layout.workDir}/l`).catch(() => undefined),
        ).toBeUndefined();
        expect((await readBackIndex(ctx)).get('l' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given several excluded clean files', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the attribute provider is built as often as for a single excluded file', async () => {
        // Arrange
        const seedExcluded = async (excluded: number): Promise<Context> => {
          const ctx = createMemoryContext();
          const id = await writeBlob(ctx, 'bbb');
          const names = Array.from({ length: excluded }, (_, i) => `docs/${i}`);
          await seedIndex(
            ctx,
            names.map((name) => makeEntry(name, id)),
          );
          for (const name of names) await seedWorkFile(ctx, name, 'bbb');
          return ctx;
        };
        const sut = applySparseCheckout;
        const spy = vi.spyOn(gitattributesMod, 'buildCheckinAttributeProvider');
        await sut(await seedExcluded(1), { matcher: srcOnly });
        const single = spy.mock.calls.length;
        spy.mockClear();

        // Act
        await sut(await seedExcluded(4), { matcher: srcOnly });

        // Assert
        expect(spy.mock.calls.length).toBe(single);
        spy.mockRestore();
      });
    });
  });

  describe('Given a lossy path excluded by the new patterns', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then its skip-worktree entry keeps the raw path bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'bbb');
        const bytes = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const lossy: IndexEntry = { ...makeEntry('\uFFFD.txt', id), pathBytes: bytes };
        await seedIndex(ctx, [lossy]);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, { matcher: srcOnly });

        // Assert
        const entry = (await readIndex(ctx)).entries[0];
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(entry?.pathBytes).toEqual(bytes);
      });

      it('Then it counts no removal, its file never being on disk', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'bbb');
        const bytes = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
        const lossy: IndexEntry = { ...makeEntry('�.txt', id), pathBytes: bytes };
        await seedIndex(ctx, [lossy]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result.removed).toBe(0);
      });
    });
  });

  describe('Given a lossy path and a UTF-8 path with the same view, both excluded then included', () => {
    const view = '�.txt';
    const lossyBytes = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
    const seedTwins = async (ctx: Context): Promise<{ utf8Id: ObjectId; lossyId: ObjectId }> => {
      const lossyId = await writeBlob(ctx, 'lossy');
      const utf8Id = await writeBlob(ctx, 'utf8');
      const lossy: IndexEntry = { ...makeEntry(view, lossyId), pathBytes: lossyBytes };
      await seedIndex(ctx, [makeEntry(view, utf8Id), lossy]);
      return { utf8Id, lossyId };
    };

    describe('When the working tree narrows then widens through the real apply route', () => {
      it('Then the UTF-8 entry keeps its blob and the lossy one keeps its bytes and blob', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const { utf8Id, lossyId } = await seedTwins(ctx);
        await seedWorkFile(ctx, view, 'utf8');
        const sut = applySparseCheckout;
        await sut(ctx, { matcher: srcOnly });

        // Act
        await sut(ctx, { matcher: undefined });

        // Assert
        const entries = (await readIndex(ctx)).entries;
        const lossyBack = entries.find((e) => e.pathBytes !== undefined);
        const utf8Back = entries.find((e) => e.pathBytes === undefined);
        expect(utf8Back?.id).toBe(utf8Id);
        expect(lossyBack?.id).toBe(lossyId);
        expect(lossyBack?.pathBytes).toEqual(lossyBytes);
        expect(decoder.decode(await ctx.fs.read(`${ctx.layout.workDir}/${view}`))).toBe('utf8');
      });
    });

    describe('When the file of the UTF-8 twin is on disk and both are excluded', () => {
      it('Then only the dirty UTF-8 twin is retained and the lossy entry is skip-worktree', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedTwins(ctx);
        await seedWorkFile(ctx, view, 'other');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result.retained).toEqual([view]);
        const lossyBack = (await readIndex(ctx)).entries.find((e) => e.pathBytes !== undefined);
        expect(lossyBack?.flags.skipWorktree).toBe(true);
      });
    });

    describe('When the lossy entry is included and the UTF-8 twin name is on disk or absent', () => {
      it.each([
        { twin: 'absent', present: false },
        { twin: 'present', present: true },
      ])('Then the outcome is the same with the twin $twin', async ({ present }) => {
        // Arrange
        const ctx = createMemoryContext();
        const lossyId = await writeBlob(ctx, 'lossy');
        const lossy = skipWorktreeOf({ ...makeEntry(view, lossyId), pathBytes: lossyBytes });
        await seedIndex(ctx, [lossy]);
        if (present) await seedWorkFile(ctx, view, 'untracked');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: undefined });

        // Assert
        expect(result.materialized).toBe(1);
        const back = (await readIndex(ctx)).entries[0];
        expect(back?.pathBytes).toEqual(lossyBytes);
        expect(back?.id).toBe(lossyId);
      });
    });

    describe('When a literal pattern names the U+FFFD view', () => {
      it('Then the UTF-8 entry is included and the lossy one excluded', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedTwins(ctx);
        const matcher = buildSparseMatcher(parseSparseCheckout(view, false).spec);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, { matcher });

        // Assert
        const entries = (await readIndex(ctx)).entries;
        expect(entries.find((e) => e.pathBytes === undefined)?.flags.skipWorktree).toBe(false);
        expect(entries.find((e) => e.pathBytes !== undefined)?.flags.skipWorktree).toBe(true);
      });
    });

    describe('When a glob pattern matches every txt file', () => {
      it('Then both entries are included', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedTwins(ctx);
        const matcher = buildSparseMatcher(parseSparseCheckout('*.txt', false).spec);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, { matcher });

        // Assert
        const entries = (await readIndex(ctx)).entries;
        expect(entries.map((e) => e.flags.skipWorktree)).toEqual([false, false]);
      });
    });
  });

  describe('Given an included entry whose file is absent', () => {
    describe('When applySparseCheckout widens', () => {
      it('Then the file is written and skip-worktree is cleared', async () => {
        // Arrange — `src/a` was previously skip-worktree (absent on disk).
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const skipped: IndexEntry = {
          ...makeEntry('src/a', srcId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [skipped]);

        // Act — the matcher now includes src/a.
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — file materialised, bit cleared.
        expect(result).toEqual({ materialized: 1, removed: 0, retained: [] });
        const written = await ctx.fs.read(`${ctx.layout.workDir}/src/a`);
        expect(decoder.decode(written)).toBe('aaa');
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('src/a' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given an excluded file with uncommitted edits and no force', () => {
    describe('When applySparseCheckout', () => {
      it('Then the file is retained', async () => {
        // Arrange — `docs/b` on disk differs from its indexed blob.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'LOCALLY EDITED');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — dirty excludee left on disk, surfaced in `retained`, no skip bit.
        expect(result.removed).toBe(0);
        expect(result.retained).toEqual(['docs/b']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given an excluded file with uncommitted edits and force', () => {
    describe('When applySparseCheckout', () => {
      it('Then the file is removed', async () => {
        // Arrange — same dirty excludee, but `force` overrides the retain policy.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'LOCALLY EDITED');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly, force: true });

        // Assert — dirty file forcibly removed, skip-worktree set, nothing retained.
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(false);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an excluded file behind a file standing at its directory and force', () => {
    describe('When applySparseCheckout', () => {
      it('Then nothing is removed, the file stands and the entry is flagged', async () => {
        // Arrange — `docs` is a file, so `docs/b` cannot exist on disk.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs', 'a file');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly, force: true });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs`)).toBe('a file');
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a matcher of undefined', () => {
    describe('When applySparseCheckout', () => {
      it('Then every absent file is re-materialised and every skip bit cleared', async () => {
        // Arrange — `docs/b` was skip-worktree (absent); `src/a` already present.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        const skippedDoc: IndexEntry = {
          ...makeEntry('docs/b', docId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [makeEntry('src/a', srcId), skippedDoc]);
        await seedWorkFile(ctx, 'src/a', 'aaa');

        // Act — `disable` path: include everything.
        const result = await applySparseCheckout(ctx, { matcher: undefined });

        // Assert — docs/b re-materialised, every skip-worktree bit cleared.
        expect(result).toEqual({ materialized: 1, removed: 0, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(false);
        expect(byPath.get('src/a' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a mix of widen, narrow and noop entries', () => {
    describe('When applySparseCheckout', () => {
      it('Then materialized and removed counts are exact', async () => {
        // Arrange — src/a present+included (noop), src/c absent+included (add),
        // docs/b present+excluded (delete).
        const ctx = createMemoryContext();
        const aId = await writeBlob(ctx, 'aaa');
        const bId = await writeBlob(ctx, 'bbb');
        const cId = await writeBlob(ctx, 'ccc');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        await seedIndex(ctx, [
          makeEntry('src/a', aId),
          await cleanEntry(ctx, 'docs/b', bId),
          skipWorktreeOf(makeEntry('src/c', cId)),
        ]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — exactly one add, one delete, no retain.
        expect(result).toEqual({ materialized: 1, removed: 1, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/c`)).toBe(true);
      });
    });
  });

  describe('Given an included entry that is not skip-worktree and whose file is absent', () => {
    describe('When applySparseCheckout', () => {
      it('Then the file stays absent and the entry stays as it was', async () => {
        // Arrange — git writes only an entry it re-includes; one already in the work tree's set is left alone.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        await seedIndex(ctx, [makeEntry('src/a', srcId)]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a`)).toBe(false);
        expect((await readBackIndex(ctx)).get('src/a' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given an excluded entry whose path now holds a directory', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the entry is retained and the directory is left', async () => {
        // Arrange — git finds a directory where a file is tracked never up to date and keeps it.
        const ctx = createMemoryContext();
        await seedIndex(ctx, [makeEntry('docs/b', await writeBlob(ctx, 'bbb'))]);
        await ctx.fs.mkdir(`${ctx.layout.workDir}/docs/b`);
        await seedWorkFile(ctx, 'docs/b/inner', 'x');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: ['docs/b'] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b/inner`)).toBe(true);
      });
    });
  });

  describe('Given an excluded entry whose leading component is a symlink to a file', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the entry is retained and the link is left', async () => {
        // Arrange — git finds nothing it can compare behind a non-directory, so the entry is not up to date.
        const ctx = createMemoryContext();
        await seedIndex(ctx, [makeEntry('docs/b', await writeBlob(ctx, 'bbb'))]);
        await seedWorkFile(ctx, 'store', 'k');
        await ctx.fs.symlink('store', `${ctx.layout.workDir}/docs`);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: ['docs/b'] });
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(false);
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/docs`)).isSymbolicLink).toBe(true);
      });
    });
  });

  describe('Given an excluded entry whose probe is refused for another reason', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the refusal reaches the caller', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedIndex(ctx, [makeEntry('docs/b', await writeBlob(ctx, 'bbb'))]);
        vi.spyOn(ctx.fs, 'tryLstat').mockRejectedValue(new Error('probe refused'));
        const sut = applySparseCheckout;

        // Act
        const result = sut(ctx, { matcher: srcOnly });

        // Assert
        await expect(result).rejects.toThrow('probe refused');
      });
    });
  });

  describe('Given an excluded entry whose file is already absent', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then it is a noop and the bit is set', async () => {
        // Arrange — `docs/b` excluded but never on disk → no delete, just the bit.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — nothing removed, but the skip-worktree bit is still applied.
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an excluded file with no bit already absent from docs/sub', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then docs/sub and docs are removed and the entry is flagged', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/sub/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/docs/sub`);

        // Act
        const sut = applySparseCheckout;
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/sub`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs`)).toBe(false);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/sub/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an excluded file absent under docs/sub, docs a symlink to another directory', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the empty directory behind the symlink stays and the entry is flagged', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/sub/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/elsewhere/sub`);
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/docs`);

        // Act
        const sut = applySparseCheckout;
        await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/elsewhere/sub`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/sub/b' as FilePath)?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given an excluded entry that already carries the bit, its file absent', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the empty docs stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [
          makeEntry('src/a', srcId),
          skipWorktreeOf(makeEntry('docs/b', docId)),
        ]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/docs`);

        // Act
        const sut = applySparseCheckout;
        await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs`)).toBe(true);
      });
    });
  });

  describe('Given a lossy excluded entry whose file is absent', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then its empty directory stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const lossyId = await writeBlob(ctx, 'lossy');
        const bytes = Uint8Array.of(0x64, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74);
        const lossy: IndexEntry = { ...makeEntry('d/\uFFFD.txt', lossyId), pathBytes: bytes };
        await seedIndex(ctx, [makeEntry('src/a', srcId), lossy]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);

        // Act
        const sut = applySparseCheckout;
        await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d`)).toBe(true);
      });
    });
  });

  describe('Given an excluded absent file beside an untracked docs/u', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then docs and docs/u stay', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), makeEntry('docs/b', docId)]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/u', 'untracked');

        // Act
        const sut = applySparseCheckout;
        await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/u`)).toBe(true);
      });
    });
  });

  describe('Given a stage-2 entry', () => {
    describe('When applySparseCheckout', () => {
      it('Then it stays in the new index as read', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const conflictId = await writeBlob(ctx, 'conflict');
        const conflict: IndexEntry = {
          ...makeEntry('src/x', conflictId),
          flags: { ...STAGE0_FLAGS, stage: 2 },
        };
        await seedIndex(ctx, [makeEntry('src/a', srcId), conflict]);
        await seedWorkFile(ctx, 'src/a', 'aaa');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert
        expect(result.materialized).toBe(0);
        const entries = (await readIndex(ctx)).entries;
        expect(entries.map((entry) => [entry.path, entry.flags.stage])).toEqual([
          ['src/a', 0],
          ['src/x', 2],
        ]);
        expect(entries[1]).toEqual(conflict);
      });
    });
  });

  describe('Given c at stages 1, 2, 3 inside the patterns and src/x at stages 1, 2, 3 outside them', () => {
    const conflictedAt = async (ctx: Context, path: string): Promise<IndexEntry[]> => {
      const out: IndexEntry[] = [];
      for (const stage of [1, 2, 3] as const) {
        const id = await writeBlob(ctx, `${path}-${stage}`);
        out.push({ ...makeEntry(path, id), flags: { ...STAGE0_FLAGS, stage } });
      }
      return out;
    };
    const seedConflicts = async (ctx: Context): Promise<IndexEntry[]> => {
      const entries = [...(await conflictedAt(ctx, 'c')), ...(await conflictedAt(ctx, 'src/x'))];
      await seedIndex(ctx, entries);
      await seedWorkFile(ctx, 'c', 'ours');
      await seedWorkFile(ctx, 'src/x', 'ours');
      return entries;
    };
    const onlyC: SparseMatcher = (path) => path === 'c';

    describe.each([
      { title: 'applySparseCheckout narrows', matcher: onlyC },
      { title: 'applySparseCheckout disables', matcher: undefined },
    ])('When $title', ({ matcher }) => {
      it('Then both keep their three stages, no skip-worktree bit, and their work-tree files', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const seeded = await seedConflicts(ctx);

        // Act
        const result = await applySparseCheckout(ctx, { matcher });

        // Assert
        expect(result).toEqual({
          materialized: 0,
          removed: 0,
          retained: [],
          unmerged: ['c', 'src/x'],
        });
        expect((await readIndex(ctx)).entries).toEqual(seeded);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/c`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/x`)).toBe(true);
      });
    });
  });

  describe('Given an unmerged path inside the patterns and one outside them', () => {
    describe('When applySparseCheckout', () => {
      it('Then unmerged names both, in index order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const entries: IndexEntry[] = [];
        for (const path of ['c', 'src/x']) {
          for (const stage of [1, 2, 3] as const) {
            const id = await writeBlob(ctx, `${path}-${stage}`);
            entries.push({ ...makeEntry(path, id), flags: { ...STAGE0_FLAGS, stage } });
          }
        }
        await seedIndex(ctx, entries);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: (path) => path === 'c' });

        // Assert
        expect(result.unmerged).toEqual(['c', 'src/x']);
      });
    });
  });

  describe('Given no unmerged entry', () => {
    describe('When applySparseCheckout', () => {
      it('Then the result has no unmerged key', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedIndex(ctx, [makeEntry('src/a', await writeBlob(ctx, 'aaa'))]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: undefined });

        // Assert
        expect('unmerged' in result).toBe(false);
      });
    });
  });

  describe('Given the index lock is already held', () => {
    describe('When applySparseCheckout', () => {
      it('Then it throws RESOURCE_LOCKED', async () => {
        // Arrange — a pre-existing lock file blocks acquisition.
        const ctx = createMemoryContext();
        await seedIndex(ctx, []);
        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());

        // Act
        let caught: unknown;
        try {
          await applySparseCheckout(ctx, { matcher: srcOnly });
        } catch (err) {
          caught = err;
        }

        // Assert — a contended lock surfaces as RESOURCE_LOCKED.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('RESOURCE_LOCKED');
      });
    });
  });

  describe('Given a widened entry', () => {
    describe('When applySparseCheckout', () => {
      it('Then its committed index entry carries the post-write stat', async () => {
        // Arrange — a written entry must take applyChangeset's fresh record, not
        // the stale seeded one.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const skipped: IndexEntry = {
          ...makeEntry('src/a', srcId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [skipped]);

        // Act
        await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — fileSize reflects the 3-byte blob written to disk.
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('src/a' as FilePath)?.fileSize).toBe(3);
      });
    });
  });

  describe('Given an absent flagged file marked assume-unchanged', () => {
    describe('When applySparseCheckout brings it back and writes it', () => {
      it('Then its entry keeps assumeValid, loses skipWorktree and takes the written file size', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const held: IndexEntry = {
          ...makeEntry('src/a', srcId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true, assumeValid: true },
        };
        await seedIndex(ctx, [held]);

        // Act
        const sut = applySparseCheckout;
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result.materialized).toBe(1);
        const entry = (await readBackIndex(ctx)).get('src/a' as FilePath);
        expect(entry?.flags.assumeValid).toBe(true);
        expect(entry?.flags.skipWorktree).toBe(false);
        expect(entry?.fileSize).toBe(3);
      });
    });
  });

  describe('Given a flagged assume-unchanged entry whose file is already present', () => {
    describe('When it enters the patterns', () => {
      it('Then it keeps assumeValid and is not written', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const held: IndexEntry = {
          ...makeEntry('src/a', srcId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true, assumeValid: true },
        };
        await seedIndex(ctx, [held]);
        await seedWorkFile(ctx, 'src/a', 'zzzz');

        // Act
        const sut = applySparseCheckout;
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result.materialized).toBe(0);
        const entry = (await readBackIndex(ctx)).get('src/a' as FilePath);
        expect(entry?.flags.assumeValid).toBe(true);
        expect(entry?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given an included entry that is skip-worktree but already on disk', () => {
    describe('When applySparseCheckout', () => {
      it('Then it is a noop that clears the bit', async () => {
        // Arrange — `src/a` is included AND present on disk, yet its index entry
        // still carries a stale skip-worktree bit. It is a noop (not re-written),
        // so it flows through the prior-record path which must clear the bit.
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const staleSkip: IndexEntry = {
          ...makeEntry('src/a', srcId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [staleSkip]);
        await seedWorkFile(ctx, 'src/a', 'aaa');

        // Act — nothing is written (the file already matches).
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — no materialisation, but the stale bit is cleared.
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('src/a' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a retained skip-worktree entry whose dirty file was re-created', () => {
    describe('When applySparseCheckout', () => {
      it('Then it is retained AND skip-worktree is cleared', async () => {
        // Arrange — `docs/b` came in as skip-worktree (an excluded file). The user
        // manually re-created it with dirty content. The matcher still excludes it
        // and there is no `force`, so it must be retained — and because the file
        // IS present on disk, its skip-worktree bit must be cleared so `status`
        // sees the now-present dirty file.
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tsparseCheckout = true\n');
        invalidateConfigCache(ctx);
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        const skippedDoc: IndexEntry = {
          ...makeEntry('docs/b', docId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [makeEntry('src/a', srcId), skippedDoc]);
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'MANUALLY RE-CREATED DIRTY');

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — retained, file left on disk, skip-worktree cleared.
        expect(result.retained).toEqual(['docs/b']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b`)).toBe(true);
        const byPath = await readBackIndex(ctx);
        expect(byPath.get('docs/b' as FilePath)?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a workdir path that ends with a slash', () => {
    describe('When applySparseCheckout', () => {
      it('Then working-tree paths still resolve', async () => {
        // Arrange — a trailing-slash workDir exercises the `joinPath` slash branch.
        const base = createMemoryContext();
        const ctx: Context = {
          ...base,
          layout: { ...base.layout, workDir: `${base.layout.workDir}/` },
        };
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(base, 'src/a', 'aaa');
        await seedWorkFile(base, 'docs/b', 'bbb');
        await seedIndex(ctx, [makeEntry('src/a', srcId), await cleanEntry(base, 'docs/b', docId)]);

        // Act
        const result = await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — the excluded file is found and removed despite the slash.
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
        expect(await base.fs.exists(`${base.layout.workDir}/docs/b`)).toBe(false);
      });
    });
  });

  describe('Given a changeset with add/delete entries', () => {
    describe('When applySparseCheckout', () => {
      it('Then the progress total equals the non-noop entry count', async () => {
        // Arrange — one add, one delete; the changeset stats feed the progress
        // `total`. A mutated `stats[kind] += 1 → -= 1` would shift that total.
        const base = createMemoryContext();
        const update = vi.fn();
        const ctx: Context = {
          ...base,
          progress: { start: vi.fn(), update, end: vi.fn() },
        };
        const aId = await writeBlob(ctx, 'aaa');
        const bId = await writeBlob(ctx, 'bbb');
        const cId = await writeBlob(ctx, 'ccc');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        await seedIndex(ctx, [
          makeEntry('src/a', aId),
          await cleanEntry(ctx, 'docs/b', bId),
          skipWorktreeOf(makeEntry('src/c', cId)),
        ]);

        // Act
        await applySparseCheckout(ctx, { matcher: srcOnly });

        // Assert — every progress tick reports total = 2 (one add + one delete).
        expect(update).toHaveBeenCalled();
        for (const call of update.mock.calls) {
          expect(call[2]).toBe(2);
        }
      });
    });
  });

  describe('Given applyChangeset throws mid-apply', () => {
    describe('When applySparseCheckout', () => {
      it('Then the index lock is released', async () => {
        // Arrange — a failing object read makes the `add` step throw; the `finally`
        // block must still release the lock so the repo is not left wedged.
        const ctx = createMemoryContext();
        const skipped: IndexEntry = {
          ...makeEntry('src/a', 'f'.repeat(40) as ObjectId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [skipped]);

        // Act — the matcher includes src/a, so applyChangeset tries to read a
        // blob that does not exist and throws.
        let caught: unknown;
        try {
          await applySparseCheckout(ctx, { matcher: srcOnly });
        } catch (err) {
          caught = err;
        }

        // Assert — it threw a TsgitError, and the lock file was cleaned up by `finally`.
        expect(caught).toBeInstanceOf(TsgitError);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe("Given index '*.txt eol=crlf' and work tree '*.txt eol=lf'", () => {
    describe('When a path enters the cone', () => {
      it('Then it is written CRLF', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const rules = await writeBlob(ctx, '*.txt eol=crlf\n');
        const fileId = await writeBlob(ctx, 'a\nb\n');
        const skipped: IndexEntry = {
          ...makeEntry('src/a.txt', fileId),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [makeEntry('.gitattributes', rules), skipped]);
        await seedWorkFile(ctx, '.gitattributes', '*.txt eol=lf\n');
        const matcher: SparseMatcher = (path) => path === '.gitattributes' || srcOnly(path);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, { matcher });

        // Assert
        const written = await ctx.fs.read(`${ctx.layout.workDir}/src/a.txt`);
        expect(decoder.decode(written)).toBe('a\r\nb\r\n');
      });
    });
  });

  describe('Given a regular file where a re-included entry leading directory is due', () => {
    describe('When applySparseCheckout includes the entry', () => {
      it('Then nothing is written, the file is kept, skip-worktree is cleared and one warning names the file', async () => {
        // Arrange
        const base = createMemoryContext();
        const warnings: string[] = [];
        const ctx = { ...base, logger: { warn: (message: string) => warnings.push(message) } };
        const id = await writeBlob(ctx, 'xxx');
        const skipped: IndexEntry = {
          ...makeEntry('d/x', id),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [skipped]);
        await seedWorkFile(ctx, 'd', 'occupant');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: undefined });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect(decoder.decode(await ctx.fs.read(`${ctx.layout.workDir}/d`))).toBe('occupant');
        expect((await readBackIndex(ctx)).get('d/x' as FilePath)?.flags.skipWorktree).toBe(false);
        expect(warnings).toEqual([
          'The following paths were already present and thus not updated despite sparse patterns:\n\td\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.',
        ]);
      });
    });
  });

  describe('Given a dangling symlink at a re-included path', () => {
    describe('When applySparseCheckout includes the entry', () => {
      it('Then the link is kept and nothing is warned', async () => {
        // Arrange
        const base = createMemoryContext();
        const warnings: string[] = [];
        const ctx = { ...base, logger: { warn: (message: string) => warnings.push(message) } };
        const id = await writeBlob(ctx, 'xxx');
        const skipped: IndexEntry = {
          ...makeEntry('f', id),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        };
        await seedIndex(ctx, [skipped]);
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/f`);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: undefined });

        // Assert
        expect(result.materialized).toBe(0);
        expect(await ctx.fs.readlink(`${ctx.layout.workDir}/f`)).toBe('nowhere');
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given two re-included entries under one file', () => {
    describe('When applySparseCheckout includes them', () => {
      it('Then one warning lists the file once per entry', async () => {
        // Arrange
        const base = createMemoryContext();
        const warnings: string[] = [];
        const ctx = { ...base, logger: { warn: (message: string) => warnings.push(message) } };
        const id = await writeBlob(ctx, 'xxx');
        const skip = (path: string): IndexEntry => ({
          ...makeEntry(path, id),
          flags: { ...STAGE0_FLAGS, skipWorktree: true },
        });
        await seedIndex(ctx, [skip('d/x'), skip('d/y')]);
        await seedWorkFile(ctx, 'd', 'occupant');
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, { matcher: undefined });

        // Assert
        expect(warnings).toEqual([
          'The following paths were already present and thus not updated despite sparse patterns:\n\td\n\td\n\nAfter fixing the above paths, you may want to run `git sparse-checkout reapply`.',
        ]);
      });
    });
  });
});

describe('commands/internal/apply-sparse-checkout cone directory cleanup', () => {
  describe.each([
    ['an ignored file', async (ctx: Context) => seedWorkFile(ctx, 'docs/x.log', 'x')],
    ['an ignored directory', async (ctx: Context) => seedWorkFile(ctx, 'docs/ig/y', 'y')],
    ['an empty subdirectory', async (ctx: Context) => ctx.fs.mkdir(`${ctx.layout.workDir}/docs/e`)],
    [
      'an ignored nested repository',
      async (ctx: Context) => seedWorkFile(ctx, 'docs/nr/.git/HEAD', 'ref: refs/heads/main\n'),
    ],
  ])('Given %s outside the cone', (_label, arrange) => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory is removed with it and nothing is reported', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut(arrange);

        // Assert
        expect(await existsAt(ctx, 'docs')).toBe(false);
        expect(result).toEqual({ materialized: 0, removed: 1, retained: [] });
      });
    });
  });

  describe('Given the flagged entry already absent and its directory empty', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory is removed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/docs`);
        await seedIndex(ctx, [
          makeEntry('src/a', srcId),
          skipWorktreeOf(makeEntry('docs/b', docId)),
        ]);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs')).toBe(false);
      });
    });
  });

  describe.each([
    ['an untracked file', async (ctx: Context) => seedWorkFile(ctx, 'docs/u', 'u')],
    [
      'a symlink',
      async (ctx: Context) => ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/docs/l`),
    ],
  ])('Given %s outside the cone', (_label, arrange) => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory stays and is reported', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut(arrange);

        // Assert
        expect(await existsAt(ctx, 'docs')).toBe(true);
        expect(result.untrackedDirectories).toEqual(['docs']);
      });
    });
  });

  describe.each([
    ['beside the tracked file that has its U+FFFD spelling', 'docs/f\uFFFD', 'docs/f\uDCE9', ''],
    ['covered by an ignore rule as U+FFFD', 'docs/b', 'docs/f\uDCE9', 'f\uFFFD\n'],
    ['that names a directory', 'docs/b', 'docs/f\uDCE9/x', 'f\uFFFD/\n'],
  ])('Given a name outside the cone that is not UTF-8, %s', (_label, tracked, raw, exclude) => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory stays with that name and is reported', async () => {
        // Arrange
        const sut = narrowAfter;
        const arrange = async (ctx: Context): Promise<void> => {
          const srcId = await writeBlob(ctx, 'aaa');
          const docId = await writeBlob(ctx, 'bbb');
          await seedWorkFile(ctx, tracked, 'bbb');
          await seedIndex(ctx, [makeEntry('src/a', srcId), await cleanEntry(ctx, tracked, docId)]);
          if (tracked !== 'docs/b') await ctx.fs.rm(`${ctx.layout.workDir}/docs/b`);
          await seedWorkFile(ctx, raw, 'precious');
        };

        // Act
        const { ctx, result } = await sut(arrange, exclude);

        // Assert
        expect(result.untrackedDirectories).toEqual(['docs']);
        expect(await existsAt(ctx, raw)).toBe(true);
      });
    });
  });

  describe('Given an untracked file two directories down outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the top directory stays and is reported', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut((c) => seedWorkFile(c, 'docs/sub/u', 'u'));

        // Assert
        expect(await existsAt(ctx, 'docs/sub/u')).toBe(true);
        expect(result.untrackedDirectories).toEqual(['docs']);
      });
    });
  });

  describe('Given a nested repository whose own content is excluded', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory stays and is reported', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut(async (c) => {
          await seedWorkFile(c, 'docs/nr/.git/HEAD', 'ref: refs/heads/main\n');
          await seedWorkFile(c, 'docs/nr/z', 'z');
        }, 'docs/nr/*\n');

        // Assert
        expect(await existsAt(ctx, 'docs/nr/z')).toBe(true);
        expect(result.untrackedDirectories).toEqual(['docs']);
      });
    });
  });

  describe('Given a tracked ignore file the verb flags out and an untracked file it covers', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory is removed and no untracked directory is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const ignoreId = await writeBlob(ctx, '*.tmp\n');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'other/.gitignore', '*.tmp\n');
        await seedWorkFile(ctx, 'other/z.tmp', 'z');
        await seedIndex(ctx, [
          makeEntry('src/a', srcId),
          await cleanEntry(ctx, 'other/.gitignore', ignoreId),
        ]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'other')).toBe(false);
        expect(result.untrackedDirectories).toBeUndefined();
      });
    });
  });

  describe('Given untracked files in two directories outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directories are reported in path order', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'aaa');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'zeta/u', 'u');
        await seedWorkFile(ctx, 'alpha/u', 'u');
        await seedIndex(ctx, [
          makeEntry('src/a', id),
          skipWorktreeOf(makeEntry('zeta/f', id)),
          skipWorktreeOf(makeEntry('alpha/f', id)),
        ]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(result.untrackedDirectories).toEqual(['alpha', 'zeta']);
      });
    });
  });

  describe('Given untracked files in a and a-b outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then a-b comes first, as git orders a-b/ before a/', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'aaa');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'a/u', 'u');
        await seedWorkFile(ctx, 'a-b/u', 'u');
        await seedIndex(ctx, [
          makeEntry('src/a', id),
          skipWorktreeOf(makeEntry('a-b/f', id)),
          skipWorktreeOf(makeEntry('a/f', id)),
        ]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(result.untrackedDirectories).toEqual(['a-b', 'a']);
      });
    });
  });

  describe('Given an ignored file and no inConeDirectory', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the ignored file stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedNarrowing(ctx);
        await writeExclude(ctx, '*.log\n');
        await seedWorkFile(ctx, 'docs/x.log', 'x');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: coneOf(['src']).matcher });

        // Assert
        expect(await existsAt(ctx, 'docs/x.log')).toBe(true);
        expect(result.untrackedDirectories).toBeUndefined();
      });
    });
  });

  describe('Given an unmerged entry beside an ignored file outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the ignored file and the stages stay', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/c', 'ccc');
        await seedWorkFile(ctx, 'docs/b', 'bbb');
        await seedWorkFile(ctx, 'docs/x.log', 'x');
        await writeExclude(ctx, '*.log\n');
        await seedIndex(ctx, [
          { ...makeEntry('src/c', id), flags: { ...STAGE0_FLAGS, stage: 2 } },
          await cleanEntry(ctx, 'docs/b', docId),
        ]);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs/x.log')).toBe(true);
        const stages = (await readIndex(ctx)).entries.map((entry) => entry.flags.stage);
        expect(stages).toContain(2);
      });
    });
  });

  describe('Given the cone of docs/keep and an ignored file in its parent directory', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then only the directory outside the cone is a candidate', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'aaa');
        await seedWorkFile(ctx, 'docs/b', 'aaa');
        await seedWorkFile(ctx, 'docs/x.log', 'x');
        await writeExclude(ctx, '*.log\n');
        await seedIndex(ctx, [
          makeEntry('docs/b', id),
          skipWorktreeOf(makeEntry('docs/other/c', id)),
        ]);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, coneOf(['docs/keep']));

        // Assert
        expect(await existsAt(ctx, 'docs/x.log')).toBe(true);
      });
    });
  });

  describe('Given a modified file and an ignored file outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then both stay', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedNarrowing(ctx);
        await seedWorkFile(ctx, 'docs/b', 'changed content');
        await seedWorkFile(ctx, 'docs/x.log', 'x');
        await writeExclude(ctx, '*.log\n');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(result.retained).toEqual(['docs/b']);
        expect(await existsAt(ctx, 'docs/b')).toBe(true);
        expect(await existsAt(ctx, 'docs/x.log')).toBe(true);
      });
    });
  });

  describe('Given a file standing where the flagged entry directory is', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the file stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeBlob(ctx, 'aaa');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await seedWorkFile(ctx, 'docs', 'occupant');
        await seedIndex(ctx, [makeEntry('src/a', id), skipWorktreeOf(makeEntry('docs/b', id))]);
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs')).toBe(true);
      });
    });
  });

  describe('Given an ignored file inside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then it stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedNarrowing(ctx);
        await seedWorkFile(ctx, 'src/x.log', 'x');
        await writeExclude(ctx, '*.log\n');
        const sut = applySparseCheckout;

        // Act
        await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'src/x.log')).toBe(true);
      });
    });
  });

  describe('Given the directory outside the cone is a link to a directory holding untracked files', () => {
    const linkDocsToStore = async (ctx: Context): Promise<void> => {
      await ctx.fs.rmRecursive(`${ctx.layout.workDir}/docs`);
      await seedWorkFile(ctx, 'store/sub/g', 'g');
      await seedWorkFile(ctx, 'store/h', 'h');
      await ctx.fs.symlink('store', `${ctx.layout.workDir}/docs`);
    };

    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the contents behind the link go, the link and its target directory stay', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut(linkDocsToStore);

        // Assert
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/docs`)).isSymbolicLink).toBe(true);
        expect(await existsAt(ctx, 'store')).toBe(true);
        expect(await existsAt(ctx, 'store/sub')).toBe(false);
        expect(await existsAt(ctx, 'store/h')).toBe(false);
        expect(result.untrackedDirectories).toBeUndefined();
      });
    });
  });

  describe('Given the directory outside the cone is a link to a directory whose file name holds a byte that is not UTF-8', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then that file goes', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx } = await sut(async (seeded) => {
          await seeded.fs.rmRecursive(`${seeded.layout.workDir}/docs`);
          await seedWorkFile(seeded, 'store/h\uDCE9', 'h');
          await seeded.fs.symlink('store', `${seeded.layout.workDir}/docs`);
        });

        // Assert
        expect(await ctx.fs.readdir(`${ctx.layout.workDir}/store`)).toEqual([]);
      });
    });
  });

  describe('Given a directory outside the cone behind a linked parent directory', () => {
    const seedBehindLink = async (ctx: Context): Promise<void> => {
      const srcId = await writeBlob(ctx, 'aaa');
      const otherId = await writeBlob(ctx, 'bbb');
      await seedWorkFile(ctx, 'src/a', 'aaa');
      await seedWorkFile(ctx, 'store/other/g', 'g');
      await seedWorkFile(ctx, 'store/h', 'h');
      await ctx.fs.symlink('store', `${ctx.layout.workDir}/docs`);
      await seedIndex(ctx, [makeEntry('docs/other/c', otherId), makeEntry('src/a', srcId)]);
    };

    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory goes with its untracked files and the linked parent stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedBehindLink(ctx);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['docs/keep', 'src']));

        // Assert
        expect(await existsAt(ctx, 'store/other')).toBe(false);
        expect(await existsAt(ctx, 'store/h')).toBe(true);
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/docs`)).isSymbolicLink).toBe(true);
        expect(result.untrackedDirectories).toBeUndefined();
      });
    });
  });

  describe.each([
    ['a file', async (ctx: Context) => seedWorkFile(ctx, 'store', 's')],
    ['nothing', async (_ctx: Context) => undefined],
  ])('Given the directory outside the cone is a link to %s', (_label, arrangeTarget) => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the link stays and nothing is reported', async () => {
        // Arrange
        const sut = narrowAfter;

        // Act
        const { ctx, result } = await sut(async (c) => {
          await c.fs.rmRecursive(`${c.layout.workDir}/docs`);
          await arrangeTarget(c);
          await c.fs.symlink('store', `${c.layout.workDir}/docs`);
        });

        // Assert
        expect((await ctx.fs.lstat(`${ctx.layout.workDir}/docs`)).isSymbolicLink).toBe(true);
        expect(result.untrackedDirectories).toBeUndefined();
      });
    });
  });

  describe('Given the stat of the target of a link outside the cone fails', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the failure surfaces and the target stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedNarrowing(ctx);
        await seedWorkFile(ctx, 'store/h', 'h');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/docs`);
        await ctx.fs.symlink('store', `${ctx.layout.workDir}/docs`);
        const original = ctx.fs.stat.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'stat').mockImplementation(async (path) => {
          if (path.endsWith('/docs')) throw new Error('stat docs');
          return original(path);
        });
        const sut = applySparseCheckout;

        // Act
        const attempt = sut(ctx, coneOf(['src']));

        // Assert
        await expect(attempt).rejects.toThrow('stat docs');
        expect(await existsAt(ctx, 'store/h')).toBe(true);
      });
    });
  });
});

const EXPECT_FILES_CONFIG =
  '[core]\n\tsparseCheckout = true\n[sparse]\n\texpectFilesOutsideOfPatterns = true\n';

/** The repository set to expect files outside the patterns, so a present flagged file keeps its bit. */
const expectingFilesContext = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, EXPECT_FILES_CONFIG);
  invalidateConfigCache(ctx);
  return ctx;
};

/** `src/a` (kept) and a flagged `docs/b` present on disk, clean or carrying other bytes. */
const seedFlaggedPresent = async (ctx: Context, modified: boolean): Promise<IndexEntry> => {
  const srcId = await writeBlob(ctx, 'aaa');
  const docId = await writeBlob(ctx, 'bbb');
  await seedWorkFile(ctx, 'src/a', 'aaa');
  await seedWorkFile(ctx, 'docs/b', modified ? 'changed' : 'bbb');
  const flagged = skipWorktreeOf(
    modified ? makeEntry('docs/b', docId) : await cleanEntry(ctx, 'docs/b', docId),
  );
  await seedIndex(ctx, [makeEntry('src/a', srcId), flagged]);
  return flagged;
};

describe('commands/internal/apply-sparse-checkout under expectFilesOutsideOfPatterns', () => {
  describe('Given a flagged clean file present outside the patterns', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the file stays, nothing is removed or retained and its entry is unchanged', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        const flagged = await seedFlaggedPresent(ctx, false);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await existsAt(ctx, 'docs/b')).toBe(true);
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect((await readBackIndex(ctx)).get('docs/b' as FilePath)).toEqual(flagged);
      });
    });
  });

  describe('Given a flagged modified file present outside the patterns', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then the file stays, nothing is retained and the entry keeps the bit', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        await seedFlaggedPresent(ctx, true);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(await existsAt(ctx, 'docs/b')).toBe(true);
        expect(result.retained).toEqual([]);
        const entry = (await readBackIndex(ctx)).get('docs/b' as FilePath);
        expect(entry?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a flagged modified file alone in a directory outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory is removed with the file and nothing is reported', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        await seedFlaggedPresent(ctx, true);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs')).toBe(false);
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
      });
    });
  });

  describe('Given a flagged modified file beside an untracked file outside the cone', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the directory and both files stay and the directory is reported', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        await seedFlaggedPresent(ctx, true);
        await seedWorkFile(ctx, 'docs/u', 'u');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs/b')).toBe(true);
        expect(await existsAt(ctx, 'docs/u')).toBe(true);
        expect(result.untrackedDirectories).toEqual(['docs']);
      });
    });
  });

  describe('Given a directory holding an untracked file where a flagged file is tracked', () => {
    describe('When applySparseCheckout narrows with inConeDirectory', () => {
      it('Then the untracked file stays and the top directory is reported', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        await seedFlaggedPresent(ctx, false);
        await ctx.fs.rm(`${ctx.layout.workDir}/docs/b`);
        await seedWorkFile(ctx, 'docs/b/u', 'u');
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, coneOf(['src']));

        // Assert
        expect(await existsAt(ctx, 'docs/b/u')).toBe(true);
        expect(result.untrackedDirectories).toEqual(['docs']);
      });
    });
  });

  describe('Given a flagged entry whose file is absent', () => {
    describe('When applySparseCheckout narrows', () => {
      it('Then its entry is unchanged and nothing is pruned', async () => {
        // Arrange
        const ctx = await expectingFilesContext();
        const srcId = await writeBlob(ctx, 'aaa');
        const docId = await writeBlob(ctx, 'bbb');
        await seedWorkFile(ctx, 'src/a', 'aaa');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/docs`);
        const flagged = skipWorktreeOf(makeEntry('docs/b', docId));
        await seedIndex(ctx, [makeEntry('src/a', srcId), flagged]);
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result).toEqual({ materialized: 0, removed: 0, retained: [] });
        expect((await readBackIndex(ctx)).get('docs/b' as FilePath)).toEqual(flagged);
        expect(await existsAt(ctx, 'docs')).toBe(true);
      });
    });
  });

  describe('Given sparse checkout on in the config and a present flagged clean file outside the patterns', () => {
    const arrange = async () => {
      const ctx = createMemoryContext();
      const id = await writeBlob(ctx, 'bbb');
      await seedWorkFile(ctx, 'docs/b', 'bbb');
      const entry = skipWorktreeOf(await cleanEntry(ctx, 'docs/b', id));
      await seedIndex(ctx, [entry]);
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tsparseCheckout = true\n');
      invalidateConfigCache(ctx);
      return { ctx, entry };
    };

    describe('When applySparseCheckout runs with a disabled start config', () => {
      it('Then the file stays, nothing is removed or retained and its stored entry is unchanged', async () => {
        // Arrange
        const { ctx, entry } = await arrange();
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, {
          matcher: srcOnly,
          startConfig: { enabled: false, cone: false, expectFilesOutsideOfPatterns: false },
        });

        // Assert
        expect(result.removed).toBe(0);
        expect(result.retained).toEqual([]);
        expect(await existsAt(ctx, 'docs/b')).toBe(true);
        expect((await readRawIndex(ctx)).entries).toEqual([entry]);
      });
    });

    describe('When applySparseCheckout runs with no start config', () => {
      it('Then the bit is cleared on read and the clean file is removed', async () => {
        // Arrange
        const { ctx } = await arrange();
        const sut = applySparseCheckout;

        // Act
        const result = await sut(ctx, { matcher: srcOnly });

        // Assert
        expect(result.removed).toBe(1);
        expect(await existsAt(ctx, 'docs/b')).toBe(false);
        expect((await readRawIndex(ctx)).entries[0]?.flags.skipWorktree).toBe(true);
      });
    });
  });
});
