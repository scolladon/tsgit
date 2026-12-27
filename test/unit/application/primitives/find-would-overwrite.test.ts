import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { init } from '../../../../src/application/commands/init.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import {
  changedPaths,
  findTrackedBeyondSymlink,
  findWouldOverwrite,
  removedPathsOf,
  resultModesOf,
} from '../../../../src/application/primitives/find-would-overwrite.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import * as trust from '../../../../src/application/primitives/read-executable-bit-trust.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { GitIndex, IndexEntry } from '../../../../src/domain/git-index/index.js';
import { STAGE0_FLAGS } from '../../../../src/domain/git-index/index.js';
import { indexPathOfEscaped } from '../../../../src/domain/git-index/index-path-key.js';
import type { MergeConflict, MergeOutcome } from '../../../../src/domain/merge/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { FileMode, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import type { SparseMatcher } from '../../../../src/domain/sparse/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { withExecutableWorkFile } from '../../support/executable-work-file.js';

const blob = (ctx: Context, content: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  });

const entryOf = (path: string, id: ObjectId, mode: FileMode = FILE_MODE.REGULAR): IndexEntry => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode,
  uid: 0,
  gid: 0,
  fileSize: 0,
  id,
  flags: STAGE0_FLAGS,
  path: path as FilePath,
});

const indexOf = (entries: ReadonlyArray<IndexEntry>): GitIndex => ({
  version: 2,
  entries,
  extensions: [],
  trailerSha: new Uint8Array(0),
});

const work = (ctx: Context, path: string, content: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

const set = (...paths: ReadonlyArray<string>): ReadonlySet<FilePath> =>
  new Set(paths.map((p) => p as FilePath));

const skipped = (entry: IndexEntry): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, skipWorktree: true },
});

const asIs = (entry: IndexEntry): IndexEntry => entry;

const onlyInB: SparseMatcher = (path) => path.startsWith('b/');

const A_COMMIT = 'a'.repeat(40) as ObjectId;
const MOVED_HEAD = 'b'.repeat(40);

