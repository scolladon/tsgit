import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { deriveGitlinkContext } from '../../../../src/application/primitives/internal/submodule-context.js';
import * as trustMod from '../../../../src/application/primitives/read-executable-bit-trust.js';
import {
  invalidateIndexCache,
  readIndex,
} from '../../../../src/application/primitives/read-index.js';
import { MAX_GITMODULES_BYTES } from '../../../../src/application/primitives/types.js';
import { updateConfigEntries } from '../../../../src/application/primitives/update-config.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import {
  rmLocalModifications,
  rmRecursiveWithoutR,
  rmStagedAndLocalChanges,
} from '../../../../src/domain/commands/error.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import { parseResolveUndo } from '../../../../src/domain/git-index/resolve-undo.js';
import {
  fileNotFound,
  pathspecNoMatch,
  permissionDenied,
  TsgitError,
} from '../../../../src/domain/index.js';
import type { AuthorIdentity, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { resolveWorktreePath } from '../../../../src/domain/worktree/resolve-path.js';
import type {
  CommandRequest,
  CommandResult,
  CommandRunner,
} from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';
import { withExecutableWorkFile } from '../../support/executable-work-file.js';
import { refusalOf } from '../config-lock-fixtures.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { indexExtensionsOf } from '../primitives/helpers/index-extensions.js';
import {
  seedIndex,
  stagesOf,
  UNREADABLE_INDEXES,
  withIndexFaultUnderLock,
  withIndexGoneAtRead,
} from './add-index-fixtures.js';
import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';
import {
  advanceSubmodule,
  embedRepository,
  unmergeEntry,
  withNestedSubmodule,
  withSubmodule,
  workPath,
} from './submodule-fixtures.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const uppercase = (b: Uint8Array): Uint8Array => enc(dec(b).toUpperCase());

class FakeRunner implements CommandRunner {
  async run(request: CommandRequest): Promise<CommandResult> {
    return { exitCode: 0, stdout: uppercase(request.stdin ?? new Uint8Array(0)) };
  }
}

/**
 * Seeds a repo with a .gitattributes filter=myf mapping + [filter "myf"] config,
 * stages the CLEANED (uppercased) bytes via add+runner, commits HEAD so the file
 * is tracked — then re-writes the smudged (original) bytes to the working tree
 * to simulate a post-checkout smudged state.
 */
const seedFilterRepo = async (
  name: string,
  smudgedContent: string,
): Promise<{ ctx: Context; cleanedContent: string }> => {
  const runner = new FakeRunner();
  const baseCtx = createMemoryContext();
  await init(baseCtx);

  const ext = name.split('.').pop() ?? 'y';
  await baseCtx.fs.writeUtf8(`${baseCtx.layout.workDir}/.gitattributes`, `*.${ext} filter=myf\n`);
  const configPath = `${baseCtx.layout.gitDir}/config`;
  const existingConfig = await baseCtx.fs.readUtf8(configPath).catch(() => '');
  await baseCtx.fs.writeUtf8(
    configPath,
    `${existingConfig}\n[filter "myf"]\n\tclean = uppercase-clean\n\tsmudge = lowercase-smudge\n`,
  );

  const ctxWithRunner: Context = { ...baseCtx, command: runner };

  // Stage and commit the file so it's tracked (HEAD matches index)
  await ctxWithRunner.fs.writeUtf8(`${baseCtx.layout.workDir}/${name}`, smudgedContent);
  await add(ctxWithRunner, [name]);
  await commit(ctxWithRunner, {
    message: 'seed',
    author: {
      name: 'Ada',
      email: 'ada@example.com',
      timestamp: 1_700_000_000,
      timezoneOffset: '+0000',
    },
  });

  // Simulate post-checkout: working tree holds smudged bytes again
  await ctxWithRunner.fs.writeUtf8(`${baseCtx.layout.workDir}/${name}`, smudgedContent);

  const cleanedContent = dec(uppercase(enc(smudgedContent)));
  return { ctx: ctxWithRunner, cleanedContent };
};

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const work = (ctx: Context, name: string): string => `${ctx.layout.workDir}/${name}`;

// Stage AND commit, so the index matches HEAD and the working tree matches the
// index — a clean state `git rm` removes without engaging the safety valve.
const seedAndStage = async (workingTree: Readonly<Record<string, string>>) => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, { workingTree });
  await add(ctx, Object.keys(workingTree));
  await commit(ctx, { message: 'seed', author: AUTHOR });
  return ctx;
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

describe('Given a tracked file and a pathspec spelled with a `./` component', () => {
  describe('When rm names an untracked path', () => {
    it('Then PATHSPEC_NO_MATCH names the pathspec as spelled', async () => {
      // Arrange
      const ctx = await seedAndStage({ 'a.txt': 'a' });
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['./nomatch']), 'PATHSPEC_NO_MATCH');

      // Assert
      expect(err.data).toEqual(pathspecNoMatch('./nomatch').data);
    });
  });
});

describe('Given a tracked directory d holding d/a and d/b', () => {
  const seedDirectory = (): Promise<Context> =>
    seedAndStage({ 'd/a': 'a\n', 'd/b': 'b\n', 'top.txt': 't\n' });
  const trackedPaths = async (ctx: Context): Promise<ReadonlyArray<string>> =>
    (await readIndex(ctx)).entries.map((e) => e.path);

  describe.each([
    ['d', 'd'],
    ['d/', 'd/'],
    ['./d', './d'],
    ['.', '.'],
  ])('When rm names %s without recursive', (pathspec, spelled) => {
    it('Then it refuses with RM_RECURSIVE_WITHOUT_R naming the pathspec and removes nothing', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, [pathspec]), 'RM_RECURSIVE_WITHOUT_R');

      // Assert
      expect(err.data).toEqual({ code: 'RM_RECURSIVE_WITHOUT_R', pattern: spelled });
      expect(err.message).toContain(`not removing '${spelled}' recursively without -r`);
      expect(await trackedPaths(ctx)).toEqual(['d/a', 'd/b', 'top.txt']);
      expect(await ctx.fs.exists(work(ctx, 'd/a'))).toBe(true);
    });
  });

  describe('When rm names a file and the directory without recursive', () => {
    it('Then the directory pathspec is refused and the file is kept', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['top.txt', 'd']), 'RM_RECURSIVE_WITHOUT_R');

      // Assert
      expect(err.data).toEqual({ code: 'RM_RECURSIVE_WITHOUT_R', pattern: 'd' });
      expect(await trackedPaths(ctx)).toEqual(['d/a', 'd/b', 'top.txt']);
    });
  });

  describe('When rm names the directory then an unmatched path without recursive', () => {
    it('Then the directory refusal comes first, as git checks pathspecs in order', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['d', 'nomatch']), 'RM_RECURSIVE_WITHOUT_R');

      // Assert
      expect(err.data).toEqual({ code: 'RM_RECURSIVE_WITHOUT_R', pattern: 'd' });
    });
  });

  describe('When rm names the directory with recursive', () => {
    it('Then both files leave the index and the working tree', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const result = await sut(ctx, ['d'], { recursive: true });

      // Assert
      expect(result.removed).toEqual(['d/a', 'd/b']);
      expect(await trackedPaths(ctx)).toEqual(['top.txt']);
      expect(await ctx.fs.exists(work(ctx, 'd/b'))).toBe(false);
    });
  });

  describe('When rm names the directory with recursive explicitly false', () => {
    it('Then it refuses like the default', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const err = await expectError(
        () => sut(ctx, ['d'], { recursive: false }),
        'RM_RECURSIVE_WITHOUT_R',
      );

      // Assert
      expect(err.data).toEqual({ code: 'RM_RECURSIVE_WITHOUT_R', pattern: 'd' });
    });
  });

  describe('When rm names a glob reaching into the directory without recursive', () => {
    it('Then the glob removes its matches, as git does for an fnmatch', async () => {
      // Arrange
      const ctx = await seedDirectory();
      const sut = rm;

      // Act
      const result = await sut(ctx, ['d/*']);

      // Assert
      expect(result.removed).toEqual(['d/a', 'd/b']);
    });
  });
});

// Committed `a.txt`, then a staged edit (index ≠ HEAD, working tree == index).
const seedStaged = async (): Promise<Context> => {
  const ctx = await seedAndStage({ 'a.txt': 'v1\n' });
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'v2\n');
  await add(ctx, ['a.txt']);
  return ctx;
};

// Committed `a.txt`, then an unstaged working edit (working tree ≠ index == HEAD).
const seedLocal = async (): Promise<Context> => {
  const ctx = await seedAndStage({ 'a.txt': 'v1\n' });
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'v2\n');
  return ctx;
};

// Committed `a.txt`, a staged edit, then a further unstaged edit
// (working tree ≠ index ≠ HEAD).
const seedBoth = async (): Promise<Context> => {
  const ctx = await seedStaged();
  await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'v3\n');
  return ctx;
};

