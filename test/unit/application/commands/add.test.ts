import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import type { AddOptions } from '../../../../src/application/commands/add.js';
import { add, addAll as addAllInternal } from '../../../../src/application/commands/add.js';
import {
  __resetConfigCacheForTests,
  invalidateConfigCache,
} from '../../../../src/application/primitives/config-read.js';
import * as boolConfigGuard from '../../../../src/application/primitives/internal/boolean-config-guard.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import { serializeAndHash } from '../../../../src/application/primitives/internal/serialize-and-hash.js';
import { readBlob } from '../../../../src/application/primitives/read-blob.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import { MAX_WORKING_TREE_BLOB_BYTES } from '../../../../src/application/primitives/types.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { pathTooLong } from '../../../../src/domain/error.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
} from '../../../../src/domain/git-index/index.js';
import {
  fileNotFound,
  pathspecNoMatch,
  permissionDenied,
  TsgitError,
} from '../../../../src/domain/index.js';
import { FILE_MODE, type FileMode } from '../../../../src/domain/objects/index.js';
import { type FilePath, ObjectId } from '../../../../src/domain/objects/object-id.js';
import type {
  CommandRequest,
  CommandResult,
  CommandRunner,
} from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  EXECUTABLE_STAT_MODE,
  withExecutableWorkFile,
} from '../../support/executable-work-file.js';
import { instrumentedContext, serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { stubCommandRunner } from '../primitives/helpers/stub-command-runner.js';
import { UNREADABLE_INDEXES, withIndexFaultUnderLock } from './add-index-fixtures.js';
import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);

/** Fake runner: transforms stdin bytes (uppercase) and records calls. */
class FakeRunner implements CommandRunner {
  private readonly exitCode: number;
  private readonly transform: (input: Uint8Array) => Uint8Array;
  readonly calls: CommandRequest[] = [];

  constructor(exitCode = 0, transform: (input: Uint8Array) => Uint8Array = (b) => b) {
    this.exitCode = exitCode;
    this.transform = transform;
  }

  async run(request: CommandRequest): Promise<CommandResult> {
    this.calls.push(request);
    if (this.exitCode !== 0) return { exitCode: this.exitCode };
    return { exitCode: 0, stdout: this.transform(request.stdin ?? new Uint8Array(0)) };
  }
}

const uppercase = (b: Uint8Array): Uint8Array => enc(dec(b).toUpperCase());

const seedFreshRepo = async (workingTree: Readonly<Record<string, string>> = {}) => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, { workingTree });
  return ctx;
};