/** An absorbed submodule checkout at `sub` whose HEAD is `MOVED_HEAD`. */
const layOutMovedSubmodule = async (ctx: Context): Promise<void> => {
  const sub = `${ctx.layout.workDir}/sub`;
  const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
  await ctx.fs.mkdir(sub);
  await ctx.fs.writeUtf8(`${sub}/.git`, 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.writeUtf8(`${moduleDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${moduleDir}/objects`);
  await ctx.fs.writeUtf8(`${moduleDir}/refs/heads/main`, `${MOVED_HEAD}\n`);
};

describe('findWouldOverwrite', () => {
  describe.each([
    ['regular file', FILE_MODE.REGULAR],
    ['symlink', FILE_MODE.SYMLINK],
  ] as const)('Given a tracked %s replaced by a directory', (_kind, mode) => {
    describe('When the changed set names the path', () => {
      it('Then it is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'm/inner', 'inner\n');
        const entry = entryOf('m', await blob(ctx, 'one\n'), mode);
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('m'), indexOf([entry]));

        // Assert
        expect(result).toEqual({ localChanges: ['m'], untracked: [] });
      });
    });
  });

  describe.each([
    ['an exec bit set', async (ctx: Context) => withExecutableWorkFile(ctx)],
    [
      'a symlink swapped in',
      async (ctx: Context) => {
        await ctx.fs.rm(`${ctx.layout.workDir}/a`);
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/a`);
      },
    ],
    ['its content edited', async (ctx: Context) => work(ctx, 'a', 'two\n')],
  ] as const)('Given an assume-valid file with %s and an armed stat cache', (_label, change) => {
    describe('When the changed set names the path', () => {
      it('Then it is a local change, as git re-checks the file ignoring the assume-valid bit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'a', 'one\n');
        const entry = {
          ...entryOf('a', await blob(ctx, 'one\n')),
          flags: { ...STAGE0_FLAGS, assumeValid: true },
        };
        await change(ctx);
        const index = { ...indexOf([entry]), indexMtime: { seconds: 10, nanoseconds: 0 } };
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('a'), index);

        // Assert
        expect(result).toEqual({ localChanges: ['a'], untracked: [] });
      });
    });
  });

  describe.each([
    ['the default', '', ['a']],
    ['core.filemode = false', '[core]\n\tfilemode = false\n', []],
  ] as const)(
    'Given a file differing only by a set exec bit under %s',
    (_label, config, expected) => {
      describe('When the changed set names the path', () => {
        it(`Then the local changes are ${JSON.stringify(expected)}`, async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
          invalidateConfigCache(ctx);
          await work(ctx, 'a', 'one\n');
          const entry = entryOf('a', await blob(ctx, 'one\n'));
          withExecutableWorkFile(ctx);
          const sut = findWouldOverwrite;

          // Act
          const result = await sut(ctx, set('a'), indexOf([entry]));

          // Assert
          expect(result).toEqual({ localChanges: expected, untracked: [] });
        });
      });
    },
  );

  describe('Given three tracked files sharing a directory', () => {
    describe('When the changed set names all three', () => {
      it('Then the directory is lstat-ed once for the whole scan', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const entries: IndexEntry[] = [];
        for (const name of ['d/a', 'd/b', 'd/c']) {
          await work(ctx, name, `${name}\n`);
          entries.push(entryOf(name, await blob(ctx, `${name}\n`)));
        }
        const lstat = vi.spyOn(ctx.fs, 'lstat');

        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('d/a', 'd/b', 'd/c'), indexOf(entries));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
        expect(
          lstat.mock.calls.filter(([path]) => path === `${ctx.layout.workDir}/d`),
        ).toHaveLength(1);
      });
    });
  });

  describe('Given one and then three tracked paths with local edits', () => {
    describe('When findWouldOverwrite runs over each', () => {
      it('Then core.fileMode reads do not grow with the entry count', async () => {
        // Arrange
        const countReads = async (names: ReadonlyArray<string>): Promise<number> => {
          const ctx = createMemoryContext();
          const entries: IndexEntry[] = [];
          for (const name of names) {
            await work(ctx, name, 'edited\n');
            entries.push(entryOf(name, await blob(ctx, `${name}\n`)));
          }
          const reads = vi.spyOn(trust, 'readExecutableBitTrust');
          await findWouldOverwrite(ctx, set(...names), indexOf(entries));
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

  describe('Given a tracked lossy entry and a file named like its decoded view on disk', () => {
    describe('When the changed set carries the escaped key', () => {
      it('Then it is neither a local change nor untracked and the name is never probed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, '\uFFFD.txt', 'view file\n');
        const lossy: IndexEntry = {
          ...entryOf('\uFFFD.txt', committed),
          pathBytes: Uint8Array.from([0xff, 0x2e, 0x74, 0x78, 0x74]),
        };
        const lstat = vi.spyOn(ctx.fs, 'lstat');

        // Act
        const result = await findWouldOverwrite(ctx, set('\uDCFF.txt'), indexOf([lossy]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given an escaped path absent from the index', () => {
    describe('When the changed set carries it', () => {
      it('Then it is never reported untracked and never probed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, '\uFFFD.txt', 'view file\n');
        const lstat = vi.spyOn(ctx.fs, 'lstat');

        // Act
        const result = await findWouldOverwrite(ctx, set('\uDCFF.txt', '\uDCFE.txt'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a file literally named like an escaped key and absent from the index', () => {
    describe('When the changed set carries the escaped key', () => {
      it('Then it is not reported untracked', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, '\uDCFF.txt', 'view file\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('\uDCFF.txt'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a dirty entry whose name holds a real U+FFFD', () => {
    describe('When the changed set carries that path', () => {
      it('Then it is reported as a local change under the same name', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, '\uFFFD.txt', 'dirty\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('\uFFFD.txt'),
          indexOf([entryOf('\uFFFD.txt', committed)]),
        );

        // Assert
        expect(result.localChanges).toEqual(['\uFFFD.txt']);
      });
    });
  });

  describe('Given a stage-0 gitlink whose checkout HEAD moved', () => {
    describe('When the changed set carries its path', () => {
      it('Then it is not a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await layOutMovedSubmodule(ctx);

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('sub'),
          indexOf([entryOf('sub', A_COMMIT, FILE_MODE.GITLINK)]),
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a stage-0 gitlink whose path holds a regular file', () => {
    describe('When the changed set carries its path', () => {
      it('Then it is not a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'sub', 'now a file\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('sub'),
          indexOf([entryOf('sub', A_COMMIT, FILE_MODE.GITLINK)]),
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given an untracked path present on disk', () => {
    describe('When the path is in the changed set', () => {
      it('Then it is reported in untracked and localChanges is empty', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'new.txt', 'squatting\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('new.txt'), indexOf([]));

        // Assert
        expect(result.untracked).toEqual(['new.txt']);
        expect(result.localChanges).toEqual([]);
      });
    });
  });

  describe('Given both a tracked-dirty path and a distinct untracked squat', () => {
    describe('When both are in the changed set', () => {
      it('Then localChanges and untracked are each populated by their class', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'tracked.txt', 'dirty\n');
        await work(ctx, 'untracked.txt', 'squatting\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('tracked.txt', 'untracked.txt'),
          indexOf([entryOf('tracked.txt', committed)]),
        );

        // Assert
        expect(result.localChanges).toEqual(['tracked.txt']);
        expect(result.untracked).toEqual(['untracked.txt']);
      });
    });
  });

  describe('Given a tracked-dirty path that also exists on disk', () => {
    describe('When it is in the changed set', () => {
      it('Then it lands in localChanges only and never in untracked', async () => {
        // Arrange — a tracked path has an index entry, so it is never probed
        // as untracked even though a working file is present on disk.
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'f.txt', 'dirty\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('f.txt'),
          indexOf([entryOf('f.txt', committed)]),
        );

        // Assert
        expect(result.localChanges).toEqual(['f.txt']);
        expect(result.untracked).not.toContain('f.txt');
        expect(result.untracked).toEqual([]);
      });
    });
  });

  describe('Given several tracked-dirty paths in non-ascending order', () => {
    describe('When they are in the changed set', () => {
      it('Then localChanges is sorted ascending', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'zebra', 'dirty\n');
        await work(ctx, 'alpha', 'dirty\n');
        await work(ctx, 'mango', 'dirty\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('zebra', 'alpha', 'mango'),
          indexOf([
            entryOf('zebra', committed),
            entryOf('alpha', committed),
            entryOf('mango', committed),
          ]),
        );

        // Assert
        expect(result.localChanges).toEqual(['alpha', 'mango', 'zebra']);
      });
    });
  });

  describe('Given several untracked squats in non-ascending order', () => {
    describe('When they are in the changed set', () => {
      it('Then untracked is sorted ascending', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'zebra', 'squat\n');
        await work(ctx, 'alpha', 'squat\n');
        await work(ctx, 'mango', 'squat\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('zebra', 'alpha', 'mango'), indexOf([]));

        // Assert
        expect(result.untracked).toEqual(['alpha', 'mango', 'zebra']);
      });
    });
  });

  describe('Given an empty changed set', () => {
    describe('When findWouldOverwrite runs', () => {
      it('Then both classes are empty', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await findWouldOverwrite(ctx, set(), indexOf([]));

        // Assert
        expect(result.localChanges).toEqual([]);
        expect(result.untracked).toEqual([]);
      });
    });
  });

  describe('Given a tracked path whose working file matches its index entry', () => {
    describe('When it is in the changed set', () => {
      it('Then it is reported in neither class', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'clean\n');
        await work(ctx, 'f.txt', 'clean\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('f.txt'),
          indexOf([entryOf('f.txt', committed)]),
        );

        // Assert
        expect(result.localChanges).toEqual([]);
        expect(result.untracked).toEqual([]);
      });
    });
  });

  describe('Given an untracked path absent from disk', () => {
    describe('When it is in the changed set', () => {
      it('Then it is reported in neither class', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await findWouldOverwrite(ctx, set('ghost.txt'), indexOf([]));

        // Assert
        expect(result.localChanges).toEqual([]);
        expect(result.untracked).toEqual([]);
      });
    });
  });

  describe('Given an edited file with the skip-worktree bit outside the sparse patterns', () => {
    describe('When the changed set names the path', () => {
      it.each([
        ['updates', set()],
        ['deletes', set('a/f')],
      ] as const)(
        'Then a merge that %s it loses nothing, as git does not judge it',
        async (_verb, removed) => {
          // Arrange
          const ctx = createMemoryContext();
          await work(ctx, 'a/f', 'edited\n');
          const entry = skipped(entryOf('a/f', await blob(ctx, 'committed\n')));
          const sut = findWouldOverwrite;

          // Act
          const result = await sut(ctx, set('a/f'), indexOf([entry]), removed, undefined, onlyInB);

          // Assert
          expect(result).toEqual({ localChanges: [], untracked: [] });
        },
      );
    });
  });

  describe.each([
    ['with the skip-worktree bit inside the sparse patterns', 'b/f', skipped, onlyInB],
    ['without the skip-worktree bit outside the sparse patterns', 'a/f', asIs, onlyInB],
    ['with the skip-worktree bit and no sparse patterns', 'a/f', skipped, undefined],
  ] as const)('Given an edited file %s', (_label, path, flag, sparse) => {
    describe('When the changed set names the path', () => {
      it('Then it is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, path, 'edited\n');
        const entry = flag(entryOf(path, await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set(path), indexOf([entry]), set(), undefined, sparse);

        // Assert
        expect(result).toEqual({ localChanges: [path], untracked: [] });
      });
    });
  });

  describe.each([
    ['with the skip-worktree bit inside the sparse patterns', 'b/f', skipped, onlyInB],
    ['without the skip-worktree bit outside the sparse patterns', 'a/f', asIs, onlyInB],
    ['with the skip-worktree bit and no sparse patterns', 'a/f', skipped, undefined],
  ] as const)('Given a directory holding a file at a path %s', (_label, path, flag, sparse) => {
    describe('When the changed set names the path', () => {
      it('Then it is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, `${path}/mine`, 'mine\n');
        const entry = flag(entryOf(path, await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set(path), indexOf([entry]), set(), undefined, sparse);

        // Assert
        expect(result).toEqual({ localChanges: [path], untracked: [] });
      });
    });
  });

  describe('Given a directory holding a file at a skip-worktree path outside the sparse patterns', () => {
    describe('When the changed set names the path', () => {
      it.each([
        ['updates it loses nothing', set(), { localChanges: [], untracked: [] }],
        [
          'deletes it finds an untracked file',
          set('a/f'),
          { localChanges: [], untracked: ['a/f'] },
        ],
      ] as const)('Then a merge that %s', async (_label, removed, expected) => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'a/f/mine', 'mine\n');
        const entry = skipped(entryOf('a/f', await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('a/f'), indexOf([entry]), removed, undefined, onlyInB);

        // Assert
        expect(result).toEqual(expected);
      });
    });
  });

  describe.each([
    ['an empty directory', (ctx: Context) => ctx.fs.mkdir(`${ctx.layout.workDir}/a/f`)],
    [
      'a directory of ignored files',
      async (ctx: Context) => {
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, 'mine\n');
        await work(ctx, 'a/f/mine', 'mine\n');
      },
    ],
  ] as const)('Given %s at a skip-worktree path outside the sparse patterns', (_label, occupy) => {
    describe('When the merge deletes the path', () => {
      it('Then nothing is lost', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await occupy(ctx);
        const entry = skipped(entryOf('a/f', await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('a/f'), indexOf([entry]), set('a/f'), undefined, onlyInB);

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a populated submodule with the skip-worktree bit outside the sparse patterns', () => {
    describe('When the merge deletes the path', () => {
      it('Then nothing is lost, as its directory stays', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'a/sub/mine', 'mine\n');
        const entry = skipped(entryOf('a/sub', A_COMMIT, FILE_MODE.GITLINK));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(
          ctx,
          set('a/sub'),
          indexOf([entry]),
          set('a/sub'),
          undefined,
          onlyInB,
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a file at the leading directory of a skip-worktree path outside the sparse patterns', () => {
    describe('When the changed set names the path', () => {
      it('Then it is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'a', 'mine\n');
        const entry = skipped(entryOf('a/f', await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('a/f'), indexOf([entry]), set(), undefined, onlyInB);

        // Assert
        expect(result).toEqual({ localChanges: ['a/f'], untracked: [] });
      });
    });
  });

  describe('Given a symlink at the leading directory of a skip-worktree path outside the sparse patterns', () => {
    describe('When the changed set names the path', () => {
      it('Then nothing is lost, as what lies beyond the link is not in the work tree', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'elsewhere/f', 'mine\n');
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/a`);
        const entry = skipped(entryOf('a/f', await blob(ctx, 'committed\n')));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('a/f'), indexOf([entry]), set(), undefined, onlyInB);

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a file at the leading directory of a hidden entry with an escaped name', () => {
    describe('When the changed set carries that name', () => {
      it('Then nothing is lost, as the entry is never written to disk', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'a', 'mine\n');
        const entry: IndexEntry = {
          ...skipped(entryOf('a/\uFFFD.txt', await blob(ctx, 'committed\n'))),
          pathBytes: Uint8Array.from([0x61, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74]),
        };
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(
          ctx,
          set('a/\uDCFF.txt'),
          indexOf([entry]),
          set(),
          undefined,
          onlyInB,
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a directory whose name is the escaped name of a hidden entry', () => {
    describe('When the changed set carries that name', () => {
      it.each([
        ['updates', []],
        ['deletes', ['\uDCFF.txt']],
      ] as const)(
        'Then a merge that %s it loses nothing, as the entry itself is never on disk',
        async (_verb, removed) => {
          // Arrange
          const ctx = createMemoryContext();
          const escaped = '\uDCFF.txt';
          await work(ctx, `${escaped}/mine`, 'mine\n');
          const entry: IndexEntry = {
            ...skipped(entryOf('\uFFFD.txt', await blob(ctx, 'committed\n'))),
            pathBytes: Uint8Array.from([0xff, 0x2e, 0x74, 0x78, 0x74]),
          };
          const sut = findWouldOverwrite;

          // Act
          const result = await sut(
            ctx,
            set(escaped),
            indexOf([entry]),
            set(...removed),
            undefined,
            onlyInB,
          );

          // Assert
          expect(result).toEqual({ localChanges: [], untracked: [] });
        },
      );
    });
  });
});

describe('changedPaths', () => {
  describe('Given an unchanged outcome at a path ours does not hold', () => {
    describe('When the changed paths are listed', () => {
      it('Then the path is listed, as a rename both sides kept moves it into place', () => {
        // Arrange
        const id = 'a'.repeat(40) as ObjectId;
        const outcome = {
          status: 'unchanged',
          path: 'newdir/a' as FilePath,
          id,
          mode: FILE_MODE.REGULAR,
        } as const;
        const sut = changedPaths;

        // Act
        const result = sut([outcome], [], new Map());

        // Assert
        expect([...result]).toEqual(['newdir/a']);
      });
    });
  });
});

describe('changedPaths displaced file', () => {
  const ID = 'a'.repeat(40) as ObjectId;
  const conflictOf = (
    type: 'file-directory' | 'distinct-types',
    ourPath: string,
    theirPath: string,
  ): MergeConflict => ({
    type,
    path: 'f' as FilePath,
    ourId: ID,
    ourMode: FILE_MODE.REGULAR,
    theirId: ID,
    theirMode: FILE_MODE.SYMLINK,
    ourPath: ourPath as FilePath,
    theirPath: theirPath as FilePath,
  });

  describe('Given a file-directory conflict where ours moved its file aside', () => {
    describe('When the changed paths are listed', () => {
      it('Then the displaced file path is listed with the moved copy', () => {
        // Arrange
        const sut = changedPaths;

        // Act
        const result = sut([], [conflictOf('file-directory', 'f~HEAD', 'f/x')], new Map());

        // Assert
        expect([...result].sort()).toEqual(['f', 'f/x', 'f~HEAD']);
      });
    });
  });

  describe('Given a distinct-types conflict where ours moved its file aside', () => {
    describe('When the changed paths are listed', () => {
      it('Then the displaced file path is listed', () => {
        // Arrange
        const sut = changedPaths;

        // Act
        const result = sut([], [conflictOf('distinct-types', 'f~HEAD', 'f')], new Map());

        // Assert
        expect([...result].sort()).toEqual(['f', 'f~HEAD']);
      });
    });
  });

  describe('Given a distinct-types conflict where ours keeps the path', () => {
    describe('When the changed paths are listed', () => {
      it('Then only the recorded paths are listed', () => {
        // Arrange
        const sut = changedPaths;

        // Act
        const result = sut([], [conflictOf('distinct-types', 'f', 'f~side')], new Map());

        // Assert
        expect([...result].sort()).toEqual(['f', 'f~side']);
      });
    });
  });

  describe('Given a file-directory conflict where theirs moved its file aside', () => {
    describe('When the changed paths are listed', () => {
      it('Then the directory-side path is not added', () => {
        // Arrange
        const sut = changedPaths;
        const conflict: MergeConflict = {
          type: 'file-directory',
          path: 'f' as FilePath,
          theirId: ID,
          theirMode: FILE_MODE.REGULAR,
          theirPath: 'f~side' as FilePath,
        };

        // Act
        const result = sut([], [conflict], new Map(), new Set(['f' as FilePath]));

        // Assert
        expect([...result]).toEqual(['f~side']);
      });
    });
  });
});

describe('changedPaths kept paths', () => {
  const ID = 'a'.repeat(40) as ObjectId;
  const conflict: MergeConflict = {
    type: 'distinct-types',
    path: 'f' as FilePath,
    ourId: ID,
    ourMode: FILE_MODE.REGULAR,
    theirId: ID,
    theirMode: FILE_MODE.SYMLINK,
    ourPath: 'f' as FilePath,
    theirPath: 'f~side' as FilePath,
  };

  describe('Given a conflict whose path the merge keeps as ours', () => {
    describe('When the changed paths are listed with that path kept', () => {
      it('Then the kept path is not listed and its sibling recorded path is', () => {
        // Arrange
        const sut = changedPaths;
        const kept = new Set(['f' as FilePath]);

        // Act
        const result = sut([], [conflict], new Map(), kept);

        // Assert
        expect([...result]).toEqual(['f~side']);
      });
    });
  });
});

describe('findWouldOverwrite stat cache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const SEED_MS = 1_700_000_000_000;

  describe('Given a stat-clean, non-racy tracked file', () => {
    describe('When it is in the changed set', () => {
      it('Then the file is never read', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(SEED_MS);
        const ctx = createMemoryContext();
        await init(ctx);
        await work(ctx, 'a.txt', 'v1\n');
        vi.setSystemTime(SEED_MS + 2_000);
        await add(ctx, ['a.txt']);
        const currentIndex = await readIndex(ctx);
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
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(spiedCtx, set('a.txt'), currentIndex);

        // Assert
        expect(result.localChanges).toEqual([]);
        expect(reads).not.toContain(`${ctx.layout.workDir}/a.txt`);
      });
    });
  });

  describe('Given an untracked file where a leading directory of an added path must be', () => {
    describe('When the added path is in the changed set', () => {
      it('Then the file is reported untracked in place of the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'd', 'occupant\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['d'] });
      });
    });
  });

  describe('Given a dangling symlink where a leading directory of an added path must be', () => {
    describe('When the added path is in the changed set', () => {
      it('Then the link is reported untracked in place of the added path', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['d'] });
      });
    });
  });

  describe('Given a directory holding only ignored files at an added path', () => {
    describe('When the added path is in the changed set', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, '.gitignore', '*.log\n');
        await work(ctx, 'd/noise.log', 'x\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('d'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given an untracked directory new holding x at a path the merge adds as a gitlink', () => {
    describe('When findWouldOverwrite runs with that result mode', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'new/x', 'x\n');
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(
          ctx,
          set('new'),
          indexOf([]),
          set(),
          new Map([['new' as FilePath, FILE_MODE.GITLINK]]),
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given an untracked directory new holding x at an added path with no result mode', () => {
    describe('When findWouldOverwrite runs without result modes', () => {
      it('Then the directory is untracked, the path being written as a file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'new/x', 'x\n');
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('new'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['new'] });
      });
    });
  });

  describe('Given an untracked directory new holding x at a path the merge adds as a regular file', () => {
    describe('When findWouldOverwrite runs with that result mode', () => {
      it('Then the directory is untracked', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'new/x', 'x\n');
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(
          ctx,
          set('new'),
          indexOf([]),
          set(),
          new Map([['new' as FilePath, FILE_MODE.REGULAR]]),
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['new'] });
      });
    });
  });

  describe('Given an ignored file at an added path', () => {
    describe('When the added path is in the changed set', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, '.gitignore', '*.log\n');
        await work(ctx, 'f.log', 'x\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('f.log'), indexOf([]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a file the merge deletes where a leading directory of an added path must be', () => {
    describe('When that file is passed as removed', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'd', 'occupant\n');
        const tracked = entryOf('d', await blob(ctx, 'occupant\n'));

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([tracked]), set('d'));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe.each([
    ['a leading directory of an added path must be', { held: 'a', added: 'a/f', squat: 'a' }],
    ['an added file takes its directory', { held: 'q/f', added: 'q', squat: 'q' }],
  ])('Given an untracked file at a removed path no entry tracks, where %s', (_where, at) => {
    describe('When findWouldOverwrite runs', () => {
      it('Then it is an untracked squat', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, at.held, 'mine\n');
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set(at.added), indexOf([]), set(at.held));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [at.squat] });
      });
    });
  });

  describe.each([
    ['true', []],
    ['false', ['Q']],
  ])(
    'Given core.ignorecase = %s and a removed path the index tracks under another case',
    (ignoreCase, untracked) => {
      describe('When an added file takes its directory', () => {
        it(`Then the untracked squats are ${JSON.stringify(untracked)}`, async () => {
          // Arrange
          const ctx = createMemoryContext();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            `[core]\n\tignorecase = ${ignoreCase}\n`,
          );
          await work(ctx, 'Q/f', 'ours\n');
          const tracked = entryOf('q/f', await blob(ctx, 'ours\n'));
          const sut = findWouldOverwrite;

          // Act
          const result = await sut(ctx, set('Q'), indexOf([tracked]), set('Q/f'));

          // Assert
          expect(result).toEqual({ localChanges: [], untracked });
        });
      });
    },
  );

  describe('Given core.ignorecase = true and an untracked file at a removed path tracked under no case', () => {
    describe('When an added file takes its directory', () => {
      it('Then it is an untracked squat', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tignorecase = true\n');
        await work(ctx, 'q/f', 'mine\n');
        const tracked = entryOf('other', await blob(ctx, 'ours\n'));
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('q'), indexOf([tracked]), set('q/f'));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['q'] });
      });
    });
  });

  describe('Given a clean tracked file where a leading directory of an added path must be', () => {
    describe('When the added path is in the changed set', () => {
      it('Then the tracked file is not reported untracked', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'd', 'v1\n');
        const tracked = entryOf('d', await blob(ctx, 'v1\n'));

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([tracked]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a tracked changed path beneath a regular file', () => {
    describe('When the path is in the changed set', () => {
      it('Then it is reported as a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'd', 'occupant\n');
        const tracked = entryOf('d/x', await blob(ctx, 'v1\n'));

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([tracked]));

        // Assert
        expect(result).toEqual({ localChanges: ['d/x'], untracked: [] });
      });
    });
  });

  describe('Given a tracked changed path beneath a symlink to a directory holding it', () => {
    describe('When the path is in the changed set', () => {
      it('Then it is reported as a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'held/x', 'precious\n');
        await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);
        const tracked = entryOf('d/x', await blob(ctx, 'v1\n'));

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([tracked]));

        // Assert
        expect(result).toEqual({ localChanges: ['d/x'], untracked: [] });
      });
    });
  });

  describe.each([
    ['assume-valid', 'untouched', 0, [], { assumeValid: true }],
    ['assume-valid', 'touched without a content change', 5, ['a'], { assumeValid: true }],
    ['skip-worktree', 'untouched', 0, [], { skipWorktree: true }],
    ['skip-worktree', 'touched without a content change', 5, ['a'], { skipWorktree: true }],
  ] as const)(
    'Given a %s file %s since the index recorded it',
    (_flag, _label, recordedSecondsBehind, expected, flags) => {
      describe('When the changed set names the path', () => {
        it(`Then the local changes are ${JSON.stringify(expected)}, as git compares the stat alone`, async () => {
          // Arrange
          const ctx = createMemoryContext();
          await work(ctx, 'a', 'one\n');
          const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/a`);
          const recorded = indexEntryFromStat(
            stat,
            FILE_MODE.REGULAR,
            await blob(ctx, 'one\n'),
            'a' as FilePath,
          );
          const entry = {
            ...recorded,
            mtimeSeconds: recorded.mtimeSeconds - recordedSecondsBehind,
            flags: { ...STAGE0_FLAGS, ...flags },
          };
          const index = {
            ...indexOf([entry]),
            indexMtime: { seconds: recorded.mtimeSeconds + 10, nanoseconds: 0 },
          };
          const sut = findWouldOverwrite;

          // Act
          const result = await sut(ctx, set('a'), index);

          // Assert
          expect(result).toEqual({ localChanges: expected, untracked: [] });
        });
      });
    },
  );

  describe('Given a tracked changed path beneath a symlink to a directory holding it unchanged', () => {
    describe('When the index is newer than the entry', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await work(ctx, 'held/x', 'v1\n');
        await ctx.fs.symlink('held', `${ctx.layout.workDir}/d`);
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/held/x`);
        const tracked = indexEntryFromStat(
          stat,
          FILE_MODE.REGULAR,
          await blob(ctx, 'v1\n'),
          'd/x' as FilePath,
        );
        const index: GitIndex = {
          ...indexOf([tracked]),
          indexMtime: { seconds: 4_000_000_000, nanoseconds: 0 },
        };

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), index);

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });

  describe('Given a tracked changed path beneath a dangling symlink', () => {
    describe('When the path is in the changed set', () => {
      it('Then nothing is reported', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);
        const tracked = entryOf('d/x', await blob(ctx, 'v1\n'));

        // Act
        const result = await findWouldOverwrite(ctx, set('d/x'), indexOf([tracked]));

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: [] });
      });
    });
  });
});

