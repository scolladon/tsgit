import { describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { init } from '../../../../src/application/commands/init.js';
import {
  sparseCheckoutAdd,
  sparseCheckoutDisable,
  sparseCheckoutList,
  sparseCheckoutReapply,
  sparseCheckoutSet,
} from '../../../../src/application/commands/sparse-checkout.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { readRawIndex } from '../../../../src/application/primitives/read-index.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../src/domain/error.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
  serializeIndex,
} from '../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { recordedStatOf } from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';

const encoder = new TextEncoder();

/** Write a blob object; its loose-object id becomes the seeded entry id. */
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

/** Seed `.git/index` with a SHA-1 trailer so `readIndex` accepts it. */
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

const fileExists = (ctx: Context, path: string): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.workDir}/${path}`);

const readConfigText = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/config`);

const readWorktreeConfigText = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/config.worktree`);

const EXTENSION_TEXT = '[extensions]\n\tworktreeConfig = true\n';

const readSparseFile = (ctx: Context): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`);

const hasSparseFile = (ctx: Context): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/info/sparse-checkout`);

const patternLockOf = (ctx: Context): string => `${ctx.layout.gitDir}/info/sparse-checkout.lock`;
const hasPatternLock = (ctx: Context): Promise<boolean> => ctx.fs.exists(patternLockOf(ctx));

/** Overwrite `.git/config` to flip sparse on directly (no pattern file written). */
const enableSparse = async (ctx: Context, cone: boolean): Promise<void> => {
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/config`,
    `[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = ${cone}\n`,
  );
  // Invalidate the config cache so subsequent readConfig calls reflect the new file;
  // writeObject now reads config as a side effect and primes the cache before this write.
  invalidateConfigCache(ctx);
};

/** Append `core.ignorecase = true` to the local config. */
const ignoreCase = async (ctx: Context): Promise<void> => {
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/config`,
    `${await readConfigText(ctx)}[core]\n\tignorecase = true\n`,
  );
  invalidateConfigCache(ctx);
};

/** Turn the worktree layer on and seed `config.worktree` with `text`. */
const seedWorktreeSparse = async (ctx: Context, text: string): Promise<void> => {
  const config = `${ctx.layout.gitDir}/config`;
  const local = await ctx.fs.readUtf8(config);
  await ctx.fs.writeUtf8(config, `${local}[extensions]\n\tworktreeConfig = true\n`);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config.worktree`, text);
  invalidateConfigCache(ctx);
};

const WORKTREE_CONE = '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = true\n';
const DISABLED_WORKTREE =
  '[core]\n\tsparseCheckout = false\n\tsparseCheckoutCone = false\n[index]\n\tsparse = false\n';
const CONE_SRC_FILE = '/*\n!/*/\n/src/\n';

/** Count the writes of the local config file: a `write` of it, or a `rename` onto it. */
const spyConfigWrites = (ctx: Context): (() => number) => {
  // `writeUtf8` goes through `write` here, so it needs no spy of its own.
  const writes = vi.spyOn(ctx.fs, 'write');
  const renames = vi.spyOn(ctx.fs, 'rename');
  const config = `${ctx.layout.gitDir}/config`;
  return () =>
    writes.mock.calls.filter(([path]) => path === config).length +
    renames.mock.calls.filter(([, target]) => target === config).length;
};

/**
 * An initialised repo seeded with three tracked files across two directories,
 * all materialised on disk. Returns the ready-to-use context.
 */
const seedRepoWithTree = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const srcId = await writeBlob(ctx, 'aaa');
  const appId = await writeBlob(ctx, 'bbb');
  const docId = await writeBlob(ctx, 'ccc');
  await seedWorkFile(ctx, 'src/app/main.ts', 'bbb');
  await seedWorkFile(ctx, 'src/util.ts', 'aaa');
  await seedWorkFile(ctx, 'docs/guide.md', 'ccc');
  await seedIndex(ctx, [
    await cleanEntry(ctx, 'src/app/main.ts', appId),
    await cleanEntry(ctx, 'src/util.ts', srcId),
    await cleanEntry(ctx, 'docs/guide.md', docId),
  ]);
  return ctx;
};

/** The same repo with a tracked file at its root. */
const seedRepoWithRootFile = async (): Promise<Context> => {
  const ctx = await seedRepoWithTree();
  const topId = await writeBlob(ctx, 'ddd');
  await seedWorkFile(ctx, 'top.md', 'ddd');
  const { entries } = await readRawIndex(ctx);
  await seedIndex(ctx, [...entries, await cleanEntry(ctx, 'top.md', topId)]);
  return ctx;
};

/** Set the skip-worktree bit on `path` by hand, as `git update-index --skip-worktree` does. */
const flagByHand = async (ctx: Context, path: string): Promise<ReadonlyArray<IndexEntry>> => {
  const { entries } = await readRawIndex(ctx);
  const flagged = entries.map((entry) =>
    entry.path === path ? { ...entry, flags: { ...entry.flags, skipWorktree: true } } : entry,
  );
  await seedIndex(ctx, flagged);
  return flagged;
};

/** Run a thunk, return the `TsgitError` it threw. Fails the test if none. */
const expectError = async (thunk: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await thunk();
  } catch (err) {
    if (err instanceof TsgitError) return err;
    throw err;
  }
  throw new Error('expected the call to throw a TsgitError');
};