// Seed a repo with a pre-existing `index.lock` whose mtime is reported far
// in the past, so the repo-wide `config.breakStaleLockMs` (> 0) treats it as
// stale and breaks it. The lstat override only rewrites the lock's mtime;
// every other path keeps its real stat. The stale-lock break policy lives on
// `config`, set once at open — not on the per-call add option.
const staleLockCtx = async (workingTree: Readonly<Record<string, string>>) => {
  const ctx = await seedFreshRepo(workingTree);
  const lockPath = `${ctx.layout.gitDir}/index.lock`;
  await ctx.fs.write(lockPath, new Uint8Array());
  const baseLstat = ctx.fs.lstat;
  const fs = new Proxy(ctx.fs, {
    get(target, prop, receiver) {
      if (prop === 'lstat') {
        return async (path: string) => {
          const real = await baseLstat(path);
          if (path === lockPath) return { ...real, mtimeMs: 0 };
          return real;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { ...ctx, fs, config: { ...ctx.config, breakStaleLockMs: 1 } };
};

const expectError = async (fn: () => Promise<unknown>, code: string): Promise<TsgitError> => {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TsgitError);
  expect((caught as TsgitError).data.code).toBe(code);
  return caught as TsgitError;
};

const ADD_ROUTES: ReadonlyArray<{
  readonly route: string;
  readonly paths: ReadonlyArray<string>;
  readonly options: AddOptions;
}> = [
  { route: 'a literal', paths: ['b.txt'], options: {} },
  { route: 'a wildcard', paths: ['*.txt'], options: {} },
  { route: 'all', paths: [], options: { all: true } },
  { route: 'renormalize', paths: ['.'], options: { renormalize: true } },
];

describe('add', () => {
  describe('Given empty paths', () => {
    describe('When add', () => {
      it('Then throws EMPTY_PATHSPEC', async () => {
        // Arrange
        const ctx = await seedFreshRepo();

        // Act + Assert
        await expectError(() => add(ctx, []), 'EMPTY_PATHSPEC');
      });
    });
  });

  describe('Given a single literal path', () => {
    describe('When add', () => {
      it('Then result.added contains it', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'src/foo.ts': 'x' });

        // Act
        const result = await add(ctx, ['src/foo.ts']);

        // Assert
        expect(result.added).toEqual(['src/foo.ts']);
      });
    });
  });

  describe('Given an outside-repo path', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_OUTSIDE_REPO before any I/O', async () => {
        // Arrange
        const ctx = await seedFreshRepo();

        // Act + Assert
        await expectError(() => add(ctx, ['../escape']), 'PATHSPEC_OUTSIDE_REPO');
      });
    });
  });

  describe('Given a non-existent path', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = await seedFreshRepo();

        // Act + Assert
        await expectError(() => add(ctx, ['nonexistent.txt']), 'PATHSPEC_NO_MATCH');
      });
    });
  });

  describe('Given a non-existent path spelled with a `./` component', () => {
    describe('When add', () => {
      it('Then PATHSPEC_NO_MATCH names the pathspec as spelled', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['./nomatch']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('./nomatch').data);
      });
    });
  });

  describe('Given a file named by a directory pathspec', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_NO_MATCH naming the directory pathspec', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ f: 'x' });
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['f/']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('f/').data);
      });
    });
  });

  describe('Given a directory named by a directory pathspec', () => {
    describe('When add', () => {
      it('Then the files beneath it are staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'd/x': 'x', dx: 'y' });
        const sut = add;

        // Act
        const result = await sut(ctx, ['d/./']);

        // Assert
        expect(result.added).toEqual(['d/x']);
      });
    });
  });

  describe('Given a literal naming a file beyond a symlink pointing outside the repo', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK and stages nothing', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        await ctx.fs.symlink('/outside-the-repo', `${ctx.layout.workDir}/dir`);

        // Act + Assert
        const err = await expectError(() => add(ctx, ['dir/file.txt']), 'PATHSPEC_BEYOND_SYMLINK');
        expect((err.data as { path: string }).path).toBe('dir/file.txt');
        const index = await readIndex(ctx);
        expect(index.entries).toHaveLength(0);
      });
    });
  });

  describe('Given a literal naming a file beyond a symlink pointing inside the repo', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK — shape-based, not containment-based', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'real.txt': 'x' });
        await ctx.fs.symlink('real.txt', `${ctx.layout.workDir}/dir`);

        // Act + Assert
        await expectError(() => add(ctx, ['dir/file.txt']), 'PATHSPEC_BEYOND_SYMLINK');
      });
    });
  });

  describe('Given a glob pathspec naming files beyond a symlink pointing outside the repo', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK and stages nothing', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        await ctx.fs.symlink('/outside-the-repo', `${ctx.layout.workDir}/link`);

        // Act + Assert
        const err = await expectError(() => add(ctx, ['link/*.ts']), 'PATHSPEC_BEYOND_SYMLINK');
        expect((err.data as { path: string }).path).toBe('link/*.ts');
        const index = await readIndex(ctx);
        expect(index.entries).toHaveLength(0);
      });
    });
  });

  describe('Given a glob pathspec naming files beyond a symlink pointing inside the repo', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK — shape-based, not containment-based', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'realdir/real.ts': 'x' });
        await ctx.fs.symlink('realdir', `${ctx.layout.workDir}/link`);

        // Act + Assert
        await expectError(() => add(ctx, ['link/*.ts']), 'PATHSPEC_BEYOND_SYMLINK');
      });
    });
  });

  describe('Given a glob whose leading component is literally a symlinked directory that happens to look like glob magic', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK — git checks path components lexically, not glob-aware', async () => {
        // Arrange — a literal directory named `li*` that is itself a symlink.
        // Verified against real git 2.55: `git add 'li*/x.ts'` still refuses
        // when a literal `li*` directory exists and is a symlink.
        const ctx = await seedFreshRepo();
        await ctx.fs.symlink('/outside-the-repo', `${ctx.layout.workDir}/li*`);

        // Act + Assert
        await expectError(() => add(ctx, ['li*/x.ts']), 'PATHSPEC_BEYOND_SYMLINK');
      });
    });
  });

  describe('Given a negated pathspec naming a file beyond a symlink', () => {
    describe('When add', () => {
      it('Then throws PATHSPEC_BEYOND_SYMLINK — git scans a negated pathspec body exactly like a positive one', async () => {
        // Arrange — pinned against real git 2.55: `git add . ':!link/x'`
        // refuses with `fatal: pathspec ':!link/x' is beyond a symbolic
        // link'. The negation only controls whether a MATCH excludes the
        // path from staging; it doesn't exempt the pathspec body from the
        // symlinked-leading-path scan.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.symlink('/outside-the-repo', `${ctx.layout.workDir}/link`);

        // Act + Assert
        const err = await expectError(
          () => add(ctx, ['a.txt', '!link/x']),
          'PATHSPEC_BEYOND_SYMLINK',
        );
        expect((err.data as { path: string }).path).toBe('link/x');
        const index = await readIndex(ctx);
        expect(index.entries).toHaveLength(0);
      });
    });
  });

  describe('Given a glob whose magic sits in the leading path component and no literal directory exists there', () => {
    describe('When add', () => {
      it('Then it refuses PATHSPEC_NO_MATCH, not PATHSPEC_BEYOND_SYMLINK — verified against real git 2.55, which falls through to a plain no-match', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['li*/x.ts']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('li*/x.ts').data);
      });
    });
  });

  describe('Given a glob whose leading directory is real (not a symlink)', () => {
    describe('When add', () => {
      it('Then it does not throw PATHSPEC_BEYOND_SYMLINK and stages the matches', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'realdir/real.ts': 'x' });

        // Act
        const result = await add(ctx, ['realdir/*.ts']);

        // Assert
        expect(result.added).toEqual(['realdir/real.ts']);
      });
    });
  });

  describe('Given a genuine PERMISSION_DENIED from the adapter on the lstat of a literal path', () => {
    describe('When add', () => {
      it('Then the error propagates instead of degrading to PATHSPEC_NO_MATCH', async () => {
        // Arrange — the literal probe's lstat fails with PERMISSION_DENIED.
        // A narrowed catch must rethrow anything that is not FILE_NOT_FOUND;
        // a bare `.catch(() => undefined)` would silently degrade this to a
        // missing-path observable instead.
        const ctx = await seedFreshRepo({ 'blocked.txt': 'x' });
        const targetPath = `${ctx.layout.workDir}/blocked.txt`;
        const baseLstat = ctx.fs.lstat;
        const fs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (p: string) => {
                if (p === targetPath) {
                  throw new TsgitError({ code: 'PERMISSION_DENIED', path: targetPath });
                }
                return baseLstat(p);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        // Act + Assert
        await expectError(() => add({ ...ctx, fs }, ['blocked.txt']), 'PERMISSION_DENIED');
      });
    });
  });

  describe('Given two modified tracked files named by literal path', () => {
    describe('When add', () => {
      it('Then each path is lstat-ed exactly once', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ a: 'one', 'd/b': 'two' });
        await add(ctx, ['a', 'd/b']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a`, 'one changed');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/b`, 'two changed');
        const counts = new Map<string, number>();
        const baseLstat = ctx.fs.lstat;
        const fs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
            return async (p: string) => {
              counts.set(p, (counts.get(p) ?? 0) + 1);
              return baseLstat(p);
            };
          },
        });
        const sut = add;

        // Act
        const result = await sut({ ...ctx, fs }, ['a', 'd/b']);

        // Assert
        expect(result.modified).toEqual(['a', 'd/b']);
        expect(counts.get(`${ctx.layout.workDir}/a`)).toBe(1);
        expect(counts.get(`${ctx.layout.workDir}/d/b`)).toBe(1);
      });
    });
  });

  describe('Given a literal file that holds more bytes than its probed size', () => {
    describe('When add', () => {
      it('Then it stages the first probed-size bytes, as git does', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'grown.txt': 'abcdef' });
        const fs = withProbedSize(ctx, 'grown.txt', 3);
        const sut = add;

        // Act
        await sut({ ...ctx, fs }, ['grown.txt']);

        // Assert
        const entry = (await readIndex(ctx)).entries[0];
        expect(dec((await readBlob(ctx, entry?.id as ObjectId)).content)).toBe('abc');
      });
    });
  });

  describe('Given a literal file that holds fewer bytes than its probed size', () => {
    describe('When add', () => {
      it('Then it refuses with OPERATION_ABORTED and stages nothing', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'shrunk.txt': 'abc' });
        const fs = withProbedSize(ctx, 'shrunk.txt', 6);
        const sut = add;

        // Act
        const err = await expectError(
          () => sut({ ...ctx, fs }, ['shrunk.txt']),
          'OPERATION_ABORTED',
        );

        // Assert
        expect(err.data).toEqual({ code: 'OPERATION_ABORTED' });
        expect((await readIndex(ctx)).entries).toEqual([]);
      });
    });
  });

  describe('Given a bare repo (no work tree)', () => {
    describe('When add', () => {
      it('Then throws WORK_TREE_REQUIRED with operation="add"', async () => {
        // Arrange
        const ctx = asBareContext(await seedFreshRepo());

        // Act
        const err = await expectError(() => add(ctx, ['x']), 'WORK_TREE_REQUIRED');

        // Assert — pin the operation literal so a StringLiteral mutant on
        // `requireWorkTree(ctx, 'add')` would change the payload.
        expect((err.data as { operation: string }).operation).toBe('add');
      });
    });
  });

  describe('Given a non-repo ctx', () => {
    describe('When add', () => {
      it('Then throws NOT_A_REPOSITORY', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act + Assert
        await expectError(() => add(ctx, ['x']), 'NOT_A_REPOSITORY');
      });
    });
  });

  describe('Given a pending operation marker that add excepts (merge / rebase / revert / cherry-pick)', () => {
    describe('When add runs to stage the resolution', () => {
      it.each([
        {
          file: 'MERGE_HEAD',
          content: `${'a'.repeat(40)}\n`,
          label: 'succeeds for a conflicted merge (resolving is the legitimate path forward)',
        },
        {
          file: 'REBASE_HEAD',
          content: 'oid\n',
          label:
            'is allowed for a rebase in progress (like a merge / cherry-pick / revert resolution)',
        },
        {
          file: 'REVERT_HEAD',
          content: 'oid\n',
          label: 'is allowed for a revert in progress (like a merge / cherry-pick resolution)',
        },
        {
          file: 'CHERRY_PICK_HEAD',
          content: 'oid\n',
          label: 'is allowed for a cherry-pick in progress (like a merge resolution)',
        },
      ])('Then it $label', async ({ file, content }) => {
        // Arrange — presence of any of these markers used to block `add`; the
        // contract changed to allow staging resolved files during a
        // conflicted merge/rebase/revert/cherry-pick, while every other
        // pending marker still blocks. Kills a mutant that drops any one
        // label from the exception list.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${file}`, content);

        // Act
        const result = await add(ctx, ['a.txt']);

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  describe('Given an existing index entry + modified working file', () => {
    describe('When add', () => {
      it('Then result.modified contains it', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'modified-content');

        // Act
        const result = await add(ctx, ['a.txt']);

        // Assert
        expect(result.modified).toEqual(['a.txt']);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given two paths, one new + one already-staged unchanged', () => {
    describe('When add', () => {
      it('Then added contains only the new path', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b' });
        await add(ctx, ['a.txt']);

        // Act — re-add a.txt (unchanged) + b.txt (new).
        const result = await add(ctx, ['a.txt', 'b.txt']);

        // Assert
        expect(result.added).toEqual(['b.txt']);
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given a previous index entry whose recorded stat provably predates the index mtime and matches the working file exactly', () => {
    describe('When add re-stages it', () => {
      it('Then it takes the stat-clean shortcut without reading the file', async () => {
        // Arrange — pin the working file's lstat to a fixed pre-epoch stat so
        // the index file's own (real) mtime provably postdates it — the
        // racy-guard's non-racy branch — then craft the previous entry via the
        // SAME production helper the real staging path uses, so every
        // content-stat field lines up byte-for-byte with the pinned stat.
        const ctx = await seedFreshRepo({ 'a.txt': 'content' });
        const path = 'a.txt' as FilePath;
        const filePath = `${ctx.layout.workDir}/a.txt`;
        const baseLstat = ctx.fs.lstat;
        const pinnedStat = { ...(await baseLstat(filePath)), mtimeMs: 1000, ctimeMs: 1000 };
        const id = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: enc('content'),
        });
        const previousEntry = indexEntryFromStat(pinnedStat, FILE_MODE.REGULAR, id, path);
        const index: GitIndex = {
          version: 2,
          entries: [previousEntry],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        let readCalled = false;
        const spyFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (p: string) => (p === filePath ? pinnedStat : baseLstat(p));
            }
            if (prop === 'read') {
              return async (p: string) => {
                if (p === filePath) readCalled = true;
                return target.read(p);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        // Act
        const result = await add({ ...ctx, fs: spyFs }, ['a.txt']);

        // Assert — the shortcut fired: no content read, no reclassification.
        expect(readCalled).toBe(false);
        expect(result.added).toEqual([]);
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given a previous REGULAR entry whose working file has since gained the executable bit, with every stat-cache field otherwise unchanged', () => {
    describe('When add re-stages it', () => {
      it('Then the mode-mismatch guard blocks the shortcut and the path is reclassified', async () => {
        // Arrange — isEntryStatClean deliberately excludes mode from its field
        // set, so the stat cache alone would call this clean; only the
        // mode-match conjunct can tell 'unchanged' from 'mode-changed' apart.
        const ctx = await seedFreshRepo({ 'exec.txt': 'content' });
        const path = 'exec.txt' as FilePath;
        const filePath = `${ctx.layout.workDir}/exec.txt`;
        const baseLstat = ctx.fs.lstat;
        const realStat = await baseLstat(filePath);
        const regularStat = {
          ...realStat,
          mtimeMs: 1000,
          ctimeMs: 1000,
          mode: realStat.mode & ~0o111,
        };
        const executableStat = { ...regularStat, mode: regularStat.mode | 0o111 };
        const previousId = ObjectId.from('a'.repeat(40));
        const previousEntry = indexEntryFromStat(regularStat, FILE_MODE.REGULAR, previousId, path);
        const index: GitIndex = {
          version: 2,
          entries: [previousEntry],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const pinnedFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (p: string) => (p === filePath ? executableStat : baseLstat(p));
            }
            return Reflect.get(target, prop, receiver);
          },
        });

        // Act
        const result = await add({ ...ctx, fs: pinnedFs }, ['exec.txt']);

        // Assert — real behavior re-derives an EXECUTABLE blob and reclassifies
        // as modified; the {true}-mutant on the mode-match guard would wrongly
        // let the shortcut return the stale REGULAR entry untouched instead.
        expect(result.modified).toEqual(['exec.txt']);
      });
    });
  });

  describe('Given a glob pathspec matching an already-staged unchanged file', () => {
    describe('When add', () => {
      it('Then result.modified does NOT contain it', async () => {
        // Arrange — stage a.txt, then re-add via the glob `*.txt`. A glob routes
        // through the walk-and-filter path (addByPathspec); the walk yields the
        // unchanged file with kind 'unchanged'. The `result.kind === 'modified'`
        // guard must reject it — a mutant forcing that guard true would wrongly
        // push the unchanged path into `modified`.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await add(ctx, ['a.txt']);

        // Act
        const result = await add(ctx, ['*.txt']);

        // Assert
        expect(result.modified).toEqual([]);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given a single regular file', () => {
    describe('When add', () => {
      it('Then the index entry flags are the default stage-0 flags', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'plain.txt': 'content' });

        // Act
        await add(ctx, ['plain.txt']);

        // Assert — a freshly added file gets exactly `STAGE0_FLAGS`; a
        // BooleanLiteral mutant flipping any flag would surface here.
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'plain.txt');
        expect(entry).toBeDefined();
        expect(entry?.flags).toEqual(STAGE0_FLAGS);
      });
    });
  });

  describe('Given all: true with non-empty pathspec', () => {
    describe('When add', () => {
      it('Then throws INVALID_OPTION with option=all', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });

        // Act
        const err = await expectError(() => add(ctx, ['a.txt'], { all: true }), 'INVALID_OPTION');

        // Assert — the rejection is specifically about the `all` option.
        const data = err.data as { code: string; option?: string; reason?: string };
        expect(data.option).toBe('all');
        expect(data.reason).toMatch(/pathspec/i);
      });
    });
  });

  describe('Given all: true on an empty working tree', () => {
    describe('When add', () => {
      it('Then returns empty added/modified/removed', async () => {
        // Arrange
        const ctx = await seedFreshRepo();

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result).toEqual({
          added: [],
          modified: [],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
      });
    });
  });

  describe('Given a single staged file via add({ all: true })', () => {
    describe('When the index is read back', () => {
      it('Then ctimeSeconds, mtimeSeconds, and flags reflect the lstat values', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'pin.txt': 'p' });
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/pin.txt`);

        // Act
        await add(ctx, [], { all: true });

        // Assert — pins Math.floor(ctimeMs/1000) and the BooleanLiteral flag
        // values so `* 1000` and `assumeValid: true` / `skipWorktree: true`
        // mutants are killed.
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'pin.txt');
        expect(entry).toBeDefined();
        expect(entry?.ctimeSeconds).toBe(Math.floor(stat.ctimeMs / 1000));
        expect(entry?.mtimeSeconds).toBe(Math.floor(stat.mtimeMs / 1000));
        expect(entry?.flags).toEqual(STAGE0_FLAGS);
      });
    });
  });

  describe('Given two untracked files and all: true', () => {
    describe('When add', () => {
      it('Then both appear in added (sorted) and the index has them', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'b.txt': 'b', 'a.txt': 'a' });

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['a.txt', 'b.txt']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path).sort()).toEqual(['a.txt', 'b.txt']);
      });
    });
  });

  describe('Given a tracked + a modified file and all: true', () => {
    describe('When add', () => {
      it('Then modified contains only the changed one', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b' });
        await add(ctx, [], { all: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a-changed');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.modified).toEqual(['a.txt']);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given an unsorted walk that yields two new + one modified + one removed', () => {
    describe('When add({ all: true })', () => {
      it('Then EACH of added/modified/removed is independently sorted', async () => {
        // Arrange — pre-stage z.txt + b.txt; modify z, delete b, add a + c.
        // The mutation tests need each `.sort()` call pinned to its OWN array.
        const ctx = await seedFreshRepo({ 'z.txt': 'z', 'b.txt': 'b' });
        await add(ctx, [], { all: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'z-changed');
        await ctx.fs.rm(`${ctx.layout.workDir}/b.txt`);
        // Add two new files; their alphabetical order is c < a so unsorted
        // would be ['c', 'a']. Sorted MUST be ['a', 'c'].
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.txt`, 'c');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert — each array sorted INDEPENDENTLY. A mutant that sorts the
        // wrong array (added.sort → modified.sort, etc.) breaks one of these.
        expect(result.added).toEqual(['a.txt', 'c.txt']);
        expect(result.modified).toEqual(['z.txt']);
        expect(result.removed).toEqual(['b.txt']);
      });
    });
  });

  describe('Given tracked ！ and 😀 deleted from disk, whose index order differs from code-unit order', () => {
    describe('When add stages their deletion through a pathspec', () => {
      it('Then removed lists them in code-unit order, as added and modified do', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ '！': 'bang', '😀': 'smile' });
        await add(ctx, [], { all: true });
        await ctx.fs.rm(`${ctx.layout.workDir}/！`);
        await ctx.fs.rm(`${ctx.layout.workDir}/😀`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.']);

        // Assert
        expect(result.removed).toEqual(['😀', '！']);
      });
    });
  });

  describe('Given a tracked file deleted from disk and all: true', () => {
    describe('When add', () => {
      it('Then removed contains it and the index entry drops', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b' });
        await add(ctx, [], { all: true });
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toEqual(['b.txt']);
      });
    });
  });

  describe('Given a skip-worktree entry absent from disk and all: true', () => {
    describe('When add', () => {
      it('Then its removal is NOT staged and the entry is preserved', async () => {
        // Arrange — a cone-mode `set` keeping only `src/` turns `docs/b.txt` into a
        // skip-worktree entry, absent from disk. `add --all`'s post-walk removal
        // pass must skip it: staging its removal would silently un-sparse it.
        const { sparseCheckoutSet } = await import(
          '../../../../src/application/commands/sparse-checkout.js'
        );
        const ctx = await seedFreshRepo({ 'src/a.txt': 'a', 'docs/b.txt': 'b' });
        await add(ctx, [], { all: true });
        await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert — `docs/b.txt` is not in `removed`, and it survives in the index
        // still flagged skip-worktree.
        expect(result.removed).toEqual([]);
        const idx = await readIndex(ctx);
        const docEntry = idx.entries.find((e) => e.path === 'docs/b.txt');
        expect(docEntry).toBeDefined();
        expect(docEntry?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a symlink and all: true', () => {
    describe('When add', () => {
      it('Then it stages as mode 120000', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.symlink('a.txt', `${ctx.layout.workDir}/link`);

        // Act
        await add(ctx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        const link = idx.entries.find((e) => e.path === 'link');
        expect(link?.mode).toBe('120000');
      });
    });
  });

  describe('Given an executable bit reported by lstat and all: true', () => {
    describe('When add', () => {
      it('Then mode 100755 is recorded', async () => {
        // Arrange — memory FS always reports 0o100644, so override lstat to set
        // the exec bit for the specific file under test.
        const ctx = await seedFreshRepo({ 'a.sh': '#!/bin/sh\n' });
        const baseLstat = ctx.fs.lstat;
        const execFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                const real = await baseLstat(path);
                if (path.endsWith('/a.sh')) return { ...real, mode: real.mode | 0o111 };
                return real;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const execCtx = { ...ctx, fs: execFs };

        // Act
        await add(execCtx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'a.sh');
        expect(entry?.mode).toBe('100755');
      });
    });
  });

  describe('Given a .git directory at the root and all: true', () => {
    describe('When add', () => {
      it('Then .git contents are not staged', async () => {
        // Arrange — seedRepo already wrote.git/HEAD via the fixture. Add a stray
        // .git/config to make sure no.git path leaks into the index.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n');

        // Act
        await add(ctx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        const dotgit = idx.entries.filter((e) => e.path.includes('.git'));
        expect(dotgit).toEqual([]);
      });
    });
  });

  describe('Given a subdirectory whose .git holds only a HEAD file (no objects or refs) and all: true', () => {
    describe('When add', () => {
      it('Then it is no repository: its files are staged and no 160000 entry is created', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.txt': 'a',
          'vendor/lib/.git/HEAD': 'ref: refs/heads/main',
          'vendor/lib/src/x.ts': 'x',
        });

        // Act
        await add(ctx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        const paths = idx.entries.map((e) => e.path);
        expect(paths).toEqual(['a.txt', 'vendor/lib/src/x.ts']);
        const gitlinks = idx.entries.filter((e) => e.mode === '160000');
        expect(gitlinks).toEqual([]);
      });
    });
  });

  describe('Given a file over MAX_WORKING_TREE_BLOB_BYTES', () => {
    describe('When add({ all: true })', () => {
      it('Then throws WORKING_TREE_FILE_TOO_LARGE and the index is unchanged', async () => {
        // Arrange — write a small file but mock fs.lstat to report an oversize.
        // Hand-rolled stat override is simpler than allocating 256MiB.
        const ctx = await seedFreshRepo({ 'big.bin': 'x' });
        await add(ctx, [], { all: true });
        const before = (await readIndex(ctx)).entries.length;
        const baseLstat = ctx.fs.lstat;
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                const real = await baseLstat(path);
                if (path.endsWith('/big.bin')) {
                  return { ...real, size: MAX_WORKING_TREE_BLOB_BYTES + 1 };
                }
                return real;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const hostileCtx = { ...ctx, fs: hostileFs };

        // Act
        const err = await expectError(
          () => add(hostileCtx, [], { all: true }),
          'WORKING_TREE_FILE_TOO_LARGE',
        );

        // Assert
        const data = err.data as { code: string; path: string; size: number; limit: number };
        expect(data.path).toBe('big.bin');
        expect(data.size).toBe(MAX_WORKING_TREE_BLOB_BYTES + 1);
        expect(data.limit).toBe(MAX_WORKING_TREE_BLOB_BYTES);
        // ctx and hostileCtx share the same backing memory FS — reading the
        // index through `ctx` reflects exactly what `add(hostileCtx, …)` did
        // (or didn't) commit. Confirms the failed call left no partial write.
        const after = (await readIndex(ctx)).entries.length;
        expect(after).toBe(before);
      });
    });
  });

  describe('Given a conflicted merge (.git/MERGE_HEAD present) and all: true', () => {
    describe('When add', () => {
      it('Then succeeds (merge is excepted)', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  describe('Given a rebase in progress (.git/REBASE_HEAD) and all: true', () => {
    describe('When add', () => {
      it('Then succeeds (rebase is excepted)', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/REBASE_HEAD`, `${'a'.repeat(40)}\n`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  const racingLstatFs = (
    ctx: Awaited<ReturnType<typeof seedFreshRepo>>,
    targetSuffix: string,
    flipTo: Partial<Awaited<ReturnType<typeof ctx.fs.lstat>>>,
  ) => {
    // The walk yields its kind bits straight from `readdir` (untouched here),
    // reflecting the file's REAL on-disk shape; stageFromStat's single
    // `lstat` — the only one issued per file now — is patched to report
    // `flipTo` instead. That mismatch IS the TOCTOU window stageFromStat's
    // re-lstat guards against, without needing a second racing call.
    const baseLstat = ctx.fs.lstat;
    return new Proxy(ctx.fs, {
      get(target, prop, receiver) {
        if (prop === 'lstat') {
          return async (path: string) => {
            const real = await baseLstat(path);
            if (!path.endsWith(targetSuffix)) return real;
            return { ...real, ...flipTo };
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  describe('Given a stat type that flips between walk and stage (regular -> symlink)', () => {
    describe('When add({ all: true })', () => {
      it('Then throws OPERATION_ABORTED and no index commit', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        const racingCtx = {
          ...ctx,
          fs: racingLstatFs(ctx, '/a.txt', { isSymbolicLink: true, isFile: false }),
        };
        const before = (await readIndex(ctx).catch(() => ({ entries: [] }))).entries.length;

        // Act
        await expectError(() => add(racingCtx, [], { all: true }), 'OPERATION_ABORTED');

        // Assert
        const after = (await readIndex(ctx).catch(() => ({ entries: [] }))).entries.length;
        expect(after).toBe(before);
      });
    });
  });

  describe('Given a stat type that flips between walk and stage', () => {
    describe('When add({ all: true })', () => {
      it.each([
        {
          seed: {},
          symlinkTarget: 'target',
          suffix: '/link',
          flipTo: { isSymbolicLink: false, isFile: true },
          label: 'a symlink flips to a regular file — kills the `!==`→`===` type-flip mutant',
        },
        {
          seed: { 'a.txt': 'a' },
          symlinkTarget: undefined,
          suffix: '/a.txt',
          flipTo: { isFile: false, isDirectory: true },
          label: 'a file flips to a directory — extends the guard to the isDirectory axis',
        },
        {
          seed: { 'a.txt': 'a' },
          symlinkTarget: undefined,
          suffix: '/a.txt',
          flipTo: { isSymbolicLink: true },
          label: 'ONLY isSymbolicLink flips — kills `||`→`&&` mutants on the type-flip guard',
        },
        {
          seed: { 'a.txt': 'a' },
          symlinkTarget: undefined,
          suffix: '/a.txt',
          flipTo: { isDirectory: true },
          label: 'ONLY isDirectory flips',
        },
        {
          seed: { 'a.txt': 'a' },
          symlinkTarget: undefined,
          suffix: '/a.txt',
          flipTo: { isFile: false },
          label: 'ONLY isFile flips',
        },
      ])(
        'Then throws OPERATION_ABORTED — $label',
        async ({ seed, symlinkTarget, suffix, flipTo }) => {
          // Arrange — re-lstat under the lock reports a different type than the
          // walk-time stat; each row isolates ONE flipped axis (or a real
          // regular<->symlink/directory transition) of the `!==` guard so a
          // dropped `||` branch is caught independently.
          const ctx = await seedFreshRepo(seed);
          if (symlinkTarget !== undefined) {
            await ctx.fs.symlink(symlinkTarget, `${ctx.layout.workDir}${suffix}`);
          }
          const racingCtx = { ...ctx, fs: racingLstatFs(ctx, suffix, flipTo) };

          // Act + Assert
          await expectError(() => add(racingCtx, [], { all: true }), 'OPERATION_ABORTED');
        },
      );
    });
  });

  describe('Given a file of exactly MAX_WORKING_TREE_BLOB_BYTES bytes (boundary)', () => {
    describe('When add({ all: true })', () => {
      it('Then accepts without throwing — kills the `>` → `>=` mutant on the authoritative cap', async () => {
        // Arrange — lstat reports size exactly at the cap. The re-lstat
        // authoritative check (`fresh.size > cap`) must accept this.
        const ctx = await seedFreshRepo({ 'a.txt': 'tiny' });
        const baseLstat = ctx.fs.lstat;
        const cappedFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                const real = await baseLstat(path);
                if (path.endsWith('/a.txt')) {
                  return { ...real, size: MAX_WORKING_TREE_BLOB_BYTES };
                }
                return real;
              };
            }
            if (prop === 'readSlice') {
              return async (path: string, offset: number, length: number) =>
                path.endsWith('/a.txt')
                  ? new Uint8Array(MAX_WORKING_TREE_BLOB_BYTES)
                  : target.readSlice(path, offset, length);
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const cappedCtx = { ...ctx, fs: cappedFs };

        // Act
        const result = await add(cappedCtx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  describe('Given a symlink target of exactly MAX_WORKING_TREE_BLOB_BYTES bytes (boundary)', () => {
    describe('When add({ all: true })', () => {
      it('Then accepts — kills the `>` → `>=` mutant on the readlink-cap', {
        timeout: 30_000,
      }, async () => {
        // Arrange — symlink target byte length exactly at the cap. Memory FS
        // backs symlinks with the target string verbatim; readlink returns it
        // unchanged. lstat.size reports the target length, so the pre-filter
        // doesn't fire; the post-encode check in readContent must allow it.
        // Allocating + hashing 256 MiB is slow under contention; bump the
        // timeout so this boundary check has room to complete.
        const ctx = await seedFreshRepo({});
        const target = 'x'.repeat(MAX_WORKING_TREE_BLOB_BYTES);
        await ctx.fs.symlink(target, `${ctx.layout.workDir}/link`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['link']);
      });
    });
  });

  describe('Given a hostile readlink that returns more than MAX_WORKING_TREE_BLOB_BYTES', () => {
    describe('When add({ all: true })', () => {
      it('Then throws WORKING_TREE_FILE_TOO_LARGE', async () => {
        // Arrange — symlink target reported by lstat is small (under cap) but
        // readlink returns an oversize payload. Defends against a mis-behaving
        // FS adapter that lies about target length.
        const ctx = await seedFreshRepo({});
        await ctx.fs.symlink('short-target', `${ctx.layout.workDir}/link`);
        const baseReadlink = ctx.fs.readlink;
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'readlink') {
              return async (path: string) => {
                const real = await baseReadlink(path);
                if (path.endsWith('/link')) {
                  return 'x'.repeat(MAX_WORKING_TREE_BLOB_BYTES + 1);
                }
                return real;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const hostileCtx = { ...ctx, fs: hostileFs };

        // Act
        const err = await expectError(
          () => add(hostileCtx, [], { all: true }),
          'WORKING_TREE_FILE_TOO_LARGE',
        );

        // Assert
        const data = err.data as { path: string; size: number; limit: number };
        expect(data.path).toBe('link');
        expect(data.size).toBe(MAX_WORKING_TREE_BLOB_BYTES + 1);
        expect(data.limit).toBe(MAX_WORKING_TREE_BLOB_BYTES);
      });
    });
  });

  describe('Given a plain regular file literally named.git inside a subdirectory naming nothing', () => {
    describe('When add({ all: true })', () => {
      it('Then it is no repository: the siblings are staged and the .git file is not', async () => {
        // Arrange — `gitdir: /elsewhere` leads to no repository, so the
        // directory is walked like any other.
        const ctx = await seedFreshRepo({
          'sub/normal.txt': 'x',
          'sub/.git': 'gitdir: /elsewhere',
        });

        // Act
        await add(ctx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toEqual(['sub/normal.txt']);
      });
    });
  });

  describe('Given a symlink named.git in a subdirectory', () => {
    describe('When add({ all: true })', () => {
      it('Then the symlink is filtered but siblings are still staged (symlinks are NOT embedded markers)', async () => {
        // Arrange — defense against an attacker planting a `.git` symlink to
        // hide siblings from being staged.
        const ctx = await seedFreshRepo({ 'sub/keep.txt': 'k' });
        await ctx.fs.symlink('/elsewhere', `${ctx.layout.workDir}/sub/.git`);

        // Act
        await add(ctx, [], { all: true });

        // Assert — sibling staged; `.git` symlink filtered by name check.
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path).sort()).toEqual(['sub/keep.txt']);
      });
    });
  });

  describe('Given a `.git`-alias symlink at the staging boundary', () => {
    describe('When add({ all: true })', () => {
      it('Then a `.git.` symlink is refused with the invalid-path code and the index is unchanged', async () => {
        // Arrange — `.git.` is a trailing-dot alias for `.git`; git refuses it
        // at the index-write stage even though the walker (status-faithful)
        // lets it through. A sibling legit file proves the whole call aborts
        // with nothing partially staged, matching git's `add -A` all-or-nothing
        // behaviour (pinned against git 2.55: a hostile entry alongside two
        // valid ones leaves the index untouched, not partially updated).
        const ctx = await seedFreshRepo({ 'ok.txt': 'ok' });
        await ctx.fs.symlink('/etc/passwd', `${ctx.layout.workDir}/.git.`);
        const before = (await readIndex(ctx)).entries.length;

        // Act
        const err = await expectError(() => add(ctx, [], { all: true }), 'INVALID_INDEX_ENTRY');

        // Assert
        expect(err.data).toMatchObject({ reason: "'.git' component rejected" });
        const after = (await readIndex(ctx)).entries;
        expect(after.length).toBe(before);
        expect(after.map((e) => e.path)).not.toContain('ok.txt');
      });

      it('Then a symlink under a `git~1` NTFS-alias directory is refused with the invalid-path code and the index is unchanged', async () => {
        // Arrange — `git~1` is the NTFS short-name alias for `.git`; the
        // widened alias scan applies to every path component, not just the
        // leaf, so a symlink nested under it is refused too.
        const ctx = await seedFreshRepo({ 'ok.txt': 'ok' });
        await ctx.fs.symlink('../ok.txt', `${ctx.layout.workDir}/git~1/link`);
        const before = (await readIndex(ctx)).entries.length;

        // Act
        const err = await expectError(() => add(ctx, [], { all: true }), 'INVALID_INDEX_ENTRY');

        // Assert
        expect(err.data).toMatchObject({ reason: "'git~1' NTFS short name rejected" });
        const after = (await readIndex(ctx)).entries;
        expect(after.length).toBe(before);
        expect(after.map((e) => e.path)).not.toContain('ok.txt');
      });
    });
  });

  describe('Given a regular file whose name contains a colon (POSIX-legal, git accepts)', () => {
    describe('When add({ all: true })', () => {
      it('Then it is staged (walked content was never subject to the pathspec `:` rule)', async () => {
        // Arrange — pinned against git 2.55 on POSIX: `git add -A` stages
        // `foo:bar/x` without complaint. `validateWalkedEntryPath` (used for
        // walked content) never carried a `:` rejection at all.
        const ctx = await seedFreshRepo({ 'foo:bar/x': 'x' });

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['foo:bar/x']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toContain('foo:bar/x');
      });
    });

    describe('When add([the literal pathspec])', () => {
      it('Then it is staged too — a mid-path `:` is no longer rejected by validateWorkingTreePath', async () => {
        // Arrange — before this fix, `add(['foo:bar/x'])` threw
        // PATHSPEC_OUTSIDE_REPO: `validateWorkingTreePath` rejected any `:`
        // in any component. Git only treats a LEADING `:` as pathspec
        // magic; a mid-path `:` is an ordinary POSIX-legal byte it stages.
        const ctx = await seedFreshRepo({ 'foo:bar/x': 'x' });

        // Act
        const result = await add(ctx, ['foo:bar/x']);

        // Assert
        expect(result.added).toEqual(['foo:bar/x']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toContain('foo:bar/x');
      });
    });
  });

  describe('Given a custom ignore predicate that excludes node_modules', () => {
    describe('When addAll is called directly', () => {
      it('Then those paths are skipped', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.txt': 'a',
          'node_modules/foo/index.js': 'x',
        });
        const ignore = (path: string) => path.startsWith('node_modules/');

        // Act
        const result = await addAllInternal(ctx, ignore);

        // Assert
        expect(result.added).toEqual(['a.txt']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toEqual(['a.txt']);
      });
    });
  });

  describe('Given an aborted ctx.signal mid-walk and all: true', () => {
    describe('When add', () => {
      it('Then throws OPERATION_ABORTED and the on-disk index is unchanged', async () => {
        // Arrange — populate, then run with a pre-aborted signal.
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b' });
        const before = (await readIndex(ctx).catch(() => ({ entries: [] }))).entries.length;
        const controller = new AbortController();
        controller.abort();
        const abortedCtx = { ...ctx, signal: controller.signal };

        // Act
        await expectError(() => add(abortedCtx, [], { all: true }), 'OPERATION_ABORTED');

        // Assert — index file untouched (still empty because no prior add).
        const after = (await readIndex(ctx).catch(() => ({ entries: [] }))).entries.length;
        expect(after).toBe(before);
      });
    });
  });

  describe('Given a repo-root.gitignore with `node_modules`', () => {
    describe('When add({ all: true })', () => {
      it('Then node_modules/* is not staged (directory pruned at walk-time)', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.txt': 'a',
          'node_modules/foo/index.js': 'x',
          'node_modules/bar/index.js': 'y',
        });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'node_modules/\n');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert — only the staged file is added;.gitignore itself ALSO gets staged.
        expect([...result.added].sort()).toEqual(['.gitignore', 'a.txt']);
      });
    });
  });

  describe('Given a nested.gitignore with negation', () => {
    describe('When add({ all: true })', () => {
      it('Then negation takes effect under that subtree only', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.log': 'x', // matched by root *.log → ignored
          'sub/keep.log': 'k', // re-included by nested !keep.log → staged
          'sub/other.log': 'o', // still matched by root *.log → ignored
        });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, '*.log\n');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.gitignore`, '!keep.log\n');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect([...result.added].sort()).toEqual(['.gitignore', 'sub/.gitignore', 'sub/keep.log']);
      });
    });
  });

  describe('Given a tracked file under a directory the.gitignore would now exclude', () => {
    describe('When add({ all: true })', () => {
      it('Then the index entry is preserved (Git invariant: ignored ancestor does not auto-untrack)', async () => {
        // Arrange — first stage `vendor/foo.ts`; then add a rule that
        // ignores the whole `vendor/` directory; re-run `add --all`.
        // The post-walk re-check must consult ancestor directories (not
        // just the leaf) — Git's `vendor/` rule matches the directory entry,
        // NOT the files under it. Without the ancestor check, the tracked
        // file would be classified as `removed`.
        const ctx = await seedFreshRepo({ 'vendor/foo.ts': 'export {};' });
        await add(ctx, ['vendor/foo.ts']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'vendor/\n');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert —.gitignore is newly added; vendor/foo.ts stays in
        // index, NOT in removed.
        expect(result.added).toEqual(['.gitignore']);
        expect(result.removed).toEqual([]);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path).sort()).toEqual(['.gitignore', 'vendor/foo.ts']);
      });
    });
  });

  describe('Given a tracked file that an ignore rule matches and that is deleted from disk', () => {
    describe.each([
      { label: 'add({ all: true })', paths: [], options: { all: true } },
      { label: "add(['.'])", paths: ['.'], options: undefined },
      { label: "add(['*.log'])", paths: ['*.log'], options: undefined },
      { label: "add(['a.log'])", paths: ['a.log'], options: undefined },
    ])('When $label', ({ paths, options }) => {
      it('Then the deletion is staged and the entry leaves the index', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.log': 'x', 'b.txt': 'b' });
        await add(ctx, ['a.log', 'b.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, '*.log\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/a.log`);

        // Act
        const result = await add(ctx, paths, options);

        // Assert
        expect(result.removed).toEqual(['a.log']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).not.toContain('a.log');
      });
    });
  });

  describe('Given a tracked file whose parent directory became a file', () => {
    describe('When add({ all: true })', () => {
      it('Then the deletion is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'dir/foo.ts': 'export {};' });
        await add(ctx, ['dir/foo.ts']);
        await ctx.fs.rm(`${ctx.layout.workDir}/dir/foo.ts`);
        await ctx.fs.rm(`${ctx.layout.workDir}/dir`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir`, 'now a file');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.removed).toEqual(['dir/foo.ts']);
        expect(result.added).toEqual(['dir']);
      });
    });
  });

  describe('Given a tracked file whose directory became a symlink to a directory holding the same name', () => {
    describe.each([
      { label: 'add({ all: true })', paths: [], options: { all: true } },
      { label: "add(['.'])", paths: ['.'], options: undefined },
    ])('When $label', ({ paths, options }) => {
      it('Then the path beyond the link is staged as removed and only the link and the real file remain', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a/b': 'one', 'real/b': 'two' });
        await add(ctx, ['a/b', 'real/b']);
        await ctx.fs.rm(`${ctx.layout.workDir}/a/b`);
        await ctx.fs.rm(`${ctx.layout.workDir}/a`);
        await ctx.fs.symlink('real', `${ctx.layout.workDir}/a`);

        // Act
        const result = await add(ctx, paths, options);

        // Assert
        expect(result.removed).toEqual(['a/b']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toEqual(['a', 'real/b']);
      });
    });
  });

  describe('Given a tracked file deleted from disk and a stat that fails on it', () => {
    describe.each([
      { label: 'PERMISSION_DENIED', fault: permissionDenied('x/y') },
      { label: 'PATH_TOO_LONG', fault: pathTooLong('x/y') },
      { label: 'a plain Error', fault: new Error('boom') },
    ])('When the fault is $label', ({ fault }) => {
      it('Then add({ all: true }) rethrows it and stages no removal', async () => {
        // Arrange
        const seeded = await seedFreshRepo({ 'x/y': 'one' });
        await add(seeded, ['x/y']);
        await seeded.fs.rm(`${seeded.layout.workDir}/x/y`);
        const target = `${seeded.layout.workDir}/x/y`;
        const fs = new Proxy(seeded.fs, {
          get(real, prop, receiver) {
            if (prop !== 'lstat') return Reflect.get(real, prop, receiver);
            return async (path: string) => {
              if (path === target) throw fault;
              return real.lstat(path);
            };
          },
        });
        const ctx = { ...seeded, fs };

        // Act
        const attempt = add(ctx, [], { all: true });

        // Assert
        await expect(attempt).rejects.toBe(fault);
        const idx = await readIndex(seeded);
        expect(idx.entries.map((e) => e.path)).toEqual(['x/y']);
      });
    });
  });

  describe('Given a tracked file under an ignored directory that is deleted from disk', () => {
    describe('When add({ all: true })', () => {
      it('Then the deletion is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'vendor/foo.ts': 'export {};' });
        await add(ctx, ['vendor/foo.ts']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'vendor/\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/vendor/foo.ts`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.removed).toEqual(['vendor/foo.ts']);
      });
    });
  });

  describe('Given a tracked file that an ignore rule WOULD ignore', () => {
    describe('When add({ all: true })', () => {
      it('Then the index entry is preserved (Git invariant: tracked beats ignored)', async () => {
        // Arrange — first stage `secret.bin` literally; then add a rule that
        // would ignore it; re-run `add --all`. The entry must stay.
        const ctx = await seedFreshRepo({ 'secret.bin': 'sensitive' });
        await add(ctx, ['secret.bin']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'secret.bin\n');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert —.gitignore is newly added; secret.bin stays in index, not in removed.
        expect(result.added).toEqual(['.gitignore']);
        expect(result.removed).toEqual([]);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path).sort()).toEqual(['.gitignore', 'secret.bin']);
      });
    });
  });

  describe('Given a.git/info/exclude rule', () => {
    describe('When add({ all: true })', () => {
      it('Then matched paths are not staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'secret.bin': 'x' });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, 'secret.bin\n');

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
    describe.each(ADD_ROUTES)('When add takes $route', ({ paths, options }) => {
      it('Then it throws the fault and leaves every file as it was', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
        await corrupt(ctx);
        const before = await snapshotFiles(ctx);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, paths, options), data.code);

        // Assert
        expect(err.data).toEqual(data);
        expect(await snapshotFiles(ctx)).toEqual(before);
      });
    });
  });

  describe('Given an index file that goes away after the reader saw it', () => {
    describe('When add', () => {
      it('Then it stages the path as into an absent index', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        const indexFile = `${ctx.layout.gitDir}/index`;
        await ctx.fs.write(indexFile, new Uint8Array(32));
        const racingCtx: Context = {
          ...ctx,
          fs: {
            ...ctx.fs,
            stat: async (path: string) => {
              if (path === indexFile) throw fileNotFound(indexFile);
              return ctx.fs.stat(path);
            },
          },
        };
        const sut = add;

        // Act
        const result = await sut(racingCtx, ['a.txt']);

        // Assert
        expect(result.added).toEqual(['a.txt']);
      });
    });
  });

  describe('Given a glob pathspec "*.ts"', () => {
    describe('When add', () => {
      it('Then every matching path in the working tree is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.ts': 'a',
          'b.ts': 'b',
          'README.md': '# r',
        });

        // Act
        const result = await add(ctx, ['*.ts']);

        // Assert
        expect([...result.added].sort()).toEqual(['a.ts', 'b.ts']);
      });
    });
  });

  describe('Given a glob with no match', () => {
    describe('When add', () => {
      it('Then it refuses PATHSPEC_NO_MATCH and leaves the index unchanged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'README.md': '# r' });
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['*.ts']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('*.ts').data);
        expect((await readIndex(ctx)).entries).toHaveLength(0);
      });
    });
  });

  describe('Given a glob + a `!`-negation', () => {
    describe('When add', () => {
      it('Then negated paths are excluded from staging', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.ts': 'a',
          'a.test.ts': 'test',
          'b.ts': 'b',
        });

        // Act
        const result = await add(ctx, ['*.ts', '!*.test.ts']);

        // Assert
        expect([...result.added].sort()).toEqual(['a.ts', 'b.ts']);
      });
    });
  });

  describe('Given a literal directory', () => {
    describe('When add', () => {
      it('Then every file under it is staged (literal acts as directory prefix)', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'src/a.ts': 'a',
          'src/b.ts': 'b',
          'other.ts': 'other',
        });

        // Act
        const result = await add(ctx, ['src']);

        // Assert
        expect([...result.added].sort()).toEqual(['src/a.ts', 'src/b.ts']);
      });
    });
  });

  describe('Given a glob and a repo-root.gitignore', () => {
    describe('When add', () => {
      it('Then ignored matches are NOT staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'a.ts': 'a',
          'dist/build.ts': 'compiled',
        });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'dist/\n');

        // Act
        const result = await add(ctx, ['*.ts']);

        // Assert — dist/build.ts is pruned via gitignore even though it
        // matches the pathspec.
        expect(result.added).toEqual(['a.ts']);
      });
    });
  });

  describe('Given a literal path that .gitignore would exclude', () => {
    describe('When add', () => {
      it('Then it is reported as ignored and not staged', async () => {
        // Arrange — `ignored.txt` is an untracked pure literal, so it routes
        // through addLiteralOnly, which consults the ignore rules as git does.
        const ctx = await seedFreshRepo({ 'ignored.txt': 'secret' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'ignored.txt\n');

        // Act
        const result = await add(ctx, ['ignored.txt']);

        // Assert
        expect(result.added).toEqual([]);
        expect(result.ignored).toEqual(['ignored.txt']);
        const idx = await readIndex(ctx);
        expect(idx.entries.map((e) => e.path)).toEqual([]);
      });
    });
  });

  describe('Given a missing literal and a gitignored existing literal', () => {
    describe('When add', () => {
      it('Then PATHSPEC_NO_MATCH names the missing literal (routes through addByPathspec)', async () => {
        // Arrange — `keep.txt` exists but is gitignored; `gone.txt` is absent.
        // git refuses the missing pathspec and reports the ignored one only
        // when nothing is refused, so the refusal names `gone.txt`.
        const ctx = await seedFreshRepo({ 'keep.txt': 'k' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitignore`, 'keep.txt\n');

        // Act
        const err = await expectError(
          () => add(ctx, ['keep.txt', 'gone.txt']),
          'PATHSPEC_NO_MATCH',
        );

        // Assert
        expect((err.data as { pattern: string }).pattern).toBe('gone.txt');
      });
    });
  });

  describe('Given a literal symlink path', () => {
    describe('When add', () => {
      it('Then it stages via literal-path mode as mode 120000', async () => {
        // Arrange — a symlink literal: allLiteralsAreFiles must NOT reject it
        // (`stat.isDirectory && !stat.isSymbolicLink` is false for a symlink).
        // Kills the L129 `&&`->`||` and `!isSymbolicLink`->`true` mutants: a
        // mutant rejecting the symlink routes through addByPathspec instead,
        // but the symlink still stages, so we pin mode + literal-mode result.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.symlink('a.txt', `${ctx.layout.workDir}/link`);

        // Act
        const result = await add(ctx, ['link']);

        // Assert
        expect(result.added).toEqual(['link']);
        const idx = await readIndex(ctx);
        expect(idx.entries.find((e) => e.path === 'link')?.mode).toBe('120000');
      });
    });
  });

  describe.each([
    ['holds a byte that is not UTF-8', 'to\uDCE9', 'f05ef181daf325a2c272e1315d02d43bb4ee978d'],
    ['holds a real replacement character', 'to\uFFFD', '56fc879230b15dc1064c071e6341f6e17807d646'],
    ['holds a two-byte character', 'to\u00E9', '93bff8db34c5b6c7d4e69b68062ad889b9e71f96'],
    [
      'holds a lone surrogate that stands for no byte',
      'to\uD800',
      '56fc879230b15dc1064c071e6341f6e17807d646',
    ],
  ])('Given a link whose target %s', (_label, target, id) => {
    describe('When add stages it', () => {
      it('Then the entry names the blob git gives the link', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        await ctx.fs.symlink(target, `${ctx.layout.workDir}/link`);
        const sut = add;

        // Act
        await sut(ctx, ['link']);

        // Assert
        const result = (await readIndex(ctx)).entries.find((entry) => entry.path === 'link');
        expect(result?.id).toBe(id);
      });
    });
  });

  describe('Given a negation-only pathspec on an aborted ctx', () => {
    describe('When add', () => {
      it('Then throws OPERATION_ABORTED (routes through addByPathspec walk)', async () => {
        // Arrange — `['!a.txt']` compiles to a negation-only matcher: no
        // positive literal, no glob, so literalMustMatch is empty and hasGlob
        // is false. allLiteralsAreFiles([]) MUST return false so dispatch
        // routes to addByPathspec, whose walk honours ctx.signal. Mutants on
        // L125 (`literals.length === 0` guard, `=== / !==`, `return false`)
        // would make it return true -> addLiteralOnly([]) -> empty loop ->
        // no walk -> no abort -> succeeds.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        const controller = new AbortController();
        controller.abort();
        const abortedCtx = { ...ctx, signal: controller.signal };

        // Act + Assert
        await expectError(() => add(abortedCtx, ['!a.txt']), 'OPERATION_ABORTED');
      });
    });
  });

  describe('Given a literal exec-bit-only change', () => {
    describe('When add', () => {
      it('Then result.modified contains it (literal-path mode mode-diff branch)', async () => {
        // Arrange — stage `a.sh` literally, then flip ONLY the exec bit so the
        // blob id is unchanged and only the mode differs. Kills the L112
        // `previous.mode !== result.mode` operand of the OR: a mutant dropping
        // it would classify the unchanged-id file as not-modified.
        const ctx = await seedFreshRepo({ 'a.sh': '#!/bin/sh\n' });
        await add(ctx, ['a.sh']);
        const baseLstat = ctx.fs.lstat;
        const execFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                const real = await baseLstat(path);
                if (path.endsWith('/a.sh')) return { ...real, mode: real.mode | 0o111 };
                return real;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const execCtx = { ...ctx, fs: execFs };

        // Act
        const result = await add(execCtx, ['a.sh']);

        // Assert
        expect(result.modified).toEqual(['a.sh']);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given a regular non-executable file', () => {
    describe('When add({ all: true })', () => {
      it('Then mode 100644 is recorded (kills exec-bit guard -> true)', async () => {
        // Arrange — memory FS reports mode 0o100644 (no exec bit). Pins the
        // `(fresh.mode & 0o111) !== 0` guard: a mutant forcing it true would
        // record 100755.
        const ctx = await seedFreshRepo({ 'plain.txt': 'p' });

        // Act
        await add(ctx, [], { all: true });

        // Assert
        const idx = await readIndex(ctx);
        expect(idx.entries.find((e) => e.path === 'plain.txt')?.mode).toBe('100644');
      });
    });
  });

  describe('Given a glob that re-adds a modified tracked file', () => {
    describe('When add', () => {
      it('Then result.modified contains it (addByPathspec modified branch)', async () => {
        // Arrange — stage via glob, then modify, then re-add via glob. Covers
        // L168 `result.kind === 'modified'` inside addByPathspec.
        const ctx = await seedFreshRepo({ 'a.ts': 'a' });
        await add(ctx, ['*.ts']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a-changed');

        // Act
        const result = await add(ctx, ['*.ts']);

        // Assert
        expect(result.modified).toEqual(['a.ts']);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given a glob yielding unsorted new + modified files', () => {
    describe('When add', () => {
      it('Then added and modified are each independently sorted', async () => {
        // Arrange — seed in reverse-alpha order so the walk yields unsorted.
        // First stage z/y via glob, then modify both and add two new files
        // (also reverse-alpha). Kills L171/L172 MethodExpression mutants that
        // drop `added.sort()` / `modified.sort()` in addByPathspec.
        const ctx = await seedFreshRepo({ 'z.ts': 'z', 'y.ts': 'y' });
        await add(ctx, ['*.ts']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.ts`, 'z2');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y.ts`, 'y2');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d.ts`, 'd');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c.ts`, 'c');

        // Act
        const result = await add(ctx, ['*.ts']);

        // Assert
        expect(result.added).toEqual(['c.ts', 'd.ts']);
        expect(result.modified).toEqual(['y.ts', 'z.ts']);
      });
    });
  });

  describe('Given a glob matching files in a subdirectory', () => {
    describe('When add({ "**/*.ts" })', () => {
      it('Then they are staged (directory is not pruned by the pathspec)', async () => {
        // Arrange — `src/` is a directory; combinedIgnore must return false for
        // directories (L148 `if (isDirectory) return false`) so the walker
        // descends into it. A mutant turning that into a fallthrough would
        // run `!matchesPathspec(matcher, 'src')` -> prune `src/`.
        const ctx = await seedFreshRepo({ 'src/a.ts': 'a', 'src/b.ts': 'b' });

        // Act
        const result = await add(ctx, ['**/*.ts']);

        // Assert
        expect([...result.added].sort()).toEqual(['src/a.ts', 'src/b.ts']);
      });
    });
  });

  describe('Given N new files staged via a walk (add --all)', () => {
    describe('When add runs', () => {
      it('Then it issues exactly one lstat per file, not two', async () => {
        // Arrange — the walk's kind bits (isFile/isDirectory/isSymbolicLink,
        // free from readdir) now feed stageFromStat's TOCTOU check directly;
        // stageFromStat's own re-lstat under the index lock is the only
        // lstat each file pays.
        const base = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
        const { ctx, calls } = instrumentedContext(base);

        // Act
        await add(ctx, [], { all: true });

        // Assert — one lstat per seeded file (`.gitignore`/`info/exclude`
        // probes from the ignore-predicate build are excluded on purpose).
        const fileLstatCounts = ['a.txt', 'b.txt', 'c.txt'].map(
          (name) =>
            calls().filter((c) => c.method === 'lstat' && c.path.endsWith(`/${name}`)).length,
        );
        expect(fileLstatCounts).toEqual([1, 1, 1]);
      });
    });
  });

  describe('Given N new files staged via a walk and an ioBound bucket of 2', () => {
    describe('When add runs', () => {
      it('Then at most 2 stagings are in flight at once', async () => {
        // Arrange
        const base = await seedFreshRepo({
          'a.txt': 'a',
          'b.txt': 'b',
          'c.txt': 'c',
          'd.txt': 'd',
        });
        let inFlight = 0;
        let max = 0;
        const baseLstat = base.fs.lstat;
        // A macrotask tick per lstat gives the (much cheaper) walk time to
        // dispatch every entry before any one staging settles — without it,
        // the walk-then-stage pipeline finishes file N before the walker
        // even discovers file N+1, masking the pool's real width.
        const trackingFs = new Proxy(base.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                inFlight += 1;
                if (inFlight > max) max = inFlight;
                try {
                  await new Promise((resolve) => setTimeout(resolve, 0));
                  return await baseLstat(path);
                } finally {
                  inFlight -= 1;
                }
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const limited = { ...base, fs: trackingFs, concurrency: { cpuBound: 1, ioBound: 2 } };

        // Act
        await add(limited, [], { all: true });

        // Assert
        expect(max).toBe(2);
      });
    });
  });

  describe('Given a hostile path mid-walk while a sibling file is still being staged', () => {
    describe('When add runs', () => {
      it('Then the pool drains the sibling before the error propagates, and no index commit happens', async () => {
        // Arrange — the sibling's re-lstat blocks until the hostile path's own
        // re-lstat has fired (guaranteeing the sibling is still in flight when
        // the abort happens); it only resumes and finishes staging from
        // there. `stageWalkedEntries` must await every dispatched task before
        // the recorded error can propagate, so 'sibling-staged' can only
        // precede 'add-rejected' if the drain genuinely happened first.
        const ctx = await seedFreshRepo({ 'hostile.txt': 'h', 'sibling.txt': 's' });
        const events: string[] = [];
        let releaseSibling: (() => void) | undefined;
        const siblingGate = new Promise<void>((resolve) => {
          releaseSibling = resolve;
        });
        const baseLstat = ctx.fs.lstat;
        const racingCtx = {
          ...ctx,
          fs: new Proxy(ctx.fs, {
            get(target, prop, receiver) {
              if (prop === 'lstat') {
                return async (path: string) => {
                  const real = await baseLstat(path);
                  if (path.endsWith('/hostile.txt')) {
                    releaseSibling?.();
                    return { ...real, isSymbolicLink: true, isFile: false };
                  }
                  if (path.endsWith('/sibling.txt')) {
                    await siblingGate;
                    events.push('sibling-staged');
                  }
                  return real;
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        };

        // Act
        let caught: unknown;
        try {
          await add(racingCtx, [], { all: true });
          expect.unreachable();
        } catch (err) {
          caught = err;
          events.push('add-rejected');
        }

        // Assert
        expect(events).toEqual(['sibling-staged', 'add-rejected']);
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('OPERATION_ABORTED');
        const after = await readIndex(ctx);
        expect(after.entries).toEqual([]);
      });
    });
  });

  describe('Given two hostile paths in the walk where the LATER one settles first', () => {
    describe('When add runs', () => {
      it('Then the recorded error corresponds to the earlier-walked path, not whichever settled first', async () => {
        // Arrange — 'a.txt' is walked (dispatched) before 'z.txt', but
        // 'z.txt's own lstat rejects immediately and releases the gate that
        // holds 'a.txt's rejection back — so 'z.txt' always settles FIRST
        // in real time despite being SECOND in walk order.  A firstError
        // keyed by settle order would record 'z.txt'; the fix must record
        // 'a.txt' regardless.
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'z.txt': 'z' });
        let releaseA: (() => void) | undefined;
        const aGate = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        const baseLstat = ctx.fs.lstat;
        const racingCtx = {
          ...ctx,
          fs: new Proxy(ctx.fs, {
            get(target, prop, receiver) {
              if (prop === 'lstat') {
                return async (path: string) => {
                  if (path.endsWith('/z.txt')) {
                    releaseA?.();
                    throw permissionDenied(path);
                  }
                  if (path.endsWith('/a.txt')) {
                    await aGate;
                    throw permissionDenied(path);
                  }
                  return baseLstat(path);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        };

        // Act
        let caught: unknown;
        try {
          await add(racingCtx, [], { all: true });
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; path: string };
        expect(data.code).toBe('PERMISSION_DENIED');
        expect(data.path.endsWith('/a.txt')).toBe(true);
      });
    });
  });

  describe('Given three hostile paths where the settle order is neither ordinal order nor its reverse', () => {
    describe('When add runs', () => {
      it('Then the recorded error still corresponds to the earliest-walked path — not merely whichever settled last', async () => {
        // Arrange — walk (ordinal) order is a.txt(0), m.txt(1), z.txt(2).
        // Settle order is chained the OPPOSITE of walk order except for the
        // middle entry: z settles first (releasing a), a settles second
        // (releasing m), m settles LAST. A firstError keyed by "whichever
        // settled most recently" would land on m (ordinal 1) — neither the
        // first-settled (z) nor the correct answer (a, ordinal 0) — so this
        // is the one arrangement that distinguishes "always overwrite" from
        // "overwrite only when this ordinal is a new minimum".
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'm.txt': 'm', 'z.txt': 'z' });
        let releaseA: (() => void) | undefined;
        const aGate = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        let releaseM: (() => void) | undefined;
        const mGate = new Promise<void>((resolve) => {
          releaseM = resolve;
        });
        const baseLstat = ctx.fs.lstat;
        const racingCtx = {
          ...ctx,
          fs: new Proxy(ctx.fs, {
            get(target, prop, receiver) {
              if (prop === 'lstat') {
                return async (path: string) => {
                  if (path.endsWith('/z.txt')) {
                    releaseA?.();
                    throw permissionDenied(path);
                  }
                  if (path.endsWith('/a.txt')) {
                    await aGate;
                    releaseM?.();
                    throw permissionDenied(path);
                  }
                  if (path.endsWith('/m.txt')) {
                    await mGate;
                    throw permissionDenied(path);
                  }
                  return baseLstat(path);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        };

        // Act
        let caught: unknown;
        try {
          await add(racingCtx, [], { all: true });
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; path: string };
        expect(data.code).toBe('PERMISSION_DENIED');
        expect(data.path.endsWith('/a.txt')).toBe(true);
      });
    });
  });

  describe('Given multiple unsorted modified and removed files', () => {
    describe('When add({ all: true })', () => {
      it('Then modified and removed are each independently sorted', async () => {
        // Arrange — pre-stage in reverse-alpha order; modify two, delete two.
        // Kills L224/L225 MethodExpression mutants that drop `modified.sort()`
        // / `removed.sort()` in addAll.
        const ctx = await seedFreshRepo({
          'z.txt': 'z',
          'y.txt': 'y',
          'q.txt': 'q',
          'p.txt': 'p',
        });
        await add(ctx, [], { all: true });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/z.txt`, 'z2');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/y.txt`, 'y2');
        await ctx.fs.rm(`${ctx.layout.workDir}/q.txt`);
        await ctx.fs.rm(`${ctx.layout.workDir}/p.txt`);

        // Act
        const result = await add(ctx, [], { all: true });

        // Assert
        expect(result.modified).toEqual(['y.txt', 'z.txt']);
        expect(result.removed).toEqual(['p.txt', 'q.txt']);
      });
    });
  });

  describe('Given an addAll exec-bit-only change', () => {
    describe('When add({ all: true })', () => {
      it('Then result.modified contains it (processWalkEntry mode-diff branch)', async () => {
        // Arrange — stage `a.sh` via addAll, then flip ONLY the exec bit so
        // the blob id is identical and only the mode changes. Kills the L279
        // `previous.mode !== entry.mode` operand of the OR in processWalkEntry.
        const ctx = await seedFreshRepo({ 'a.sh': '#!/bin/sh\n' });
        await add(ctx, [], { all: true });
        const baseLstat = ctx.fs.lstat;
        const execFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'lstat') {
              return async (path: string) => {
                const real = await baseLstat(path);
                if (!path.endsWith('/a.sh')) return real;
                return { ...real, mode: real.mode | 0o111 };
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const execCtx = { ...ctx, fs: execFs };

        // Act
        const result = await add(execCtx, [], { all: true });

        // Assert
        expect(result.modified).toEqual(['a.sh']);
        expect(result.added).toEqual([]);
      });
    });
  });

  describe('Given a tracked file and a custom ignore predicate for the addAll removal pass', () => {
    describe('When add({ all: true })', () => {
      it.each([
        {
          path: 'vendor/foo.ts',
          content: 'export {};',
          deleteFromDisk: false,
          ignore: async (path: string, isDirectory: boolean) => isDirectory && path === 'vendor',
          expectedRemoved: [],
          expectedEntries: ['vendor/foo.ts'],
          label:
            'the entry is preserved when an ancestor directory is ignored (leaf check -> false, ancestor loop hits)',
        },
        {
          path: 'keep.bin',
          content: 'k',
          deleteFromDisk: false,
          ignore: async (path: string, isDirectory: boolean) => !isDirectory && path === 'keep.bin',
          expectedRemoved: [],
          expectedEntries: ['keep.bin'],
          label:
            'the entry is preserved when the leaf is reported ignored for files only (L249 passes isDirectory=false)',
        },
        {
          path: 'a/b/c.txt',
          content: 'c',
          deleteFromDisk: false,
          ignore: async (path: string, isDirectory: boolean) => isDirectory && path === 'a/b',
          expectedRemoved: [],
          expectedEntries: ['a/b/c.txt'],
          label:
            'the entry is preserved when a deep ancestor directory is ignored (ancestor loop visits proper sub-prefixes)',
        },
        {
          path: 'gone.txt',
          content: 'g',
          deleteFromDisk: true,
          ignore: async (path: string, isDirectory: boolean) => isDirectory && path === 'gone.txt',
          expectedRemoved: ['gone.txt'],
          expectedEntries: [],
          label:
            'it is still marked removed when the predicate ignores only the leaf-as-directory (ancestor loop excludes the leaf itself)',
        },
        {
          path: 'dir/gone.txt',
          content: 'g',
          deleteFromDisk: true,
          ignore: async () => false,
          expectedRemoved: ['dir/gone.txt'],
          expectedEntries: [],
          label: 'it is removed when no ancestor is ignored (the ancestor loop completes normally)',
        },
      ])(
        'Then $label',
        async ({ path, content, deleteFromDisk, ignore, expectedRemoved, expectedEntries }) => {
          // Arrange — each row isolates one branch of isPathOrAncestorIgnored's
          // leaf check + proper-prefix ancestor loop; a mutant on either would
          // mis-classify the tracked entry as removed/preserved.
          const ctx = await seedFreshRepo({ [path]: content });
          await add(ctx, [path]);
          if (deleteFromDisk) await ctx.fs.rm(`${ctx.layout.workDir}/${path}`);

          // Act
          const result = await addAllInternal(ctx, ignore);

          // Assert
          expect(result.removed).toEqual(expectedRemoved);
          const idx = await readIndex(ctx);
          expect(idx.entries.map((e) => e.path)).toEqual(expectedEntries);
        },
      );
    });
  });

  describe('Given a read of the index that fails with an error of another kind', () => {
    describe('When add', () => {
      it('Then that same error is thrown', async () => {
        // Arrange
        const fault = new Error('boom');
        const ctx = withIndexFaultUnderLock(await seedFreshRepo({ 'a.txt': 'a' }), fault);
        const sut = add;

        // Act
        const result = await sut(ctx, ['a.txt']).catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given an index that may not be read', () => {
    describe('When add', () => {
      it('Then the error propagates (not absorbed as "no entries")', async () => {
        // Arrange — the index is there and may not be read.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await add(ctx, ['a.txt']);
        const baseRead = ctx.fs.read;
        const failingFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'read') {
              return async (path: string) => {
                if (path.endsWith('/index')) {
                  throw new TsgitError({ code: 'PERMISSION_DENIED', path });
                }
                return baseRead(path);
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        const failingCtx = { ...ctx, fs: failingFs };

        // Act + Assert
        await expectError(() => add(failingCtx, ['a.txt']), 'PERMISSION_DENIED');
      });
    });
  });

  describe('Given a stale index.lock and breakStaleLockMs', () => {
    describe('When add runs in literal-path, glob, or bulk mode', () => {
      it.each<{
        seed: Readonly<Record<string, string>>;
        pathspec: ReadonlyArray<string>;
        options: AddOptions | undefined;
        expectedAdded: ReadonlyArray<string>;
        label: string;
      }>([
        {
          seed: { 'a.txt': 'a' },
          pathspec: ['a.txt'],
          options: undefined,
          expectedAdded: ['a.txt'],
          label: 'the stale lock is broken and the file is staged (literal-path mode)',
        },
        {
          seed: { 'a.ts': 'a' },
          pathspec: ['*.ts'],
          options: undefined,
          expectedAdded: ['a.ts'],
          label:
            'the stale lock is broken and matches are staged (glob/pathspec mode, via addByPathspec)',
        },
        {
          seed: { 'a.txt': 'a' },
          pathspec: [],
          options: { all: true },
          expectedAdded: ['a.txt'],
          label: 'the stale lock is broken and files are staged (bulk mode, via addAll)',
        },
      ])('Then $label', async ({ seed, pathspec, options, expectedAdded }) => {
        // Arrange — pre-create index.lock and report a far-past mtime so the
        // lock is stale. `config.breakStaleLockMs` (baked into staleLockCtx) must
        // reach acquireIndexLock regardless of which staging path sources it
        // from config — literal-path, addByPathspec, or addAll.
        const ctx = await staleLockCtx(seed);

        // Act
        const result = await add(ctx, pathspec, options);

        // Assert
        expect(result.added).toEqual(expectedAdded);
      });
    });
  });

  describe('Given a stage that fails mid-flight while index.lock is held', () => {
    describe('When a second add runs on the unmodified ctx', () => {
      it.each<{
        seed: Readonly<Record<string, string>>;
        makeFailingCtx: (
          ctx: Awaited<ReturnType<typeof seedFreshRepo>>,
        ) => Awaited<ReturnType<typeof seedFreshRepo>>;
        failPathspec: ReadonlyArray<string>;
        failOptions: AddOptions | undefined;
        failCode: string;
        retryPathspec: ReadonlyArray<string>;
        expectedAdded: ReadonlyArray<string>;
        label: string;
      }>([
        {
          seed: { 'a.txt': 'a' },
          makeFailingCtx: (ctx) => ({
            ...ctx,
            fs: racingLstatFs(ctx, '/a.txt', { size: MAX_WORKING_TREE_BLOB_BYTES + 1 }),
          }),
          failPathspec: ['a.txt'],
          failOptions: undefined,
          failCode: 'WORKING_TREE_FILE_TOO_LARGE',
          retryPathspec: ['a.txt'],
          expectedAdded: ['a.txt'],
          label: 'the finally block released the lock (literal-path mode)',
        },
        {
          seed: { 'a.ts': 'a' },
          makeFailingCtx: (ctx) => ({
            ...ctx,
            fs: racingLstatFs(ctx, '/a.ts', { size: MAX_WORKING_TREE_BLOB_BYTES + 1 }),
          }),
          failPathspec: ['*.ts'],
          failOptions: undefined,
          failCode: 'WORKING_TREE_FILE_TOO_LARGE',
          retryPathspec: ['*.ts'],
          expectedAdded: ['a.ts'],
          label: 'addByPathspec finally released the lock (glob mode; L175)',
        },
        {
          seed: { 'a.txt': 'a' },
          makeFailingCtx: (ctx) => ({
            ...ctx,
            fs: racingLstatFs(ctx, '/a.txt', { size: MAX_WORKING_TREE_BLOB_BYTES + 1 }),
          }),
          failPathspec: [],
          failOptions: { all: true },
          failCode: 'WORKING_TREE_FILE_TOO_LARGE',
          retryPathspec: ['a.txt'],
          expectedAdded: ['a.txt'],
          label: 'addAll finally released the lock (bulk mode; L228)',
        },
      ])(
        'Then it succeeds — $label',
        async ({
          seed,
          makeFailingCtx,
          failPathspec,
          failOptions,
          failCode,
          retryPathspec,
          expectedAdded,
        }) => {
          // Arrange — each row's failing setup makes ONE staging mode
          // (literal, glob/addByPathspec, or bulk/addAll) throw while
          // index.lock is held; that mode's `finally { lock.release() }`
          // must still drop the lock, or the retry below would throw
          // RESOURCE_LOCKED.
          const ctx = await seedFreshRepo(seed);
          const failingCtx = makeFailingCtx(ctx);
          await expectError(() => add(failingCtx, failPathspec, failOptions), failCode);

          // Act — second add on the unmodified ctx must not hit a leaked lock.
          const result = await add(ctx, retryPathspec);

          // Assert
          expect(result.added).toEqual(expectedAdded);
        },
      );
    });
  });

  // ── Clean filter (required / optional / symlink / fallback) ──────────────

  describe('Given a file with an active clean filter that exits 0', () => {
    describe('When add stages the file', () => {
      it('Then the CLEANED blob OID is committed (not the raw bytes)', async () => {
        // Arrange
        const runner = new FakeRunner(0, uppercase);
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=myf\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "myf"]\n\tclean = uppercase\n',
        );
        const enrichedCtx = { ...ctx, command: runner };

        // Act
        const result = await add(enrichedCtx, ['a.y']);

        // Assert — blob content must be uppercased
        const index = await readIndex(enrichedCtx);
        const entry = index.entries.find((e) => e.path === 'a.y');
        expect(entry).toBeDefined();
        const blob = await readBlob(enrichedCtx, entry?.id as ObjectId);
        expect(dec(blob.content)).toBe('HELLO WORLD');
        expect(result.added).toEqual(['a.y']);
      });
    });
  });

  describe('Given a context that cannot run commands and a required clean driver', () => {
    describe('When add stages the file', () => {
      it('Then throws CLEAN_FILTER_FAILED, as git does when the driver cannot start', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=f\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "f"]\n\tclean = x\n\trequired = true\n',
        );
        const sut = add;

        // Act
        const result = await sut(ctx, ['a.y']).catch((err: unknown) => err);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'CLEAN_FILTER_FAILED',
          path: 'a.y',
          filter: 'f',
        });
      });
    });
  });

  describe('Given a file under a required driver that configures no clean command', () => {
    describe('When add stages the file', () => {
      it('Then throws CLEAN_FILTER_FAILED with no exit code and nothing is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=f\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[filter "f"]\n\trequired = true\n');
        const enrichedCtx = { ...ctx, command: new FakeRunner(0) };

        // Act
        const result = await add(enrichedCtx, ['a.y']).catch((err: unknown) => err);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'CLEAN_FILTER_FAILED',
          path: 'a.y',
          filter: 'f',
        });
        expect((await readIndex(enrichedCtx)).entries.map((e) => e.path)).not.toContain('a.y');
      });
    });
  });

  describe('Given a file with required=true clean filter that exits non-zero', () => {
    describe('When add stages the file', () => {
      it('Then throws CLEAN_FILTER_FAILED and nothing is staged', async () => {
        // Arrange
        const runner = new FakeRunner(1);
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=f\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "f"]\n\tclean = false\n\trequired = true\n',
        );
        const enrichedCtx = { ...ctx, command: runner };

        // Act
        let caught: unknown;
        try {
          await add(enrichedCtx, ['a.y']);
        } catch (err) {
          caught = err;
        }

        // Assert — structured error (mutation-resistant: check code + exitCode + filter)
        expect(caught).toBeInstanceOf(TsgitError);
        const err = caught as TsgitError;
        expect(err.data.code).toBe('CLEAN_FILTER_FAILED');
        expect((err.data as { exitCode: number }).exitCode).toBe(1);
        expect((err.data as { filter: string }).filter).toBe('f');

        // Nothing staged
        const index = await readIndex(enrichedCtx).catch(() => null);
        expect(index?.entries.length ?? 0).toBe(0);
      });
    });
  });

  describe('Given a file with required=false (default) clean filter that exits non-zero', () => {
    describe('When add stages the file', () => {
      it('Then stages RAW bytes and succeeds (no throw)', async () => {
        // Arrange
        const runner = new FakeRunner(1);
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=f\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[filter "f"]\n\tclean = false\n');
        const enrichedCtx = { ...ctx, command: runner };

        // Act
        const result = await add(enrichedCtx, ['a.y']);

        // Assert — raw blob stored (Hello World, not uppercased)
        const index = await readIndex(enrichedCtx);
        const entry = index.entries.find((e) => e.path === 'a.y');
        expect(entry).toBeDefined();
        const blob = await readBlob(enrichedCtx, entry?.id as ObjectId);
        expect(dec(blob.content)).toBe('Hello World');
        expect(result.added).toEqual(['a.y']);
      });
    });
  });

  describe('Given a symlink with an active clean filter', () => {
    describe('When add stages the symlink', () => {
      it('Then the symlink target is staged verbatim (symlinks are not filtered)', async () => {
        // Arrange
        const runner = new FakeRunner(0, uppercase);
        const ctx = await seedFreshRepo();
        // Create a symlink pointing to 'target.txt'
        await ctx.fs.symlink('target.txt', `${ctx.layout.workDir}/link.y`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=myf\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "myf"]\n\tclean = uppercase\n',
        );
        const enrichedCtx = { ...ctx, command: runner };

        // Act
        const result = await add(enrichedCtx, ['link.y']);

        // Assert — link target stored verbatim (not uppercased)
        const index = await readIndex(enrichedCtx);
        const entry = index.entries.find((e) => e.path === 'link.y');
        expect(entry).toBeDefined();
        const blob = await readBlob(enrichedCtx, entry?.id as ObjectId);
        expect(dec(blob.content)).toBe('target.txt');
        // Runner was NOT called for the symlink
        expect(runner.calls.length).toBe(0);
        expect(result.added).toEqual(['link.y']);
      });
    });
  });

  describe('Given a file with an active filter attribute but no ctx.command (no runner)', () => {
    describe('When add stages the file with no command runner wired', () => {
      it('Then raw bytes are staged and no runner is invoked', async () => {
        // Arrange — no command in ctx (R-408 fallback)
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=myf\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "myf"]\n\tclean = uppercase\n',
        );
        // ctx has no command property (undefined)

        // Act
        const result = await add(ctx, ['a.y']);

        // Assert — raw bytes stored
        const index = await readIndex(ctx);
        const entry = index.entries.find((e) => e.path === 'a.y');
        expect(entry).toBeDefined();
        const blob = await readBlob(ctx, entry?.id as ObjectId);
        expect(dec(blob.content)).toBe('Hello World');
        expect(result.added).toEqual(['a.y']);
      });
    });
  });

  describe('Given a file with required=true clean filter that exits 0', () => {
    describe('When add stages the file', () => {
      it('Then the CLEANED blob OID is committed and no error is thrown (required=true + exit 0 = success)', async () => {
        // Arrange — required=true, but runner exits 0 (success path)
        const runner = new FakeRunner(0, uppercase);
        const ctx = await seedFreshRepo({ 'a.y': 'Hello World' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.y filter=f\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "f"]\n\tclean = uppercase\n\trequired = true\n',
        );
        const enrichedCtx = { ...ctx, command: runner };

        // Act — must NOT throw even though required=true, because exit code is 0
        const result = await add(enrichedCtx, ['a.y']);

        // Assert — cleaned bytes stored; no exception
        const index = await readIndex(enrichedCtx);
        const entry = index.entries.find((e) => e.path === 'a.y');
        expect(entry).toBeDefined();
        const blob = await readBlob(enrichedCtx, entry?.id as ObjectId);
        expect(dec(blob.content)).toBe('HELLO WORLD');
        expect(result.added).toEqual(['a.y']);
      });
    });
  });
});

describe('add — remote.promisor guard', () => {
  describe('Given remote.origin.promisor holds a value git refuses', () => {
    describe('When add runs', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE naming remote.origin.promisor', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[remote "origin"]\n\tpromisor = maybe\n',
        );
        __resetConfigCacheForTests();

        // Act
        let caught: unknown;
        try {
          await add(ctx, ['a.txt']);
        } catch (err) {
          caught = err;
        }

        // Assert — each field individually (mutation-resistant)
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string; value: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('remote.origin.promisor');
        expect(data.value).toBe('maybe');
      });
    });
  });

  describe('Given add stages three files', () => {
    describe('When add runs', () => {
      it('Then the promisor-remote config guard runs once, not once per file', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' });
        const guardSpy = vi.spyOn(boolConfigGuard, 'assertValidPromisorRemoteConfig');

        try {
          // Act
          await add(ctx, ['a.txt', 'b.txt', 'c.txt']);

          // Assert
          expect(guardSpy).toHaveBeenCalledTimes(1);
        } finally {
          guardSpy.mockRestore();
        }
      });
    });
  });

  describe('Given a literal pathspec that matches no file on disk', () => {
    describe('When add runs', () => {
      it('Then the promisor-remote config guard never runs (zero-match adds do not start refusing)', async () => {
        // Arrange — the missing literal routes through addByPathspec (not
        // addLiteralOnly, since allLiteralsAreFiles fails its lstat), whose
        // walk yields zero entries, so stageFromStat — the guard's only call
        // site — never runs.
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[remote "origin"]\n\tpromisor = maybe\n',
        );
        __resetConfigCacheForTests();
        const guardSpy = vi.spyOn(boolConfigGuard, 'assertValidPromisorRemoteConfig');

        try {
          // Act
          let caught: unknown;
          try {
            await add(ctx, ['missing.txt']);
          } catch (err) {
            caught = err;
          }

          // Assert — a bad promisor value would surface as
          // CONFIG_BAD_BOOLEAN_VALUE if the guard ran; the pathspec instead
          // fails with PATHSPEC_NO_MATCH, proving the guard never fired.
          expect((caught as TsgitError | undefined)?.data.code).toBe('PATHSPEC_NO_MATCH');
          expect(guardSpy).not.toHaveBeenCalled();
        } finally {
          guardSpy.mockRestore();
        }
      });
    });
  });
});

describe('add — filter section validation', () => {
  describe('Given [filter "zed"].required = maybe and NO filter attribute anywhere', () => {
    describe('When add runs with a command runner wired', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE — the clean conversion validates every driver section', async () => {
        // Arrange
        const runner = stubCommandRunner({ stdout: new Uint8Array(0) });
        const ctx = createMemoryContext({ command: runner });
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[filter "zed"]\n\trequired = maybe\n',
        );
        __resetConfigCacheForTests();

        // Act
        let caught: unknown;
        try {
          await add(ctx, ['a.txt']);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('filter.zed.required');
      });
    });
  });
});

describe('Given a work tree with nothing to add', () => {
  describe('When the whole tree is added with the `.` pathspec', () => {
    it('Then nothing is staged and the whole-tree pathspec is not refused', async () => {
      // Arrange
      const ctx = await seedFreshRepo();
      const sut = add;

      // Act
      const result = await sut(ctx, ['.']);

      // Assert
      expect(result).toEqual({
        added: [],
        modified: [],
        removed: [],
        eolNotices: [],
        sparse: [],
        ignored: [],
      });
    });
  });
});

describe('Given a work tree whose every path is ignored', () => {
  describe('When the whole tree is added with the `.` pathspec', () => {
    it('Then nothing is staged and the whole-tree pathspec is not refused', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ '.gitignore': '*\n', a: 'a' });
      const sut = add;

      // Act
      const result = await sut(ctx, ['.']);

      // Assert
      expect(result).toEqual({
        added: [],
        modified: [],
        removed: [],
        eolNotices: [],
        sparse: [],
        ignored: [],
      });
    });
  });
});

describe('Given a nested work tree', () => {
  describe('When the whole tree is added with the `.` pathspec', () => {
    it('Then every file is staged', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ 'a.txt': 'a', 'd/b': 'b' });
      const sut = add;

      // Act
      const result = await sut(ctx, ['.']);

      // Assert
      expect(result.added).toEqual(['a.txt', 'd/b']);
    });
  });
});

describe('Given a same-size rewrite in the tick of the index write, then an index rewrite a second later', () => {
  const tickMs = 1_700_000_000_100;
  const nextSecondMs = tickMs + 1000;

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('When the rewritten file is added', () => {
    it('Then its new content is staged', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(tickMs);
      const ctx = await seedFreshRepo({ 'm.txt': 'm1\n', 'y.txt': 'y\n' });
      await add(ctx, ['m.txt']);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm2\n');
      vi.setSystemTime(nextSecondMs);
      await add(ctx, ['y.txt']);
      const sut = add;

      // Act
      await sut(ctx, ['m.txt']);

      // Assert
      const staged = (await readIndex(ctx)).entries.find((entry) => entry.path === 'm.txt');
      expect(dec((await readBlob(ctx, staged?.id as ObjectId)).content)).toBe('m2\n');
    });
  });

  describe('When another path is added in the same second', () => {
    it('Then the rewritten entry, which this add did not stage, is written with size 0', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(tickMs);
      const ctx = await seedFreshRepo({ 'm.txt': 'm1\n', 'y.txt': 'y\n' });
      await add(ctx, ['m.txt']);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/m.txt`, 'm2\n');
      const sut = add;

      // Act
      await sut(ctx, ['y.txt']);

      // Assert
      const carried = (await readIndex(ctx)).entries.find((entry) => entry.path === 'm.txt');
      expect(carried?.fileSize).toBe(0);
    });
  });
});