describe('rm', () => {
  describe('Given an empty pathspec', () => {
    describe('When rm', () => {
      it('Then throws EMPTY_PATHSPEC', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act + Assert
        await expectError(() => rm(ctx, []), 'EMPTY_PATHSPEC');
      });
    });
  });

  describe('Given a tracked file', () => {
    describe('When rm', () => {
      it('Then result.removed lists it and the file is deleted', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act
        const result = await rm(ctx, ['a.txt']);

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(false);
      });
    });
  });

  describe('Given a tracked file that is the last one in its directory', () => {
    describe('When rm', () => {
      it('Then the emptied directory is removed and a non-empty sibling directory stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/e/q': 'q', 'k/a': 'a', 'k/b': 'b' });

        // Act
        await rm(ctx, ['d/e/q', 'k/a']);

        // Assert
        expect(await ctx.fs.exists(work(ctx, 'd'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'k/b'))).toBe(true);
      });
    });
  });

  describe('Given a tracked file whose directory keeps another tracked file', () => {
    describe('When rm', () => {
      it('Then only the file is removed and the directory stays', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/q': 'q', 'd/kept': 'k' });

        // Act
        await rm(ctx, ['d/q']);

        // Assert
        expect(await ctx.fs.exists(work(ctx, 'd/q'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'd/kept'))).toBe(true);
      });
    });
  });

  describe('Given a tracked file whose directory keeps a tracked entry already gone from disk', () => {
    describe('When rm', () => {
      it('Then the emptied directory is removed', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/a': 'a', 'd/b': 'b' });
        await ctx.fs.rm(work(ctx, 'd/b'));

        // Act
        await rm(ctx, ['d/a']);

        // Assert
        expect(await ctx.fs.exists(work(ctx, 'd'))).toBe(false);
      });
    });
  });

  describe('Given a tracked file whose directory keeps only a skip-worktree entry', () => {
    describe('When rm', () => {
      it('Then the directory is removed, as nothing of it is on disk', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'd/q': 'q', 'd/sparse': 's' });
        const lock = await acquireIndexLock(ctx);
        const { entries } = await readIndex(ctx);
        await lock.commit(
          entries.map((entry) =>
            entry.path === 'd/sparse'
              ? { ...entry, flags: { ...entry.flags, skipWorktree: true } }
              : entry,
          ),
          'replace',
        );
        await lock.release();
        await ctx.fs.rm(work(ctx, 'd/sparse'));

        // Act
        await rm(ctx, ['d/q']);

        // Assert
        expect(await ctx.fs.exists(work(ctx, 'd'))).toBe(false);
      });
    });
  });

  describe('Given cached=true', () => {
    describe('When rm', () => {
      it('Then index entry removed but working file kept', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act
        await rm(ctx, ['a.txt'], { cached: true });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
      });
    });
  });

  describe('Given an untracked path', () => {
    describe('When rm', () => {
      it('Then throws PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });

        // Act + Assert
        await expectError(() => rm(ctx, ['ghost.txt']), 'PATHSPEC_NO_MATCH');
      });
    });
  });

  describe('Given a glob "*.log" with two matching tracked files', () => {
    describe('When rm', () => {
      it('Then both are removed', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.log': 'a', 'b.log': 'b', 'keep.ts': 'k' });

        // Act
        const result = await rm(ctx, ['*.log']);

        // Assert
        expect([...result.removed].sort()).toEqual(['a.log', 'b.log']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/keep.ts`)).toBe(true);
      });
    });
  });

  describe('Given a glob "*.nope" with no matches', () => {
    describe('When rm', () => {
      it('Then it refuses PATHSPEC_NO_MATCH naming the glob', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['*.nope']), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('*.nope').data);
      });
    });
  });

  describe.each([
    ['nomatch*', 'tracked.txt'],
    ['tracked.txt', 'nomatch*'],
  ])('Given the pathspecs %j then %j and only tracked.txt tracked', (first, second) => {
    describe('When rm', () => {
      it('Then the unmatched glob refuses and tracked.txt stays indexed and on disk', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'tracked.txt': 't' });
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, [first, second]), 'PATHSPEC_NO_MATCH');

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('nomatch*').data);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['tracked.txt']);
        expect(await ctx.fs.exists(work(ctx, 'tracked.txt'))).toBe(true);
      });
    });
  });

  describe('Given a tracked a?/f and zz', () => {
    describe('When rm names the glob a? without recursive', () => {
      it('Then it refuses RM_RECURSIVE_WITHOUT_R and removes nothing', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a?/f': 'f', zz: 'z' });
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['a?']), 'RM_RECURSIVE_WITHOUT_R');

        // Assert
        expect(err.data).toEqual(rmRecursiveWithoutR('a?').data);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['a?/f', 'zz']);
      });
    });

    describe('When rm names the glob a? with recursive', () => {
      it('Then it removes a?/f only', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a?/f': 'f', zz: 'z' });
        const sut = rm;

        // Act
        const result = await sut(ctx, ['a?'], { recursive: true });

        // Assert
        expect(result.removed).toEqual(['a?/f']);
      });
    });
  });

  describe('Given a tracked a?/f and ab', () => {
    describe('When rm names the glob a? without recursive', () => {
      it('Then the wildcard match outranks the directory and both a?/f and ab are removed', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a?/f': 'f', ab: 'b' });
        const sut = rm;

        // Act
        const result = await sut(ctx, ['a?']);

        // Assert
        expect([...result.removed].sort()).toEqual(['a?/f', 'ab']);
      });
    });
  });

  describe('Given a glob + a `!`-negation', () => {
    describe('When rm', () => {
      it('Then negated paths stay in the index', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.log': 'a', 'keep.log': 'k', 'b.log': 'b' });

        // Act
        const result = await rm(ctx, ['*.log', '!keep.log']);

        // Assert
        expect([...result.removed].sort()).toEqual(['a.log', 'b.log']);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/keep.log`)).toBe(true);
      });
    });
  });

  describe('Given a bare repo', () => {
    describe('When rm', () => {
      it('Then throws WORK_TREE_REQUIRED tagged with operation "rm"', async () => {
        // Arrange — fresh ctx with no work tree, seeded BEFORE any read.
        const ctx0 = createMemoryContext();
        await seedRepo(ctx0, {});
        const ctx = asBareContext(ctx0);

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'WORK_TREE_REQUIRED');

        // Assert — the operation label travels with the error (kills `'rm'` -> `''`).
        if (err.data.code !== 'WORK_TREE_REQUIRED') throw new Error('unexpected error shape');
        expect(err.data.operation).toBe('rm');
        expect(err.message).toBe('WORK_TREE_REQUIRED: operation requires a working tree: rm');
      });
    });
  });

  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
    describe.each([{ paths: ['a.txt'] }, { paths: ['*.nope'] }])(
      'When rm names $paths',
      ({ paths }) => {
        it('Then it throws the fault and leaves every file as it was', async () => {
          // Arrange
          const ctx = await seedAndStage({ 'a.txt': 'a' });
          await corrupt(ctx);
          const before = await snapshotFiles(ctx);
          const sut = rm;

          // Act
          const err = await expectError(() => sut(ctx, paths), data.code);

          // Assert
          expect(err.data).toEqual(data);
          expect(await snapshotFiles(ctx)).toEqual(before);
        });
      },
    );
  });

  describe('Given an index file that goes away after the reader saw it and a glob', () => {
    describe('When rm', () => {
      it('Then the error is tolerated and the glob refuses as unmatched', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array(32));
        const sut = rm;

        // Act
        const err = await expectError(
          () => sut(withIndexGoneAtRead(ctx), ['*.nope']),
          'PATHSPEC_NO_MATCH',
        );

        // Assert
        expect(err.data).toEqual(pathspecNoMatch('*.nope').data);
      });
    });
  });

  describe('Given a read of the index that fails with an error of another kind', () => {
    describe('When rm', () => {
      it('Then that same error is thrown', async () => {
        // Arrange
        const fault = new Error('boom');
        const ctx = withIndexFaultUnderLock(await seedAndStage({ 'a.txt': 'a' }), fault);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['a.txt']).catch((error: unknown) => error);

        // Assert
        expect(result).toBe(fault);
      });
    });
  });

  describe('Given an index that may not be read', () => {
    describe('When rm', () => {
      it('Then the error propagates (not silently tolerated)', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array(32));
        const indexFile = `${ctx.layout.gitDir}/index`;
        const failingCtx = {
          ...ctx,
          fs: {
            ...ctx.fs,
            stat: async (path: string) => {
              if (path === indexFile) {
                throw new TsgitError({ code: 'PERMISSION_DENIED', path: indexFile });
              }
              return ctx.fs.stat(path);
            },
          },
        };

        // Act + Assert
        await expectError(() => rm(failingCtx, ['*.nope']), 'PERMISSION_DENIED');
      });
    });
  });

  describe('Given cached=false and a working file that vanishes during removeFile', () => {
    describe('When rm', () => {
      it('Then the FILE_NOT_FOUND race is tolerated', async () => {
        // Arrange — a committed (clean) tracked file whose ctx.fs.rm throws
        // FILE_NOT_FOUND, simulating the working copy disappearing mid-remove.
        // lstat still succeeds, so the file passes the safety valve.
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'seed', author: AUTHOR });
        const workFile = `${ctx.layout.workDir}/a.txt`;
        const racingCtx = {
          ...ctx,
          fs: {
            ...ctx.fs,
            rm: async (path: string) => {
              if (path === workFile) throw fileNotFound(workFile);
              return ctx.fs.rm(path);
            },
          },
        };

        // Act — must NOT throw: the removeFile catch swallows FILE_NOT_FOUND.
        const result = await rm(racingCtx, ['a.txt']);

        // Assert — index entry still removed; kills L68 BlockStatement (an empty
        // catch would swallow everything) and L69 ConditionalExpression `-> false`
        // (which would re-throw FILE_NOT_FOUND).
        expect(result.removed).toEqual(['a.txt']);
      });
    });
  });

  describe('Given cached=false and a tracked file already deleted from the working tree', () => {
    describe('When rm', () => {
      it('Then the index entry is removed, as git does', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await add(ctx, ['a.txt']);
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);

        // Act
        const result = await rm(ctx, ['a.txt']);

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).not.toContain('a.txt');
      });
    });
  });

  describe('Given cached=false and a working file whose lstat is denied', () => {
    describe('When rm', () => {
      it('Then the error propagates', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await add(ctx, ['a.txt']);
        const target = `${ctx.layout.workDir}/a.txt`;
        const deniedCtx = {
          ...ctx,
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              if (path === target) throw permissionDenied(path);
              return ctx.fs.lstat(path);
            },
          },
        };

        // Act + Assert — the catch must re-throw any non-FILE_NOT_FOUND error.
        // Kills the `===` -> `!==` and `-> true` mutants of the catch condition.
        const err = await expectError(() => rm(deniedCtx, ['a.txt']), 'CHECKOUT_OVERWRITE_DIRTY');
        if (err.data.code !== 'CHECKOUT_OVERWRITE_DIRTY') throw new Error('unexpected error shape');
        expect(err.data.localChanges).toEqual(['a.txt']);
        expect(err.data.untracked).toEqual([]);
      });
    });
  });

  describe('Given config.breakStaleLockMs and a stale lock', () => {
    describe('When rm', () => {
      it('Then the stale lock is broken and rm succeeds', async () => {
        // Arrange — pre-create index.lock and report an ancient mtime for it, so
        // its age exceeds the repo-wide config.breakStaleLockMs. With the policy
        // sourced from config, acquireIndexLock breaks the stale lock and rm proceeds.
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());
        const staleCtx = {
          ...ctx,
          config: { ...ctx.config, breakStaleLockMs: 1 },
          fs: {
            ...ctx.fs,
            lstat: async (path: string) => {
              const stat = await ctx.fs.lstat(path);
              // Report epoch-0 mtime for the lock so it always reads as stale.
              return path === lockPath ? { ...stat, mtimeMs: 0 } : stat;
            },
          },
        };

        // Act — if rm stopped sourcing the window from config the lock would not
        // break and RESOURCE_LOCKED would surface instead.
        const result = await rm(staleCtx, ['a.txt']);

        // Assert — the policy reached acquireIndexLock; the stale lock was broken.
        expect(result.removed).toEqual(['a.txt']);
      });
    });
  });

  describe('Given no config.breakStaleLockMs and a held lock', () => {
    describe('When rm', () => {
      it('Then it surfaces RESOURCE_LOCKED', async () => {
        // Arrange — pre-create index.lock with no breakStaleLockMs option.
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());

        // Act + Assert — baseline: without the option a contended lock is fatal.
        const err = await expectError(() => rm(ctx, ['a.txt']), 'RESOURCE_LOCKED');
        if (err.data.code !== 'RESOURCE_LOCKED') throw new Error('unexpected error shape');
        expect(err.data.resource).toBe('index');
      });
    });
  });

  describe('Given a held lock and a glob that matches nothing', () => {
    describe('When rm names the glob', () => {
      it('Then the lock refusal wins over the no-match refusal and the lock is kept', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        const held = new Uint8Array([0x68]);
        await ctx.fs.writeExclusive(lockPath, held);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['nomatch*']), 'RESOURCE_LOCKED');

        // Assert
        if (err.data.code !== 'RESOURCE_LOCKED') throw new Error('unexpected error shape');
        expect(err.data.resource).toBe('index');
        expect(await ctx.fs.read(lockPath)).toEqual(held);
      });
    });
  });

  describe('Given a successful rm', () => {
    describe('When it completes', () => {
      it('Then the index lock is released (a second rm is not RESOURCE_LOCKED)', async () => {
        // Arrange
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b' });

        // Act — first rm acquires the lock; commit() consumes it.
        await rm(ctx, ['a.txt']);
        // A second rm would throw RESOURCE_LOCKED if the lock were not released.
        const result = await rm(ctx, ['b.txt']);

        // Assert — the lock file is gone after a successful rm.
        expect(result.removed).toEqual(['b.txt']);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given a rm that throws PATHSPEC_NO_MATCH before commit', () => {
    describe('When it rejects', () => {
      it('Then the finally block still releases the lock', async () => {
        // Arrange — `commit()` consumes the lock on the happy path, so a successful
        // rm cannot prove the `finally` release runs. Force a failure AFTER the
        // lock is acquired but BEFORE commit: an unmatched literal makes
        // enforceLiteralMustMatch throw, leaving the lock un-consumed. Only the
        // `finally` block can drop it.
        const ctx = await seedAndStage({ 'a.txt': 'a', 'b.txt': 'b' });

        // Act — first rm acquires the lock then rejects pre-commit.
        await expectError(() => rm(ctx, ['ghost.txt']), 'PATHSPEC_NO_MATCH');

        // Assert — the lock was released by `finally`; the file is gone and a
        // follow-up rm succeeds instead of throwing RESOURCE_LOCKED. Kills L76
        // BlockStatement `-> {}` (an empty `finally` leaks the un-committed lock).
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
        const result = await rm(ctx, ['b.txt']);
        expect(result.removed).toEqual(['b.txt']);
      });
    });
  });

  describe('Given a path with staged changes (index differs from HEAD)', () => {
    describe('When rm without an override', () => {
      it('Then it refuses with RM_STAGED_CHANGES and removes nothing', async () => {
        // Arrange
        const ctx = await seedStaged();

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'RM_STAGED_CHANGES');

        // Assert — the refused path travels with the error and nothing was removed.
        if (err.data.code !== 'RM_STAGED_CHANGES') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['a.txt']);
        expect(err.message).toContain('changes staged in the index');
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toContain('a.txt');
      });
    });

    describe('When rm --cached', () => {
      it('Then --cached suppresses the staged valve and the index entry is dropped', async () => {
        // Arrange
        const ctx = await seedStaged();

        // Act
        const result = await rm(ctx, ['a.txt'], { cached: true });

        // Assert — index entry gone, working file kept (git rm --cached semantics).
        expect(result.removed).toEqual(['a.txt']);
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
      });
    });

    describe('When rm --force', () => {
      it('Then force suppresses the valve and removes index entry and working file', async () => {
        // Arrange
        const ctx = await seedStaged();

        // Act
        const result = await rm(ctx, ['a.txt'], { force: true });

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(false);
      });
    });
  });

  describe('Given a path with a staged mode-only change (same blob, different mode)', () => {
    describe('When rm without an override', () => {
      it('Then it refuses with RM_STAGED_CHANGES on the mode difference alone', async () => {
        // Arrange — commit a symlink, then replace it with a regular file holding
        // the identical bytes (the link target). The blob id is unchanged, but the
        // index mode (100644) now differs from HEAD's (120000): a staged mode-only
        // change, with the working file matching the index (no local change).
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        await ctx.fs.symlink('payload', work(ctx, 'link'));
        await add(ctx, ['link']);
        await commit(ctx, { message: 'seed', author: AUTHOR });
        await ctx.fs.rm(work(ctx, 'link'));
        await ctx.fs.writeUtf8(work(ctx, 'link'), 'payload');
        await add(ctx, ['link']);

        // Act
        const err = await expectError(() => rm(ctx, ['link']), 'RM_STAGED_CHANGES');

        // Assert
        if (err.data.code !== 'RM_STAGED_CHANGES') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['link']);
      });
    });
  });

  describe('Given a path with local modifications (working tree differs from index)', () => {
    describe('When rm without an override', () => {
      it('Then it refuses with RM_LOCAL_MODIFICATIONS and removes nothing', async () => {
        // Arrange
        const ctx = await seedLocal();

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        if (err.data.code !== 'RM_LOCAL_MODIFICATIONS') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['a.txt']);
        expect(err.message).toContain('local modifications');
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toContain('a.txt');
      });
    });

    describe('When rm --cached', () => {
      it('Then --cached suppresses the local valve and drops the index entry', async () => {
        // Arrange
        const ctx = await seedLocal();

        // Act
        const result = await rm(ctx, ['a.txt'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
      });
    });
  });

  describe('Given a path with both staged and local changes', () => {
    describe('When rm without an override', () => {
      it('Then it refuses with RM_STAGED_AND_LOCAL_CHANGES and removes nothing', async () => {
        // Arrange
        const ctx = await seedBoth();

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'RM_STAGED_AND_LOCAL_CHANGES');

        // Assert
        if (err.data.code !== 'RM_STAGED_AND_LOCAL_CHANGES') {
          throw new Error('unexpected error shape');
        }
        expect(err.data.paths).toEqual(['a.txt']);
        expect(err.message).toContain('staged content different from both');
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(true);
      });
    });

    describe('When rm --cached', () => {
      it('Then --cached does NOT suppress the both-valve (git requires -f)', async () => {
        // Arrange
        const ctx = await seedBoth();

        // Act + Assert — unlike the staged-only and local-only cases, --cached
        // still refuses when a path is dirty in both index and working tree.
        const err = await expectError(
          () => rm(ctx, ['a.txt'], { cached: true }),
          'RM_STAGED_AND_LOCAL_CHANGES',
        );
        if (err.data.code !== 'RM_STAGED_AND_LOCAL_CHANGES') {
          throw new Error('unexpected error shape');
        }
        expect(err.data.paths).toEqual(['a.txt']);
      });
    });

    describe('When rm --force', () => {
      it('Then force removes it', async () => {
        // Arrange
        const ctx = await seedBoth();

        // Act
        const result = await rm(ctx, ['a.txt'], { force: true });

        // Assert
        expect(result.removed).toEqual(['a.txt']);
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(false);
      });
    });
  });

  describe.each([
    ['an empty', ''],
    ['a non-empty', 'e\n'],
  ])('Given an intent-to-add entry over %s working file', (_label, content) => {
    const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' as ObjectId;

    /** `git add -N e`: the placeholder names the empty blob and records no stat size. */
    const seedIntentToAdd = async (): Promise<Context> => {
      const ctx = await seedAndStage({ 'a.txt': 'a' });
      await ctx.fs.writeUtf8(work(ctx, 'e'), content);
      await add(ctx, ['e']);
      const index = await readIndex(ctx);
      const entries = index.entries.map((entry) =>
        entry.path === 'e'
          ? { ...entry, id: EMPTY_BLOB, fileSize: 0, flags: { ...entry.flags, intentToAdd: true } }
          : entry,
      );
      await ctx.fs.write(
        `${ctx.layout.gitDir}/index`,
        await serializeIndexFixtureAsync({ ...index, entries }, ctx),
      );
      return ctx;
    };

    describe('When rm --cached', () => {
      it('Then the placeholder leaves the index and the working file stays', async () => {
        // Arrange
        const ctx = await seedIntentToAdd();
        const sut = rm;

        // Act
        const result = await sut(ctx, ['e'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['e']);
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual(['a.txt']);
        expect(await ctx.fs.readUtf8(work(ctx, 'e'))).toBe(content);
      });
    });

    describe('When rm without an override', () => {
      it('Then it refuses with RM_STAGED_AND_LOCAL_CHANGES', async () => {
        // Arrange
        const ctx = await seedIntentToAdd();
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['e']), 'RM_STAGED_AND_LOCAL_CHANGES');

        // Assert
        if (err.data.code !== 'RM_STAGED_AND_LOCAL_CHANGES') {
          throw new Error('unexpected error shape');
        }
        expect(err.data.paths).toEqual(['e']);
        expect(await ctx.fs.readUtf8(work(ctx, 'e'))).toBe(content);
      });
    });
  });

  describe('Given a staged-but-never-committed file (unborn HEAD)', () => {
    describe('When rm without an override', () => {
      it('Then it refuses with RM_STAGED_CHANGES (the path is absent from HEAD)', async () => {
        // Arrange — staged, never committed: index has the entry, HEAD has nothing.
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await add(ctx, ['a.txt']);

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'RM_STAGED_CHANGES');

        // Assert
        if (err.data.code !== 'RM_STAGED_CHANGES') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['a.txt']);
      });
    });
  });

  describe('Given a clean committed file whose working copy was deleted', () => {
    describe('When rm', () => {
      it('Then an absent working file skips the valve and the index entry is removed', async () => {
        // Arrange — committed clean, then the working file is deleted. The valve
        // never refuses an absent file (the removal is what git wants).
        const ctx = await seedAndStage({ 'a.txt': 'a' });
        await ctx.fs.rm(work(ctx, 'a.txt'));

        // Act
        const result = await rm(ctx, ['a.txt'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['a.txt']);
      });
    });
  });

  describe('Given HEAD resolves to a non-commit object', () => {
    describe('When rm runs the safety valve', () => {
      it('Then it throws UNEXPECTED_OBJECT_TYPE expected=commit', async () => {
        // Arrange — detach HEAD onto a blob oid, then stage a file so the valve
        // reads HEAD's tree and finds a non-commit there.
        const ctx = createMemoryContext();
        await seedRepo(ctx, {});
        const blobId = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('not-a-commit'),
          id: '' as ObjectId,
        });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${blobId}\n`);
        await ctx.fs.writeUtf8(work(ctx, 'a.txt'), 'a');
        await add(ctx, ['a.txt']);

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'UNEXPECTED_OBJECT_TYPE');

        // Assert
        if (err.data.code !== 'UNEXPECTED_OBJECT_TYPE') throw new Error('unexpected error shape');
        expect(err.data.expected).toBe('commit');
      });
    });
  });

  describe('Given resolving HEAD throws a non-REF_NOT_FOUND error (a ref cycle)', () => {
    describe('When rm runs the safety valve', () => {
      it('Then the error propagates rather than being swallowed as an unborn HEAD', async () => {
        // Arrange — a tracked file plus a HEAD → main → loop → main symref cycle, so
        // resolveRef('HEAD') throws REF_CYCLE_DETECTED (not REF_NOT_FOUND). The valve
        // must re-throw it, not treat it as an unborn HEAD.
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
        await add(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, 'ref: refs/heads/loop\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/loop`, 'ref: refs/heads/main\n');

        // Act
        const err = await expectError(() => rm(ctx, ['a.txt']), 'REF_CYCLE_DETECTED');

        // Assert — kills the catch's `{}` body and `true` condition mutants, which
        // would swallow the cycle error and mis-classify the file as staged.
        expect(err.data.code).toBe('REF_CYCLE_DETECTED');
      });
    });
  });

  describe('Given two paths refused as staged-only and local-only (no both)', () => {
    describe('When rm without an override', () => {
      it('Then staged-only takes precedence over local-only', async () => {
        // Arrange — `staged.txt` is staged-only; `local.txt` is local-only.
        const ctx = await seedAndStage({ 'staged.txt': 's1\n', 'local.txt': 'l1\n' });
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 's2\n');
        await add(ctx, ['staged.txt']);
        await ctx.fs.writeUtf8(work(ctx, 'local.txt'), 'l2\n');

        // Act — precedence is staged → local, so the staged refusal surfaces.
        const err = await expectError(() => rm(ctx, ['*.txt']), 'RM_STAGED_CHANGES');

        // Assert
        if (err.data.code !== 'RM_STAGED_CHANGES') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['staged.txt']);
        expect(await ctx.fs.exists(work(ctx, 'staged.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'local.txt'))).toBe(true);
      });
    });
  });

  describe('Given two paths refused in different categories (staged-only and both)', () => {
    describe('When rm without an override', () => {
      it('Then it throws by precedence (both wins) and removes nothing', async () => {
        // Arrange — `staged.txt` is staged-only; `both.txt` is staged + local.
        const ctx = await seedAndStage({ 'staged.txt': 's1\n', 'both.txt': 'b1\n' });
        await ctx.fs.writeUtf8(work(ctx, 'staged.txt'), 's2\n');
        await ctx.fs.writeUtf8(work(ctx, 'both.txt'), 'b2\n');
        await add(ctx, ['staged.txt', 'both.txt']);
        await ctx.fs.writeUtf8(work(ctx, 'both.txt'), 'b3\n');

        // Act — the strongest required override (both → -f only) surfaces first.
        const err = await expectError(() => rm(ctx, ['*.txt']), 'RM_STAGED_AND_LOCAL_CHANGES');

        // Assert — nothing removed; both files still present.
        if (err.data.code !== 'RM_STAGED_AND_LOCAL_CHANGES') {
          throw new Error('unexpected error shape');
        }
        expect(err.data.paths).toEqual(['both.txt']);
        expect(await ctx.fs.exists(work(ctx, 'staged.txt'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'both.txt'))).toBe(true);
      });
    });
  });
});

