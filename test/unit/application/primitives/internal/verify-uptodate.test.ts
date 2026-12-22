import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidateConfigCache } from '../../../../../src/application/primitives/config-read.js';
import { requireWorkTree } from '../../../../../src/application/primitives/internal/repo-state.js';
import {
  createUptodateJudge,
  notUptodatePaths,
  type TargetLeaf,
  uptodateCandidates,
} from '../../../../../src/application/primitives/internal/verify-uptodate.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../../src/domain/error.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
} from '../../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import { withExecutableWorkFile } from '../../../support/executable-work-file.js';
import { buildSeededContext, recordedStatOf } from '../fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

type SeededContext = Awaited<ReturnType<typeof buildSeededContext>>;

const workDirOf = (ctx: SeededContext): string => requireWorkTree(ctx, 'test');

const writeBlob = (ctx: SeededContext, content: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  });

const writeWork = async (ctx: SeededContext, name: string, body: string): Promise<void> => {
  await ctx.fs.write(`${workDirOf(ctx)}/${name}`, new TextEncoder().encode(body));
};

const statEntryOf = async (
  ctx: SeededContext,
  name: string,
  id: ObjectId,
  extra: Partial<IndexEntry> = {},
): Promise<IndexEntry> => {
  const stat = await ctx.fs.lstat(`${workDirOf(ctx)}/${name}`);
  return entryOf(name, id, { ...recordedStatOf(stat), ...extra });
};

// An index file written before every entry makes each entry racy; one written after makes none.
const RACY_INDEX_MTIME = { seconds: 1, nanoseconds: 0 };
const SETTLED_INDEX_MTIME = { seconds: 2 ** 31, nanoseconds: 0 };

const writeConfig = async (ctx: SeededContext, body: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, body);
  invalidateConfigCache(ctx);
};

const ID_A = 'a'.repeat(40) as ObjectId;
const ID_B = 'b'.repeat(40) as ObjectId;

const entryOf = (path: string, id: ObjectId, extra: Partial<IndexEntry> = {}): IndexEntry => ({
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
  flags: STAGE0_FLAGS,
  path: path as FilePath,
  ...extra,
});

const indexOf = (entries: ReadonlyArray<IndexEntry>): GitIndex => ({
  version: 2,
  entries,
  extensions: [],
  trailerSha: new Uint8Array(0),
});

const leafOf = (
  path: string,
  id: ObjectId,
  mode: TargetLeaf['mode'] = FILE_MODE.REGULAR,
): TargetLeaf => ({
  path: path as FilePath,
  id,
  mode,
});

const FLAGS = [
  { label: 'skipWorktree', flags: { ...STAGE0_FLAGS, skipWorktree: true } },
  { label: 'assumeValid', flags: { ...STAGE0_FLAGS, assumeValid: true } },
] as const;