const configure = (ctx: Awaited<ReturnType<typeof seedFreshRepo>>, text: string) =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);

const stagedText = async (ctx: Awaited<ReturnType<typeof seedFreshRepo>>, path: string) => {
  const entry = (await readIndex(ctx)).entries.find((e) => e.path === path);
  return dec((await readBlob(ctx, entry?.id as ObjectId)).content);
};

const blobExists = async (ctx: Awaited<ReturnType<typeof seedFreshRepo>>, content: string) => {
  const { id } = await serializeAndHash(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: enc(content),
  });
  return ctx.fs.exists(`${ctx.layout.gitDir}/objects/${id.slice(0, 2)}/${id.slice(2)}`);
};

describe('Given core.autocrlf input and a CRLF file', () => {
  describe.each([
    { label: 'literal', paths: ['a.txt'], opts: {} },
    { label: 'bulk', paths: [] as string[], opts: { all: true } },
  ])('When add stages it ($label)', ({ paths, opts }) => {
    it('Then the staged blob is LF', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ 'a.txt': 'x\r\ny\r\n' });
      await configure(ctx, '[core]\n\tautocrlf = input\n');
      const sut = add;

      // Act
      await sut(ctx, paths, opts);

      // Assert
      expect(await stagedText(ctx, 'a.txt')).toBe('x\ny\n');
    });
  });
});