describe('findTrackedBeyondSymlink', () => {
  describe('Given tracked and untracked paths beneath a directory swapped for a symlink', () => {
    describe('When the changed set carries them with a tracked path beyond no link', () => {
      it('Then only the tracked paths beyond the link come back, sorted ascending', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await blob(ctx, 'x\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/real/keep`, 'k\n');
        await ctx.fs.symlink('real', `${ctx.layout.workDir}/a`);
        await work(ctx, 'plain/y', 'y\n');
        const index = indexOf([
          entryOf('a/z', id),
          entryOf('a/x', id),
          entryOf('plain/y', id),
          entryOf('top', id),
        ]);

        // Act
        const result = await findTrackedBeyondSymlink(
          ctx,
          set('a/z', 'a/x', 'a/untracked', 'plain/y', 'top'),
          index,
        );

        // Assert
        expect(result).toEqual(['a/x', 'a/z']);
      });
    });
  });

  describe('Given a tracked lossy entry', () => {
    describe('When the changed set carries its escaped key', () => {
      it('Then it is never probed', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await blob(ctx, 'x\n');
        const lossy: IndexEntry = {
          ...entryOf('d/\uFFFD.txt', id),
          pathBytes: Uint8Array.from([0x64, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74]),
        };
        const lstat = vi.spyOn(ctx.fs, 'lstat');

        // Act
        const result = await findTrackedBeyondSymlink(ctx, set('d/\uDCFF.txt'), indexOf([lossy]));

        // Assert
        expect(result).toEqual([]);
        expect(lstat).not.toHaveBeenCalled();
      });
    });
  });

  describe('Given a tracked path replaced by a directory holding an untracked file', () => {
    describe('When the merge deletes the path', () => {
      it('Then the path is untracked, not a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'f/u', 'untracked\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('f'),
          indexOf([entryOf('f', committed)]),
          set('f'),
        );

        // Assert
        expect(result).toEqual({ localChanges: [], untracked: ['f'] });
      });
    });

    describe('When the merge updates the path', () => {
      it('Then the path is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'f/u', 'untracked\n');

        // Act
        const result = await findWouldOverwrite(ctx, set('f'), indexOf([entryOf('f', committed)]));

        // Assert
        expect(result).toEqual({ localChanges: ['f'], untracked: [] });
      });
    });
  });

  describe('Given a tracked path replaced by a directory holding only a path the merge deletes', () => {
    describe('When the merge deletes both', () => {
      it('Then the path is a local change', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const committed = await blob(ctx, 'committed\n');
        await work(ctx, 'f/u', 'tracked\n');

        // Act
        const result = await findWouldOverwrite(
          ctx,
          set('f', 'f/u'),
          indexOf([entryOf('f', committed), entryOf('f/u', committed)]),
          set('f', 'f/u'),
        );

        // Assert
        expect(result.untracked).toEqual([]);
        expect(result.localChanges).toContain('f');
      });
    });
  });
});