describe('uptodateCandidates', () => {
  const sut = uptodateCandidates;

  describe.each(FLAGS)('Given a $label entry whose id the target changes', ({ flags }) => {
    describe('When the candidates are selected', () => {
      it('Then it is the one candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });

        // Act
        const result = sut(indexOf([entry]), [leafOf('a', ID_B)], undefined);

        // Assert
        expect(result).toEqual([entry]);
      });
    });
  });

  describe.each(FLAGS)('Given a $label entry', ({ flags }) => {
    describe('When the target changes only its mode', () => {
      it('Then it is a candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });

        // Act
        const result = sut(indexOf([entry]), [leafOf('a', ID_A, FILE_MODE.EXECUTABLE)], undefined);

        // Assert
        expect(result).toEqual([entry]);
      });
    });

    describe('When the target lacks its path', () => {
      it('Then it is a candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });

        // Act
        const result = sut(indexOf([entry]), [], undefined);

        // Assert
        expect(result).toEqual([entry]);
      });
    });

    describe('When the target keeps its id and mode', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });

        // Act
        const result = sut(indexOf([entry]), [leafOf('a', ID_A)], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When it has a stage-1 sibling at its path', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });
        const sibling = entryOf('a', ID_A, { flags: { ...STAGE0_FLAGS, stage: 1 } });

        // Act
        const result = sut(indexOf([entry, sibling]), [], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When it is a gitlink', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags, mode: FILE_MODE.GITLINK });

        // Act
        const result = sut(indexOf([entry]), [], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When its path is lossy', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags, pathBytes: new Uint8Array([0x61, 0xff]) });

        // Act
        const result = sut(indexOf([entry]), [], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When the sparse patterns accept its path', () => {
      it('Then it is a candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags });

        // Act
        const result = sut(indexOf([entry]), [], () => true);

        // Assert
        expect(result).toEqual([entry]);
      });
    });
  });

  describe('Given a skipWorktree entry the sparse patterns leave out', () => {
    describe('When the candidates are selected', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags: FLAGS[0].flags });

        // Act
        const result = sut(indexOf([entry]), [], () => false);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given an assumeValid entry without the skipWorktree bit outside the sparse patterns', () => {
    describe('When the candidates are selected', () => {
      it('Then it is a candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags: FLAGS[1].flags });

        // Act
        const result = sut(indexOf([entry]), [], () => false);

        // Assert
        expect(result).toEqual([entry]);
      });
    });
  });

  describe('Given an unflagged entry the target changes', () => {
    describe('When the candidates are selected', () => {
      it('Then there is no candidate', () => {
        // Arrange
        const entry = entryOf('a', ID_A);

        // Act
        const result = sut(indexOf([entry]), [leafOf('a', ID_B)], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given an index with no entry and an empty target', () => {
    describe('When the candidates are selected', () => {
      it('Then there is none', () => {
        // Arrange & Act
        const result = sut(indexOf([]), [], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a flagged entry and a target whose other path differs', () => {
    describe('When the candidates are selected', () => {
      it('Then the target entry of the same key is the one compared', () => {
        // Arrange
        const entry = entryOf('a', ID_A, { flags: FLAGS[0].flags });

        // Act
        const result = sut(indexOf([entry]), [leafOf('b', ID_B), leafOf('a', ID_A)], undefined);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('notUptodatePaths', () => {
  const sut = notUptodatePaths;

  describe('Given an entry whose recorded stat does not match its file, When the candidates are judged', () => {
    it('Then the path is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', 'edited');

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entryOf('a', id)], undefined);

      // Assert
      expect(result).toEqual(['a']);
    });
  });

  describe('Given a flagged entry whose file is absent, When judged', () => {
    it('Then nothing is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entryOf('a', id)], undefined);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given a symlink entry whose recorded stat matches the link, When judged', () => {
    it('Then nothing is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'target');
      await ctx.fs.symlink('target', `${workDirOf(ctx)}/l`);
      const entry = await statEntryOf(ctx, 'l', id, { mode: FILE_MODE.SYMLINK });

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], SETTLED_INDEX_MTIME);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given a regular file standing where the entry leading directory is due, When judged', () => {
    it('Then the path is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 's', 'indexed');

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entryOf('s/a', id)], undefined);

      // Assert
      expect(result).toEqual(['s/a']);
    });
  });

  describe('Given a directory at the entry path with core.filemode = false, When judged', () => {
    it('Then the path is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await ctx.fs.mkdir(`${workDirOf(ctx)}/a`);
      await writeConfig(ctx, '[core]\n\tfilemode = false\n');
      const entry = await statEntryOf(ctx, 'a', id);

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], SETTLED_INDEX_MTIME);

      // Assert
      expect(result).toEqual(['a']);
    });
  });

  describe('Given a stat-matching entry and a file whose exec bit is set, When judged', () => {
    it.each([
      { label: 'trusted', config: '', expected: ['a'] },
      { label: 'untrusted', config: '[core]\n\tfilemode = false\n', expected: [] },
    ])('Then with the exec bit $label the result is $expected', async ({ config, expected }) => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', 'indexed');
      const entry = await statEntryOf(ctx, 'a', id);
      await writeConfig(ctx, config);
      withExecutableWorkFile(ctx);

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], SETTLED_INDEX_MTIME);

      // Assert
      expect(result).toEqual(expected);
    });
  });

  describe('Given an entry from the file stat and an index written after every entry, When judged', () => {
    const drift = async (
      change: (e: IndexEntry) => Partial<IndexEntry>,
      config = '',
    ): Promise<ReadonlyArray<FilePath>> => {
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', 'indexed');
      const recorded = await statEntryOf(ctx, 'a', id);
      await writeConfig(ctx, config);
      return sut(ctx, workDirOf(ctx), [{ ...recorded, ...change(recorded) }], SETTLED_INDEX_MTIME);
    };

    it('Then an unchanged entry is not reported', async () => {
      // Arrange & Act
      const result = await drift(() => ({}));

      // Assert
      expect(result).toEqual([]);
    });

    it.each([
      { label: 'mtime', change: (e: IndexEntry) => ({ mtimeSeconds: e.mtimeSeconds - 1 }) },
      { label: 'size', change: (e: IndexEntry) => ({ fileSize: e.fileSize + 1 }) },
      { label: 'ctime', change: (e: IndexEntry) => ({ ctimeSeconds: e.ctimeSeconds + 1 }) },
      { label: 'inode', change: (e: IndexEntry) => ({ ino: e.ino + 1 }) },
    ])('Then a drifted $label is reported', async ({ change }) => {
      // Arrange & Act
      const result = await drift(change);

      // Assert
      expect(result).toEqual(['a']);
    });

    it('Then a drifted ctime is ignored under core.trustCtime = false', async () => {
      // Arrange & Act
      const result = await drift(
        (e) => ({ ctimeSeconds: e.ctimeSeconds + 1 }),
        '[core]\n\ttrustCtime = false\n',
      );

      // Assert
      expect(result).toEqual([]);
    });

    it('Then a drifted inode is ignored under core.checkStat = minimal', async () => {
      // Arrange & Act
      const result = await drift((e) => ({ ino: e.ino + 1 }), '[core]\n\tcheckStat = minimal\n');

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given a racy stat-matching entry, When judged', () => {
    it.each([
      { label: 'the same', body: 'indexed', expected: [] },
      { label: 'a different', body: 'edited', expected: ['a'] },
    ])('Then with $label content the result is $expected', async ({ body, expected }) => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', body);
      const entry = await statEntryOf(ctx, 'a', id);

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], RACY_INDEX_MTIME);

      // Assert
      expect(result).toEqual(expected);
    });
  });

  describe('Given a settled stat-matching entry whose file content differs, When judged', () => {
    it('Then the stat is trusted and nothing is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', 'edited');
      const entry = await statEntryOf(ctx, 'a', id);

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], SETTLED_INDEX_MTIME);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given a stat-matching clean file and an unknown index mtime, When judged', () => {
    it('Then nothing is reported', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      await writeWork(ctx, 'a', 'indexed');
      const entry = await statEntryOf(ctx, 'a', id);

      // Act
      const result = await sut(ctx, workDirOf(ctx), [entry], undefined);

      // Assert
      expect(result).toEqual([]);
    });
  });

  describe('Given three offenders given out of order, When judged', () => {
    it('Then they are returned in path order', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      for (const name of ['c', 'a', 'b']) await writeWork(ctx, name, 'edited');
      const entries = ['c', 'a', 'b'].map((name) => entryOf(name, id));

      // Act
      const result = await sut(ctx, workDirOf(ctx), entries, undefined);

      // Assert
      expect(result).toEqual(['a', 'b', 'c']);
    });
  });

  describe('Given an lstat that fails with another refusal, When judged', () => {
    it('Then the refusal propagates', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const id = await writeBlob(ctx, 'indexed');
      const refusal = new TsgitError({ code: 'PERMISSION_DENIED', path: 'a' });
      vi.spyOn(ctx.fs, 'lstat').mockRejectedValue(refusal);
      if (ctx.fs.tryLstat !== undefined) vi.spyOn(ctx.fs, 'tryLstat').mockRejectedValue(refusal);
      let caught: unknown;

      // Act
      try {
        await sut(ctx, workDirOf(ctx), [entryOf('a', id)], undefined);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({ code: 'PERMISSION_DENIED', path: 'a' });
    });
  });
});