describe('Given core.autocrlf true, a LF file b2 and a CRLF file a1', () => {
  describe.each([
    { label: 'literal', paths: ['a1', 'b2'], opts: {} },
    { label: 'bulk', paths: [] as string[], opts: { all: true } },
  ])('When add runs ($label)', ({ paths, opts }) => {
    it('Then eolNotices holds the LF to CRLF notice of b2 only', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ a1: 'x\r\ny\r\n', b2: 'x\ny\n' });
      await configure(ctx, '[core]\n\tautocrlf = true\n');
      const sut = add;

      // Act
      const result = await sut(ctx, paths, opts);

      // Assert
      expect(result.eolNotices).toEqual([{ path: 'b2', loss: 'lf-to-crlf', crlf: 0, loneLf: 2 }]);
    });
  });
});

describe('Given core.autocrlf true and core.safecrlf false', () => {
  describe('When add stages a LF file', () => {
    it('Then eolNotices is empty', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ b2: 'x\ny\n' });
      await configure(ctx, '[core]\n\tautocrlf = true\n\tsafecrlf = false\n');
      const sut = add;

      // Act
      const result = await sut(ctx, ['b2']);

      // Assert
      expect(result.eolNotices).toEqual([]);
    });
  });
});

describe('Given core.autocrlf true and a mixed line ending file', () => {
  describe('When add stages it', () => {
    it('Then the notice reports the LF to CRLF loss', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ m: 'a\r\nb\n' });
      await configure(ctx, '[core]\n\tautocrlf = true\n');
      const sut = add;

      // Act
      const result = await sut(ctx, ['m']);

      // Assert
      expect(result.eolNotices).toEqual([{ path: 'm', loss: 'lf-to-crlf', crlf: 1, loneLf: 1 }]);
    });
  });
});