// ── Filter-aware safety valve ──────────────────────────────────────────────

describe('rm safety valve — clean filter re-application', () => {
  describe('Given a smudged-unmodified file under an active filter=myf and a command runner', () => {
    describe('When rm is called on the file (no force)', () => {
      it('Then the file is removed (safety valve treats it as unchanged, not locally modified)', async () => {
        // Arrange — seed with cleaned OID in HEAD; worktree holds smudged bytes
        const { ctx } = await seedFilterRepo('filtered.y', 'hello world\n');

        // Act — safety valve must NOT refuse; file should be removed
        const result = await rm(ctx, ['filtered.y']);

        // Assert — removed successfully; working file deleted from disk
        expect(result.removed).toEqual(['filtered.y']);
        expect(await ctx.fs.exists(work(ctx, 'filtered.y'))).toBe(false);
      });
    });
  });

  describe('Given a smudged-unmodified file under an active filter=myf but ctx.command is absent', () => {
    describe('When rm is called on the file (no force, no runner)', () => {
      it('Then rm refuses with RM_LOCAL_MODIFICATIONS (raw bytes differ from cleaned OID — regression guard)', async () => {
        // Arrange — build context WITHOUT command so raw-bytes path is taken
        const { ctx } = await seedFilterRepo('norun.y', 'hello world\n');
        const { command: _cmd, ...ctxWithoutCommand } = ctx;
        const noRunnerCtx: Context = ctxWithoutCommand;

        // Act — raw bytes differ from cleaned OID => spuriously modified => refuse
        let caught: unknown;
        try {
          await rm(noRunnerCtx, ['norun.y']);
        } catch (err) {
          caught = err;
        }

        // Assert — safety valve fires because raw path sees the smudged bytes as modified
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('RM_LOCAL_MODIFICATIONS');
      });
    });
  });
});

describe('rm stat cache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const SEED_MS = 1_700_000_000_000;

  describe('Given a stat-clean, non-racy tracked file', () => {
    describe('When rm classifies it', () => {
      it('Then the file is never read', async () => {
        // Arrange
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(SEED_MS);
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { 'a.txt': 'v1\n' } });
        vi.setSystemTime(SEED_MS + 2_000);
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'seed', author: AUTHOR });
        const path = work(ctx, 'a.txt');
        const originalRead = ctx.fs.read.bind(ctx.fs);
        const reads: string[] = [];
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
        const sut = rm;

        // Act
        await sut(spiedCtx, ['a.txt']);

        // Assert
        expect(reads).not.toContain(path);
      });
    });
  });
});