describe('sparseCheckout command', () => {
  describe('guards', () => {
    describe('Given a non-repo ctx', () => {
      describe('When sparseCheckout list', () => {
        it('Then throws NOT_A_REPOSITORY', async () => {
          // Arrange
          const ctx = createMemoryContext();

          // Act
          const err = await expectError(() => sparseCheckoutList(ctx));

          // Assert
          expect(err.data.code).toBe('NOT_A_REPOSITORY');
        });
      });
    });

    describe('Given a bare repo', () => {
      describe('When sparseCheckout list', () => {
        it('Then throws WORK_TREE_REQUIRED for sparse-checkout', async () => {
          // Arrange
          const ctx0 = createMemoryContext();
          await init(ctx0);
          const ctx = asBareContext(ctx0);

          // Act
          const err = await expectError(() => sparseCheckoutList(ctx));

          // Assert
          expect(err.data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'sparse-checkout' });
        });
      });
    });

    describe('Given a bare repo AND a malformed core.maxTreeDepth', () => {
      describe('When sparseCheckout list runs', () => {
        it('Then it dies on the repo-settings class, not the work-tree requirement', async () => {
          // Arrange
          const ctx0 = createMemoryContext();
          await init(ctx0);
          await ctx0.fs.writeUtf8(`${ctx0.layout.gitDir}/config`, '[core]\n\tmaxTreeDepth = 2.5\n');
          invalidateConfigCache(ctx0);
          const ctx = asBareContext(ctx0);

          // Act
          const err = await expectError(() => sparseCheckoutList(ctx));

          // Assert
          expect(err.data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        });
      });
    });

    describe('Given a pending merge', () => {
      describe('When sparseCheckout list', () => {
        it('Then it lists', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app', 'docs'], cone: true });
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, `${'a'.repeat(40)}\n`);

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert
          expect(result).toEqual({ cone: true, patterns: ['docs', 'src/app'] });
        });
      });
    });
  });

  describe('list', () => {
    describe('Given sparse disabled', () => {
      describe('When list', () => {
        it('Then throws INVALID_OPTION for action as git refuses a worktree that is not sparse', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const sut = sparseCheckoutList;

          // Act
          const err = await expectError(() => sut(ctx));

          // Assert
          expect(err.data).toEqual({
            code: 'INVALID_OPTION',
            option: 'action',
            reason: 'list requires sparse checkout to be enabled',
          });
        });
      });
    });

    describe('Given sparse disabled with a pattern file left on disk', () => {
      describe('When list', () => {
        it('Then the list still refuses with patterns on disk', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/src/\n');
          const sut = sparseCheckoutList;

          // Act
          const err = await expectError(() => sut(ctx));

          // Assert
          expect(err.data).toEqual({
            code: 'INVALID_OPTION',
            option: 'action',
            reason: 'list requires sparse checkout to be enabled',
          });
        });
      });
    });

    describe('Given a non-cone file written with CRLF line endings', () => {
      describe('When list', () => {
        it('Then the carriage return is dropped from each pattern', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/a/\r\n/b/\r\n');
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: false, patterns: ['/a/', '/b/'] });
        });
      });
    });

    describe('Given a cone repo', () => {
      describe('When list', () => {
        it('Then returns the sorted recursive directories', async () => {
          // Arrange — enable via a cone `set`, then list.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app', 'docs'], cone: true });

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert — recursive dirs only, sorted; parent `src` excluded.
          expect(result).toEqual({ cone: true, patterns: ['docs', 'src/app'] });
        });
      });
    });

    describe('Given a non-cone repo', () => {
      describe('When list', () => {
        it('Then returns the raw pattern lines verbatim', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/', '!/src/app/'], cone: false });

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert
          expect(result).toEqual({ cone: false, patterns: ['/src/', '!/src/app/'] });
        });
      });
    });

    describe('Given sparse enabled with no pattern file', () => {
      describe('When list', () => {
        it('Then returns an empty list', async () => {
          // Arrange — `core.sparseCheckout` true but `.git/info/sparse-checkout` absent.
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert — the absent file is treated as empty text.
          expect(result).toEqual({ cone: false, patterns: [] });
        });
      });
    });

    describe('Given a cone-shaped file but non-cone config', () => {
      describe('When list', () => {
        it('Then it is read as non-cone raw lines', async () => {
          // Arrange — `sparseCheckoutCone=false`, so the cone-shaped file is parsed
          // in non-cone mode: `coneRequested` must follow the config, not the text.
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/src/\n');

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert — non-cone: raw pattern lines, `cone:false` (blank line dropped).
          expect(result).toEqual({ cone: false, patterns: ['/*', '!/*/', '/src/'] });
        });
      });
    });

    describe('Given a non-cone file holding unescaped trailing spaces', () => {
      describe('When list', () => {
        it('Then the patterns come back trimmed as git prints them', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/info/sparse-checkout`,
            '# c\n\n/a/\nfoo  \nbar\\ \n\\#lit\n',
          );
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: false, patterns: ['/a/', 'foo', 'bar\\ ', '\\#lit'] });
        });
      });
    });

    describe('Given a non-cone file holding a whitespace-only line', () => {
      describe('When list', () => {
        it('Then that line is listed as an empty pattern as git lists it', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/a/\n  \n\n/b/\n');
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: false, patterns: ['/a/', '', '/b/'] });
        });
      });
    });

    describe('Given a cone of two directories whose byte order is not their UTF-16 order', () => {
      describe('When list', () => {
        it('Then they are in byte order', async () => {
          // Arrange
          const sut = sparseCheckoutList;
          const abovePlaneZero = String.fromCodePoint(0x1f600);
          const fullWidthTilde = String.fromCodePoint(0xff5e);
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/info/sparse-checkout`,
            `/*\n!/*/\n/${abovePlaneZero}/\n/${fullWidthTilde}/\n`,
          );

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: true, patterns: [fullWidthTilde, abovePlaneZero] });
        });
      });
    });

    describe('Given a hand-written unsorted cone file', () => {
      describe('When list', () => {
        it('Then the recursive dirs are sorted', async () => {
          // Arrange — recursive dirs deliberately out of file order.
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/info/sparse-checkout`,
            '/*\n!/*/\n/src/\n/docs/\n',
          );

          // Act
          const result = await sparseCheckoutList(ctx);

          // Assert — output is sorted regardless of file order.
          expect(result).toEqual({ cone: true, patterns: ['docs', 'src'] });
        });
      });
    });
  });

  describe('set', () => {
    describe('Given a full work tree with a file at its root', () => {
      describe.each([
        { mode: 'cone', cone: true },
        { mode: 'non-cone', cone: false },
      ])('When set runs with no pattern in $mode mode', ({ cone }) => {
        it('Then the header alone is written and only the root file stays', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithRootFile();

          // Act
          const result = await sut(ctx, { patterns: [], cone });

          // Assert
          expect(result).toEqual({ cone, materialized: 0, removed: 3, retained: [] });
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n');
          expect(await fileExists(ctx, 'top.md')).toBe(true);
          expect(await fileExists(ctx, 'src')).toBe(false);
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });
      });
    });

    describe('Given an argument that climbs out of the repository', () => {
      describe('When set', () => {
        it('Then it is refused, the mode is recorded and no pattern file is written', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['..'] }));

          // Assert
          expect(err.data).toEqual({
            code: 'SPARSE_DIRECTORY_INVALID',
            directory: '..',
            reason: 'outside-repository',
          });
          expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
          expect(await hasSparseFile(ctx)).toBe(false);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
        });
      });
    });

    describe('Given a name that holds a backslash', () => {
      describe.each([
        {
          host: 'a host with the Windows path syntax',
          over: { windowsPathSyntax: true },
          reading: 'a separator',
          written: '/*\n!/*/\n/docs/\n!/docs/*/\n/src/\n!/src/*/\n/docs/x/\n/src/app/\n',
        },
        {
          host: 'a host without it',
          over: {},
          reading: 'part of the name',
          written: '/*\n!/*/\n/docs\\\\x/\n/src\\\\app/\n',
        },
      ])('When set and add run on $host', ({ over, reading, written }) => {
        it(`Then the backslash is ${reading}`, async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx: Context = { ...(await seedRepoWithTree()), ...over };
          await sparseCheckoutSet(ctx, { patterns: ['src\\app'], cone: true });

          // Act
          await sut(ctx, { patterns: ['docs\\x'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe(written);
        });
      });
    });

    describe('Given a directory whose only other tracked entry is excluded and absent from disk', () => {
      describe('When set removes the last file on disk of that directory', () => {
        it('Then the emptied directory is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/docs/', '/src/app/'], cone: false });

          // Act
          await sparseCheckoutSet(ctx, { patterns: ['/docs/'], cone: false });

          // Assert
          expect(await fileExists(ctx, 'src')).toBe(false);
        });
      });
    });

    describe('Given a cone of docs', () => {
      describe('When set', () => {
        it('Then both src files are removed and docs stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act
          const result = await sparseCheckoutSet(ctx, { patterns: ['docs'], cone: true });

          // Assert — neither src file is navigable from `docs`; both removed.
          expect(result).toEqual({
            cone: true,
            materialized: 0,
            removed: 2,
            retained: [],
          });
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
          expect(await fileExists(ctx, 'src/app/main.ts')).toBe(false);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(false);
        });
      });
    });

    describe('Given a cone of src/app', () => {
      describe('When set', () => {
        it('Then src/util.ts stays as a navigable parent file', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act — `src` becomes a parent dir; its direct file `src/util.ts` is in.
          const result = await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });

          // Assert — only docs/guide.md leaves the working tree.
          expect(result.removed).toBe(1);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          expect(await fileExists(ctx, 'src/app/main.ts')).toBe(true);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
        });
      });
    });

    describe('Given cone set', () => {
      describe('When set', () => {
        it('Then config records sparseCheckout and cone true and the file is the cone shape', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const localBefore = await readConfigText(ctx);

          // Act
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });

          // Assert
          expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
          expect(await readConfigText(ctx)).toBe(localBefore + EXTENSION_TEXT);
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/src/\n!/src/*/\n/src/app/\n');
        });
      });
    });

    describe('Given core.ignorecase true', () => {
      describe('When set runs in cone mode with a directory and its child in another case', () => {
        it('Then only the covering directory is written', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();
          await ignoreCase(ctx);

          // Act
          await sut(ctx, { patterns: ['src', 'SRC/app'], cone: true });

          // Assert
          expect(await readSparseFile(ctx)).toBe(CONE_SRC_FILE);
        });
      });
    });

    describe('Given non-cone patterns', () => {
      describe('When set', () => {
        it('Then the file is the raw lines and cone is false', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act
          const result = await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });

          // Assert — `/src/` recursively covers both src files; docs excluded.
          expect(result).toEqual({
            cone: false,
            materialized: 0,
            removed: 1,
            retained: [],
          });
          expect(await readSparseFile(ctx)).toBe('/src/\n');
          expect(await readWorktreeConfigText(ctx)).toBe(
            '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n',
          );
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
        });
      });
    });

    describe('Given no explicit cone flag', () => {
      describe('When set', () => {
        it('Then cone defaults to true', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act — omit `cone`; the default for a fresh enable is cone mode.
          const result = await sparseCheckoutSet(ctx, { patterns: ['src/app'] });

          // Assert
          expect(result.cone).toBe(true);
          expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
        });
      });
    });

    describe('Given an existing non-cone repo and no cone flag', () => {
      describe('When set', () => {
        it('Then the prior cone mode is reused', async () => {
          // Arrange — first establish non-cone mode.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });

          // Act — re-set without a cone flag: it must reuse the recorded false.
          const result = await sparseCheckoutSet(ctx, { patterns: ['/docs/'] });

          // Assert
          expect(result.cone).toBe(false);
        });
      });
    });

    describe('Given non-cone mode with cone-shaped patterns', () => {
      describe('When set', () => {
        it('Then they stay non-cone', async () => {
          // Arrange — `/*` + `!/*/` + `/src/` is the literal cone-file shape. With
          // `cone: false` the command must parse them as non-cone gitignore
          // patterns, NOT recognise the cone grammar — a cone parse would select a
          // different path set and wrongly flip `result.cone` / `sparseCheckoutCone`.
          const ctx = await seedRepoWithTree();

          // Act
          const result = await sparseCheckoutSet(ctx, {
            patterns: ['/*', '!/*/', '/src/'],
            cone: false,
          });

          // Assert — non-cone is preserved end to end.
          expect(result.cone).toBe(false);
          expect(await readWorktreeConfigText(ctx)).toContain('sparseCheckoutCone = false');
        });
      });
    });
  });

  describe('add', () => {
    describe('Given a cone file out of order that repeats a directory', () => {
      describe('When add runs with no pattern', () => {
        it('Then the file is rewritten from its directories and nothing is added', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/info/sparse-checkout`,
            '/src/app/\n# c\n/src/app/\n',
          );

          // Act
          const result = await sut(ctx, { patterns: [] });

          // Assert
          expect(result).toEqual({ cone: true, materialized: 0, removed: 0, retained: [] });
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/src/\n!/src/*/\n/src/app/\n');
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
        });
      });
    });

    describe('Given a non-cone file with a comment and a blank line', () => {
      describe('When add runs with no pattern', () => {
        it('Then the kept lines are rewritten and nothing is added', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '# c\n\n/src/\nfoo');

          // Act
          const result = await sut(ctx, { patterns: [] });

          // Assert
          expect(result).toEqual({ cone: false, materialized: 0, removed: 0, retained: [] });
          expect(await readSparseFile(ctx)).toBe('/src/\nfoo\n');
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
        });
      });
    });

    describe('Given cone mode, no pattern file and an argument that climbs out', () => {
      describe('When add', () => {
        it('Then the argument is refused, not the absent file', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['..'] }));

          // Assert
          expect(err.data).toEqual({
            code: 'SPARSE_DIRECTORY_INVALID',
            directory: '..',
            reason: 'outside-repository',
          });
          expect(await hasSparseFile(ctx)).toBe(false);
        });
      });
    });

    describe('Given sparse disabled', () => {
      describe('When add', () => {
        it('Then throws INVALID_OPTION for action', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act
          const err = await expectError(() => sparseCheckoutAdd(ctx, { patterns: ['docs'] }));

          // Assert
          expect(err.data.code).toBe('INVALID_OPTION');
          if (err.data.code === 'INVALID_OPTION') {
            expect(err.data.option).toBe('action');
            expect(err.data.reason).toContain('add requires sparse checkout to be enabled');
          }
        });
      });
    });

    describe('Given a cone repo', () => {
      describe('When add', () => {
        it('Then the new directory is folded into the cone and materialised', async () => {
          // Arrange — start with only src/app; docs is excluded.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);

          // Act — add docs.
          const result = await sparseCheckoutAdd(ctx, { patterns: ['docs'] });

          // Assert — docs/guide.md re-materialised; cone file now lists docs.
          expect(result.materialized).toBe(1);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/src/\n!/src/*/\n/docs/\n/src/app/\n');
        });
      });
    });

    describe('Given core.ignorecase true and a cone of src/app', () => {
      describe('When add runs with a sibling whose parent is in another case', () => {
        it('Then the parent takes the spelling of the added directory', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await ignoreCase(ctx);
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });

          // Act
          await sut(ctx, { patterns: ['SRC/lib'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe(
            '/*\n!/*/\n/SRC/\n!/SRC/*/\n/SRC/lib/\n/src/app/\n',
          );
        });
      });
    });

    describe('Given a cone repo whose pattern file was hand-written non-cone-shaped', () => {
      describe('When add a directory', () => {
        it('Then it is refused and the file keeps its lines', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '*.ts\n');

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs'] }));

          // Assert
          expect(err.data).toEqual({ code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'not-cone' });
          expect(await readSparseFile(ctx)).toBe('*.ts\n');
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
        });
      });
    });

    describe('Given a non-cone repo', () => {
      describe('When add', () => {
        it('Then the new pattern lines are appended to the file', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });

          // Act
          await sparseCheckoutAdd(ctx, { patterns: ['/docs/'] });

          // Assert — appended verbatim.
          expect(await readSparseFile(ctx)).toBe('/src/\n/docs/\n');
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
        });
      });
    });

    describe.each([
      { mode: 'cone', cone: true },
      { mode: 'non-cone', cone: false },
    ])('Given $mode mode enabled with no pattern file', ({ cone }) => {
      describe('When add', () => {
        it('Then it is refused and no pattern file is written', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, cone);

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs'] }));

          // Assert
          expect(err.data).toEqual({ code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'absent' });
          expect(await hasSparseFile(ctx)).toBe(false);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
        });
      });
    });

    describe('Given non-cone mode', () => {
      describe('When add makes the combined file cone-shaped', () => {
        it('Then it stays non-cone', async () => {
          // Arrange — non-cone mode whose file is already the cone header.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/*', '!/*/'], cone: false });

          // Act — appending `/src/` makes the combined text a full cone-file shape;
          // the command must still treat it as non-cone, not switch interpretation.
          const result = await sparseCheckoutAdd(ctx, { patterns: ['/src/'] });

          // Assert
          expect(result.cone).toBe(false);
          expect(await readWorktreeConfigText(ctx)).toContain('sparseCheckoutCone = false');
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/src/\n');
        });
      });

      describe('When add appends to a file holding unescaped trailing spaces', () => {
        it('Then the kept patterns are written trimmed and an escaped space survives', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/info/sparse-checkout`,
            '# c\n\n/src/\nfoo  \nbar\\ \n\\#lit\n',
          );
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['/docs/'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/src/\nfoo\nbar\\ \n\\#lit\n/docs/\n');
        });
      });

      describe('When add appends to a file holding a whitespace-only line', () => {
        it('Then that line is rewritten as an empty line', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/src/\n  \n');
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['/docs/'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/src/\n\n/docs/\n');
        });
      });
    });
  });

  describe('the checks on the arguments of a cone verb', () => {
    const trackedPath = (directory: string) => ({
      code: 'SPARSE_DIRECTORY_INVALID',
      directory,
      reason: 'tracked-path',
    });

    /** The byte 0xff after `r`, as an argument spells it and as text shows it. */
    const ESCAPED_NAME = `r${String.fromCharCode(0xdcff)}`;
    const SHOWN_NAME = `r${String.fromCharCode(0xfffd)}`;

    /** The three files of the seed and an entry whose name is `r`, then the byte 0xff. */
    const seedRepoWithRawName = async (): Promise<Context> => {
      const ctx = await seedRepoWithTree();
      const { entries } = await readRawIndex(ctx);
      const id = await writeBlob(ctx, 'raw');
      const raw = { ...makeEntry(SHOWN_NAME, id), pathBytes: Uint8Array.of(0x72, 0xff) };
      await seedIndex(ctx, [...entries, raw]);
      return ctx;
    };

    const seedRepoWithConflict = async (): Promise<Context> => {
      const ctx = await seedRepoWithTree();
      const { entries } = await readRawIndex(ctx);
      const conflict = makeEntry('c', await writeBlob(ctx, 'theirs'));
      await seedIndex(ctx, [
        ...entries,
        { ...conflict, flags: { ...STAGE0_FLAGS, stage: 2 as const } },
      ]);
      return ctx;
    };

    describe('Given three tracked files', () => {
      describe('When set runs on one of them', () => {
        it.each(['docs/guide.md', 'src/app/main.ts', 'src/util.ts'])(
          'Then %s is refused, the mode is recorded and no pattern file is written',
          async (file) => {
            // Arrange
            const sut = sparseCheckoutSet;
            const ctx = await seedRepoWithTree();

            // Act
            const err = await expectError(() => sut(ctx, { patterns: [file] }));

            // Assert
            expect(err.data).toEqual(trackedPath(file));
            expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
            expect(await hasSparseFile(ctx)).toBe(false);
            expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          },
        );
      });

      describe('When set runs on one of them with skipChecks', () => {
        it('Then it is applied as a directory', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();

          // Act
          await sut(ctx, { patterns: ['docs/guide.md'], skipChecks: true });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/docs/\n!/docs/*/\n/docs/guide.md/\n');
        });
      });

      describe('When set runs on names that sort before, between and after them', () => {
        it('Then they are applied', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();

          // Act
          await sut(ctx, { patterns: ['a', 'e', 'z'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/a/\n/e/\n/z/\n');
        });
      });
    });

    describe('Given a held index lock', () => {
      describe('When set runs on a tracked file', () => {
        it('Then the argument is refused, not the lock', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index.lock`, '');

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs/guide.md'] }));

          // Assert
          expect(err.data).toEqual(trackedPath('docs/guide.md'));
        });
      });
    });

    describe('Given an unreadable index', () => {
      describe.each([
        { mode: 'cone', cone: true },
        { mode: 'non-cone', cone: false },
      ])('When set runs in $mode mode', ({ cone }) => {
        it('Then the index is refused and no mode is recorded', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index`, 'garbage\n');

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs'], cone }));

          // Assert
          expect(err.data.code).toBe('INVALID_INDEX_HEADER');
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/config.worktree`)).toBe(false);
        });
      });
    });

    describe('Given a tracked name that holds a byte outside UTF-8', () => {
      describe('When set runs on that name', () => {
        it('Then it is refused as a tracked path', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithRawName();

          // Act
          const err = await expectError(() => sut(ctx, { patterns: [ESCAPED_NAME] }));

          // Assert
          expect(err.data).toEqual(trackedPath(ESCAPED_NAME));
        });
      });

      describe('When set runs on the text that name is shown as', () => {
        it('Then it is applied', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithRawName();

          // Act
          await sut(ctx, { patterns: [SHOWN_NAME] });

          // Assert
          expect(await readSparseFile(ctx)).toBe(`/*\n!/*/\n/${SHOWN_NAME}/\n`);
        });
      });
    });

    describe('Given a path in the index at stage 2 alone', () => {
      describe('When set runs on it', () => {
        it('Then it is applied', async () => {
          // Arrange
          const sut = sparseCheckoutSet;
          const ctx = await seedRepoWithConflict();

          // Act
          await sut(ctx, { patterns: ['c'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/c/\n');
        });
      });
    });

    describe('Given a cone of src and ignored content in docs', () => {
      const seedConeOnSrc = async (): Promise<Context> => {
        const ctx = await seedRepoWithTree();
        await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });
        await seedWorkFile(ctx, 'docs/kept.log', 'kept');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, '*.log\n');
        return ctx;
      };

      describe('When add runs on an argument at fault', () => {
        it.each([
          { directory: 'docs/guide.md', reason: 'tracked-path' },
          { directory: '/docs', reason: 'leading-slash' },
          { directory: '!docs', reason: 'leading-exclamation-mark' },
          { directory: 'doc[', reason: 'glob-character' },
        ])('Then $directory is refused and nothing changes', async ({ directory, reason }) => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedConeOnSrc();

          // Act
          const err = await expectError(() => sut(ctx, { patterns: [directory] }));

          // Assert
          expect(err.data).toEqual({ code: 'SPARSE_DIRECTORY_INVALID', directory, reason });
          expect(await readSparseFile(ctx)).toBe(CONE_SRC_FILE);
          expect(await fileExists(ctx, 'docs/kept.log')).toBe(true);
        });
      });

      describe('When add runs on a tracked file with skipChecks', () => {
        it('Then it is applied as a directory', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedConeOnSrc();

          // Act
          await sut(ctx, { patterns: ['docs/guide.md'], skipChecks: true });

          // Assert
          expect(await readSparseFile(ctx)).toBe(
            '/*\n!/*/\n/docs/\n!/docs/*/\n/docs/guide.md/\n/src/\n',
          );
        });
      });

      describe('When add runs over an unreadable index', () => {
        it('Then the index is refused and the pattern file stays', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedConeOnSrc();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index`, 'garbage\n');

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['/docs'] }));

          // Assert
          expect(err.data.code).toBe('INVALID_INDEX_HEADER');
          expect(await readSparseFile(ctx)).toBe(CONE_SRC_FILE);
        });
      });
    });

    describe.each([
      { file: 'no pattern file', text: undefined },
      { file: 'a pattern file that is not a cone', text: '*.ts\n' },
    ])('Given cone mode and $file', ({ text }) => {
      describe('When add runs on a tracked file', () => {
        it('Then the argument is refused, not the file', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          if (text !== undefined) {
            await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, text);
          }

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs/guide.md'] }));

          // Assert
          expect(err.data).toEqual(trackedPath('docs/guide.md'));
        });
      });
    });
  });

  describe('reapply', () => {
    describe('Given sparse disabled', () => {
      describe('When reapply', () => {
        it('Then throws INVALID_OPTION for action', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();

          // Act
          const err = await expectError(() => sparseCheckoutReapply(ctx));

          // Assert
          expect(err.data.code).toBe('INVALID_OPTION');
          if (err.data.code === 'INVALID_OPTION') {
            expect(err.data.option).toBe('action');
            expect(err.data.reason).toContain('reapply requires sparse checkout to be enabled');
          }
        });
      });
    });

    describe('Given a cone repo with a re-created excluded file', () => {
      describe('When reapply', () => {
        it('Then the file whose stat data drifted is left in place and listed in retained', async () => {
          // Arrange — set the cone, then a user re-creates an excluded file.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });
          await seedWorkFile(ctx, 'docs/guide.md', 'cccc');

          // Act
          const result = await sparseCheckoutReapply(ctx);

          // Assert — the recorded stat data no longer match the re-created file; cone flag preserved.
          expect(result).toEqual({
            cone: true,
            materialized: 0,
            removed: 0,
            retained: ['docs/guide.md'],
          });
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
        });
      });
    });

    describe('Given a non-cone repo', () => {
      describe('When reapply', () => {
        it('Then the result reports cone false and no file is rewritten', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['/src/'], cone: false });

          // Act
          const result = await sparseCheckoutReapply(ctx);

          // Assert
          expect(result.cone).toBe(false);
          expect(await readSparseFile(ctx)).toBe('/src/\n');
        });
      });
    });
  });

  describe('disable', () => {
    describe('Given a cone repo', () => {
      describe('When disable', () => {
        it('Then every file is re-materialised and config flips to false', async () => {
          // Arrange — narrow to the docs cone (both src files excluded), then disable.
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['docs'], cone: true });
          expect(await fileExists(ctx, 'src/util.ts')).toBe(false);

          // Act
          const result = await sparseCheckoutDisable(ctx);

          // Assert — both src files back on disk; sparse off.
          expect(result).toEqual({
            cone: false,
            materialized: 2,
            removed: 0,
            retained: [],
          });
          expect(await fileExists(ctx, 'src/app/main.ts')).toBe(true);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          expect(await readWorktreeConfigText(ctx)).toBe(DISABLED_WORKTREE);
        });
      });
    });

    describe('Given a fresh repository whose index is locked', () => {
      describe('When set runs with a mode', () => {
        it('Then the mode is recorded before the refused work-tree update and no pattern file is written', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index.lock`, '');
          const sut = sparseCheckoutSet;

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['src'], cone: true }));

          // Assert
          expect(err.data.code).toBe('RESOURCE_LOCKED');
          expect(await readConfigText(ctx)).toContain(EXTENSION_TEXT);
          expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/info/sparse-checkout`)).toBe(false);
          expect(await hasPatternLock(ctx)).toBe(false);
        });
      });
    });

    describe('Given a fresh repository', () => {
      describe('When disable', () => {
        it('Then the three disabling keys are written to the worktree config', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const sut = sparseCheckoutDisable;

          // Act
          await sut(ctx);

          // Assert
          expect(await readWorktreeConfigText(ctx)).toBe(DISABLED_WORKTREE);
        });
      });
    });

    describe('Given a local sparseCheckout true', () => {
      describe('When disable', () => {
        it('Then the local key is kept and the worktree config switches it off', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          const localBefore = await readConfigText(ctx);
          const sut = sparseCheckoutDisable;

          // Act
          await sut(ctx);

          // Assert
          expect(await readConfigText(ctx)).toBe(localBefore + EXTENSION_TEXT);
          expect(await readWorktreeConfigText(ctx)).toBe(DISABLED_WORKTREE);
        });
      });
    });

    describe('Given a cone set followed by a non-cone set', () => {
      describe('When both run', () => {
        it('Then the cone key is rewritten in place', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const sut = sparseCheckoutSet;
          await sut(ctx, { patterns: ['src'], cone: true });

          // Act
          await sut(ctx, { patterns: ['/src/'], cone: false });

          // Assert
          expect(await readWorktreeConfigText(ctx)).toBe(
            '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n',
          );
        });
      });
    });

    describe('Given a disabled repo', () => {
      describe('When disable', () => {
        it('Then the pattern file is kept on disk', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });

          // Act
          await sparseCheckoutDisable(ctx);

          // Assert — git keeps the file so a later `reapply` can reuse it.
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/info/sparse-checkout`)).toBe(true);
        });
      });
    });
  });

  describe('a cone file whose lines agree only once their case is folded', () => {
    /** `SRC` is made a parent under another spelling: with the case kept, no cone. */
    const FOLDED_CONE_FILE = '/*\n!/*/\n/SRC/\n!/src/*/\n/src/app/\n';

    const seedFoldedCone = async (warn = vi.fn()): Promise<Context> => {
      const ctx: Context = { ...(await seedRepoWithTree()), logger: { warn } };
      await enableSparse(ctx, true);
      await ignoreCase(ctx);
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, FOLDED_CONE_FILE);
      return ctx;
    };

    describe('Given core.ignorecase and such a file', () => {
      describe('When list runs', () => {
        it('Then it lists the directory of the cone', async () => {
          // Arrange
          const ctx = await seedFoldedCone();
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: true, patterns: ['src/app'] });
        });
      });

      describe('When reapply runs', () => {
        it('Then the file is applied as a cone and nothing is logged', async () => {
          // Arrange
          const warn = vi.fn();
          const ctx = await seedFoldedCone(warn);
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(warn).not.toHaveBeenCalled();
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });
      });

      describe('When add runs with docs', () => {
        it('Then the directory joins the cone', async () => {
          // Arrange
          const ctx = await seedFoldedCone();
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['docs'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/*\n!/*/\n/src/\n!/src/*/\n/docs/\n/src/app/\n');
        });
      });
    });
  });

  describe('the lock on the pattern file', () => {
    const treeAndIndex = async (ctx: Context): Promise<unknown> => ({
      files: await Promise.all(
        ['src/app/main.ts', 'src/util.ts', 'docs/guide.md'].map((file) => fileExists(ctx, file)),
      ),
      flags: (await readRawIndex(ctx)).entries.map((entry) => entry.flags.skipWorktree),
    });

    describe('Given a lock another process holds', () => {
      describe.each([
        { verb: 'set', sut: sparseCheckoutSet, before: undefined },
        { verb: 'add', sut: sparseCheckoutAdd, before: CONE_SRC_FILE },
      ])('When $verb runs with a directory', ({ sut, before }) => {
        it('Then it refuses and the work tree, the index and the pattern file stay', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          if (before !== undefined) {
            await enableSparse(ctx, true);
            await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, before);
          }
          await ctx.fs.writeUtf8(patternLockOf(ctx), 'held');
          const untouched = await treeAndIndex(ctx);

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['src/app'] }));

          // Assert
          expect(err.data).toEqual({
            code: 'RESOURCE_LOCKED',
            resource: 'sparse-checkout',
            path: patternLockOf(ctx),
          });
          expect(await treeAndIndex(ctx)).toEqual(untouched);
          expect(await ctx.fs.readUtf8(patternLockOf(ctx))).toBe('held');
          expect(await hasSparseFile(ctx)).toBe(before !== undefined);
        });
      });

      describe('When the index is locked too', () => {
        it('Then the pattern lock is the one named', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(patternLockOf(ctx), 'held');
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index.lock`, '');
          const sut = sparseCheckoutSet;

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['src'] }));

          // Assert
          expect(err.data).toMatchObject({ resource: 'sparse-checkout' });
        });
      });
    });

    describe('Given a pattern file that is a symbolic link', () => {
      const LINK_TARGET = '../shared';
      const sharedOf = (ctx: Context): string => `${ctx.layout.gitDir}/shared`;
      const patternFileOf = (ctx: Context): string => `${ctx.layout.gitDir}/info/sparse-checkout`;

      /** A cone on src, read through a link, over a work tree that still holds docs. */
      const seedLinkedCone = async (): Promise<Context> => {
        const ctx = await seedRepoWithTree();
        await enableSparse(ctx, true);
        await ctx.fs.writeUtf8(sharedOf(ctx), CONE_SRC_FILE);
        await ctx.fs.symlink(LINK_TARGET, patternFileOf(ctx));
        return ctx;
      };

      describe.each([
        { verb: 'set', sut: sparseCheckoutSet },
        { verb: 'add', sut: sparseCheckoutAdd },
      ])('When $verb runs with a directory', ({ sut }) => {
        it('Then it refuses and the work tree, the index, the link and its target stay', async () => {
          // Arrange
          const ctx = await seedLinkedCone();
          const untouched = await treeAndIndex(ctx);

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['src/app'] }));

          // Assert
          expect(err.data).toEqual({ code: 'PERMISSION_DENIED', path: patternFileOf(ctx) });
          expect(await treeAndIndex(ctx)).toEqual(untouched);
          expect(await ctx.fs.readlink(patternFileOf(ctx))).toBe(LINK_TARGET);
          expect(await ctx.fs.readUtf8(sharedOf(ctx))).toBe(CONE_SRC_FILE);
          expect(await hasPatternLock(ctx)).toBe(false);
        });

        it('Then an argument at fault is refused first', async () => {
          // Arrange
          const ctx = await seedLinkedCone();

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['/src'] }));

          // Assert
          expect(err.data).toEqual({
            code: 'SPARSE_DIRECTORY_INVALID',
            directory: '/src',
            reason: 'leading-slash',
          });
        });
      });

      describe('When add runs and the link leads to no file', () => {
        it('Then the patterns it cannot read are refused first', async () => {
          // Arrange
          const ctx = await seedLinkedCone();
          await ctx.fs.rm(sharedOf(ctx));
          const sut = sparseCheckoutAdd;

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs'] }));

          // Assert
          expect(err.data).toEqual({ code: 'SPARSE_PATTERNS_UNUSABLE', reason: 'absent' });
        });
      });

      describe('When list runs', () => {
        it('Then the patterns are read through the link', async () => {
          // Arrange
          const ctx = await seedLinkedCone();
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: true, patterns: ['src'] });
        });
      });

      describe('When reapply runs', () => {
        it('Then the patterns are applied through the link, which stays', async () => {
          // Arrange
          const ctx = await seedLinkedCone();
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
          expect(await fileExists(ctx, 'src/util.ts')).toBe(true);
          expect(await ctx.fs.readlink(patternFileOf(ctx))).toBe(LINK_TARGET);
        });
      });
    });

    describe('Given a pattern file that cannot be replaced', () => {
      describe('When set runs', () => {
        it('Then the error comes out, the file keeps its text and no lock stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });
          const denied = new TsgitError({ code: 'PERMISSION_DENIED', path: '/x' });
          const { rename } = ctx.fs;
          vi.spyOn(ctx.fs, 'rename').mockImplementation(async (from, to) => {
            if (from === patternLockOf(ctx)) throw denied;
            await rename(from, to);
          });
          const sut = sparseCheckoutSet;

          // Act
          const err = await expectError(() => sut(ctx, { patterns: ['docs'] }));

          // Assert
          expect(err).toBe(denied);
          expect(await readSparseFile(ctx)).toBe(CONE_SRC_FILE);
          expect(await hasPatternLock(ctx)).toBe(false);
        });
      });
    });
  });

  describe('dirty-file retention', () => {
    describe('Given a modified out-of-cone file and no force', () => {
      describe('When set', () => {
        it('Then the file is retained', async () => {
          // Arrange — edit docs/guide.md so excluding it would lose work.
          const ctx = await seedRepoWithTree();
          await seedWorkFile(ctx, 'docs/guide.md', 'edited');

          // Act
          const result = await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });

          // Assert — the dirty excludee is left on disk and surfaced in `retained`.
          const applied = result;
          expect(applied.retained).toEqual(['docs/guide.md']);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
        });
      });
    });

    describe('Given a modified out-of-cone file and force', () => {
      describe('When set', () => {
        it('Then the file is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await seedWorkFile(ctx, 'docs/guide.md', 'edited');

          // Act
          const result = await sparseCheckoutSet(ctx, {
            patterns: ['src'],
            cone: true,
            force: true,
          });

          // Assert — `force` overrides the retain policy.
          const applied = result;
          expect(applied.retained).toEqual([]);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
        });
      });
    });
  });

  describe('what add passes on to the apply', () => {
    describe('Given a cone of src and a modified docs/guide.md kept outside it', () => {
      describe('When add runs with force', () => {
        it('Then the file is removed', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await seedWorkFile(ctx, 'docs/guide.md', 'edited');
          await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });

          // Act
          const result = await sut(ctx, { patterns: ['src/app'], force: true });

          // Assert
          expect(result.retained).toEqual([]);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
        });
      });

      describe('When add runs without force', () => {
        it('Then the file stays and is reported', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await seedWorkFile(ctx, 'docs/guide.md', 'edited');
          await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });

          // Act
          const result = await sut(ctx, { patterns: ['src/app'] });

          // Assert
          expect(result.retained).toEqual(['docs/guide.md']);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
        });
      });
    });

    describe('Given core.ignorecase true and a cone of src', () => {
      describe('When add runs with docs in another case', () => {
        it('Then the files of docs come back', async () => {
          // Arrange
          const sut = sparseCheckoutAdd;
          const ctx = await seedRepoWithTree();
          await ignoreCase(ctx);
          await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });

          // Act
          const result = await sut(ctx, { patterns: ['DOCS'] });

          // Assert
          expect(result.materialized).toBe(1);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
        });
      });
    });
  });

  describe('directories outside the cone', () => {
    const ignoreLogs = (ctx: Context): Promise<void> =>
      ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/exclude`, '*.log\n');

    describe('Given a full repo and docs/x.log ignored', () => {
      describe('When set runs in cone mode on src', () => {
        it('Then docs is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutSet;

          // Act
          await sut(ctx, { patterns: ['src'], cone: true });

          // Assert
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });
      });

      describe('When set runs with cone off on /src/', () => {
        it('Then docs/x.log stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutSet;

          // Act
          await sut(ctx, { patterns: ['/src/'], cone: false });

          // Assert
          expect(await fileExists(ctx, 'docs/x.log')).toBe(true);
        });
      });

      describe('When disable runs', () => {
        it('Then docs/x.log stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutDisable;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs/x.log')).toBe(true);
        });
      });
    });

    describe('Given a cone repo on src/app and docs/x.log ignored', () => {
      describe('When add runs with src', () => {
        it('Then docs is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await sparseCheckoutSet(ctx, { patterns: ['src/app'], cone: true });
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['src'] });

          // Assert
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });
      });
    });

    describe('Given a cone repo on src and docs/x.log ignored', () => {
      describe('When reapply runs', () => {
        it('Then docs is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, CONE_SRC_FILE);
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });
      });
    });

    describe('Given a cone config and a pattern file that is not cone-shaped', () => {
      describe('When reapply runs', () => {
        it('Then docs/x.log stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/src/\n!/src/b\n');
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs/x.log')).toBe(true);
        });

        it('Then it logs once that the file is not cone-shaped', async () => {
          // Arrange
          const warn = vi.fn();
          const ctx: Context = { ...(await seedRepoWithTree()), logger: { warn } };
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/src/\n!/src/b\n');
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(warn.mock.calls).toEqual([
            ['.git/info/sparse-checkout is not cone-shaped; falling back to non-cone matching'],
          ]);
        });
      });
    });

    describe('Given sparse on in cone mode and no pattern file', () => {
      describe('When reapply runs', () => {
        it('Then the root file top.md stays', async () => {
          // Arrange
          const ctx = await seedRepoWithRootFile();
          await enableSparse(ctx, true);
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'top.md')).toBe(true);
          expect(await fileExists(ctx, 'src')).toBe(false);
        });

        it('Then every directory is outside the cone and docs is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs')).toBe(false);
        });

        it('Then it logs nothing', async () => {
          // Arrange
          const warn = vi.fn();
          const ctx: Context = { ...(await seedRepoWithTree()), logger: { warn } };
          await enableSparse(ctx, true);
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(warn).not.toHaveBeenCalled();
        });

        it('Then the ignored docs/x.log stays', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ignoreLogs(ctx);
          await seedWorkFile(ctx, 'docs/x.log', 'x');
          const sut = sparseCheckoutReapply;

          // Act
          await sut(ctx);

          // Assert
          expect(await fileExists(ctx, 'docs/x.log')).toBe(true);
        });
      });
    });

    describe('Given a cone set on src and an untracked docs/u', () => {
      describe('When set runs', () => {
        it('Then the result names docs as kept', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await seedWorkFile(ctx, 'docs/u', 'u');
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['src'], cone: true });

          // Assert
          expect(result).toEqual({
            cone: true,
            materialized: 0,
            removed: 1,
            retained: [],
            untrackedDirectories: ['docs'],
          });
        });
      });
    });

    describe('Given a cone set with nothing kept', () => {
      describe('When set runs', () => {
        it('Then the result has no untrackedDirectories key', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['src'], cone: true });

          // Assert
          expect(Object.keys(result)).not.toContain('untrackedDirectories');
        });
      });
    });
  });

  describe('the index read under the start config', () => {
    describe('Given sparse checkout off and a present clean file flagged by hand outside the new patterns', () => {
      describe('When set runs non-cone', () => {
        it('Then the file stays, nothing is retained and the stored entry keeps the bit', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          const flagged = await flagByHand(ctx, 'docs/guide.md');
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['/src/'], cone: false });

          // Assert
          expect(result.retained).toEqual([]);
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(true);
          const stored = (await readRawIndex(ctx)).entries.find((e) => e.path === 'docs/guide.md');
          expect(stored).toEqual(flagged.find((e) => e.path === 'docs/guide.md'));
        });
      });
    });

    describe('Given sparse checkout already on, non-cone, and the same flagged clean file', () => {
      describe('When set runs non-cone', () => {
        it('Then the read clears the bit and the clean file is removed', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await flagByHand(ctx, 'docs/guide.md');
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['/src/'], cone: false });

          // Assert
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
          expect(result.retained).toEqual([]);
        });
      });
    });

    describe('Given sparse checkout off and a modified file flagged by hand, alone in its directory', () => {
      describe('When set runs in cone mode', () => {
        it('Then the directory is removed with the file, as git does', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await flagByHand(ctx, 'docs/guide.md');
          await seedWorkFile(ctx, 'docs/guide.md', 'edited');
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['src'] });

          // Assert
          expect(result.retained).toEqual([]);
          expect(result.untrackedDirectories).toBeUndefined();
          expect(await fileExists(ctx, 'docs/guide.md')).toBe(false);
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs`)).toBe(false);
        });
      });
    });
  });

  describe('worktree layer and mode rules', () => {
    describe('Given sparse keys held only in the worktree layer', () => {
      describe('When list', () => {
        it('Then the resolved cone and patterns are reported', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, CONE_SRC_FILE);
          await seedWorktreeSparse(ctx, WORKTREE_CONE);
          const sut = sparseCheckoutList;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toEqual({ cone: true, patterns: ['src'] });
        });
      });

      describe('When reapply', () => {
        it('Then the resolved cone is reported', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, CONE_SRC_FILE);
          await seedWorktreeSparse(ctx, WORKTREE_CONE);
          const sut = sparseCheckoutReapply;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result.cone).toBe(true);
        });
      });
    });

    describe('Given sparse is off and the local cone key is false', () => {
      describe('When set without a cone flag', () => {
        it('Then the cone mode defaults to true', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await ctx.fs.writeUtf8(
            `${ctx.layout.gitDir}/config`,
            '[core]\n\tsparseCheckoutCone = false\n',
          );
          invalidateConfigCache(ctx);
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['src'] });

          // Assert
          expect(result.cone).toBe(true);
        });
      });
    });

    describe('Given sparse is on in non-cone mode', () => {
      describe('When set without a cone flag', () => {
        it('Then the mode is kept and the config is not written', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          const configWrites = spyConfigWrites(ctx);
          const sut = sparseCheckoutSet;

          // Act
          const result = await sut(ctx, { patterns: ['/src/'] });

          // Assert
          expect(result.cone).toBe(false);
          expect(configWrites()).toBe(0);
        });
      });

      describe('When set with an explicit cone flag', () => {
        it('Then the mode is recorded in the config', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          const configWrites = spyConfigWrites(ctx);
          const sut = sparseCheckoutSet;

          // Act
          await sut(ctx, { patterns: ['src'], cone: true });

          // Assert
          expect(configWrites()).toBeGreaterThan(0);
          expect(await readWorktreeConfigText(ctx)).toBe(WORKTREE_CONE);
        });
      });
    });

    describe('Given sparse is on in cone mode', () => {
      describe('When add', () => {
        it('Then the config is not written', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, true);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, CONE_SRC_FILE);
          const configWrites = spyConfigWrites(ctx);
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['src'] });

          // Assert
          expect(configWrites()).toBe(0);
        });
      });
    });

    describe('Given a non-cone pattern file with comments and no final newline', () => {
      describe('When add', () => {
        it('Then the file is rebuilt from the parsed patterns, each ending in a newline', async () => {
          // Arrange
          const ctx = await seedRepoWithTree();
          await enableSparse(ctx, false);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/src/\n#c\n\n/x/');
          const sut = sparseCheckoutAdd;

          // Act
          await sut(ctx, { patterns: ['/docs/'] });

          // Assert
          expect(await readSparseFile(ctx)).toBe('/src/\n/x/\n/docs/\n');
        });
      });
    });
  });

  describe('unmerged paths', () => {
    const seedUnmerged = async (): Promise<Context> => {
      const ctx = await seedRepoWithTree();
      const entries: IndexEntry[] = [];
      for (const stage of [1, 2, 3] as const) {
        const id = await writeBlob(ctx, `conflict-${stage}`);
        entries.push({ ...makeEntry('c', id), flags: { ...STAGE0_FLAGS, stage } });
      }
      await seedIndex(ctx, entries);
      return ctx;
    };

    describe.each([
      { title: 'set', run: (ctx: Context) => sparseCheckoutSet(ctx, { patterns: ['docs'] }) },
      { title: 'disable', run: (ctx: Context) => sparseCheckoutDisable(ctx) },
    ])('Given an unmerged path, When $title', ({ run }) => {
      it('Then unmerged names it', async () => {
        // Arrange
        const ctx = await seedUnmerged();

        // Act
        const result = await run(ctx);

        // Assert
        expect(result.unmerged).toEqual(['c']);
      });
    });

    describe.each([
      { title: 'set', run: (ctx: Context) => sparseCheckoutSet(ctx, { patterns: ['docs'] }) },
      { title: 'disable', run: (ctx: Context) => sparseCheckoutDisable(ctx) },
    ])('Given no unmerged path, When $title', ({ run }) => {
      it('Then the result has no unmerged key', async () => {
        // Arrange
        const ctx = await seedRepoWithTree();

        // Act
        const result = await run(ctx);

        // Assert
        expect('unmerged' in result).toBe(false);
      });
    });
  });
});