describe('Given core.safecrlf true', () => {
  describe('When add a1 b2 c3 runs literally and b2 would not round-trip', () => {
    it('Then it refuses b2, leaves the index alone, keeps a1 blob and never hashes c3', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ a1: 'one\n', b2: 'x\r\ny\n', c3: 'three\n' });
      await configure(ctx, '[core]\n\tautocrlf = input\n\tsafecrlf = true\n');
      const sut = add;
      let caught: unknown;

      // Act
      try {
        await sut(ctx, ['a1', 'b2', 'c3']);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      const data = (caught as TsgitError).data;
      expect(data).toEqual({
        code: 'EOL_ROUND_TRIP_UNSAFE',
        path: 'b2',
        loss: 'crlf-to-lf',
        crlf: 1,
        loneLf: 1,
      });
      expect((await readIndex(ctx)).entries).toEqual([]);
      expect(await blobExists(ctx, 'one\n')).toBe(true);
      expect(await blobExists(ctx, 'three\n')).toBe(false);
    });
  });
});

/** Tracked `b` (committed as `one`), now LF-modified, and untracked LF `a`, under autocrlf true. */
const seedTrackedAndUntracked = async (safecrlf: string) => {
  const ctx = await seedFreshRepo({ a: 'x\ny\n', b: 'one\n' });
  await add(ctx, ['b']);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'p\nq\nr\n');
  await configure(ctx, `[core]\n\tautocrlf = true\n\tsafecrlf = ${safecrlf}\n`);
  return ctx;
};

const STAGE_ORDER_CASES = [
  { label: 'literal', paths: ['a', 'b'], opts: {} },
  { label: 'bulk', paths: [] as string[], opts: { all: true } },
];

describe('Given core.safecrlf true, an untracked LF file a and a tracked LF-modified file b', () => {
  describe.each(STAGE_ORDER_CASES)('When add stages both ($label)', ({ paths, opts }) => {
    it('Then it refuses b, the tracked path git stages first, and never writes a', async () => {
      // Arrange
      const ctx = await seedTrackedAndUntracked('true');
      const sut = add;
      let caught: unknown;

      // Act
      try {
        await sut(ctx, paths, opts);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'EOL_ROUND_TRIP_UNSAFE',
        path: 'b',
        loss: 'lf-to-crlf',
        crlf: 0,
        loneLf: 3,
      });
      expect(await blobExists(ctx, 'x\ny\n')).toBe(false);
    });
  });
});

describe('Given core.safecrlf warn, an untracked LF file a and a tracked LF-modified file b', () => {
  describe.each(STAGE_ORDER_CASES)('When add stages both ($label)', ({ paths, opts }) => {
    it('Then the notices name b before a', async () => {
      // Arrange
      const ctx = await seedTrackedAndUntracked('warn');
      const sut = add;

      // Act
      const result = await sut(ctx, paths, opts);

      // Assert
      expect(result.eolNotices).toEqual([
        { path: 'b', loss: 'lf-to-crlf', crlf: 0, loneLf: 3 },
        { path: 'a', loss: 'lf-to-crlf', crlf: 0, loneLf: 2 },
      ]);
    });
  });
});