describe('rm core.fileMode policy', () => {
  const FROZEN_CLOCK_MS = 1_700_000_000_000;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const seedCommittedFile = async (config: string): Promise<Context> => {
    const ctx = createMemoryContext();
    await seedRepo(ctx, { workingTree: { 'a.txt': 'v1\n' } });
    await add(ctx, ['a.txt']);
    await commit(ctx, { message: 'seed', author: AUTHOR });
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
    invalidateConfigCache(ctx);
    withExecutableWorkFile(ctx);
    return ctx;
  };

  describe('Given a committed file differing only by a set exec bit and the default core.fileMode', () => {
    describe('When rm runs without an override', () => {
      it('Then it refuses with RM_LOCAL_MODIFICATIONS and keeps the entry', async () => {
        // Arrange
        const ctx = await seedCommittedFile('');
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['a.txt']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        if (err.data.code !== 'RM_LOCAL_MODIFICATIONS') throw new Error('unexpected error shape');
        expect(err.data.paths).toEqual(['a.txt']);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('a.txt');
      });
    });
  });

  describe('Given a committed file differing only by a set exec bit and core.fileMode = false', () => {
    describe('When rm runs without an override', () => {
      it('Then it removes the entry and the file', async () => {
        // Arrange
        const ctx = await seedCommittedFile('[core]\n\tfilemode = false\n');
        const sut = rm;

        // Act
        await sut(ctx, ['a.txt']);

        // Assert
        expect((await readIndex(ctx)).entries.map((e) => e.path)).not.toContain('a.txt');
        expect(await ctx.fs.exists(work(ctx, 'a.txt'))).toBe(false);
      });
    });
  });

  describe('Given one and then three tracked files', () => {
    describe('When rm runs over each', () => {
      it('Then core.fileMode reads do not grow with the entry count', async () => {
        // Arrange
        const sut = rm;
        const readsFor = async (count: number): Promise<number> => {
          // A frozen clock makes every entry racy in both runs, so the reads cannot depend on the second boundary.
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(FROZEN_CLOCK_MS);
          const ctx = createMemoryContext();
          const names = Array.from({ length: count }, (_, i) => `f${i}.txt`);
          await seedRepo(ctx, {
            workingTree: Object.fromEntries(names.map((name) => [name, 'v1\n'])),
          });
          await add(ctx, names);
          await commit(ctx, { message: 'seed', author: AUTHOR });
          const spy = vi.spyOn(trustMod, 'readExecutableBitTrust');
          await sut(ctx, names);
          const calls = spy.mock.calls.length;
          spy.mockRestore();
          return calls;
        };

        // Act
        const one = await readsFor(1);
        const three = await readsFor(3);

        // Assert
        expect(three).toBe(one);
      });
    });
  });
});

const LOSSY_NAME_BYTES = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
const LOSSY_VIEW = '\uFFFD.txt' as FilePath;

describe('rm on an index holding entries whose decoded paths collide', () => {
  describe('Given z, U and L in the index', () => {
    describe('When rm --cached removes z', () => {
      it('Then U and L both survive and L keeps its raw path bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await seedRepo(ctx, { workingTree: { z: 'z' } });
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/z`);
        const entryOf = async (path: FilePath, text: string): Promise<IndexEntry> => ({
          ...indexEntryFromStat(
            stat,
            FILE_MODE.REGULAR,
            await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) }),
            path,
          ),
          fileSize: 0,
        });
        const lossy: IndexEntry = {
          ...(await entryOf(LOSSY_VIEW, 'x')),
          pathBytes: LOSSY_NAME_BYTES,
        };
        const entries = [
          await entryOf('z' as FilePath, 'z'),
          await entryOf(LOSSY_VIEW, 'y'),
          lossy,
        ];
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(
            { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) },
            ctx,
          ),
        );
        const sut = rm;

        // Act
        const result = await sut(ctx, ['z'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['z']);
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.path)).toEqual([LOSSY_VIEW, LOSSY_VIEW]);
        expect(index.entries.map((e) => e.pathBytes)).toEqual([undefined, LOSSY_NAME_BYTES]);
      });
    });
  });
});

describe('rm of a directory holding a lossy entry beside a well-formed one', () => {
  const seedDirectory = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await seedRepo(ctx, { workingTree: { 'd/y': 'y' } });
    await ctx.fs.write(`${ctx.layout.workDir}/d/\uFFFD`, enc('twin'));
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/d/y`);
    const entryOf = async (path: string, text: string): Promise<IndexEntry> => ({
      ...indexEntryFromStat(
        stat,
        FILE_MODE.REGULAR,
        await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) }),
        path as FilePath,
      ),
      fileSize: 0,
    });
    const lossy: IndexEntry = {
      ...(await entryOf('d/\uFFFD', 'x')),
      pathBytes: Uint8Array.of(0x64, 0x2f, 0xff),
    };
    await ctx.fs.write(
      `${ctx.layout.gitDir}/index`,
      await serializeIndexFixtureAsync(
        {
          version: 2,
          entries: [await entryOf('d/y', 'y'), lossy],
          extensions: [],
          trailerSha: new Uint8Array(0),
        },
        ctx,
      ),
    );
    return ctx;
  };

  describe('Given d/y, a lossy d/\\xff and an untracked file at d/\uFFFD', () => {
    describe('When rm removes d recursively with force', () => {
      it('Then both entries leave the index, d/y is unlinked and d/\uFFFD stays', async () => {
        // Arrange
        const ctx = await seedDirectory();
        const sut = rm;

        // Act
        await sut(ctx, ['d'], { recursive: true, force: true });

        // Assert
        expect((await readIndex(ctx)).entries).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d/y`)).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d/\uFFFD`)).toBe(true);
      });
    });
  });

  describe('Given d/y and a lossy d/\\xff', () => {
    describe('When rm removes d recursively with cached', () => {
      it('Then both entries leave the index and nothing is unlinked', async () => {
        // Arrange
        const ctx = await seedDirectory();
        const sut = rm;

        // Act
        await sut(ctx, ['d'], { recursive: true, cached: true });

        // Assert
        expect((await readIndex(ctx)).entries).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d/y`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/d/\uFFFD`)).toBe(true);
      });
    });
  });
});