const SOME_ID = 'b'.repeat(40) as ObjectId;

describe('removedPathsOf', () => {
  describe('Given a deletion, a kept file and conflicts that leave or vacate their path', () => {
    describe('When removedPathsOf runs', () => {
      it('Then the deletion and the vacated path are listed', () => {
        // Arrange
        const id = 'a'.repeat(40) as ObjectId;
        const movedAside = (path: string, ourPath: string): MergeOutcome => ({
          status: 'conflict',
          conflict: {
            type: 'file-directory',
            path: path as FilePath,
            ourId: id,
            ourMode: FILE_MODE.REGULAR,
            ourPath: ourPath as FilePath,
          },
        });
        const outcomes: ReadonlyArray<MergeOutcome> = [
          { status: 'resolved-deleted', path: 'deleted' as FilePath },
          {
            status: 'unchanged',
            path: 'kept' as FilePath,
            id,
            mode: FILE_MODE.REGULAR,
          },
          movedAside('vacated', 'vacated~HEAD'),
          movedAside('left', 'left'),
        ];
        const sut = removedPathsOf;

        // Act
        const result = sut(outcomes);

        // Assert
        expect([...result]).toEqual(['deleted', 'vacated']);
      });
    });
  });
});

describe('resultModesOf', () => {
  describe('Given conflict outcomes of every side shape', () => {
    describe('When resultModesOf runs', () => {
      it.each([
        {
          label: 'the theirs side ours deleted',
          conflict: { theirId: SOME_ID, theirMode: FILE_MODE.GITLINK },
          mode: FILE_MODE.GITLINK,
        },
        {
          label: 'the ours side theirs deleted',
          conflict: { ourId: SOME_ID, ourMode: FILE_MODE.SYMLINK },
          mode: FILE_MODE.SYMLINK,
        },
        {
          label: 'the merged mode over both sides',
          conflict: {
            ourId: SOME_ID,
            ourMode: FILE_MODE.REGULAR,
            theirId: SOME_ID,
            theirMode: FILE_MODE.REGULAR,
            mergedMode: FILE_MODE.EXECUTABLE,
          },
          mode: FILE_MODE.EXECUTABLE,
        },
      ])('Then a conflicted path takes $label', ({ conflict, mode }) => {
        // Arrange
        const outcomes = [
          {
            status: 'conflict',
            conflict: { type: 'modify-delete', path: 'k' as FilePath, ...conflict },
          },
        ] as const;
        const sut = resultModesOf;

        // Act
        const result = sut(outcomes);

        // Assert
        expect(result).toEqual(new Map([['k', mode]]));
      });

      it('Then a gitlink moved aside by a distinct-types conflict maps its new path', () => {
        // Arrange
        const id = 'a'.repeat(40) as ObjectId;
        const outcomes = [
          {
            status: 'conflict',
            conflict: {
              type: 'distinct-types',
              path: 'f' as FilePath,
              ourId: id,
              ourMode: FILE_MODE.GITLINK,
              ourPath: 'f~HEAD' as FilePath,
              theirId: id,
              theirMode: FILE_MODE.REGULAR,
              theirPath: 'f' as FilePath,
            },
          },
        ] as const;
        const sut = resultModesOf;

        // Act
        const result = sut(outcomes);

        // Assert
        expect(result).toEqual(
          new Map([
            ['f~HEAD', FILE_MODE.GITLINK],
            ['f', FILE_MODE.REGULAR],
          ]),
        );
      });

      it('Then a conflict with both sides and no merged mode leaves its path out', () => {
        // Arrange
        const outcomes = [
          {
            status: 'conflict',
            conflict: {
              type: 'add-add',
              path: 'k' as FilePath,
              ourMode: FILE_MODE.REGULAR,
              theirMode: FILE_MODE.GITLINK,
            },
          },
        ] as const;
        const sut = resultModesOf;

        // Act
        const result = sut(outcomes);

        // Assert
        expect(result).toEqual(new Map());
      });
    });
  });

  describe('Given a tracked raw file edited in an ignored directory', () => {
    describe('When a file is about to be written at that directory', () => {
      it('Then the directory counts as untracked content', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await work(ctx, '.gitignore', '/d/\n');
        await work(ctx, 'd/f\uDCE9', 'edited');
        const raw = {
          ...entryOf('d', await blob(ctx, 'tracked')),
          ...indexPathOfEscaped('d/f\uDCE9' as FilePath),
        };
        const sut = findWouldOverwrite;

        // Act
        const result = await sut(ctx, set('d'), indexOf([raw]));

        // Assert
        expect(result.untracked).toEqual(['d']);
      });
    });
  });

  describe('Given clean outcomes of every kind', () => {
    describe('When resultModesOf runs', () => {
      it('Then it maps each path a clean outcome leaves to its mode', () => {
        // Arrange
        const id = 'a'.repeat(40) as ObjectId;
        const outcomes = [
          { status: 'unchanged', path: 'a' as FilePath, id, mode: FILE_MODE.REGULAR },
          { status: 'resolved-known', path: 'g' as FilePath, id, mode: FILE_MODE.GITLINK },
          {
            status: 'resolved-merged',
            path: 'm' as FilePath,
            bytes: Uint8Array.of(),
            mode: FILE_MODE.REGULAR,
          },
          { status: 'resolved-deleted', path: 'd' as FilePath },
          { status: 'conflict', conflict: { type: 'content', path: 'k' as FilePath } },
        ] as const;
        const sut = resultModesOf;

        // Act
        const result = sut(outcomes);

        // Assert
        expect(result).toEqual(
          new Map([
            ['a', FILE_MODE.REGULAR],
            ['g', FILE_MODE.GITLINK],
            ['m', FILE_MODE.REGULAR],
          ]),
        );
      });
    });
  });
});