describe('Given core.safecrlf warn and tracked \uFFFD.txt and 😀.txt, both LF-modified', () => {
  describe('When add({ all: true }) stages them', () => {
    it('Then the notices follow git byte order, the BMP path before the astral one', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ '\uFFFD.txt': 'one\n', '😀.txt': 'one\n' });
      await add(ctx, ['.']);
      await configure(ctx, '[core]\n\tautocrlf = true\n\tsafecrlf = warn\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/\uFFFD.txt`, 'x\ny\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/😀.txt`, 'x\ny\n');
      const sut = add;

      // Act
      const result = await sut(ctx, [], { all: true });

      // Assert
      expect(result.eolNotices.map((notice) => notice.path)).toEqual(['\uFFFD.txt', '😀.txt']);
    });
  });
});

/** A git-written index lists paths in byte order, which tsgit's own writer (code-unit order) never produces for these two names. */
const writeByteOrderedIndex = async (
  ctx: Awaited<ReturnType<typeof seedFreshRepo>>,
  firstPath: string,
  secondPath: string,
): Promise<void> => {
  const single = async (path: string): Promise<Uint8Array> => {
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`);
    const id = await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc('one\n') });
    const entry = indexEntryFromStat(stat, FILE_MODE.REGULAR, id, path as FilePath);
    const index: GitIndex = {
      version: 2,
      entries: [entry],
      extensions: [],
      trailerSha: new Uint8Array(0),
    };
    return serializeIndexFixtureAsync(index, ctx);
  };
  const HEADER_BYTES = 12;
  const TRAILER_BYTES = 20;
  const [first, second] = [await single(firstPath), await single(secondPath)];
  const recordOf = (file: Uint8Array) => file.slice(HEADER_BYTES, file.length - TRAILER_BYTES);
  const body = new Uint8Array([
    ...first.slice(0, HEADER_BYTES),
    ...recordOf(first),
    ...recordOf(second),
  ]);
  new DataView(body.buffer).setUint32(8, 2);
  const hex = await ctx.hash.hashHex(body);
  const trailer = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([...body, ...trailer]));
};

describe('Given a git-written index listing \uFFFD.txt before 😀.txt, both modified', () => {
  describe('When add(["*.txt"]) stages them', () => {
    it('Then modified lists them sorted by code unit, not in index order', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ '\uFFFD.txt': 'one\n', '😀.txt': 'one\n' });
      await writeByteOrderedIndex(ctx, '\uFFFD.txt', '😀.txt');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/\uFFFD.txt`, 'two\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/😀.txt`, 'two\n');
      const sut = add;

      // Act
      const result = await sut(ctx, ['*.txt']);

      // Assert
      expect(result.modified).toEqual(['😀.txt', '\uFFFD.txt']);
    });
  });
});

describe('Given core.safecrlf true, a tracked LF-modified file b outside the pathspec and an untracked LF file sub/a inside it', () => {
  describe('When add stages the directory', () => {
    it('Then it refuses sub/a and never hashes b, which the walk does not yield', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ 'sub/a': 'x\ny\n', b: 'one\n' });
      await add(ctx, ['b']);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'p\nq\nr\n');
      await configure(ctx, '[core]\n\tautocrlf = true\n\tsafecrlf = true\n');
      const sut = add;
      let caught: unknown;

      // Act
      try {
        await sut(ctx, ['sub']);
      } catch (error) {
        caught = error;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toEqual({
        code: 'EOL_ROUND_TRIP_UNSAFE',
        path: 'sub/a',
        loss: 'lf-to-crlf',
        crlf: 0,
        loneLf: 2,
      });
      expect(await blobExists(ctx, 'p\nq\nr\n')).toBe(false);
    });
  });
});

describe('Given a committed CRLF text blob and text=auto', () => {
  describe('When add re-stages it with a new CRLF line', () => {
    it('Then the blob keeps CRLF', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ 'f.txt': 'a\r\n' });
      await add(ctx, ['f.txt']);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '* text=auto\n');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f.txt`, 'a\r\nbb\r\n');
      const sut = add;

      // Act
      await sut(ctx, ['f.txt']);

      // Assert
      expect(await stagedText(ctx, 'f.txt')).toBe('a\r\nbb\r\n');
    });
  });
});

describe('Given a symlink whose target holds CRLF under text eol=crlf ident', () => {
  describe('When add stages it', () => {
    it('Then the blob is the raw target', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ '.gitattributes': '* text eol=crlf ident\n' });
      await ctx.fs.symlink('t\r\nx', `${ctx.layout.workDir}/link`);
      const sut = add;

      // Act
      await sut(ctx, ['link']);

      // Assert
      expect(await stagedText(ctx, 'link')).toBe('t\r\nx');
    });
  });
});

describe('Given .gitattributes tracked in the index only and a CRLF work-tree file', () => {
  describe('When add stages the file', () => {
    it('Then the index attributes convert it to LF', async () => {
      // Arrange
      const ctx = await seedFreshRepo({ '.gitattributes': '* text\n', 'f.txt': 'a\r\nb\r\n' });
      await add(ctx, ['.gitattributes']);
      await ctx.fs.rm(`${ctx.layout.workDir}/.gitattributes`);
      const sut = add;

      // Act
      await sut(ctx, ['f.txt']);

      // Assert
      expect(await stagedText(ctx, 'f.txt')).toBe('a\nb\n');
    });
  });
});

const RENORMALIZE = { renormalize: true } as const;

const seedCommittedCrlf = async (
  workingTree: Readonly<Record<string, string>>,
  attributes = '* text=auto\n',
) => {
  const ctx = await seedFreshRepo(workingTree);
  await add(ctx, Object.keys(workingTree));
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, attributes);
  return ctx;
};

type RenormalizeCtx = Awaited<ReturnType<typeof seedFreshRepo>>;

const CRLF = 'a\r\nb\r\n';

/** Replaces the index with entries that keep their CRLF blob whatever the worktree holds. */
const indexCrlfEntries = async (
  ctx: RenormalizeCtx,
  specs: ReadonlyArray<{ path: string; override?: Partial<IndexEntry> }>,
): Promise<ObjectId> => {
  const id = await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(CRLF) });
  const entries: IndexEntry[] = [];
  for (const { path, override } of specs) {
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${path}`);
    entries.push({
      ...indexEntryFromStat(stat, FILE_MODE.REGULAR, id, path as FilePath),
      ...override,
    });
  }
  const index: GitIndex = { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) };
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, await serializeIndexFixtureAsync(index, ctx));
  return id;
};

const idsByPath = async (ctx: RenormalizeCtx) =>
  Object.fromEntries((await readIndex(ctx)).entries.map((entry) => [entry.path, entry.id]));

describe('add renormalize option', () => {
  describe('Given a committed CRLF blob under text=auto and an untouched worktree', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry blob is LF and modified lists it', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': 'a\r\nb\r\n' });
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(await stagedText(ctx, 'f.txt')).toBe('a\nb\n');
        expect(result).toEqual({
          added: [],
          modified: ['f.txt'],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
      });
    });
  });

  describe('Given a skip-worktree entry holding a CRLF blob', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry is untouched', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const id = await indexCrlfEntries(ctx, [
          { path: 'f.txt', override: { flags: { ...STAGE0_FLAGS, skipWorktree: true } } },
        ]);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(await idsByPath(ctx)).toEqual({ 'f.txt': id });
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given an unmerged stage-2 entry holding a CRLF blob', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry is untouched', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const id = await indexCrlfEntries(ctx, [
          { path: 'f.txt', override: { flags: { ...STAGE0_FLAGS, stage: 2 } } },
        ]);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        const [entry] = (await readIndex(ctx)).entries;
        expect({ id: entry?.id, stage: entry?.flags.stage }).toEqual({ id, stage: 2 });
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given a gitlink entry', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry is untouched', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const id = await indexCrlfEntries(ctx, [
          { path: 'f.txt', override: { mode: FILE_MODE.GITLINK } },
        ]);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        const [entry] = (await readIndex(ctx)).entries;
        expect({ id: entry?.id, mode: entry?.mode }).toEqual({ id, mode: FILE_MODE.GITLINK });
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given two CRLF entries and a pathspec naming one', () => {
    describe('When add renormalize "f.txt"', () => {
      it('Then only the named entry is re-cleaned', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF, 'g.txt': CRLF });
        const id = await indexCrlfEntries(ctx, [{ path: 'f.txt' }, { path: 'g.txt' }]);
        const sut = add;

        // Act
        const result = await sut(ctx, ['f.txt'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual(['f.txt']);
        expect((await idsByPath(ctx))['g.txt']).toBe(id);
        expect(await stagedText(ctx, 'f.txt')).toBe('a\nb\n');
      });
    });
  });

  describe('Given an untracked file next to a tracked one', () => {
    describe('When add renormalize "."', () => {
      it('Then the untracked file is not added', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u.txt`, 'u\n');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result.added).toEqual([]);
        expect(Object.keys(await idsByPath(ctx))).toEqual(['f.txt']);
      });
    });
  });

  describe('Given a tracked CRLF file', () => {
    describe('When add renormalize "."', () => {
      it('Then the worktree bytes are unchanged', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const sut = add;

        // Act
        await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f.txt`)).toBe(CRLF);
      });
    });
  });

  describe('Given core.safecrlf true and a lossy committed file', () => {
    describe('When add renormalize "."', () => {
      it('Then it neither refuses nor reports a notice', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': 'x\r\ny\n' });
        await configure(ctx, '[core]\n\tautocrlf = input\n\tsafecrlf = true\n');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result.eolNotices).toEqual([]);
        expect(await stagedText(ctx, 'f.txt')).toBe('x\ny\n');
      });
    });
  });

  describe('Given a tracked file gone from the worktree', () => {
    describe('When add renormalize "."', () => {
      it('Then it refuses with PATHSPEC_NO_MATCH naming the file and keeps the index', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF, 'g.txt': CRLF });
        const before = await idsByPath(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/g.txt`);
        const sut = add;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, ['.'], RENORMALIZE);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual(pathspecNoMatch('g.txt').data);
        expect(await idsByPath(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a literal naming no path at all', () => {
    describe('When add renormalize "nope"', () => {
      it('Then it refuses with PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const sut = add;

        // Act & Assert
        await expectError(() => sut(ctx, ['nope'], RENORMALIZE), 'PATHSPEC_NO_MATCH');
      });
    });
  });

  describe('Given a literal naming an untracked file on disk', () => {
    describe('When add renormalize "u.txt"', () => {
      it('Then it succeeds and stages nothing', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u.txt`, 'u\n');
        const sut = add;

        // Act
        const result = await sut(ctx, ['u.txt'], RENORMALIZE);

        // Assert
        expect(result).toEqual({
          added: [],
          modified: [],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
      });
    });
  });

  describe('Given no pathspec and no all', () => {
    describe('When add renormalize', () => {
      it('Then it throws EMPTY_PATHSPEC', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const sut = add;

        // Act & Assert
        await expectError(() => sut(ctx, [], RENORMALIZE), 'EMPTY_PATHSPEC');
      });
    });
  });

  describe('Given all and renormalize', () => {
    describe('When add runs with no pathspec', () => {
      it('Then every tracked file is re-cleaned and untracked ones are not added', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/u.txt`, 'u\n');
        const sut = add;

        // Act
        const result = await sut(ctx, [], { all: true, renormalize: true });

        // Assert
        expect(result).toEqual({
          added: [],
          modified: ['f.txt'],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
      });
    });
  });

  describe('Given a tracked symlink retargeted to a CRLF-holding target', () => {
    describe('When add renormalize "."', () => {
      it('Then the new target is re-hashed raw and modified lists the link', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        await ctx.fs.symlink('old', `${ctx.layout.workDir}/link`);
        await add(ctx, ['link']);
        await ctx.fs.rm(`${ctx.layout.workDir}/link`);
        await ctx.fs.symlink('t\r\nx', `${ctx.layout.workDir}/link`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '* text=auto\n');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual(['link']);
        expect(await stagedText(ctx, 'link')).toBe('t\r\nx');
      });
    });
  });

  describe('Given remote.origin.promisor holds a value git refuses', () => {
    describe('When add renormalize "."', () => {
      it('Then it throws CONFIG_BAD_BOOLEAN_VALUE naming remote.origin.promisor', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        await configure(ctx, '[remote "origin"]\n\tpromisor = maybe\n');
        __resetConfigCacheForTests();
        const sut = add;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, ['.'], RENORMALIZE);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as { code: string; key: string; value: string };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('remote.origin.promisor');
        expect(data.value).toBe('maybe');
      });
    });
  });

  describe('Given an executable index entry over a non-executable worktree file', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry mode follows the worktree and modified lists it', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF }, '');
        await indexCrlfEntries(ctx, [{ path: 'f.txt', override: { mode: FILE_MODE.EXECUTABLE } }]);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual(['f.txt']);
        expect((await readIndex(ctx)).entries[0]?.mode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a tracked file over MAX_WORKING_TREE_BLOB_BYTES', () => {
    describe('When add renormalize "."', () => {
      it('Then it throws WORKING_TREE_FILE_TOO_LARGE', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'big.bin': 'x' });
        const baseLstat = ctx.fs.lstat;
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
            return async (path: string) => {
              const real = await baseLstat(path);
              return path.endsWith('/big.bin')
                ? { ...real, size: MAX_WORKING_TREE_BLOB_BYTES + 1 }
                : real;
            };
          },
        });
        const sut = add;

        // Act
        const err = await expectError(
          () => sut({ ...ctx, fs: hostileFs }, ['.'], RENORMALIZE),
          'WORKING_TREE_FILE_TOO_LARGE',
        );

        // Assert
        expect(err.data).toEqual({
          code: 'WORKING_TREE_FILE_TOO_LARGE',
          path: 'big.bin',
          size: MAX_WORKING_TREE_BLOB_BYTES + 1,
          limit: MAX_WORKING_TREE_BLOB_BYTES,
        });
      });
    });
  });

  describe('Given an index that cannot be read under the lock', () => {
    describe('When add renormalize "."', () => {
      it('Then the read failure propagates', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const indexPath = `${ctx.layout.gitDir}/index`;
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop !== 'stat') return Reflect.get(target, prop, receiver);
            return async (path: string) => {
              const locked = await target.exists(`${indexPath}.lock`);
              if (path === indexPath && locked) throw permissionDenied(path);
              return target.stat(path);
            };
          },
        });
        const sut = add;

        // Act & Assert
        await expectError(
          () => sut({ ...ctx, fs: hostileFs }, ['.'], RENORMALIZE),
          'PERMISSION_DENIED',
        );
      });
    });
  });

  describe('Given an LF blob under text=auto', () => {
    describe('When add renormalize "."', () => {
      it('Then nothing is modified', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': 'a\nb\n' });
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given an empty index and nothing tracked', () => {
    describe('When add renormalize "."', () => {
      it('Then it succeeds and stages nothing, as git never refuses the whole tree', async () => {
        // Arrange
        const ctx = await seedFreshRepo({});
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(result).toEqual({
          added: [],
          modified: [],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
      });
    });
  });

  describe('Given a tracked file gone from the worktree and the index lock taken for the refusal', () => {
    describe('When add renormalize "." refuses', () => {
      it('Then the index lock is released', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        await ctx.fs.rm(`${ctx.layout.workDir}/f.txt`);
        const sut = add;
        await sut(ctx, ['.'], RENORMALIZE).catch(() => undefined);

        // Act
        const lockHeld = await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`);

        // Assert
        expect(lockHeld).toBe(false);
      });
    });
  });

  describe('Given a tracked file whose worktree stat is exactly at the size cap', () => {
    describe('When add renormalize "."', () => {
      it('Then it accepts the file, the cap refusing only strictly larger ones', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': CRLF });
        const baseLstat = ctx.fs.lstat;
        const cappedFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop === 'readSlice') {
              return async (path: string, offset: number, length: number) =>
                path.endsWith('/f.txt')
                  ? new Uint8Array(MAX_WORKING_TREE_BLOB_BYTES)
                  : target.readSlice(path, offset, length);
            }
            if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
            return async (path: string) => {
              const real = await baseLstat(path);
              return path.endsWith('/f.txt')
                ? { ...real, size: MAX_WORKING_TREE_BLOB_BYTES }
                : real;
            };
          },
        });
        const sut = add;

        // Act
        const result = await sut({ ...ctx, fs: cappedFs }, ['.'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual(['f.txt']);
      });
    });
  });

  describe('Given a tracked regular .gitmodules now a symlink', () => {
    describe('When add renormalize "."', () => {
      it('Then it refuses with INVALID_INDEX_ENTRY and keeps the index', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ '.gitmodules': CRLF });
        const before = await idsByPath(ctx);
        await ctx.fs.rm(`${ctx.layout.workDir}/.gitmodules`);
        await ctx.fs.symlink('target', `${ctx.layout.workDir}/.gitmodules`);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['.'], RENORMALIZE), 'INVALID_INDEX_ENTRY');

        // Assert
        expect(err.data).toMatchObject({ reason: "'.gitmodules' must not be a symlink" });
        expect(await idsByPath(ctx)).toEqual(before);
      });
    });
  });

  describe('Given a tracked file whose content is already clean but whose index stat is stale', () => {
    describe('When add renormalize "."', () => {
      it('Then the entry takes the worktree file stat, as git replaces it', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'f.txt': 'a\nb\n' });
        const [indexed] = (await readIndex(ctx)).entries;
        const stale = { ...(indexed as IndexEntry), mtimeSeconds: 1, fileSize: 1 };
        const index: GitIndex = {
          version: 2,
          entries: [stale],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/f.txt`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        const [entry] = (await readIndex(ctx)).entries;
        expect({ mtime: entry?.mtimeSeconds, size: entry?.fileSize }).toEqual({
          mtime: Math.floor(stat.mtimeMs / 1000),
          size: stat.size,
        });
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given tracked d/f.txt', () => {
    describe('When add renormalize "d/"', () => {
      it('Then the directory-only literal matches and re-cleans the file', async () => {
        // Arrange
        const ctx = await seedCommittedCrlf({ 'd/f.txt': CRLF });
        const sut = add;

        // Act
        const result = await sut(ctx, ['d/'], RENORMALIZE);

        // Assert
        expect(result.modified).toEqual(['d/f.txt']);
      });
    });
  });
});

const putBlobText = (ctx: RenormalizeCtx, text: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) });

/** An unmerged f.txt recording `base` at stage 1, `ours` at stage 2 and `theirs` at stage 3; the size never matches the worktree file, so the stat shortcut stays out. */
const seedUnmergedBlobs = async (
  ctx: RenormalizeCtx,
  { base, ours, theirs }: { base: string; ours: string; theirs: string },
) => {
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/f.txt`);
  const entryAt = async (text: string, stage: 1 | 2 | 3): Promise<IndexEntry> => ({
    ...indexEntryFromStat(
      stat,
      FILE_MODE.REGULAR,
      await putBlobText(ctx, text),
      'f.txt' as FilePath,
    ),
    fileSize: 0,
    flags: { ...STAGE0_FLAGS, stage },
  });
  const entries = [await entryAt(base, 1), await entryAt(ours, 2), await entryAt(theirs, 3)];
  const index: GitIndex = { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) };
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, await serializeIndexFixtureAsync(index, ctx));
};

describe('add on an unmerged path under text=auto', () => {
  describe.each([
    {
      title: 'LF base, CRLF ours and LF theirs',
      base: 'a\n',
      ours: 'a\r\n',
      theirs: 'a\n',
      expected: 'x\r\ny\r\n',
    },
    {
      title: 'CRLF base, LF ours and CRLF theirs',
      base: 'a\r\n',
      ours: 'a\n',
      theirs: 'a\r\n',
      expected: 'x\ny\n',
    },
  ])('Given a CRLF worktree file with $title', ({ base, ours, theirs, expected }) => {
    describe('When add stages f.txt', () => {
      it('Then the index-CRLF rule reads the stage-2 blob as git does', async () => {
        // Arrange
        const ctx = await seedFreshRepo({
          'f.txt': 'x\r\ny\r\n',
          '.gitattributes': '* text=auto\n',
        });
        await seedUnmergedBlobs(ctx, { base, ours, theirs });
        const sut = add;

        // Act
        await sut(ctx, ['f.txt']);

        // Assert
        expect(await stagedText(ctx, 'f.txt')).toBe(expected);
      });
    });
  });
});