describe('rm pathspec matching against an index holding U and its lossy twin L', () => {
  const seedTwins = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await seedRepo(ctx, { workingTree: { z: 'z' } });
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/z`);
    const entryOf = async (path: FilePath, text: string): Promise<IndexEntry> => ({
      ...indexEntryFromStat(
        stat,
        FILE_MODE.REGULAR,
        await writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) }),
        path,
      ),
      fileSize: 0,
    });
    const lossy: IndexEntry = {
      ...(await entryOf(LOSSY_VIEW, 'x')),
      pathBytes: LOSSY_NAME_BYTES,
    };
    await ctx.fs.write(
      `${ctx.layout.gitDir}/index`,
      await serializeIndexFixtureAsync(
        {
          version: 2,
          entries: [await entryOf(LOSSY_VIEW, 'y'), lossy],
          extensions: [],
          trailerSha: new Uint8Array(0),
        },
        ctx,
      ),
    );
    return ctx;
  };

  describe.each([
    ['a U+FFFD literal', '�.txt'],
    ['a lone-surrogate literal', '\uDCFF.txt'],
  ])('Given %s naming the UTF-8 twin', (_title, spelling) => {
    describe('When rm --cached runs', () => {
      it('Then only the twin leaves the index and L keeps its raw bytes', async () => {
        // Arrange
        const ctx = await seedTwins();
        const sut = rm;

        // Act
        const result = await sut(ctx, [spelling], { cached: true, force: true });

        // Assert
        expect(result.removed).toEqual([LOSSY_VIEW]);
        const index = await readIndex(ctx);
        expect(index.entries.map((e) => e.pathBytes)).toEqual([LOSSY_NAME_BYTES]);
      });
    });
  });
});

describe('rm of a lossy entry and its U+FFFD twin both committed in HEAD', () => {
  const TWIN_BYTES = Uint8Array.of(0xef, 0xbf, 0xbd, 0x2e, 0x74, 0x78, 0x74);
  const committer: AuthorIdentity = {
    name: 'T',
    email: 't@x',
    timestamp: 1,
    timezoneOffset: '+0000',
  };

  const seedCommittedTwins = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await seedRepo(ctx, { workingTree: { z: 'z' } });
    await ctx.fs.write(`${ctx.layout.workDir}/${LOSSY_VIEW}`, enc('u'));
    const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${LOSSY_VIEW}`);
    const blob = (text: string): Promise<ObjectId> =>
      writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) });
    const lossyId = await blob('l');
    const twinId = await blob('u');
    const tree = await writeObject(ctx, {
      type: 'tree',
      id: '' as ObjectId,
      entries: [
        treeEntry(FILE_MODE.REGULAR, LOSSY_NAME_BYTES, lossyId),
        treeEntry(FILE_MODE.REGULAR, TWIN_BYTES, twinId),
      ],
    });
    const commitId = await writeObject(ctx, {
      type: 'commit',
      id: '' as ObjectId,
      data: {
        tree,
        parents: [],
        author: committer,
        committer,
        message: 'seed',
        extraHeaders: [],
      },
    });
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, `${commitId}\n`);
    const twin: IndexEntry = {
      ...indexEntryFromStat(stat, FILE_MODE.REGULAR, twinId, LOSSY_VIEW),
      fileSize: 1,
    };
    const lossy: IndexEntry = {
      ...indexEntryFromStat(stat, FILE_MODE.REGULAR, lossyId, LOSSY_VIEW),
      fileSize: 1,
      pathBytes: LOSSY_NAME_BYTES,
    };
    await ctx.fs.write(
      `${ctx.layout.gitDir}/index`,
      await serializeIndexFixtureAsync(
        {
          version: 2,
          entries: [twin, lossy],
          extensions: [],
          trailerSha: new Uint8Array(0),
        },
        ctx,
      ),
    );
    return ctx;
  };

  describe('Given both entries unchanged against HEAD and the twin clean on disk', () => {
    describe('When rm runs on a star pathspec', () => {
      it('Then both entries leave the index and only the twin is unlinked', async () => {
        // Arrange
        const ctx = await seedCommittedTwins();
        const sut = rm;

        // Act
        await sut(ctx, ['*.txt']);

        // Assert
        expect((await readIndex(ctx)).entries).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/${LOSSY_VIEW}`)).toBe(false);
      });
    });
  });
});

const SHA1_DIGEST = 20;

const CONFLICT_ROWS = [
  { path: 'a/f', text: 'f-base', stage: 1 },
  { path: 'a/f', text: 'f-ours', stage: 2 },
  { path: 'a/f', text: 'f-theirs', stage: 3 },
] as const;

const seedMergeConflict = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await seedRepo(ctx, { workingTree: { 'a/f': 'merged', b: 'b' } });
  await seedIndex(ctx, [...CONFLICT_ROWS, { path: 'b', text: 'b' }]);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);
  return ctx;
};

const recordedStages = async (
  ctx: Context,
): Promise<ReadonlyArray<readonly [string, ReadonlyArray<number>]>> => {
  const reuc = (await indexExtensionsOf(ctx)).get('REUC');
  if (reuc === undefined) return [];
  const records = parseResolveUndo(reuc, SHA1_DIGEST) ?? [];
  return records.map((record) => [record.path, record.stages.map(({ stage }) => stage)]);
};

describe('Given an unrelated conflicted path c and a clean b', () => {
  describe('When rm removes b', () => {
    it('Then the three stages of c survive', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { workingTree: { b: 'b', c: 'merged' } });
      await seedIndex(ctx, [
        { path: 'b', text: 'b' },
        { path: 'c', text: 'c-base', stage: 1 },
        { path: 'c', text: 'c-ours', stage: 2 },
        { path: 'c', text: 'c-theirs', stage: 3 },
      ]);
      const before = (await stagesOf(ctx)).filter((line) => line.startsWith('c@'));
      const sut = rm;

      // Act
      await sut(ctx, ['b'], { force: true });
      const result = await stagesOf(ctx);

      // Assert
      expect(before).toHaveLength(3);
      expect(result).toEqual(before);
    });
  });
});

describe('Given a merge stopped on a conflicted a/f', () => {
  describe.each([
    { title: 'rm', opts: {} },
    { title: 'rm --cached', opts: { cached: true } },
  ])('When $title removes a/f', ({ opts }) => {
    it('Then a/f leaves the index and REUC records its stages 1, 2 and 3', async () => {
      // Arrange
      const ctx = await seedMergeConflict();
      const sut = rm;

      // Act
      const result = await sut(ctx, ['a/f'], opts);

      // Assert
      expect(result.removed).toEqual(['a/f']);
      expect((await stagesOf(ctx)).map((line) => line.split(':')[0])).toEqual(['b@0']);
      expect(await recordedStages(ctx)).toEqual([['a/f', [1, 2, 3]]]);
    });
  });
});

describe('Given a merge stopped on a conflicted a/f and a merged b', () => {
  describe('When rm removes a/f and b together', () => {
    it('Then REUC records the stages of a/f only', async () => {
      // Arrange
      const ctx = await seedMergeConflict();
      const sut = rm;

      // Act
      const result = await sut(ctx, ['a/f', 'b'], { force: true });

      // Assert
      expect(result.removed).toEqual(['a/f', 'b']);
      expect(await recordedStages(ctx)).toEqual([['a/f', [1, 2, 3]]]);
    });
  });
});

describe('Given a tracked backslash-named file a\\b beside a tracked ab', () => {
  describe.each([
    { label: 'an escaped backslash', spec: 'a\\\\b' },
    { label: 'question marks', spec: 'a??' },
  ])('When rm force-removes it with $label', ({ spec }) => {
    it('Then only the backslash-named file leaves the index and the working tree', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await seedRepo(ctx, { workingTree: { 'a\\b': 'x\n', ab: 'y\n' } });
      await add(ctx, ['.']);
      await commit(ctx, { message: 'seed', author: AUTHOR });
      const sut = rm;

      // Act
      const result = await sut(ctx, [spec], { force: true });

      // Assert
      expect(result.removed).toEqual(['a\\b']);
      expect(await ctx.fs.exists(work(ctx, 'a\\b'))).toBe(false);
      expect(await ctx.fs.exists(work(ctx, 'ab'))).toBe(true);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['ab']);
    });
  });
});

/** A committed superproject whose gitlink `sub` records the HEAD of a real, clean submodule holding `u`. */
const withCommittedSubmodule = async (): Promise<{ ctx: Context; child: Context }> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(work(ctx, 'k'), 'k\n');
  await seedIndex(ctx, [{ path: 'k', text: 'k\n' }]);
  const child = deriveGitlinkContext(ctx, `${ctx.layout.gitDir}/modules/sub`, 'sub' as FilePath);
  await init(child);
  await ctx.fs.writeUtf8(work(ctx, 'sub/.git'), 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.writeUtf8(work(ctx, 'sub/u'), 'u\n');
  await seedIndex(child, [{ path: 'u', text: 'u\n' }]);
  const { id } = await commit(child, { message: 'child', author: AUTHOR });
  await seedIndex(ctx, [
    { path: 'k', text: 'k\n' },
    { path: 'sub', text: 'recorded\n', mode: FILE_MODE.GITLINK },
  ]);
  const index = await readIndex(ctx);
  const entries = index.entries.map((e) => (e.path === 'sub' ? { ...e, id } : e));
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries, extensions: [] }, ctx),
  );
  invalidateIndexCache(ctx);
  await commit(ctx, { message: 'record', author: AUTHOR });
  return { ctx, child };
};

describe('Given an unmoved submodule whose checkout has an edited tracked file', () => {
  describe('When rm names the submodule', () => {
    it('Then RM_LOCAL_MODIFICATIONS names it', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, 'sub/u'), 'edited\n');
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

      // Assert
      expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
    });
  });
});

const emptySubmoduleDirectory = async (ctx: Context): Promise<void> => {
  await ctx.fs.rm(work(ctx, 'sub/.git'));
  await ctx.fs.rm(work(ctx, 'sub/u'));
  await ctx.fs.rm(work(ctx, 'sub'));
};

const GITMODULES_IGNORING_ALL = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n\tignore = all\n';
const OVERSIZED_GITFILE_BYTES = (1 << 20) + 1;

describe.each([
  {
    given: 'an untracked file in a submodule configured ignore = all',
    arrange: async (ctx: Context) => {
      await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_IGNORING_ALL);
      await ctx.fs.writeUtf8(work(ctx, 'sub/n'), 'n\n');
    },
  },
  {
    given: 'a submodule whose checkout moved off the recorded commit',
    arrange: async (ctx: Context, child: Context) => {
      await ctx.fs.writeUtf8(work(ctx, 'sub/v'), 'v\n');
      await seedIndex(child, [
        { path: 'u', text: 'u\n' },
        { path: 'v', text: 'v\n' },
      ]);
      await commit(child, { message: 'advance', author: AUTHOR });
    },
  },
  {
    given: 'a file in place of the submodule',
    arrange: async (ctx: Context) => {
      await emptySubmoduleDirectory(ctx);
      await ctx.fs.writeUtf8(work(ctx, 'sub'), 'plain\n');
    },
  },
])('Given $given', ({ arrange }) => {
  describe('When rm names the submodule', () => {
    it('Then RM_LOCAL_MODIFICATIONS names it', async () => {
      // Arrange
      const { ctx, child } = await withCommittedSubmodule();
      await arrange(ctx, child);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

      // Assert
      expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
    });
  });
});

describe.each([
  {
    given: 'a submodule whose .git is a gitfile past the size git reads',
    gitfile: 'x'.repeat(OVERSIZED_GITFILE_BYTES),
    expected: { code: 'GITFILE_TOO_LARGE', path: 'sub/.git' },
  },
  {
    given: 'a submodule whose .git is a gitfile that is not a pointer',
    gitfile: 'garbage\n',
    expected: { code: 'NOT_A_REPOSITORY', path: 'sub/.git' },
  },
])('Given $given', ({ gitfile, expected }) => {
  describe('When rm names the submodule', () => {
    it('Then the dying gitfile reader refuses', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, 'sub/.git'), gitfile);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), expected.code);

      // Assert
      expect(err.data).toEqual(expected);
    });
  });
});

describe('Given a symlink in place of the submodule', () => {
  describe('When rm names the submodule', () => {
    it('Then SUBMODULE_PATH_IS_SYMLINK names it', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await emptySubmoduleDirectory(ctx);
      await ctx.fs.symlink('k', work(ctx, 'sub'));
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'SUBMODULE_PATH_IS_SYMLINK');

      // Assert
      expect(err.data).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'sub' });
    });
  });
});

describe('Given an unmoved submodule whose checkout has an edited tracked file', () => {
  describe('When rm keeps the working tree with cached', () => {
    it('Then the gitlink leaves the index without a refusal', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, 'sub/u'), 'edited\n');
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub'], { cached: true });

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['k']);
    });
  });
});

describe('Given a clean submodule whose checkout is a gitfile', () => {
  describe('When rm names the submodule', () => {
    it('Then the directory goes, the index forgets it and the absorbed module stays', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['k']);
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
    });
  });
});

describe('Given a submodule whose checkout moved off the recorded commit', () => {
  describe('When rm forces the removal', () => {
    it('Then the directory goes and the index forgets it', async () => {
      // Arrange
      const { ctx, child } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, 'sub/v'), 'v\n');
      await seedIndex(child, [
        { path: 'u', text: 'u\n' },
        { path: 'v', text: 'v\n' },
      ]);
      await commit(child, { message: 'advance', author: AUTHOR });
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub'], { force: true });

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['k']);
    });
  });
});

describe('Given a submodule whose directory is absent from the work tree', () => {
  describe('When rm names the submodule', () => {
    it('Then the index forgets it without touching the disk', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await emptySubmoduleDirectory(ctx);
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['k']);
    });
  });
});

const GITMODULES_SUB = '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n';
const GITMODULES_SUB2 = '[submodule "sub2"]\n\tpath = sub2\n\turl = ../up\n';

/** The committed submodule fixture with a staged `.gitmodules` holding `text`. */
const withStagedGitmodules = async (text: string): Promise<{ ctx: Context; child: Context }> => {
  const fixture = await withCommittedSubmodule();
  await fixture.ctx.fs.writeUtf8(work(fixture.ctx, '.gitmodules'), text);
  await add(fixture.ctx, ['.gitmodules']);
  return fixture;
};

const blobIdOf = (ctx: Context, text: string): Promise<ObjectId> =>
  writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: enc(text) }) as Promise<ObjectId>;

const indexIdOf = async (ctx: Context, path: string): Promise<ObjectId | undefined> =>
  (await readIndex(ctx)).entries.find((e) => e.path === path)?.id;

/** Records the staged entry at `path` as executable, whatever stands on disk. */
const stageAsExecutable = async (ctx: Context, path: string): Promise<void> => {
  const index = await readIndex(ctx);
  const entries = index.entries.map((e) =>
    e.path === path ? { ...e, mode: FILE_MODE.EXECUTABLE } : e,
  );
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries }, ctx),
  );
};

describe('Given core.fileMode = false and a .gitmodules staged as executable', () => {
  describe('When rm names the submodule', () => {
    it('Then the edited .gitmodules stays executable in the index', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_SUB2);
      await stageAsExecutable(ctx, '.gitmodules');
      await updateConfigEntries(ctx, [{ section: 'core', key: 'filemode', value: 'false' }]);
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      const staged = (await readIndex(ctx)).entries.find((e) => e.path === '.gitmodules');
      expect(staged?.mode).toBe(FILE_MODE.EXECUTABLE);
      expect(staged?.id).toBe(await blobIdOf(ctx, GITMODULES_SUB2));
    });
  });
});

describe('Given core.fileMode = false and an executable entry before a plain .gitmodules', () => {
  describe('When rm names the submodule', () => {
    it('Then the edited .gitmodules stays a plain file in the index', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_SUB2);
      await ctx.fs.writeUtf8(work(ctx, '.a'), 'a\n');
      await add(ctx, ['.a']);
      await stageAsExecutable(ctx, '.a');
      await updateConfigEntries(ctx, [{ section: 'core', key: 'filemode', value: 'false' }]);
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      const { entries } = await readIndex(ctx);
      expect(entries.map(({ path, mode }) => [path, mode])).toEqual([
        ['.a', FILE_MODE.EXECUTABLE],
        ['.gitmodules', FILE_MODE.REGULAR],
        ['k', FILE_MODE.REGULAR],
      ]);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(await blobIdOf(ctx, GITMODULES_SUB2));
    });
  });
});

describe('Given a clean submodule named in the staged .gitmodules', () => {
  describe('When rm names the submodule', () => {
    it('Then its section leaves .gitmodules and the new text is staged', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      const text = await ctx.fs.readUtf8(work(ctx, '.gitmodules'));
      expect(text).not.toContain('[submodule "sub"]');
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(await blobIdOf(ctx, text));
    });
  });
});

describe('Given a clean submodule named in the staged .gitmodules', () => {
  describe('When rm keeps the working tree with cached', () => {
    it('Then .gitmodules, its index entry and the directory stay', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      const before = await indexIdOf(ctx, '.gitmodules');
      const sut = rm;

      // Act
      await sut(ctx, ['sub'], { cached: true });

      // Assert
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(before);
      expect(await ctx.fs.exists(work(ctx, 'sub/u'))).toBe(true);
    });
  });
});

describe('Given an update mode git refuses in a staged .gitmodules the work tree lacks', () => {
  describe('When rm names the submodule', () => {
    it('Then it is removed, and the staged file stays', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(`${GITMODULES_SUB}\tupdate = bogus\n`);
      await ctx.fs.rm(work(ctx, '.gitmodules'));
      const before = await indexIdOf(ctx, '.gitmodules');
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(before);
    });
  });
});

describe('Given two sections in the staged .gitmodules', () => {
  describe('When rm names the first submodule', () => {
    it('Then the other section survives byte for byte', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_SUB2);
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB2);
    });
  });
});

describe('Given a staged .gitmodules with no section for the submodule', () => {
  describe('When rm names the submodule', () => {
    it('Then .gitmodules and its index entry are left alone', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB2);
      const before = await indexIdOf(ctx, '.gitmodules');
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB2);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(before);
    });
  });
});

const GITMODULES_EDITED = `${GITMODULES_SUB}# unstaged\n`;

describe.each([
  { options: {}, label: 'default options' },
  { options: { cached: true }, label: 'cached' },
  { options: { force: true }, label: 'force' },
])('Given a .gitmodules edited after it was staged ($label)', ({ options }) => {
  describe('When rm names the submodule', () => {
    it('Then GITMODULES_NOT_STAGED refuses and nothing changes', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_EDITED);
      const before = (await readIndex(ctx)).entries.map((e) => `${e.path}:${e.id}`);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub'], options), 'GITMODULES_NOT_STAGED');

      // Assert
      expect(err.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      expect(await ctx.fs.exists(work(ctx, 'sub/u'))).toBe(true);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_EDITED);
      expect((await readIndex(ctx)).entries.map((e) => `${e.path}:${e.id}`)).toEqual(before);
    });
  });
});

describe('Given a .gitmodules rewritten with the staged bytes', () => {
  describe('When rm names the submodule', () => {
    it('Then the removal proceeds and the section leaves', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_SUB);
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe('');
    });
  });
});

describe('Given a .gitmodules deleted from the work tree after it was staged', () => {
  describe('When rm names the submodule', () => {
    it('Then the removal proceeds and stages nothing for .gitmodules', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      await ctx.fs.rm(work(ctx, '.gitmodules'));
      const before = await indexIdOf(ctx, '.gitmodules');
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.exists(work(ctx, '.gitmodules'))).toBe(false);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(before);
    });
  });
});

/** Turn the fixture's gitfile submodule into one that carries its repository in `sub/.git`. */
const embedSubmoduleRepository = async (ctx: Context): Promise<void> => {
  await ctx.fs.rm(work(ctx, 'sub/.git'));
  await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, work(ctx, 'sub/.git'));
};