describe('createUptodateJudge', () => {
  const judgeFile = async (
    mtime: typeof RACY_INDEX_MTIME,
    shape: { readonly blob: string; readonly config?: string; readonly executable?: boolean },
    change: (e: IndexEntry) => Partial<IndexEntry> = () => ({}),
  ): Promise<boolean> => {
    const ctx = await buildSeededContext();
    const id = await writeBlob(ctx, shape.blob);
    await writeWork(ctx, 'a', 'indexed');
    const recorded = await statEntryOf(ctx, 'a', id);
    await writeConfig(ctx, shape.config ?? '');
    if (shape.executable === true) withExecutableWorkFile(ctx);
    const sut = createUptodateJudge(ctx, mtime);
    const absPath = `${workDirOf(ctx)}/a`;
    return sut({ ...recorded, ...change(recorded) }, absPath, await ctx.fs.lstat(absPath));
  };

  describe('Given a settled entry whose stat matches and whose blob holds other bytes of the same size', () => {
    describe('When judged', () => {
      it('Then the file is up to date, with no content read', async () => {
        // Arrange & Act
        const result = await judgeFile(SETTLED_INDEX_MTIME, { blob: 'INDEXED' });

        // Assert
        expect(result).toBe(false);
      });
    });
  });

  describe('Given a settled entry recorded a second before the file mtime', () => {
    describe('When judged', () => {
      it('Then the file is not up to date', async () => {
        // Arrange & Act
        const result = await judgeFile(SETTLED_INDEX_MTIME, { blob: 'indexed' }, (e) => ({
          mtimeSeconds: e.mtimeSeconds - 1,
        }));

        // Assert
        expect(result).toBe(true);
      });
    });
  });

  describe.each([
    { label: 'the same bytes', blob: 'indexed', expected: false },
    { label: 'other bytes', blob: 'INDEXED', expected: true },
  ])('Given a racy entry whose blob holds $label', ({ blob, expected }) => {
    describe('When judged', () => {
      it('Then the content read decides', async () => {
        // Arrange & Act
        const result = await judgeFile(RACY_INDEX_MTIME, { blob });

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe.each([
    { label: 'trusted', config: '', expected: true },
    { label: 'untrusted', config: '[core]\n\tfilemode = false\n', expected: false },
  ])(
    'Given a settled entry whose file has the exec bit set and the bit $label',
    ({ config, expected }) => {
      describe('When judged', () => {
        it('Then the verdict follows the trust', async () => {
          // Arrange & Act
          const result = await judgeFile(SETTLED_INDEX_MTIME, {
            blob: 'indexed',
            config,
            executable: true,
          });

          // Assert
          expect(result).toBe(expected);
        });
      });
    },
  );
});