/** Replaces the index with one unmerged stage-2 entry per name, each recording `text`. */
const seedUnmergedPaths = async (
  ctx: RenormalizeCtx,
  names: ReadonlyArray<string>,
  text: string,
) => {
  const id = await putBlobText(ctx, text);
  const entries: IndexEntry[] = [];
  for (const name of names) {
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${name}`);
    entries.push({
      ...indexEntryFromStat(stat, FILE_MODE.REGULAR, id, name as FilePath),
      fileSize: 0,
      flags: { ...STAGE0_FLAGS, stage: 2 },
    });
  }
  const index: GitIndex = { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) };
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, await serializeIndexFixtureAsync(index, ctx));
};

describe('add on many unmerged paths under text=auto', () => {
  describe('Given 20 unmerged CRLF paths and a CRLF worktree', () => {
    describe('When add stages them all', () => {
      it('Then the index is read once, not once per unmerged path', async () => {
        // Arrange
        const names = Array.from({ length: 20 }, (_, i) => `f${i}.txt`);
        const base = await seedFreshRepo({
          ...Object.fromEntries(names.map((name) => [name, 'x\r\ny\r\n'])),
          '.gitattributes': '* text=auto\n',
        });
        await seedUnmergedPaths(base, names, 'a\r\n');
        const { ctx, calls } = instrumentedContext(base);
        const sut = add;

        // Act
        await sut(ctx, names);

        // Assert
        const indexLoads = calls()
          .filter((c) => c.path === `${ctx.layout.gitDir}/index`)
          .map((c) => c.method)
          .filter((method) => method === 'stat' || method === 'read');
        expect(indexLoads).toEqual(['stat', 'read']);
        expect(await stagedText(ctx, 'f7.txt')).toBe('x\r\ny\r\n');
      });
    });
  });
});

describe('add on a path recorded as a gitlink that is now a CRLF file', () => {
  describe('Given core.autocrlf true and a gitlink id that names a CRLF blob', () => {
    describe('When add stages f.txt', () => {
      it('Then the gitlink is no index blob, git reading none, and the CRLF is converted', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'f.txt': 'x\r\ny\r\n' });
        await configure(ctx, '[core]\n\tautocrlf = true\n');
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/f.txt`);
        const gitlink: IndexEntry = {
          ...indexEntryFromStat(
            stat,
            FILE_MODE.GITLINK,
            await putBlobText(ctx, 'a\r\n'),
            'f.txt' as FilePath,
          ),
          fileSize: 0,
        };
        const index: GitIndex = {
          version: 2,
          entries: [gitlink],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        const sut = add;

        // Act
        await sut(ctx, ['f.txt']);

        // Assert
        expect(await stagedText(ctx, 'f.txt')).toBe('x\ny\n');
      });
    });
  });
});

const LOSSY_NAME_BYTES = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
const LOSSY_VIEW = '�.txt' as FilePath;

/** An index holding `z`, the literal U+FFFD name (U) and the raw `\xff.txt` name (L): U and L decode to the same string. */
const seedCollidingIndex = async (ctx: RenormalizeCtx) => {
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/z`);
  const entryOf = async (path: FilePath, text: string): Promise<IndexEntry> => ({
    ...indexEntryFromStat(stat, FILE_MODE.REGULAR, await putBlobText(ctx, text), path),
    fileSize: 0,
  });
  const lossy: IndexEntry = {
    ...(await entryOf(LOSSY_VIEW, 'x')),
    pathBytes: LOSSY_NAME_BYTES,
  };
  const entries = [await entryOf('z' as FilePath, 'z'), await entryOf(LOSSY_VIEW, 'y'), lossy];
  const index: GitIndex = { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) };
  await ctx.fs.write(`${ctx.layout.gitDir}/index`, await serializeIndexFixtureAsync(index, ctx));
};

const blobText = async (ctx: RenormalizeCtx, entry: IndexEntry): Promise<string> =>
  dec((await readBlob(ctx, entry.id)).content);

describe('add on an index holding entries whose decoded paths collide', () => {
  describe('Given U, L and a modified z in the index', () => {
    describe('When add stages z by literal path', () => {
      it('Then U and L keep their own blobs and L keeps its raw path bytes', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z2' });
        await seedCollidingIndex(ctx);
        const sut = add;

        // Act
        await sut(ctx, ['z']);

        // Assert
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => e.path)).toEqual(['z', LOSSY_VIEW, LOSSY_VIEW]);
        expect(await Promise.all(entries.map((e) => blobText(ctx, e)))).toEqual(['z2', 'y', 'x']);
        expect(entries[1]?.pathBytes).toBeUndefined();
        expect(entries[2]?.pathBytes).toEqual(LOSSY_NAME_BYTES);
      });
    });
  });

  describe('Given U, L, an unchanged z and the U+FFFD file on disk', () => {
    describe('When add stages everything', () => {
      it('Then L is reported removed, U is kept and nothing is modified', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z', [LOSSY_VIEW]: 'y' });
        await seedCollidingIndex(ctx);
        const sut = add;

        // Act
        const result = await sut(ctx, [], { all: true });

        // Assert
        expect(result.removed).toEqual([LOSSY_VIEW]);
        expect(result.modified).toEqual([]);
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => e.path)).toEqual(['z', LOSSY_VIEW]);
        expect(entries[1]?.pathBytes).toBeUndefined();
        expect(await blobText(ctx, entries[1] as IndexEntry)).toBe('y');
      });
    });
  });

  describe('Given L in the index and only the U+FFFD file on disk', () => {
    describe('When add --renormalize stages everything', () => {
      it('Then it refuses like git does for a tracked path absent from disk and leaves the index untouched', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z', [LOSSY_VIEW]: 'y' });
        await seedCollidingIndex(ctx);
        const sut = add;
        let thrown: unknown;

        // Act
        try {
          await sut(ctx, ['.'], { renormalize: true });
        } catch (error) {
          thrown = error;
        }

        // Assert
        expect(thrown).toBeInstanceOf(TsgitError);
        expect((thrown as TsgitError).data).toEqual(pathspecNoMatch(LOSSY_VIEW).data);
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => e.pathBytes)).toEqual([undefined, undefined, LOSSY_NAME_BYTES]);
        expect(await Promise.all(entries.map((e) => blobText(ctx, e)))).toEqual(['z', 'y', 'x']);
      });
    });
  });
});

describe('add pathspecs match tracked entries on the escaped view', () => {
  describe('Given a tracked UTF-8 file deleted from disk', () => {
    describe('When add names it by literal', () => {
      it('Then the deletion is staged and reported removed', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'f.txt': 'f', 'g.txt': 'g' });
        await add(ctx, ['f.txt', 'g.txt']);
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f.txt`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['f.txt']);

        // Assert
        expect(result.removed).toEqual(['f.txt']);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['g.txt']);
      });
    });

    describe('When add names it by glob', () => {
      it('Then only the matched deletion is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'b.md': 'b' });
        await add(ctx, ['a.txt', 'b.md']);
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/a.txt`);
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/b.md`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.txt']);

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['b.md']);
      });
    });

    describe('When add names its directory', () => {
      it('Then the deletion under it is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'd/x': 'x', 'd/y': 'y' });
        await add(ctx, ['d/x', 'd/y']);
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d/x`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['d']);

        // Assert
        expect(result.removed).toEqual(['d/x']);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['d/y']);
      });
    });
  });

  describe('Given U and L tracked, U modified on disk', () => {
    describe('When add names U by its U+FFFD literal', () => {
      it('Then U is restaged and L keeps its bytes', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z', [LOSSY_VIEW]: 'y2' });
        await seedCollidingIndex(ctx);
        const sut = add;

        // Act
        const result = await sut(ctx, [LOSSY_VIEW]);

        // Assert
        expect(result.removed).toEqual([]);
        const { entries } = await readIndex(ctx);
        expect(await Promise.all(entries.map((e) => blobText(ctx, e)))).toEqual(['z', 'y2', 'x']);
        expect(entries[2]?.pathBytes).toEqual(LOSSY_NAME_BYTES);
      });
    });

    describe('When add names a glob', () => {
      it('Then L is staged as removed and U restaged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z', [LOSSY_VIEW]: 'y2' });
        await seedCollidingIndex(ctx);
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.txt']);

        // Assert
        expect(result.removed).toEqual([LOSSY_VIEW]);
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => e.pathBytes)).toEqual([undefined, undefined]);
        expect(await Promise.all(entries.map((e) => blobText(ctx, e)))).toEqual(['z', 'y2']);
      });
    });

    describe('When add --renormalize names the U+FFFD literal', () => {
      it('Then it resolves and the index still holds L with its bytes', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ z: 'z', [LOSSY_VIEW]: 'y' });
        await seedCollidingIndex(ctx);
        const sut = add;

        // Act
        await sut(ctx, [LOSSY_VIEW], { renormalize: true });

        // Assert
        const { entries } = await readIndex(ctx);
        expect(entries.map((e) => e.pathBytes)).toEqual([undefined, undefined, LOSSY_NAME_BYTES]);
      });
    });
  });
});

describe('add — a literal whose probe lstat fails for a reason other than a missing path', () => {
  describe('Given an lstat that throws PERMISSION_DENIED for the literal', () => {
    describe('When add names it', () => {
      it('Then PERMISSION_DENIED propagates', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
        const baseLstat = ctx.fs.lstat;
        const deniedCtx = {
          ...ctx,
          fs: new Proxy(ctx.fs, {
            get(target, prop, receiver) {
              if (prop === 'lstat') {
                return async (path: string) => {
                  if (path.endsWith('/a.txt')) throw permissionDenied(path);
                  return baseLstat(path);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }),
        };

        // Act
        const caught = await expectError(() => add(deniedCtx, ['a.txt']), 'PERMISSION_DENIED');

        // Assert
        expect(caught.data).toMatchObject({ code: 'PERMISSION_DENIED' });
      });
    });
  });
});

describe('add renormalize re-validating index paths', () => {
  describe('Given an index entry x\\y on disk', () => {
    describe('When add renormalize "." runs under Windows path syntax', () => {
      it('Then it rejects with the backslash reason and the index is unchanged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'x\\y': CRLF });
        await indexCrlfEntries(ctx, [{ path: 'x\\y' }]);
        const before = await idsByPath(ctx);
        const sut = add;

        // Act
        let caught: unknown;
        try {
          await sut({ ...ctx, windowsPathSyntax: true }, ['.'], RENORMALIZE);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          offset: -1,
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await idsByPath(ctx)).toEqual(before);
      });
    });

    describe('When add renormalize "." runs under POSIX path syntax', () => {
      it('Then it resolves and keeps the entry', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'x\\y': CRLF });
        await indexCrlfEntries(ctx, [{ path: 'x\\y' }]);
        const sut = add;

        // Act
        await sut(ctx, ['.'], RENORMALIZE);

        // Assert
        expect(Object.keys(await idsByPath(ctx))).toContain('x\\y');
      });
    });
  });
});

const withProbedSize = (ctx: Context, name: string, size: number): Context['fs'] => {
  const target = `${ctx.layout.workDir}/${name}`;
  const baseLstat = ctx.fs.lstat;
  return new Proxy(ctx.fs, {
    get(fsTarget, prop, receiver) {
      if (prop !== 'lstat') return Reflect.get(fsTarget, prop, receiver);
      return async (p: string) => {
        const real = await baseLstat(p);
        return p === target ? { ...real, size } : real;
      };
    },
  });
};

describe('add refuses an unmatched pathspec before any object write', () => {
  const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
    try {
      await run();
    } catch (error) {
      return (error as TsgitError).data;
    }
    return undefined;
  };

  describe('Given a real file and a glob matching nothing', () => {
    describe('When add names the glob first', () => {
      it('Then it refuses the glob, stages nothing and writes no blob', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'real.txt': 'real content' });
        const sut = add;

        // Act
        const refusal = await refusalOf(() => sut(ctx, ['nomatch*', 'real.txt']));

        // Assert
        expect(refusal).toEqual(pathspecNoMatch('nomatch*').data);
        expect((await readIndex(ctx)).entries).toHaveLength(0);
        expect(await blobExists(ctx, 'real content')).toBe(false);
      });
    });
  });

  describe('Given a tracked file deleted from disk', () => {
    describe('When add names it by a glob', () => {
      it('Then the deletion is staged and nothing is refused', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'gone.txt': 'g', 'keep.txt': 'k' });
        await add(ctx, ['gone.txt', 'keep.txt']);
        await ctx.fs.rm(`${ctx.layout.workDir}/gone.txt`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['gone*']);

        // Assert
        expect(result.removed).toEqual(['gone.txt']);
      });
    });
  });

  describe('Given a glob and a missing literal both unmatched', () => {
    describe('When add names the glob first', () => {
      it('Then the glob is the one refused', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ a: 'a' });
        const sut = add;

        // Act
        const refusal = await refusalOf(() => sut(ctx, ['n1*', 'missing']));

        // Assert
        expect(refusal).toEqual(pathspecNoMatch('n1*').data);
      });
    });
  });

  describe('Given the whole tree and a glob matching nothing', () => {
    describe('When add names them together', () => {
      it('Then the glob is refused and the whole tree stages nothing', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a content' });
        const sut = add;

        // Act
        const refusal = await refusalOf(() => sut(ctx, ['.', 'nomatch*']));

        // Assert
        expect(refusal).toEqual(pathspecNoMatch('nomatch*').data);
        expect((await readIndex(ctx)).entries).toHaveLength(0);
        expect(await blobExists(ctx, 'a content')).toBe(false);
      });
    });
  });

  describe('Given a file literally named like the glob and ignored by another pattern', () => {
    describe('When add names the glob', () => {
      it('Then nothing is refused and nothing is staged', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'nomatch*': 'n', '.gitignore': 'nomatch?\n' });
        const sut = add;

        // Act
        const result = await sut(ctx, ['nomatch*']);

        // Assert
        expect(result.added).toEqual([]);
        expect((await readIndex(ctx)).entries).toHaveLength(0);
      });
    });
  });

  describe('Given a tracked file and the renormalize option', () => {
    describe.each([
      { args: ['nomatch*'], pattern: 'nomatch*' },
      { args: ['a*', 'nomatch*'], pattern: 'nomatch*' },
      { args: ['untr*'], pattern: 'untr*' },
    ])('When add renormalize names $args', ({ args, pattern }) => {
      it('Then it refuses the glob, leaves the index and writes no blob', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a\r\nb\r\n', 'untracked.txt': 'u' });
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '* text=auto\n');
        const before = await idsByPath(ctx);
        const sut = add;

        // Act
        const refusal = await refusalOf(() => sut(ctx, args, RENORMALIZE));

        // Assert
        expect(refusal).toEqual(pathspecNoMatch(pattern).data);
        expect(await idsByPath(ctx)).toEqual(before);
        expect(await blobExists(ctx, 'a\nb\n')).toBe(false);
      });
    });

    describe('When add renormalize names a glob spelled as an untracked file on disk', () => {
      it('Then it accepts and changes nothing', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'a', 'nomatch*': 'n' });
        await add(ctx, ['a.txt']);
        const before = await idsByPath(ctx);
        const sut = add;

        // Act
        const result = await sut(ctx, ['nomatch*'], RENORMALIZE);

        // Assert
        expect(result).toEqual({
          added: [],
          modified: [],
          removed: [],
          eolNotices: [],
          sparse: [],
          ignored: [],
        });
        expect(await idsByPath(ctx)).toEqual(before);
      });
    });
  });
});

type TrackedCtx = Awaited<ReturnType<typeof seedFreshRepo>>;

const writeWork = (ctx: TrackedCtx, path: string, text: string) =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, text);

/** Tracks `files`, then lays `.gitignore` down so the rule arrives after the entries. */
const seedTrackedThenIgnored = async (files: Readonly<Record<string, string>>, rules: string) => {
  const ctx = await seedFreshRepo(files);
  await add(ctx, Object.keys(files));
  await writeWork(ctx, '.gitignore', rules);
  return ctx;
};

const rewriteEntries = async (ctx: TrackedCtx, edit: (entry: IndexEntry) => IndexEntry) => {
  const index = await readIndex(ctx);
  const rewritten: GitIndex = { ...index, entries: index.entries.map(edit) };
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync(rewritten, ctx),
  );
};

const entryAt = async (ctx: TrackedCtx, path: string): Promise<IndexEntry | undefined> =>
  (await readIndex(ctx)).entries.find((e) => e.path === path);

const flagged = (path: string, flags: Partial<IndexEntry['flags']>) => (entry: IndexEntry) =>
  entry.path === path ? { ...entry, flags: { ...entry.flags, ...flags } } : entry;

describe('add over tracked entries that ignore rules hide from the walk', () => {
  describe('Given a skip-worktree tracked file that was modified', () => {
    describe('When add stages the whole tree', () => {
      it('Then its index entry is left as it is', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a', k: 'k' }, '*.log\n');
        await rewriteEntries(ctx, flagged('x.log', { skipWorktree: true }));
        await writeWork(ctx, 'x.log', 'bb');
        const before = await entryAt(ctx, 'x.log');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.']);

        // Assert
        expect(result.modified).toEqual([]);
        expect(await entryAt(ctx, 'x.log')).toEqual(before);
      });
    });
  });

  describe('Given a clean tracked file that an ignore rule hides', () => {
    describe('When add names it by glob', () => {
      it('Then nothing is modified', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.log']);

        // Assert
        expect(result.modified).toEqual([]);
        expect(result.removed).toEqual([]);
      });
    });
  });

  describe('Given a tracked file replaced by a directory under an ignore rule', () => {
    describe('When add names it by glob', () => {
      it('Then the file is staged as removed', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/x.log`);
        await writeWork(ctx, 'x.log/inner', 'i');
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.log']);

        // Assert
        expect(result.removed).toEqual(['x.log']);
        expect(result.modified).toEqual([]);
      });
    });
  });

  describe('Given a lossy tracked path under an ignore rule that was modified on disk', () => {
    describe('When add stages the whole tree', () => {
      it('Then it is not staged and the removal pass still owns it', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ [LOSSY_VIEW]: 'a' }, '*.txt\n');
        await rewriteEntries(ctx, (entry) => ({ ...entry, pathBytes: LOSSY_NAME_BYTES }));
        await writeWork(ctx, LOSSY_VIEW, 'bb');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.']);

        // Assert
        expect(result.added).toEqual(['.gitignore']);
        expect(result.modified).toEqual([]);
        expect(result.removed).toEqual([LOSSY_VIEW]);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['.gitignore']);
      });
    });
  });

  describe('Given a gitlink entry under an ignore rule', () => {
    describe('When add stages the whole tree', () => {
      it('Then the entry is left as it is', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'd/f': 'a' }, 'd\n');
        await rewriteEntries(ctx, (entry) =>
          entry.path === 'd/f' ? { ...entry, mode: FILE_MODE.GITLINK } : entry,
        );
        await writeWork(ctx, 'd/f', 'bb');
        const before = await entryAt(ctx, 'd/f');
        const sut = add;

        // Act
        const result = await sut(ctx, ['.']);

        // Assert
        expect(result.modified).toEqual([]);
        expect(await entryAt(ctx, 'd/f')).toEqual(before);
      });
    });
  });
});