describe('Given a clean submodule that carries its repository in sub/.git', () => {
  describe('When rm names the submodule', () => {
    it('Then the repository moves to .git/modules/sub with core.worktree set', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      await embedSubmoduleRepository(ctx);
      const headBytes = await ctx.fs.readUtf8(work(ctx, 'sub/.git/HEAD'));
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/config`)).toContain(
        'worktree = ../../../sub',
      );
    });
  });
});

describe('Given an embedded repository whose .gitmodules name differs from its path', () => {
  describe('When rm names the submodule', () => {
    it('Then the repository lands under the name with a core.worktree that climbs to the path', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(
        '[submodule "mod"]\n\tpath = sub\n\turl = ../up\n',
      );
      await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, `${ctx.layout.gitDir}/modules/mod`);
      await ctx.fs.rm(work(ctx, 'sub/.git'));
      await ctx.fs.rename(`${ctx.layout.gitDir}/modules/mod`, work(ctx, 'sub/.git'));
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/mod/HEAD`)).toBe(true);
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/mod/config`)).toContain(
        'worktree = ../../../sub',
      );
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub`)).toBe(false);
    });
  });
});

describe('Given an embedded repository and a populated .git/modules/<name>', () => {
  describe('When rm names the submodule', () => {
    it('Then DIRECTORY_NOT_EMPTY refuses and the embedded repository stays', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      await embedSubmoduleRepository(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/sub/occupied`, 'x');
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'DIRECTORY_NOT_EMPTY');

      // Assert
      expect(err.data).toMatchObject({ code: 'DIRECTORY_NOT_EMPTY' });
      expect(await ctx.fs.exists(work(ctx, 'sub/.git/HEAD'))).toBe(true);
      expect((await readIndex(ctx)).entries.map((e) => e.path)).toContain('sub');
    });
  });
});

describe('Given a deinitialised submodule whose directory is empty', () => {
  describe('When rm names the submodule', () => {
    it('Then the empty directory goes with the index entry', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await emptySubmoduleDirectory(ctx);
      await ctx.fs.mkdir(work(ctx, 'sub'));
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
    });
  });
});

const NAMELESS_REFUSAL_CODE = 'SUBMODULE_NAME_NOT_FOUND';

describe('Given an embedded repository whose path no .gitmodules row names', () => {
  describe('When rm names the submodule', () => {
    it('Then SUBMODULE_NAME_NOT_FOUND refuses and nothing changes', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await embedSubmoduleRepository(ctx);
      const before = (await readIndex(ctx)).entries.map((e) => `${e.path}:${e.id}`);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), NAMELESS_REFUSAL_CODE);

      // Assert
      expect(err.data).toEqual({ code: NAMELESS_REFUSAL_CODE, path: 'sub' });
      expect(await ctx.fs.exists(work(ctx, 'sub/.git/HEAD'))).toBe(true);
      expect(await ctx.fs.exists(work(ctx, '.gitmodules'))).toBe(false);
      expect((await readIndex(ctx)).entries.map((e) => `${e.path}:${e.id}`)).toEqual(before);
    });
  });
});

describe('Given an unnamed embedded repository', () => {
  describe('When rm keeps the working tree with cached', () => {
    it('Then the gitlink leaves the index without a refusal', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await embedSubmoduleRepository(ctx);
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub'], { cached: true });

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(await ctx.fs.exists(work(ctx, 'sub/.git/HEAD'))).toBe(true);
    });
  });
});

describe('Given an embedded repository removed from a linked worktree', () => {
  describe('When rm names the submodule', () => {
    it('Then core.worktree climbs from the worktree admin directory to the worktree path', async () => {
      // Arrange
      const { ctx: main } = await withStagedGitmodules(GITMODULES_SUB);
      await embedSubmoduleRepository(main);
      const root = main.layout.workDir as string;
      const linkedDir = `${main.layout.gitDir}/worktrees/wt`;
      await main.fs.mkdir(linkedDir);
      await main.fs.mkdir(`${root}/wt`);
      await main.fs.write(`${linkedDir}/HEAD`, await main.fs.read(`${main.layout.gitDir}/HEAD`));
      await main.fs.write(`${linkedDir}/index`, await main.fs.read(`${main.layout.gitDir}/index`));
      await main.fs.write(`${root}/wt/.gitmodules`, await main.fs.read(`${root}/.gitmodules`));
      await main.fs.writeUtf8(`${linkedDir}/commondir`, '../..\n');
      await main.fs.writeUtf8(`${linkedDir}/gitdir`, `${root}/wt/.git\n`);
      await main.fs.rename(work(main, 'sub'), `${root}/wt/sub`);
      const ctx: Context = {
        ...main,
        layout: {
          ...main.layout,
          gitDir: linkedDir,
          commonDir: main.layout.gitDir,
          workDir: `${root}/wt`,
        },
      };
      const sut = rm;

      // Act
      await sut(ctx, ['sub'], { cached: false, force: true });

      // Assert
      expect(await ctx.fs.readUtf8(`${linkedDir}/modules/sub/config`)).toContain(
        'worktree = ../../../../../wt/sub',
      );
    });
  });
});

/** Clone the staged `.gitmodules` entry into stages 1, 2 and 3, as a merge conflict leaves it. */
const unmergeGitmodules = async (ctx: Context): Promise<void> => {
  const index = await readIndex(ctx);
  const staged = index.entries.find((e) => e.path === '.gitmodules');
  if (staged === undefined) throw new Error('no staged .gitmodules');
  const entries = [
    ...index.entries.filter((e) => e.path !== '.gitmodules'),
    ...([1, 2, 3] as const).map((stage) => ({ ...staged, flags: { ...staged.flags, stage } })),
  ];
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync({ ...index, entries, extensions: [] }, ctx),
  );
  invalidateIndexCache(ctx);
};

const indexPaths = async (ctx: Context): Promise<string[]> =>
  (await readIndex(ctx)).entries.map((e) => `${e.path}@${e.flags.stage}`);

describe('rm judging a submodule as git does', () => {
  describe('Given a populated submodule directory that lost its .git', () => {
    describe('When rm names the submodule', () => {
      it('Then RM_LOCAL_MODIFICATIONS names it and the user file stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rm(workPath(ctx, 'sub/.git'));
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
        expect(await ctx.fs.exists(workPath(ctx, 'sub/u'))).toBe(true);
      });
    });
  });

  describe('Given an embedded repository and a staged move of the gitlink', () => {
    describe('When rm keeps the working tree with cached', () => {
      it('Then it refuses the staged and local changes together and the entry stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        const embedded = deriveGitlinkContext(ctx, workPath(ctx, 'sub/.git'), 'sub' as FilePath);
        await advanceSubmodule(ctx, embedded);
        await add(ctx, ['sub']);
        const sut = rm;

        // Act
        const err = await expectError(
          () => sut(ctx, ['sub'], { cached: true }),
          'RM_STAGED_AND_LOCAL_CHANGES',
        );

        // Assert
        expect(err.data).toEqual(rmStagedAndLocalChanges(['sub' as FilePath]).data);
        expect(await indexPaths(ctx)).toContain('sub@0');
      });
    });
  });

  describe('Given a symbolic link in place of the submodule', () => {
    describe('When rm keeps the working tree with cached', () => {
      it('Then the entry leaves the index and the link stays', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, 'c'));
        await ctx.fs.symlink('c', workPath(ctx, 'sub'));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await indexPaths(ctx)).toEqual(['k@0']);
        expect((await ctx.fs.lstat(workPath(ctx, 'sub'))).isSymbolicLink).toBe(true);
      });
    });

    describe('When rm forces the removal', () => {
      it('Then it refuses the link before absorbing anything', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.rename(workPath(ctx, 'sub'), workPath(ctx, 'c'));
        await ctx.fs.symlink('c', workPath(ctx, 'sub'));
        const sut = rm;

        // Act
        const err = await expectError(
          () => sut(ctx, ['sub'], { force: true }),
          'SUBMODULE_PATH_IS_SYMLINK',
        );

        // Assert
        expect(err.data).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'sub' });
        expect((await ctx.fs.lstat(workPath(ctx, 'c/.git'))).isFile).toBe(true);
        expect(await indexPaths(ctx)).toContain('sub@0');
      });
    });
  });

  describe('Given a submodule below a symlinked leading directory', () => {
    const symlinkedParent = async () => {
      const fixture = await withSubmodule('a/sub', 'sub');
      await fixture.ctx.fs.rename(workPath(fixture.ctx, 'a'), workPath(fixture.ctx, 'c'));
      await fixture.ctx.fs.symlink('c', workPath(fixture.ctx, 'a'));
      return fixture.ctx;
    };

    describe('When rm names the submodule', () => {
      it('Then it refuses naming the component and the target stays', async () => {
        // Arrange
        const ctx = await symlinkedParent();
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['a/sub']), 'SUBMODULE_PATH_IS_SYMLINK');

        // Assert
        expect(err.data).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: 'a/sub',
          component: 'a',
        });
        expect(await ctx.fs.exists(workPath(ctx, 'c/sub/u'))).toBe(true);
        expect(await indexPaths(ctx)).toContain('a/sub@0');
      });
    });

    describe('When rm keeps the working tree with cached', () => {
      it('Then it refuses the same way', async () => {
        // Arrange
        const ctx = await symlinkedParent();
        const sut = rm;

        // Act
        const err = await expectError(
          () => sut(ctx, ['a/sub'], { cached: true }),
          'SUBMODULE_PATH_IS_SYMLINK',
        );

        // Assert
        expect(err.data).toEqual({
          code: 'SUBMODULE_PATH_IS_SYMLINK',
          path: 'a/sub',
          component: 'a',
        });
      });
    });

    describe('When rm forces an index-only removal', () => {
      it('Then the entry leaves the index and the disk is untouched', async () => {
        // Arrange
        const ctx = await symlinkedParent();
        const sut = rm;

        // Act
        const result = await sut(ctx, ['a/sub'], { cached: true, force: true });

        // Assert
        expect(result.removed).toEqual(['a/sub']);
        expect(await indexPaths(ctx)).toEqual(['k@0']);
        expect(await ctx.fs.exists(workPath(ctx, 'c/sub/u'))).toBe(true);
      });
    });
  });

  describe('Given an embedded repository named in .gitmodules with an edited file', () => {
    describe('When rm names the submodule', () => {
      it('Then it refuses the local modification once the repository is absorbed', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), GITMODULES_SUB);
        await ctx.fs.writeUtf8(workPath(ctx, 'sub/u'), 'edited\n');
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
        expect(await ctx.fs.readUtf8(workPath(ctx, 'sub/.git'))).toBe(
          'gitdir: ../.git/modules/sub\n',
        );
      });
    });
  });

  describe('Given an embedded repository with an edited file and no .gitmodules name', () => {
    describe('When rm names the submodule', () => {
      it('Then the missing name refuses before the local modification is judged', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.writeUtf8(workPath(ctx, 'sub/u'), 'edited\n');
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'SUBMODULE_NAME_NOT_FOUND');

        // Assert
        expect(err.data).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'sub' });
      });
    });
  });

  describe('Given an edited submodule and an unstaged .gitmodules edit', () => {
    describe('When rm names the submodule', () => {
      it('Then the unstaged .gitmodules refuses before the local modification is judged', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await ctx.fs.writeUtf8(work(ctx, 'sub/u'), 'edited\n');
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), `${GITMODULES_SUB}# edited\n`);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'GITMODULES_NOT_STAGED');

        // Assert
        expect(err.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
      });
    });
  });

  describe('Given a tracked file and an embedded repository whose modules entry is occupied', () => {
    describe('When rm names both', () => {
      it('Then DIRECTORY_NOT_EMPTY refuses with the file still tracked and on disk', async () => {
        // Arrange
        const { ctx } = await withSubmodule('sub', 's');
        await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/s`);
        await init(
          deriveGitlinkContext(ctx, `${ctx.layout.gitDir}/modules/s`, 'other' as FilePath),
        );
        await ctx.fs.writeUtf8(
          workPath(ctx, '.gitmodules'),
          '[submodule "s"]\n\tpath = sub\n\turl = ../up\n',
        );
        const sut = rm;

        // Act
        await expectError(() => sut(ctx, ['k', 'sub']), 'DIRECTORY_NOT_EMPTY');

        // Assert
        expect(await ctx.fs.exists(workPath(ctx, 'k'))).toBe(true);
        expect(await indexPaths(ctx)).toEqual(['k@0', 'sub@0']);
      });
    });
  });

  describe('Given .gitmodules unmerged in the index', () => {
    describe('When rm names the submodule', () => {
      it('Then GITMODULES_UNMERGED refuses once the directory is gone, the index untouched', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await unmergeGitmodules(ctx);
        const before = await indexPaths(ctx);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'GITMODULES_UNMERGED');

        // Assert
        expect(err.data).toEqual({ code: 'GITMODULES_UNMERGED' });
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
        expect(await indexPaths(ctx)).toEqual(before);
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB);
      });
    });
  });

  describe('Given a gitfile submodule holding a nested embedded repository', () => {
    describe('When rm names the submodule', () => {
      it('Then the nested repository moves under the submodule modules directory before the removal', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNestedSubmodule(fixture);
        const { ctx } = fixture;
        await embedRepository(ctx, 'sub/in', nested.layout.gitDir);
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), GITMODULES_SUB);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/modules/in/HEAD`)).toBe(true);
        expect(await ctx.fs.exists(workPath(ctx, 'sub'))).toBe(false);
      });
    });
  });

  describe('Given an embedded repository whose module name climbs into another module', () => {
    describe('When rm names the submodule', () => {
      it('Then it refuses naming the enclosing module and removes nothing', async () => {
        // Arrange
        const { ctx } = await withSubmodule('sub', 'a');
        await embedRepository(ctx, 'sub', `${ctx.layout.gitDir}/modules/a`);
        await init(
          deriveGitlinkContext(ctx, `${ctx.layout.gitDir}/modules/a`, 'other' as FilePath),
        );
        await ctx.fs.writeUtf8(
          workPath(ctx, '.gitmodules'),
          '[submodule "a/b"]\n\tpath = sub\n\turl = ../up\n',
        );
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'SUBMODULE_GIT_DIR_NESTED');

        // Assert
        expect(err.data).toEqual({ code: 'SUBMODULE_GIT_DIR_NESTED', name: 'a/b', inside: 'a' });
        expect(await ctx.fs.exists(workPath(ctx, 'sub/u'))).toBe(true);
        expect(await indexPaths(ctx)).toEqual(['k@0', 'sub@0']);
      });
    });
  });

  describe('Given a nested submodule the checkout ignores entirely, moved off its recorded commit', () => {
    describe('When rm names the submodule', () => {
      it('Then RM_LOCAL_MODIFICATIONS names it, the checkout ignore mode notwithstanding', async () => {
        // Arrange
        const fixture = await withSubmodule();
        const nested = await withNestedSubmodule(fixture, {
          gitmodules: '[submodule "in"]\n\tpath = in\n\turl = ../up\n\tignore = all\n',
        });
        const { ctx } = fixture;
        await advanceSubmodule(ctx, nested, 'sub/in');
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
      });
    });
  });

  describe('Given a dirty working .gitmodules and a tracked regular file', () => {
    describe('When rm names the file', () => {
      it('Then the file goes and .gitmodules is left as it was', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        const dirty = `${GITMODULES_SUB}# edited\n`;
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), dirty);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['k']);

        // Assert
        expect(result.removed).toEqual(['k']);
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(dirty);
      });
    });
  });

  describe('Given a working .gitmodules past the bound git reads', () => {
    describe('When rm names the submodule', () => {
      it('Then WORKING_TREE_FILE_TOO_LARGE refuses before anything is read', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), 'x'.repeat(MAX_GITMODULES_BYTES + 1));
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'WORKING_TREE_FILE_TOO_LARGE');

        // Assert
        expect(err.data).toMatchObject({
          code: 'WORKING_TREE_FILE_TOO_LARGE',
          size: MAX_GITMODULES_BYTES + 1,
        });
      });
    });
  });
});