const stagedBlobText = async (ctx: TrackedCtx, path: string): Promise<string> =>
  dec((await readBlob(ctx, (await entryAt(ctx, path))?.id as ObjectId)).content);

describe('add stages tracked entries that ignore rules hide from the walk', () => {
  describe('Given a modified tracked file that a glob-matched ignore rule hides', () => {
    describe('When add names it by glob', () => {
      it('Then it is modified and the index holds the new content', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        await writeWork(ctx, 'x.log', 'bb');
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.log']);

        // Assert
        expect(result.modified).toEqual(['x.log']);
        expect(result.removed).toEqual([]);
        expect(await stagedBlobText(ctx, 'x.log')).toBe('bb');
      });
    });

    describe('When add names it literally', () => {
      it('Then it is modified', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        await writeWork(ctx, 'x.log', 'bb');
        const sut = add;

        // Act
        const result = await sut(ctx, ['x.log']);

        // Assert
        expect(result.modified).toEqual(['x.log']);
      });
    });
  });

  describe('Given a modified tracked file under an ignored directory', () => {
    const arrange = async () => {
      const ctx = await seedTrackedThenIgnored({ 'd/x.txt': 'a', k: 'k' }, 'd/\n');
      await writeWork(ctx, 'd/x.txt', 'bb');
      return ctx;
    };

    describe.each([
      { label: 'the whole tree', pathspec: '.', added: ['.gitignore'] },
      { label: 'a glob on the leaf', pathspec: '*.txt', added: [] },
      { label: 'the directory', pathspec: 'd', added: [] },
    ])('When add names $label', ({ pathspec, added }) => {
      it('Then the leaf is modified and nothing else changes', async () => {
        // Arrange
        const ctx = await arrange();
        const sut = add;

        // Act
        const result = await sut(ctx, [pathspec]);

        // Assert
        expect(result.added).toEqual(added);
        expect(result.modified).toEqual(['d/x.txt']);
        expect(result.removed).toEqual([]);
        expect(await stagedBlobText(ctx, 'd/x.txt')).toBe('bb');
      });
    });
  });

  describe('Given a retargeted tracked symlink that an ignore rule hides', () => {
    describe('When add names it by glob', () => {
      it('Then it is modified and stays a symlink', async () => {
        // Arrange
        const ctx = await seedFreshRepo({});
        await ctx.fs.symlink('first', `${ctx.layout.workDir}/l.log`);
        await add(ctx, ['l.log']);
        await writeWork(ctx, '.gitignore', '*.log\n');
        await ctx.fs.rm(`${ctx.layout.workDir}/l.log`);
        await ctx.fs.symlink('second', `${ctx.layout.workDir}/l.log`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['*.log']);

        // Assert
        expect(result.modified).toEqual(['l.log']);
        expect((await entryAt(ctx, 'l.log'))?.mode).toBe(FILE_MODE.SYMLINK);
        expect(await stagedBlobText(ctx, 'l.log')).toBe('second');
      });
    });
  });

  describe('Given an intent-to-add file that an ignore rule hides', () => {
    describe('When add names it by glob', () => {
      it('Then it is staged with the file content and the flag clears', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        await rewriteEntries(ctx, flagged('x.log', { intentToAdd: true }));
        await writeWork(ctx, 'x.log', 'bb');
        const sut = add;

        // Act
        await sut(ctx, ['*.log']);

        // Assert
        expect((await entryAt(ctx, 'x.log'))?.flags.intentToAdd).toBe(false);
        expect(await stagedBlobText(ctx, 'x.log')).toBe('bb');
      });
    });
  });
});

describe('addAll stages tracked entries that ignore rules hide from the walk', () => {
  describe.each([
    { label: 'under an ignored directory', path: 'd/x.txt', rules: 'd/\n' },
    { label: 'matched by an ignore glob', path: 'x.log', rules: '*.log\n' },
  ])('Given a modified tracked file $label', ({ path, rules }) => {
    describe('When addAll runs', () => {
      it('Then it is modified and not removed', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ [path]: 'a' }, rules);
        await writeWork(ctx, path, 'bb');
        const sut = addAllInternal;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.modified).toEqual([path]);
        expect(result.removed).toEqual([]);
        expect(await stagedBlobText(ctx, path)).toBe('bb');
      });
    });
  });
});

describe('add against a held index.lock', () => {
  describe('Given index.lock held by another process and a glob that matches nothing', () => {
    describe('When add names the glob', () => {
      it('Then the lock refusal wins over the no-match refusal and the lock is kept', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'real.txt': 'r' }, '');
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        const held = new Uint8Array([0x68]);
        await ctx.fs.writeExclusive(lockPath, held);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['nomatch*']), 'RESOURCE_LOCKED');

        // Assert
        if (err.data.code !== 'RESOURCE_LOCKED') throw new Error('unexpected error shape');
        expect(err.data.resource).toBe('index');
        expect(await ctx.fs.read(lockPath)).toEqual(held);
      });
    });
  });

  describe.each([
    { label: 'no pathspec', paths: [], opts: {} },
    { label: 'no pathspec to renormalize', paths: [], opts: { renormalize: true } },
    { label: 'an empty pathspec', paths: [''], opts: {} },
    { label: 'a pathspec outside the repository', paths: ['../x'], opts: {} },
    { label: 'an empty pathspec to renormalize', paths: [''], opts: { renormalize: true } },
    {
      label: 'a pathspec outside the repository to renormalize',
      paths: ['../x'],
      opts: { renormalize: true },
    },
  ])('Given index.lock held by another process and $label', ({ paths, opts }) => {
    describe('When add names it', () => {
      it('Then the lock refusal wins over the pathspec refusal and the lock is kept', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ 'real.txt': 'r' }, '');
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        const held = new Uint8Array([0x68]);
        await ctx.fs.writeExclusive(lockPath, held);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, paths, opts), 'RESOURCE_LOCKED');

        // Assert
        expect(err.data).toMatchObject({ code: 'RESOURCE_LOCKED', resource: 'index' });
        expect(await ctx.fs.read(lockPath)).toEqual(held);
      });
    });
  });
});

describe('add of a literal beneath an ignored directory', () => {
  describe('Given .gitignore hides build/ and an untracked build/x beside a modified tracked k', () => {
    describe('When add names build/x and a glob reaching k', () => {
      it('Then the literal is not refused and k is staged', async () => {
        // Arrange
        const ctx = await seedTrackedThenIgnored({ k: 'k' }, 'build/\n');
        await writeWork(ctx, 'build/x', 'x');
        await writeWork(ctx, 'k', 'kk');
        const sut = add;

        // Act
        const result = await sut(ctx, ['build/x', 'k*']);

        // Assert
        expect(result.modified).toEqual(['k']);
        expect(result.ignored).toEqual(['build']);
        expect(result.added).toEqual([]);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['k']);
      });
    });
  });
});

describe('add of an unseen pathspec whose spelled path exists on disk', () => {
  const NOTHING_STAGED = {
    added: [],
    modified: [],
    removed: [],
    eolNotices: [],
    sparse: [],
    ignored: [],
  };

  describe('Given an empty directory two levels deep and no ignore rule', () => {
    describe('When add names it', () => {
      it('Then it is not refused', async () => {
        // Arrange
        const ctx = await seedFreshRepo();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);
        await ctx.fs.mkdir(`${ctx.layout.workDir}/d/e`);
        const sut = add;

        // Act
        const result = await sut(ctx, ['d/e']);

        // Assert
        expect(result).toEqual(NOTHING_STAGED);
      });
    });
  });

  describe('Given a file x that only a directory-only rule names', () => {
    describe('When add names x with a glob and excludes x', () => {
      it('Then x is not refused, as the rule does not ignore a file', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ x: 'x', y: 'y', '.gitignore': 'x/\n' });
        const sut = add;

        // Act
        const result = await sut(ctx, ['x', 'y*', '!x']);

        // Assert
        expect(result.added).toEqual(['y']);
      });
    });
  });

  describe('Given a wildcard holding a backslash that matches nothing', () => {
    describe('When add names it', () => {
      it('Then it is refused with the pattern as typed', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ a: 'a' });
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['zz\\*']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('zz\\*').data);
      });
    });
  });

  describe('Given a file spelled like a backslash wildcard inside an ignored directory', () => {
    describe('When add names that spelling', () => {
      it('Then the spelling is never looked up on disk and is refused', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'd/x\\y': 'y', '.gitignore': 'd/\n' });
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['d/x\\y']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('d/x\\y').data);
      });
    });
  });
});

const refusingTooLong = (ctx: Context, names: ReadonlyArray<string>): Context => {
  const refused = new Set(names.map((name) => `${ctx.layout.workDir}/${name}`));
  const baseLstat = ctx.fs.lstat;
  const fs = new Proxy(ctx.fs, {
    get(target, prop, receiver) {
      if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
      return async (p: string) => {
        if (refused.has(p)) throw pathTooLong(p);
        return baseLstat(p);
      };
    },
  });
  return { ...ctx, fs };
};

const refusingFirstStatTooLong = (ctx: Context, names: ReadonlyArray<string>): Context => {
  const pending = new Set(names.map((name) => `${ctx.layout.workDir}/${name}`));
  const baseLstat = ctx.fs.lstat;
  const fs = new Proxy(ctx.fs, {
    get(target, prop, receiver) {
      if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
      return async (p: string) => {
        if (pending.delete(p)) throw pathTooLong(p);
        return baseLstat(p);
      };
    },
  });
  return { ...ctx, fs };
};

describe('add — a pathspec probe the file system refuses as too long', () => {
  describe('Given a glob pathspec whose disk probe is refused as too long', () => {
    describe('When add', () => {
      it('Then the pathspec matches nothing', async () => {
        // Arrange
        const ctx = refusingTooLong(await seedFreshRepo({ a: 'a' }), ['long*']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['long*']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('long*').data);
      });
    });
  });

  describe('Given a literal pathspec whose disk probe is refused as too long', () => {
    describe('When add', () => {
      it('Then the pathspec matches nothing', async () => {
        // Arrange
        const ctx = refusingTooLong(await seedFreshRepo({ a: 'a' }), ['long']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['long']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('long').data);
      });
    });
  });

  describe('Given a renormalized pathspec whose disk probe is refused as too long', () => {
    describe('When add', () => {
      it('Then the pathspec matches nothing', async () => {
        // Arrange
        const tracked = await seedFreshRepo({ 'a.txt': 'a' });
        await add(tracked, ['a.txt']);
        const ctx = refusingTooLong(tracked, ['long']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['long'], RENORMALIZE), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('long').data);
      });
    });
  });

  describe('Given a literal and a path beneath it both refused as too long', () => {
    describe('When add names the path beneath', () => {
      it('Then the pathspec matches nothing', async () => {
        // Arrange
        const ctx = refusingTooLong(await seedFreshRepo({ a: 'a' }), ['long', 'long/x']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['long/x']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('long/x').data);
      });
    });
  });

  describe('Given the whole tree excluding a path beneath a prefix refused as too long', () => {
    describe('When add', () => {
      it('Then the other files are staged', async () => {
        // Arrange
        const ctx = refusingTooLong(await seedFreshRepo({ a: 'a' }), ['long', 'long/x']);
        const sut = add;

        // Act
        const result = await sut(ctx, ['.', '!long/x']);

        // Assert
        expect(result.added).toEqual(['a']);
      });
    });
  });

  describe('Given a tracked file whose leading directory the file system refuses as too long', () => {
    describe('When add({ all: true })', () => {
      it('Then it rejects and the index still lists the file', async () => {
        // Arrange
        const seeded = await seedFreshRepo({ 'x/y': 'one' });
        await add(seeded, ['x/y']);
        await seeded.fs.rm(`${seeded.layout.workDir}/x/y`);
        await seeded.fs.rm(`${seeded.layout.workDir}/x`);
        const ctx = refusingTooLong(seeded, ['x']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, [], { all: true }), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual(pathTooLong(`${seeded.layout.workDir}/x`).data);
        expect((await readIndex(seeded)).entries.map((e) => e.path)).toEqual(['x/y']);
      });
    });
  });

  describe('Given a modified tracked file an ignore rule hides and a stat refused as too long', () => {
    describe('When add names the ignored spelling', () => {
      it('Then it rejects', async () => {
        // Arrange
        const seeded = await seedTrackedThenIgnored({ 'x.log': 'a' }, '*.log\n');
        await writeWork(seeded, 'x.log', 'bb');
        const ctx = refusingFirstStatTooLong(seeded, ['x.log']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['*.log']), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual(pathTooLong(`${seeded.layout.workDir}/x.log`).data);
      });
    });
  });

  describe('Given a tracked gitlink whose stat is refused as too long', () => {
    describe('When add stages the whole tree', () => {
      it('Then it rejects', async () => {
        // Arrange
        const seeded = await seedFreshRepo({ 'sub/f': 'a' });
        await add(seeded, ['sub/f']);
        await rewriteEntries(seeded, (entry) =>
          entry.path === 'sub/f'
            ? { ...entry, path: 'sub' as FilePath, mode: FILE_MODE.GITLINK }
            : entry,
        );
        const ctx = refusingFirstStatTooLong(seeded, ['sub']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['.']), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual(pathTooLong(`${seeded.layout.workDir}/sub`).data);
      });
    });
  });

  describe('Given a tracked file whose renormalize stat is refused as too long', () => {
    describe('When add renormalizes it', () => {
      it('Then it rejects', async () => {
        // Arrange
        const seeded = await seedFreshRepo({ 'a.txt': 'a' });
        await add(seeded, ['a.txt']);
        const ctx = refusingTooLong(seeded, ['a.txt']);
        const sut = add;

        // Act
        const err = await expectError(() => sut(ctx, ['a.txt'], RENORMALIZE), 'PATH_TOO_LONG');

        // Assert
        expect(err.data).toEqual(pathTooLong(`${seeded.layout.workDir}/a.txt`).data);
      });
    });
  });
});

const writeFileModeConfig = async (ctx: TrackedCtx, value: 'true' | 'false'): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tfilemode = ${value}\n`);
  invalidateConfigCache(ctx);
};

const stagedModeOf = async (ctx: TrackedCtx, path: string): Promise<FileMode | undefined> => {
  invalidateIndexCache(ctx);
  return (await entryAt(ctx, path))?.mode;
};

const withMode =
  (path: string, mode: FileMode) =>
  (entry: IndexEntry): IndexEntry =>
    entry.path === path ? { ...entry, mode } : entry;

interface DonorRow {
  readonly title: string;
  readonly recorded: FileMode | undefined;
  readonly executable: boolean;
  readonly content: string;
  readonly fileMode: 'true' | 'false';
  readonly expected: FileMode;
}

const DONOR_ROWS: ReadonlyArray<DonorRow> = [
  {
    title: 'tracked 100644 with an executable work file',
    recorded: FILE_MODE.REGULAR,
    executable: true,
    content: 'a',
    fileMode: 'false',
    expected: FILE_MODE.REGULAR,
  },
  {
    title: 'tracked 100755 with a plain work file',
    recorded: FILE_MODE.EXECUTABLE,
    executable: false,
    content: 'a',
    fileMode: 'false',
    expected: FILE_MODE.EXECUTABLE,
  },
  {
    title: 'tracked 100755 with a plain work file and new content',
    recorded: FILE_MODE.EXECUTABLE,
    executable: false,
    content: 'changed',
    fileMode: 'false',
    expected: FILE_MODE.EXECUTABLE,
  },
  {
    title: 'untracked executable work file',
    recorded: undefined,
    executable: true,
    content: 'a',
    fileMode: 'false',
    expected: FILE_MODE.REGULAR,
  },
  {
    title: 'tracked symlink replaced by an executable work file',
    recorded: FILE_MODE.SYMLINK,
    executable: true,
    content: 'a',
    fileMode: 'false',
    expected: FILE_MODE.REGULAR,
  },
  {
    title: 'tracked 100644 with an executable work file',
    recorded: FILE_MODE.REGULAR,
    executable: true,
    content: 'a',
    fileMode: 'true',
    expected: FILE_MODE.EXECUTABLE,
  },
  {
    title: 'tracked 100755 with a plain work file',
    recorded: FILE_MODE.EXECUTABLE,
    executable: false,
    content: 'a',
    fileMode: 'true',
    expected: FILE_MODE.REGULAR,
  },
  {
    title: 'untracked executable work file',
    recorded: undefined,
    executable: true,
    content: 'a',
    fileMode: 'true',
    expected: FILE_MODE.EXECUTABLE,
  },
  {
    title: 'tracked symlink replaced by an executable work file',
    recorded: FILE_MODE.SYMLINK,
    executable: true,
    content: 'a',
    fileMode: 'true',
    expected: FILE_MODE.EXECUTABLE,
  },
];

describe('add — core.filemode', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(DONOR_ROWS)(
    'Given core.filemode = $fileMode and a $title',
    ({ recorded, executable, content, fileMode, expected }) => {
      describe('When add stages the path', () => {
        it(`Then the staged mode is ${expected}`, async () => {
          // Arrange
          const ctx = await seedFreshRepo({ 'x.txt': 'a' });
          if (recorded !== undefined) {
            await add(ctx, ['x.txt']);
            await rewriteEntries(ctx, withMode('x.txt', recorded));
          }
          await writeWork(ctx, 'x.txt', content);
          await writeFileModeConfig(ctx, fileMode);
          if (executable) withExecutableWorkFile(ctx, 'x.txt');
          const sut = add;

          // Act
          await sut(ctx, ['x.txt']);
          const result = await stagedModeOf(ctx, 'x.txt');

          // Assert
          expect(result).toBe(expected);
        });
      });
    },
  );

  describe('Given a stat-clean tracked 100644 file whose stat differs only by the exec bit, and core.filemode = false', () => {
    describe('When add stages it', () => {
      it('Then the entry is re-staged as is without reading the file', async () => {
        // Arrange
        const ctx = await seedFreshRepo({ 'a.txt': 'content' });
        const path = 'a.txt' as FilePath;
        const filePath = `${ctx.layout.workDir}/a.txt`;
        const baseLstat = ctx.fs.lstat.bind(ctx.fs);
        const pinnedStat = {
          ...(await baseLstat(filePath)),
          mtimeMs: 1000,
          ctimeMs: 1000,
          mode: EXECUTABLE_STAT_MODE,
        };
        const id = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: enc('content'),
        });
        const index: GitIndex = {
          version: 2,
          entries: [indexEntryFromStat(pinnedStat, FILE_MODE.REGULAR, id, path)],
          extensions: [],
          trailerSha: new Uint8Array(0),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(index, ctx),
        );
        await writeFileModeConfig(ctx, 'false');
        vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (p) =>
          p === filePath ? pinnedStat : baseLstat(p),
        );
        const readSlice = vi.spyOn(ctx.fs, 'readSlice');
        const read = vi.spyOn(ctx.fs, 'read');
        const sut = add;

        // Act
        await sut(ctx, ['a.txt']);
        const result = await stagedModeOf(ctx, 'a.txt');

        // Assert
        expect(result).toBe(FILE_MODE.REGULAR);
        expect(readSlice.mock.calls.map(([readPath]) => readPath)).not.toContain(filePath);
        expect(read).not.toHaveBeenCalledWith(filePath);
      });
    });
  });
});