describe('rm reading .gitmodules as git does', () => {
  const GITMODULES_NAMED = '[submodule "named"]\n\tpath = sub\n\turl = ../up\n';

  describe('Given .gitmodules unmerged in the index and absent from the work tree', () => {
    describe('When rm names the submodule', () => {
      it('Then the submodule goes and nothing refuses: git edits no file it cannot find', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await unmergeGitmodules(ctx);
        await ctx.fs.rm(work(ctx, '.gitmodules'));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
        expect(await indexPaths(ctx)).toEqual([
          '.gitmodules@1',
          '.gitmodules@2',
          '.gitmodules@3',
          'k@0',
        ]);
      });
    });
  });

  describe('Given .gitmodules unmerged in the index and a submodule carrying its repository in sub/.git', () => {
    describe('When rm names the submodule', () => {
      it('Then SUBMODULE_NAME_NOT_FOUND refuses before anything moves: git reads no row from an unmerged .gitmodules', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await embedSubmoduleRepository(ctx);
        await unmergeGitmodules(ctx);
        const before = await indexPaths(ctx);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'SUBMODULE_NAME_NOT_FOUND');

        // Assert
        expect(err.data).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'sub' });
        expect(await ctx.fs.exists(work(ctx, 'sub/.git/HEAD'))).toBe(true);
        expect(await indexPaths(ctx)).toEqual(before);
      });
    });
  });

  describe('Given .gitmodules unmerged in the index and present in the work tree', () => {
    describe('When rm names a regular file and the submodule', () => {
      it('Then both leave the work tree in index order and GITMODULES_UNMERGED refuses after the submodule, the index untouched', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await unmergeGitmodules(ctx);
        const before = await indexPaths(ctx);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['k', 'sub']), 'GITMODULES_UNMERGED');

        // Assert
        expect(err.data).toEqual({ code: 'GITMODULES_UNMERGED' });
        expect(await ctx.fs.exists(work(ctx, 'k'))).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
        expect(await indexPaths(ctx)).toEqual(before);
      });
    });
  });

  describe('Given .gitmodules unmerged in the index', () => {
    describe('When rm names a regular file', () => {
      it('Then the file goes and nothing refuses', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await unmergeGitmodules(ctx);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['k']);

        // Assert
        expect(result.removed).toEqual(['k']);
        expect(await ctx.fs.exists(work(ctx, 'k'))).toBe(false);
      });
    });
  });

  describe('Given a working .gitmodules past the bound git reads', () => {
    describe('When rm names the submodule with cached', () => {
      it('Then only the index entry goes: git reads no .gitmodules for an index-only removal', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        const oversized = 'x'.repeat(MAX_GITMODULES_BYTES + 1);
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), oversized);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub'], { cached: true });

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await indexPaths(ctx)).toEqual(['k@0']);
        expect(await ctx.fs.exists(work(ctx, 'sub/u'))).toBe(true);
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(oversized);
      });
    });

    describe('When rm names a regular file', () => {
      it('Then the file goes: .gitmodules is read only for a submodule', async () => {
        // Arrange
        const { ctx } = await withSubmodule();
        await ctx.fs.writeUtf8(workPath(ctx, '.gitmodules'), 'x'.repeat(MAX_GITMODULES_BYTES + 1));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['k']);

        // Assert
        expect(result.removed).toEqual(['k']);
      });
    });
  });

  describe('Given .gitmodules naming the submodule in HEAD only, and a submodule carrying its repository in sub/.git', () => {
    describe('When rm names the submodule', () => {
      it('Then the repository moves under the HEAD name: git falls back to HEAD:.gitmodules', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_NAMED);
        await commit(ctx, { message: 'name', author: AUTHOR });
        await rm(ctx, ['.gitmodules']);
        await embedSubmoduleRepository(ctx);
        const headBytes = await ctx.fs.readUtf8(work(ctx, 'sub/.git/HEAD'));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/named/HEAD`)).toBe(headBytes);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      });
    });
  });
});

describe('rm absorbing a submodule whose .git is no gitfile', () => {
  describe('Given a submodule whose .git is a directory holding no repository and no .gitmodules row', () => {
    describe('When rm names the submodule, forced', () => {
      it('Then SUBMODULE_NAME_NOT_FOUND refuses and the user file stays', async () => {
        // Arrange
        const { ctx } = await withCommittedSubmodule();
        await ctx.fs.rmRecursive(`${ctx.layout.gitDir}/modules/sub`);
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        await ctx.fs.mkdir(work(ctx, 'sub/.git'));
        const sut = rm;

        // Act
        const err = await expectError(
          () => sut(ctx, ['sub'], { force: true }),
          'SUBMODULE_NAME_NOT_FOUND',
        );

        // Assert
        expect(err.data).toEqual({ code: 'SUBMODULE_NAME_NOT_FOUND', path: 'sub' });
        expect(await ctx.fs.exists(work(ctx, 'sub/u'))).toBe(true);
        expect(await indexPaths(ctx)).toEqual(['k@0', 'sub@0']);
      });
    });
  });

  describe('Given a submodule whose .git is a link to a repository elsewhere in the working tree', () => {
    describe('When rm names the submodule', () => {
      it('Then the repository the link leads to moves under modules and the submodule goes', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        const beside = resolveWorktreePath(work(ctx, 'sub'), '../ext');
        await ctx.fs.rename(`${ctx.layout.gitDir}/modules/sub`, beside);
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        await ctx.fs.symlink('../ext', work(ctx, 'sub/.git'));
        const headBytes = await ctx.fs.readUtf8(`${beside}/HEAD`);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(headBytes);
        expect(await ctx.fs.exists(beside)).toBe(false);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      });
    });
  });

  describe('Given a submodule whose .git is a link to its repository under .git/modules', () => {
    describe('When rm names the submodule', () => {
      it('Then RM_LOCAL_MODIFICATIONS names it: the checkout uses no gitfile', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        await ctx.fs.symlink('../.git/modules/sub', work(ctx, 'sub/.git'));
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
        expect((await ctx.fs.lstat(work(ctx, 'sub/.git'))).isSymbolicLink).toBe(true);
      });
    });

    describe('When rm names the submodule, forced', () => {
      it('Then the submodule goes and its repository stays under modules', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await ctx.fs.rm(work(ctx, 'sub/.git'));
        await ctx.fs.symlink('../.git/modules/sub', work(ctx, 'sub/.git'));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub'], { force: true });

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/modules/sub/HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a submodule whose checkout records an unnamed gitlink holding an empty directory', () => {
    describe('When rm names the submodule', () => {
      it('Then RM_LOCAL_MODIFICATIONS names it: git names every nested gitlink before judging the checkout', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNestedSubmodule(fixture, { named: false });
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['sub']), 'RM_LOCAL_MODIFICATIONS');

        // Assert
        expect(err.data).toEqual(rmLocalModifications(['sub' as FilePath]).data);
      });
    });

    describe('When rm names the submodule, forced', () => {
      it('Then the submodule goes', async () => {
        // Arrange
        const fixture = await withSubmodule();
        await withNestedSubmodule(fixture, { named: false });
        const { ctx } = fixture;
        await ctx.fs.rmRecursive(work(ctx, 'sub/in'));
        await ctx.fs.mkdir(work(ctx, 'sub/in'));
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub'], { force: true });

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      });
    });
  });
});

/** Record a second gitlink `sub2` beside `sub`, its directory absent from the work tree. */
const withSecondGitlink = async (ctx: Context): Promise<void> => {
  const index = await readIndex(ctx);
  const first = index.entries.find((e) => e.path === 'sub');
  if (first === undefined) throw new Error('no gitlink sub');
  invalidateIndexCache(ctx);
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync(
      {
        ...index,
        entries: [...index.entries, { ...first, path: 'sub2' as FilePath }],
        extensions: [],
      },
      ctx,
    ),
  );
  invalidateIndexCache(ctx);
};

const GITMODULES_K = '[submodule "k"]\n\tpath = k\n\turl = ../up\n';

describe('rm editing .gitmodules for the gitlinks it removes', () => {
  describe('Given a dirty working .gitmodules, a tracked file and a submodule', () => {
    describe('When rm names the file and the submodule', () => {
      it('Then GITMODULES_NOT_STAGED refuses and nothing is removed', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_EDITED);
        const sut = rm;

        // Act
        const err = await expectError(() => sut(ctx, ['k', 'sub']), 'GITMODULES_NOT_STAGED');

        // Assert
        expect(err.data).toEqual({ code: 'GITMODULES_NOT_STAGED' });
        expect(await ctx.fs.exists(work(ctx, 'k'))).toBe(true);
        expect(await ctx.fs.exists(work(ctx, 'sub/u'))).toBe(true);
      });
    });
  });

  describe('Given a clean staged .gitmodules and a tracked file sorting before it that is edited in the work tree', () => {
    describe('When rm names the submodule', () => {
      it('Then the submodule goes: only the staged .gitmodules is compared', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
        await ctx.fs.writeUtf8(work(ctx, '-a'), 'a\n');
        await add(ctx, ['-a']);
        await ctx.fs.writeUtf8(work(ctx, '-a'), 'edited\n');
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.readUtf8(work(ctx, '-a'))).toBe('edited\n');
      });
    });
  });

  describe('Given two submodules each named in the staged .gitmodules', () => {
    describe('When rm forces the removal of both', () => {
      it('Then both sections leave .gitmodules', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_SUB2);
        await withSecondGitlink(ctx);
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub', 'sub2'], { force: true });

        // Assert
        expect(result.removed).toEqual(['sub', 'sub2']);
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe('');
      });
    });
  });

  describe('Given a staged .gitmodules holding a section whose path is a tracked regular file', () => {
    describe('When rm names that file and the submodule', () => {
      it('Then only the submodule section leaves: sections go for gitlinks alone', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_K);
        const sut = rm;

        // Act
        await sut(ctx, ['k', 'sub']);

        // Assert
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_K);
      });
    });
  });

  describe('Given a staged .gitmodules with no section for the submodule', () => {
    describe('When rm names the submodule', () => {
      it('Then .gitmodules is not written at all', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB2);
        const write = vi.spyOn(ctx.fs, 'writeUtf8');
        const sut = rm;

        // Act
        await sut(ctx, ['sub']);

        // Assert
        const written = write.mock.calls.map(([path]) => path);
        expect(written).not.toContain(work(ctx, '.gitmodules'));
      });
    });
  });

  describe('Given a clean .gitmodules and an unmerged tracked file', () => {
    describe('When rm names the submodule', () => {
      it('Then its section leaves .gitmodules: only an unmerged .gitmodules stops the edit', async () => {
        // Arrange
        const { ctx } = await withStagedGitmodules(GITMODULES_SUB + GITMODULES_SUB2);
        await unmergeEntry(ctx, 'k');
        const sut = rm;

        // Act
        const result = await sut(ctx, ['sub']);

        // Assert
        expect(result.removed).toEqual(['sub']);
        expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB2);
      });
    });
  });
});

/** The committed submodule fixture at `path`, with `files` committed beside it. */
const withSubmoduleBeside = async (
  path: string,
  files: ReadonlyArray<string>,
): Promise<Context> => {
  const { ctx } = await withSubmodule(path, 'm');
  for (const file of files) await ctx.fs.writeUtf8(work(ctx, file), 'x\n');
  await add(ctx, files);
  await commit(ctx, { message: 'beside', author: AUTHOR });
  return ctx;
};

const existing = async (
  ctx: Context,
  paths: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> => {
  const present = await Promise.all(paths.map((path) => ctx.fs.exists(work(ctx, path))));
  return paths.filter((_, at) => present[at]);
};

describe('Given a submodule two directories deep', () => {
  describe('When rm names it', () => {
    it('Then the parent directories stay', async () => {
      // Arrange
      const { ctx } = await withSubmodule('x/y/s', 'm');
      const sut = rm;

      // Act
      await sut(ctx, ['x/y/s']);

      // Assert
      expect(await existing(ctx, ['x', 'x/y', 'x/y/s'])).toEqual(['x', 'x/y']);
      expect(await ctx.fs.readdir(work(ctx, 'x/y'))).toEqual([]);
    });
  });
});

describe.each([
  {
    given: 'a file that leaves the directory of the submodule before it goes',
    submodule: 'q/f',
    file: 'q/a',
    left: ['q'],
  },
  {
    given: 'a file that leaves the directory of the submodule after it went',
    submodule: 'q/f',
    file: 'q/z',
    left: [],
  },
  {
    given: 'a file in another directory, before the submodule in index order',
    submodule: 'q/f',
    file: 'p/a',
    left: ['q'],
  },
  {
    given: 'a file in another directory, after the submodule in index order',
    submodule: 'q/f',
    file: 'r/a',
    left: ['q'],
  },
  {
    given: 'a file in a directory above the submodule',
    submodule: 'd/e/s',
    file: 'd/a',
    left: ['d', 'd/e'],
  },
])('Given $given', ({ submodule, file, left }) => {
  describe('When rm names both', () => {
    it('Then only the directories git leaves remain', async () => {
      // Arrange
      const ctx = await withSubmoduleBeside(submodule, [file]);
      const parents = ['d', 'd/e', 'p', 'q', 'r'];
      const sut = rm;

      // Act
      await sut(ctx, [file, submodule]);

      // Assert
      expect(await existing(ctx, parents)).toEqual(left);
    });
  });
});

describe('Given tracked files two directories deep and no submodule', () => {
  describe('When rm names them', () => {
    it('Then every directory they empty is pruned', async () => {
      // Arrange
      const ctx = await seedAndStage({ 'd/e/a': 'a', 'd/b': 'b' });
      const sut = rm;

      // Act
      await sut(ctx, ['d/b', 'd/e/a']);

      // Assert
      expect(await existing(ctx, ['d/e', 'd'])).toEqual([]);
    });
  });
});

describe('Given an embedded repository under a name that ends in a CR', () => {
  describe('When rm forces the removal of the submodule', () => {
    it('Then GITFILE_NOT_A_REPOSITORY refuses after the repository moved', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(
        '[submodule "sub\r"]\n\tpath = sub\n\turl = ../up\n',
      );
      await embedSubmoduleRepository(ctx);
      const headBytes = await ctx.fs.readUtf8(work(ctx, 'sub/.git/HEAD'));
      const sut = rm;

      // Act
      const err = await expectError(
        () => sut(ctx, ['sub'], { force: true }),
        'GITFILE_NOT_A_REPOSITORY',
      );

      // Assert
      expect(err.data).toEqual({ code: 'GITFILE_NOT_A_REPOSITORY', path: 'sub/.git' });
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/modules/sub\r/HEAD`)).toBe(headBytes);
      expect(await indexIdOf(ctx, 'sub')).toBeDefined();
    });
  });
});

describe('Given a staged .gitmodules with an update mode git refuses', () => {
  describe('When rm names the submodule', () => {
    it('Then the directory goes, and the index and .gitmodules stay', async () => {
      // Arrange
      const text = `${GITMODULES_SUB}${GITMODULES_SUB2}\tupdate = !x\n`;
      const { ctx } = await withStagedGitmodules(text);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'INVALID_OPTION');

      // Assert
      expect(err.data).toEqual({
        code: 'INVALID_OPTION',
        option: 'submodule.sub2.update',
        reason: "invalid value '!x'",
      });
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(text);
      expect(await indexPaths(ctx)).toContain('sub@0');
    });
  });
});

describe('Given a staged .gitmodules with a url without a value', () => {
  describe('When rm names the submodule', () => {
    it('Then the directory goes, and the index and .gitmodules stay', async () => {
      // Arrange
      const text = `${GITMODULES_SUB}[submodule "b"]\n\turl\n`;
      const { ctx } = await withStagedGitmodules(text);
      const sut = rm;

      // Act
      const err = await expectError(() => sut(ctx, ['sub']), 'CONFIG_MISSING_VALUE');

      // Assert
      expect(err.data).toMatchObject({ key: 'submodule.b.url', source: '.gitmodules' });
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(text);
      expect(await indexPaths(ctx)).toContain('sub@0');
    });
  });
});

describe('Given two names at the path of the submodule in the staged .gitmodules', () => {
  describe('When rm names the submodule', () => {
    it('Then the section of the last one goes', async () => {
      // Arrange
      const later = '[submodule "later"]\n\tpath = sub\n\turl = ../up\n';
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB + later);
      const sut = rm;

      // Act
      await sut(ctx, ['sub']);

      // Assert
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB);
    });
  });
});

/** Holds `.gitmodules.lock` with `timeout` as the lock wait; the lock's path. */
const holdGitmodulesLock = async (ctx: Context, timeout: string): Promise<string> => {
  const config = `${ctx.layout.gitDir}/config`;
  const text = await ctx.fs.readUtf8(config);
  await ctx.fs.writeUtf8(config, `${text}[core]\n\tconfigLockTimeout = ${timeout}\n`);
  invalidateConfigCache(ctx);
  const lock = work(ctx, '.gitmodules.lock');
  await ctx.fs.writeUtf8(lock, '');
  return lock;
};

/** The staged submodule fixture, `.gitmodules.lock` held and `timeout` as the lock wait. */
const withHeldGitmodulesLock = async (timeout: string): Promise<{ ctx: Context; lock: string }> => {
  const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
  return { ctx, lock: await holdGitmodulesLock(ctx, timeout) };
};

const EDIT_SKIPPED = '.gitmodules could not be edited and is left as it stands';

describe('Given a submodule to remove and .gitmodules.lock held', () => {
  describe('When rm names the submodule with a logger', () => {
    it('Then it removes the submodule, warns once and leaves .gitmodules unstaged', async () => {
      // Arrange
      const { ctx, lock } = await withHeldGitmodulesLock('0');
      const before = await indexIdOf(ctx, '.gitmodules');
      const warnings: Array<readonly [string, unknown]> = [];
      const logged: Context = {
        ...ctx,
        logger: { warn: (message, context) => void warnings.push([message, context]) },
      };
      const sut = rm;

      // Act
      const result = await sut(logged, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect(warnings).toEqual([
        [
          EDIT_SKIPPED,
          {
            error: expect.objectContaining({
              data: { code: 'RESOURCE_LOCKED', resource: 'config', path: lock },
            }),
          },
        ],
      ]);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(before);
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect(await indexIdOf(ctx, 'sub')).toBeUndefined();
    });
  });

  describe('When rm names the submodule without a logger', () => {
    it('Then it still removes the submodule', async () => {
      // Arrange
      const { ctx } = await withHeldGitmodulesLock('0');
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
    });
  });
});

describe('Given an untracked .gitmodules and .gitmodules.lock held', () => {
  describe('When rm names the submodule', () => {
    it('Then it removes the submodule and .gitmodules stays untracked', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_SUB);
      await holdGitmodulesLock(ctx, '0');
      const sut = rm;

      // Act
      const result = await sut(ctx, ['sub']);

      // Assert
      expect(result.removed).toEqual(['sub']);
      expect((await readIndex(ctx)).entries.map(({ path }) => path)).toEqual(['k']);
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB);
    });
  });
});

describe('Given a submodule to remove and a lock timeout git refuses', () => {
  describe('When rm names the submodule', () => {
    it('Then it refuses with the bad number', async () => {
      // Arrange
      const { ctx } = await withHeldGitmodulesLock('abc');
      const sut = rm;

      // Act
      const result = await refusalOf(sut(ctx, ['sub']));

      // Assert
      expect(result).toMatchObject({
        code: 'CONFIG_BAD_NUMERIC_VALUE',
        key: 'core.configlocktimeout',
        value: 'abc',
      });
    });
  });
});

describe('Given a submodule to remove and a signal aborted while .gitmodules.lock is awaited', () => {
  describe('When rm names the submodule', () => {
    it('Then it refuses as aborted', async () => {
      // Arrange
      const { ctx, lock } = await withHeldGitmodulesLock('-1');
      const controller = new AbortController();
      const aborting: Context = {
        ...ctx,
        signal: controller.signal,
        fs: {
          ...ctx.fs,
          writeExclusive: async (path, content) => {
            if (path === lock) controller.abort();
            await ctx.fs.writeExclusive(path, content);
          },
        },
      };
      const sut = rm;

      // Act
      const result = await refusalOf(sut(aborting, ['sub']));

      // Assert
      expect(result).toEqual({ code: 'OPERATION_ABORTED' });
    });
  });
});

describe('Given a submodule to remove and a file system fault outside git on .gitmodules.lock', () => {
  describe('When rm names the submodule', () => {
    it('Then the fault is thrown as it is', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      const fault = new RangeError('boom');
      const failing: Context = {
        ...ctx,
        fs: {
          ...ctx.fs,
          writeExclusive: async (path, content) => {
            if (path === work(ctx, '.gitmodules.lock')) throw fault;
            await ctx.fs.writeExclusive(path, content);
          },
        },
      };
      const sut = rm;

      // Act
      const result = await refusalOf(sut(failing, ['sub']));

      // Assert
      expect(result).toBe(fault);
    });
  });
});

describe('Given a section added to .gitmodules while the submodule directory goes', () => {
  describe('When rm names the submodule', () => {
    it('Then the added section stays in the file and in the staged blob', async () => {
      // Arrange
      const { ctx } = await withStagedGitmodules(GITMODULES_SUB);
      const writing: Context = {
        ...ctx,
        fs: {
          ...ctx.fs,
          rmRecursive: async (path) => {
            await ctx.fs.writeUtf8(work(ctx, '.gitmodules'), GITMODULES_SUB + GITMODULES_SUB2);
            await ctx.fs.rmRecursive(path);
          },
        },
      };
      const sut = rm;

      // Act
      await sut(writing, ['sub']);

      // Assert
      expect(await ctx.fs.readUtf8(work(ctx, '.gitmodules'))).toBe(GITMODULES_SUB2);
      expect(await indexIdOf(ctx, '.gitmodules')).toBe(await blobIdOf(ctx, GITMODULES_SUB2));
    });
  });
});

describe('Given a submodule named in an untracked .gitmodules that is a link', () => {
  describe('When rm names the submodule', () => {
    it('Then it refuses with the target edited, the directory gone and the index untouched', async () => {
      // Arrange
      const { ctx } = await withCommittedSubmodule();
      await ctx.fs.writeUtf8(work(ctx, 'modules.txt'), GITMODULES_SUB + GITMODULES_SUB2);
      await ctx.fs.symlink('modules.txt', work(ctx, '.gitmodules'));
      const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
      const sut = rm;

      // Act
      const result = await refusalOf(sut(ctx, ['sub']));

      // Assert
      expect(result).toMatchObject({
        code: 'INVALID_INDEX_ENTRY',
        reason: "'.gitmodules' must not be a symlink",
      });
      expect(await ctx.fs.readUtf8(work(ctx, 'modules.txt'))).toBe(GITMODULES_SUB2);
      expect(await ctx.fs.exists(work(ctx, 'sub'))).toBe(false);
      expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(before);
    });
  });
});
