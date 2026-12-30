import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { hardResetWorktreeToCommit } from '../../../../src/application/commands/internal/reset-worktree.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import {
  applyAutostash,
  createAutostash,
  restoreSnapshot,
  snapshotLocalChanges,
  stashApply,
  stashDrop,
  stashList,
  stashPop,
  stashPush,
} from '../../../../src/application/commands/stash.js';
import * as applyMergeMod from '../../../../src/application/primitives/apply-merge-to-worktree.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import * as flattenTreeMod from '../../../../src/application/primitives/flatten-tree.js';
import { flattenTree } from '../../../../src/application/primitives/flatten-tree.js';
import { hashBlob } from '../../../../src/application/primitives/hash-blob.js';
import * as convertBlobMod from '../../../../src/application/primitives/internal/convert-blob.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { forgetLooseOidPrefix } from '../../../../src/application/primitives/internal/loose-oid-cache.js';
import * as writeFileMod from '../../../../src/application/primitives/internal/write-working-tree-file.js';
import * as trustMod from '../../../../src/application/primitives/read-executable-bit-trust.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { pushStashRef, readStashStack } from '../../../../src/application/primitives/stash-ref.js';
import { MAX_WORKING_TREE_BLOB_BYTES } from '../../../../src/application/primitives/types.js';
import { updateConfigEntries } from '../../../../src/application/primitives/update-config.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { TsgitError } from '../../../../src/domain/error.js';
import { carriedCacheTreeOf } from '../../../../src/domain/git-index/cache-tree-update.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { emptyTreeOid } from '../../../../src/domain/objects/object-id.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type {
  CommandRequest,
  CommandResult,
  CommandRunner,
} from '../../../../src/ports/command-runner.js';
import { type Context, createSession } from '../../../../src/ports/context.js';
import type { PromisorRemote } from '../../../../src/ports/promisor.js';
import { refuseReadOnSymlink, serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const write = (ctx: Context, path: string, content: string): Promise<void> =>
  ctx.fs.writeUtf8(`${ctx.layout.workDir}/${path}`, content);

const read = (ctx: Context, path: string): Promise<string> =>
  ctx.fs.readUtf8(`${ctx.layout.workDir}/${path}`);

const commitFile = async (ctx: Context, path: string, content: string, message: string) => {
  await write(ctx, path, content);
  await add(ctx, [path]);
  return commit(ctx, { message, author });
};

const treeContent = async (ctx: Context, treeId: ObjectId, path: string): Promise<string> => {
  const flat = await flattenTree(ctx, treeId);
  const entry = flat.entries.get(path as FilePath);
  if (entry === undefined) return '<absent>';
  const blob = await readObject(ctx, entry.id);
  if (blob.type !== 'blob') return '<not-blob>';
  return new TextDecoder().decode(blob.content);
};

const commitOf = async (ctx: Context, id: ObjectId) => {
  const obj = await readObject(ctx, id);
  if (obj.type !== 'commit') throw new Error('not a commit');
  return obj.data;
};

const PREFIX_SEARCH_TRIES = 2_000_000;

const sha1Of = (type: string, body: Buffer): Buffer =>
  createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest();

/** Content of `a.txt`, alone in the index, whose tree id starts with `prefix`. */
const stagedContentWithTreePrefix = (prefix: string): string => {
  for (let counter = 0; counter < PREFIX_SEARCH_TRIES; counter++) {
    const content = `staged ${counter}\n`;
    const blob = sha1Of('blob', Buffer.from(content));
    const tree = sha1Of('tree', Buffer.concat([Buffer.from('100644 a.txt\0'), blob]));
    if (tree.toString('hex').startsWith(prefix)) return content;
  }
  throw new Error(`no staged tree id starts with ${prefix}`);
};

const setupRepo = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await commitFile(ctx, 'a.txt', 'committed\n', 'initial commit');
  return ctx;
};

const headId = async (ctx: Context): Promise<ObjectId> =>
  (await ctx.fs.readUtf8(`${ctx.layout.gitDir}/refs/heads/main`)).trim() as ObjectId;

/**
 * Push a stash W whose untracked-tree parent is `untrackedTree` directly —
 * bypasses `stashPush`'s own walk (which can never produce a hostile shape,
 * since every walked entry is validated before it is ever hashed) to
 * simulate a crafted/foreign stash exactly as one could arrive via a
 * hand-edited `refs/stash` or a hostile remote's object stream.
 */
const pushHostileUntrackedStash = async (ctx: Context, untrackedTree: ObjectId): Promise<void> => {
  const head = await headId(ctx);
  const headTree = (await commitOf(ctx, head)).tree;
  const untrackedParent = await createCommit(ctx, {
    tree: untrackedTree,
    parents: [],
    author,
    committer: author,
    message: 'untracked files on main',
    extraHeaders: [],
  });
  const indexParent = await createCommit(ctx, {
    tree: headTree,
    parents: [head],
    author,
    committer: author,
    message: 'index on main',
    extraHeaders: [],
  });
  const w = await createCommit(ctx, {
    tree: headTree,
    parents: [head, indexParent, untrackedParent],
    author,
    committer: author,
    message: 'WIP on main',
    extraHeaders: [],
  });
  await pushStashRef(ctx, w, 'WIP on main');
};

const refusalDataOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    return (err as TsgitError).data;
  }
  return undefined;
};

const skipWorktree = async (ctx: Context, path: string): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    (await readIndex(ctx)).entries.map((e) =>
      e.path === path ? { ...e, flags: { ...e.flags, skipWorktree: true } } : e,
    ),
    'replace',
  );
};

const assumeValid = async (ctx: Context, path: string): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    (await readIndex(ctx)).entries.map((e) =>
      e.path === path ? { ...e, flags: { ...e.flags, assumeValid: true } } : e,
    ),
    'replace',
  );
};

const lstatOrUndefined = async (ctx: Context, path: string) =>
  ctx.fs.lstat(`${ctx.layout.workDir}/${path}`).catch(() => undefined);

/** Pushes untracked `a`, `m/z`, `u`, `z` with `-u`, leaving a clean tree. */
const stashFourUntracked = async (): Promise<Context> => {
  const ctx = await setupRepo();
  for (const name of ['a', 'm/z', 'u', 'z']) await write(ctx, name, `${name}\n`);
  await stashPush(ctx, { includeUntracked: true });
  return ctx;
};

const NOT_WRITTEN = ['m/z', 'u', 'z'];

const GITLINK_A = 'a'.repeat(40) as ObjectId;
const GITLINK_C = 'c'.repeat(40) as ObjectId;

const checkOutSubmoduleAt = async (ctx: Context, head: ObjectId): Promise<void> => {
  const moduleDir = `${ctx.layout.gitDir}/modules/sub`;
  await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/sub/.git`, 'gitdir: ../.git/modules/sub\n');
  await ctx.fs.writeUtf8(`${moduleDir}/HEAD`, 'ref: refs/heads/main\n');
  await ctx.fs.mkdir(`${moduleDir}/objects`);
  await ctx.fs.writeUtf8(`${moduleDir}/refs/heads/main`, `${head}\n`);
};

const replaceIndexEntries = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync(
      { version: 2, entries, extensions: [], trailerSha: new Uint8Array(0) },
      ctx,
    ),
  );
};

const stageGitlink = async (
  ctx: Context,
  mode: string,
  id: ObjectId,
  path = 'sub',
): Promise<void> => {
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/sub`);
  const tracked = await readIndex(ctx);
  await replaceIndexEntries(ctx, [
    ...tracked.entries.filter((entry) => entry.path !== path),
    indexEntryFromStat(stat, mode as IndexEntry['mode'], id, path as FilePath),
  ]);
};

const unstagePath = async (ctx: Context, path: string): Promise<void> => {
  const tracked = await readIndex(ctx);
  await replaceIndexEntries(
    ctx,
    tracked.entries.filter((entry) => entry.path !== path),
  );
};

/** HEAD commits the gitlink `sub` at A; the checkout inside `sub` sits at `checkedOut`. */
const setupRepoWithSubmodule = async (checkedOut: ObjectId): Promise<Context> => {
  const ctx = await setupRepo();
  await checkOutSubmoduleAt(ctx, GITLINK_A);
  await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_A);
  await commit(ctx, { message: 'add submodule', author });
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/modules/sub/refs/heads/main`, `${checkedOut}\n`);
  return ctx;
};

/** `f` is committed as a file, then staged as a gitlink while whatever `standIn` writes stands on disk. */
const setupGitlinkStagedOverFile = async (
  standIn: (ctx: Context) => Promise<void>,
): Promise<Context> => {
  const ctx = await setupRepo();
  await commitFile(ctx, 'f', 'f\n', 'add f');
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/f`);
  const tracked = await readIndex(ctx);
  await replaceIndexEntries(ctx, [
    ...tracked.entries.filter((entry) => entry.path !== 'f'),
    indexEntryFromStat(stat, FILE_MODE.GITLINK as IndexEntry['mode'], GITLINK_A, 'f' as FilePath),
  ]);
  await ctx.fs.rm(`${ctx.layout.workDir}/f`);
  await standIn(ctx);
  return ctx;
};

/** HEAD commits the gitlink `sub`, the index lost it, `standIn` fills its path; `a.txt` is edited when `dirty`. */
const setupLostGitlink = async (
  standIn: (ctx: Context) => Promise<void>,
  dirty = true,
): Promise<Context> => {
  const ctx = await setupRepoWithSubmodule(GITLINK_A);
  await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
  await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
  await unstagePath(ctx, 'sub');
  await standIn(ctx);
  if (dirty) await write(ctx, 'a.txt', 'edited\n');
  return ctx;
};

/** HEAD commits the gitlink `sub` at A; the index holds it at `indexed`; `standIn` fills its path. */
const setupGitlinkWithStandIn = async (
  indexed: ObjectId,
  standIn: (ctx: Context) => Promise<void>,
  edited = true,
): Promise<Context> => {
  const ctx = await setupRepoWithSubmodule(indexed);
  await stageGitlink(ctx, FILE_MODE.GITLINK, indexed);
  await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
  await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
  await standIn(ctx);
  if (edited) await write(ctx, 'a.txt', 'edited\n');
  return ctx;
};

/** The index gains the gitlink `new` at A over a HEAD that has no such path. */
const stageNewGitlink = async (ctx: Context, name = 'new'): Promise<void> => {
  await write(ctx, name, 'x\n');
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${name}`);
  const tracked = await readIndex(ctx);
  await replaceIndexEntries(ctx, [
    ...tracked.entries,
    indexEntryFromStat(stat, FILE_MODE.GITLINK as IndexEntry['mode'], GITLINK_A, name as FilePath),
  ]);
  await ctx.fs.rm(`${ctx.layout.workDir}/${name}`);
};

const workTreeEntryOf = async (ctx: Context, stash: ObjectId, path: string) => {
  const flat = await flattenTree(ctx, (await commitOf(ctx, stash)).tree);
  return flat.entries.get(path as FilePath);
};

/** HEAD and the index hold the gitlinks `names` alike; `files` are committed beside them. */
const setupSameGitlinks = async (
  names: ReadonlyArray<string>,
  files: ReadonlyArray<string> = [],
): Promise<Context> => {
  const ctx = await setupRepo();
  for (const file of files) await commitFile(ctx, file, `${file}\n`, `add ${file}`);
  for (const name of names) await stageNewGitlink(ctx, name);
  await commit(ctx, { message: 'add gitlinks', author });
  return ctx;
};

const occupy = async (ctx: Context, name: string, kind: 'file' | 'symlink'): Promise<void> => {
  if (kind === 'file') await write(ctx, name, 'precious\n');
  else await ctx.fs.symlink('target', `${ctx.layout.workDir}/${name}`);
};

const modeAt = async (ctx: Context, stash: ObjectId, path: string) =>
  (await workTreeEntryOf(ctx, stash, path))?.mode;

const setIndexMode = async (ctx: Context, mode: IndexEntry['mode']): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  await lock.commit(
    (await readIndex(ctx)).entries.map((e) => ({ ...e, mode })),
    'replace',
  );
};

const disableExecutableBit = (ctx: Context): Promise<void> =>
  updateConfigEntries(ctx, [{ section: 'core', key: 'filemode', value: 'false' }]);

/** The memory file system models no modes: every work file's stat is made to carry the exec bits. */
const makeWorkFilesExecutable = (ctx: Context): void => {
  const lstat = ctx.fs.lstat.bind(ctx.fs);
  vi.spyOn(ctx.fs, 'lstat').mockImplementation(async (path) => ({
    ...(await lstat(path)),
    mode: 0o100755,
  }));
};

describe('stash push', () => {
  describe('Given three committed files sharing a directory', () => {
    describe('When push runs', () => {
      it('Then the directory is lstat-ed once per pass: the opening refresh, the classification, the restore, the index refresh', async () => {
        // Arrange — the clock stands still, so the index and the files share one second and
        // every entry is racily clean: the refresh pass always runs.
        vi.useFakeTimers({ toFake: ['Date'] });
        const ctx = createMemoryContext();
        await init(ctx);
        for (const name of ['d/a', 'd/b', 'd/c']) await commitFile(ctx, name, `${name}\n`, name);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/a`, 'edited\n');
        const lstat = vi.spyOn(ctx.fs, 'lstat');
        const sut = stashPush;

        // Act
        try {
          await sut(ctx, {});
        } finally {
          vi.useRealTimers();
        }

        // Assert
        // Four passes walk the tree, each with its own leading-path memo: the opening refresh,
        // the classification of the tracked entries, the restore that writes HEAD back, and the
        // racy-clean comparison that refreshes the index; none lstat-s the directory more than once.
        expect(
          lstat.mock.calls.filter(([path]) => path === `${ctx.layout.workDir}/d`),
        ).toHaveLength(4);
      });
    });
  });

  describe('Given only the work tree differs from an unchanged index', () => {
    describe('When the stash is pushed', () => {
      it('Then HEAD is not flattened to look for index-lost paths', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        const headTree = (await commitOf(ctx, await headId(ctx))).tree;
        const flatten = vi.spyOn(flattenTreeMod, 'flattenEscapedTree');
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        expect(flatten.mock.calls.filter(([, tree]) => tree === headTree)).toEqual([]);
        flatten.mockRestore();
      });
    });
  });

  describe('Given a gitlink newly staged and nothing else changed', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_C, 'other');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a .gitmodules url without a value and a local change', () => {
    const withBareUrl = async (ctx: Context): Promise<Context> => {
      await commitFile(ctx, '.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl\n', 'modules');
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited\n');
      return ctx;
    };

    describe('When push runs over an index that holds a gitlink', () => {
      it('Then it refuses, and the change stays on the disk', async () => {
        // Arrange
        const ctx = await withBareUrl(await setupSameGitlinks(['sub'], ['a.txt']));
        const sut = stashPush;
        let caught: unknown;

        // Act
        try {
          await sut(ctx, {});
        } catch (err) {
          caught = (err as TsgitError).data;
        }

        // Assert
        expect(caught).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'submodule.sub.url' });
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('edited\n');
      });
    });

    describe('When push runs over an index without one', () => {
      it('Then the change is saved', async () => {
        // Arrange
        const repo = await setupRepo();
        await commitFile(repo, 'a.txt', 'a\n', 'add a.txt');
        const ctx = await withBareUrl(repo);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a committed gitlink removed from the index and nothing else changed', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await unstagePath(ctx, 'sub');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a gitlink staged at a new id and nothing else changed', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_C);
        await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_C);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a regular file in the index where HEAD holds a gitlink', () => {
    describe('When push runs', () => {
      it('Then a stash is made, since a type change is a local change', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
        await write(ctx, 'sub', 'now a file\n');
        await add(ctx, ['sub']);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub`);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a regular file staged where HEAD holds a gitlink and the working tree matches the index', () => {
    describe('When push runs', () => {
      it('Then a stash is made, since the staged type change is the only local change', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
        await write(ctx, 'sub', 'now a file\n');
        await add(ctx, ['sub']);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a gitlink staged at a new id and a tracked file staged with an edit', () => {
    describe('When push runs', () => {
      it('Then a stash is made, since the file edit is a local change', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_C);
        await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_C);
        await write(ctx, 'a.txt', 'staged edit\n');
        await add(ctx, ['a.txt']);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given an unmoved gitlink with a file edited inside its checkout', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await write(ctx, 'sub/k', 'edited\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a moved gitlink and an edited tracked file', () => {
    describe('When push runs', () => {
      it('Then the W tree keeps the index id for the gitlink', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_C);
        await write(ctx, 'a.txt', 'modified\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        const flat = await flattenTree(ctx, w.tree);
        expect(flat.entries.get('sub' as FilePath)).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
      });
    });
  });

  describe('Given a gitlink staged over a path where a regular file stands', () => {
    describe('When push runs', () => {
      it('Then the W tree records the file as a blob and the work tree is reset to HEAD', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile((c) => write(c, 'f', 'precious\n'));
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const entry = await workTreeEntryOf(ctx, result.stash, 'f');
        expect(entry?.mode).toBe(FILE_MODE.REGULAR);
        expect(await treeContent(ctx, (await commitOf(ctx, result.stash)).tree, 'f')).toBe(
          'precious\n',
        );
        expect(await read(ctx, 'f')).toBe('f\n');
      });
    });

    describe('When push then apply run', () => {
      it('Then the file comes back with its bytes', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile((c) => write(c, 'f', 'precious\n'));
        const sut = stashPush;

        // Act
        await sut(ctx, {});
        await stashApply(ctx, {});

        // Assert
        expect(await read(ctx, 'f')).toBe('precious\n');
      });
    });
  });

  describe('Given a gitlink staged over a path where a symlink stands', () => {
    describe('When push runs', () => {
      it('Then the W tree records the symlink target', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile((c) =>
          c.fs.symlink('target', `${c.layout.workDir}/f`),
        );
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const entry = await workTreeEntryOf(ctx, result.stash, 'f');
        expect(entry?.mode).toBe(FILE_MODE.SYMLINK);
        expect(await treeContent(ctx, (await commitOf(ctx, result.stash)).tree, 'f')).toBe(
          'target',
        );
      });
    });

    describe('When push then apply run', () => {
      it('Then the symlink comes back with its target', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile((c) =>
          c.fs.symlink('target', `${c.layout.workDir}/f`),
        );
        const sut = stashPush;

        // Act
        await sut(ctx, {});
        await stashApply(ctx, {});

        // Assert
        expect(await ctx.fs.readlink(`${ctx.layout.workDir}/f`)).toBe('target');
      });
    });
  });

  describe('Given a tracked file replaced by a link whose target holds a byte that is not UTF-8', () => {
    describe('When push runs', () => {
      it('Then the W tree names the blob git gives the link', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);
        await ctx.fs.symlink('to\uDCE9', `${ctx.layout.workDir}/a.txt`);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const entry = await workTreeEntryOf(ctx, result.stash, 'a.txt');
        expect(entry?.mode).toBe(FILE_MODE.SYMLINK);
        expect(entry?.id).toBe('f05ef181daf325a2c272e1315d02d43bb4ee978d');
      });
    });
  });

  describe('Given a gitlink staged over a path where nothing stands', () => {
    describe('When push runs', () => {
      it('Then the W tree does not hold the path', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile(async () => undefined);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'f')).toBeUndefined();
      });
    });
  });

  describe('Given a gitlink staged over a path where a directory holding an untracked file stands', () => {
    describe('When push runs', () => {
      it('Then the W tree keeps the gitlink at its index id', async () => {
        // Arrange
        const ctx = await setupGitlinkStagedOverFile(async (c) => {
          await c.fs.mkdir(`${c.layout.workDir}/f`);
          await write(c, 'f/u', 'u\n');
          await write(c, 'a.txt', 'edited\n');
        });
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'f')).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
      });
    });
  });

  describe('Given a committed gitlink the index lost and a regular file standing at its path', () => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree records the file as a blob', async () => {
        // Arrange
        const ctx = await setupLostGitlink((c) => write(c, 'sub', 'precious\n'));
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const entry = await workTreeEntryOf(ctx, result.stash, 'sub');
        expect(entry?.mode).toBe(FILE_MODE.REGULAR);
        expect(await treeContent(ctx, (await commitOf(ctx, result.stash)).tree, 'sub')).toBe(
          'precious\n',
        );
      });
    });

    describe('When push runs and nothing else changed', () => {
      it('Then it reports no local changes and writes no stash ref', async () => {
        // Arrange
        const ctx = await setupLostGitlink((c) => write(c, 'sub', 'precious\n'), false);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toStrictEqual({ kind: 'no-local-changes' });
        expect(await readStashStack(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a committed gitlink the index lost and a symlink standing at its path', () => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree records the symlink', async () => {
        // Arrange
        const ctx = await setupLostGitlink((c) =>
          c.fs.symlink('target', `${c.layout.workDir}/sub`),
        );
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect((await workTreeEntryOf(ctx, result.stash, 'sub'))?.mode).toBe(FILE_MODE.SYMLINK);
      });
    });
  });

  describe('Given a committed gitlink the index lost and nothing standing at its path', () => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree does not hold the path', async () => {
        // Arrange
        const ctx = await setupLostGitlink(async () => undefined);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'sub')).toBeUndefined();
      });
    });
  });

  describe('Given a committed gitlink the index lost and an empty directory standing at its path', () => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree does not hold the path', async () => {
        // Arrange
        const ctx = await setupLostGitlink((c) => c.fs.mkdir(`${c.layout.workDir}/sub`));
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'sub')).toBeUndefined();
      });
    });
  });

  describe('Given a gitlink in HEAD and the index with a regular file at its path and nothing else changed', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
        await write(ctx, 'sub', 'precious\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toStrictEqual({ kind: 'no-local-changes' });
        expect(await read(ctx, 'sub')).toBe('precious\n');
      });
    });
  });

  describe('Given a gitlink with a lossy name in HEAD and the index and another file edited', () => {
    describe('When push runs', () => {
      it('Then the W tree keeps the gitlink', async () => {
        // Arrange
        const ctx = await setupRepo();
        const view = '\uFFFDsub';
        const pathBytes = Uint8Array.of(0xff, 0x73, 0x75, 0x62);
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/a.txt`);
        const tracked = await readIndex(ctx);
        const lossy: IndexEntry = {
          ...indexEntryFromStat(
            stat,
            FILE_MODE.GITLINK as IndexEntry['mode'],
            GITLINK_A,
            view as FilePath,
          ),
          pathBytes,
        };
        await replaceIndexEntries(ctx, [...tracked.entries, lossy]);
        await commit(ctx, { message: 'add lossy gitlink', author });
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const flat = await flattenTree(ctx, (await commitOf(ctx, result.stash)).tree);
        expect([...flat.entries.values()].map(({ mode }) => mode)).toContain(FILE_MODE.GITLINK);
      });
    });
  });

  describe.each([
    ['a regular file', (c: Context) => write(c, 'sub', 'precious\n'), FILE_MODE.REGULAR],
    [
      'a symlink',
      (c: Context) => c.fs.symlink('target', `${c.layout.workDir}/sub`),
      FILE_MODE.SYMLINK,
    ],
  ] as const)('Given a gitlink unmoved from HEAD with %s at its path', (_name, standIn, mode) => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree records what stands there', async () => {
        // Arrange
        const ctx = await setupGitlinkWithStandIn(GITLINK_A, standIn);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect((await workTreeEntryOf(ctx, result.stash, 'sub'))?.mode).toBe(mode);
      });
    });

    describe('When push runs and nothing else changed', () => {
      it('Then it reports no local changes and leaves the path as it is', async () => {
        // Arrange
        const ctx = await setupGitlinkWithStandIn(GITLINK_A, standIn, false);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toStrictEqual({ kind: 'no-local-changes' });
        expect((await lstatOrUndefined(ctx, 'sub'))?.isDirectory).toBe(false);
      });
    });
  });

  describe('Given a gitlink moved from HEAD with a regular file at its path', () => {
    describe('When push runs beside another edited file', () => {
      it('Then the W tree records the file as a blob', async () => {
        // Arrange
        const ctx = await setupGitlinkWithStandIn(GITLINK_C, (c) => write(c, 'sub', 'precious\n'));
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect((await workTreeEntryOf(ctx, result.stash, 'sub'))?.mode).toBe(FILE_MODE.REGULAR);
      });
    });

    describe('When push runs and nothing else changed', () => {
      it('Then it reports no local changes', async () => {
        // Arrange
        const ctx = await setupGitlinkWithStandIn(
          GITLINK_C,
          (c) => write(c, 'sub', 'precious\n'),
          false,
        );
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toStrictEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a gitlink newly staged', () => {
    describe('When push runs beside another edited file with nothing at its path', () => {
      it('Then the W tree keeps the gitlink at its index id', async () => {
        // Arrange
        const ctx = await setupRepo();
        await stageNewGitlink(ctx);
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'new')).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
      });
    });

    describe('When push runs beside another edited file with a regular file at its path', () => {
      it('Then the W tree records the file as a blob', async () => {
        // Arrange
        const ctx = await setupRepo();
        await stageNewGitlink(ctx);
        await write(ctx, 'new', 'precious\n');
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect((await workTreeEntryOf(ctx, result.stash, 'new'))?.mode).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe.each([
    ['a regular file', 'file', FILE_MODE.REGULAR],
    ['a symlink', 'symlink', FILE_MODE.SYMLINK],
  ] as const)('Given a gitlink unmoved from HEAD with %s at its path', (_name, kind, mode) => {
    describe('When push runs and the gitlink leads the changed paths', () => {
      it('Then the W tree keeps the gitlink at its index id', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a']);
        await occupy(ctx, 'a', kind);
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'a')).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
        expect((await lstatOrUndefined(ctx, 'a'))?.isDirectory).toBe(true);
      });
    });

    describe('When push runs and an edited path sorts before the gitlink', () => {
      it('Then the W tree records what stands there', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['b'], ['a1']);
        await occupy(ctx, 'b', kind);
        await write(ctx, 'a1', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'b')).toBe(mode);
      });
    });
  });

  describe('Given two gitlinks unmoved from HEAD with files at their paths', () => {
    describe('When push runs and both lead the changed paths', () => {
      it('Then the W tree keeps both at their index ids', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a', 'b'], ['z']);
        await occupy(ctx, 'a', 'file');
        await occupy(ctx, 'b', 'file');
        await write(ctx, 'z', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const kept = { id: GITLINK_A, mode: FILE_MODE.GITLINK };
        expect(await workTreeEntryOf(ctx, result.stash, 'a')).toEqual(kept);
        expect(await workTreeEntryOf(ctx, result.stash, 'b')).toEqual(kept);
        expect((await lstatOrUndefined(ctx, 'b'))?.isDirectory).toBe(true);
      });
    });

    describe('When push runs and an edited path sorts between them', () => {
      it('Then the first keeps its index id and the second records the file', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a', 'c'], ['b']);
        await occupy(ctx, 'a', 'file');
        await occupy(ctx, 'c', 'file');
        await write(ctx, 'b', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'a')).toBe(FILE_MODE.GITLINK);
        expect(await modeAt(ctx, result.stash, 'c')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path and an untracked file sorting before it', () => {
    describe('When push runs with includeUntracked beside an edited tracked file', () => {
      it('Then the W tree keeps the gitlink at its index id', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a']);
        await occupy(ctx, 'a', 'file');
        await write(ctx, '0-untracked', 'u\n');
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'a')).toBe(FILE_MODE.GITLINK);
      });
    });
  });

  describe('Given a deleted gitlink beside a gitlink unmoved from HEAD with a file at its path', () => {
    describe('When push runs beside an edited file', () => {
      it('Then the deleted gitlink does not end the lead and the other keeps its index id', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a', 'b'], ['z']);
        await occupy(ctx, 'b', 'file');
        await write(ctx, 'z', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'b')).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
      });
    });
  });

  describe('Given a gitlink the index lost beside a gitlink unmoved from HEAD with a file at its path', () => {
    describe('When push runs beside an edited file', () => {
      it('Then the lost gitlink does not end the lead and the other keeps its index id', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a', 'b'], ['z']);
        await unstagePath(ctx, 'a');
        await occupy(ctx, 'a', 'file');
        await occupy(ctx, 'b', 'file');
        await write(ctx, 'z', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'a')).toBe(FILE_MODE.REGULAR);
        expect(await workTreeEntryOf(ctx, result.stash, 'b')).toEqual({
          id: GITLINK_A,
          mode: FILE_MODE.GITLINK,
        });
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path and a file the index lost sorting before it', () => {
    describe('When push runs', () => {
      it('Then the W tree records the file at the gitlink path', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['b'], ['a0']);
        await unstagePath(ctx, 'a0');
        await occupy(ctx, 'b', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'b')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path and a staged-only change sorting before it', () => {
    describe('When push runs', () => {
      it('Then the W tree records the file at the gitlink path', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['b'], ['a0']);
        await write(ctx, 'a0', 'staged\n');
        await add(ctx, ['a0']);
        await occupy(ctx, 'b', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'b')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given two gitlinks unmoved from HEAD with nothing at their paths', () => {
    describe('When push runs beside an edited file', () => {
      it('Then the W tree holds neither', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['a', 'b'], ['z']);
        await write(ctx, 'z', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await workTreeEntryOf(ctx, result.stash, 'a')).toBeUndefined();
        expect(await workTreeEntryOf(ctx, result.stash, 'b')).toBeUndefined();
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path and a lossy-named file edited', () => {
    describe('When push runs', () => {
      it('Then the lossy file leads in byte order and the W tree records the file at the gitlink path', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['\u00E9']);
        const view = '\uFFFD';
        await write(ctx, view, 'lossy\n');
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${view}`);
        const tracked = await readIndex(ctx);
        await replaceIndexEntries(ctx, [
          ...tracked.entries,
          {
            ...indexEntryFromStat(
              stat,
              FILE_MODE.REGULAR,
              await writeObject(ctx, {
                type: 'blob',
                id: '' as ObjectId,
                content: new TextEncoder().encode('lossy\n'),
              }),
              view as FilePath,
            ),
            pathBytes: Uint8Array.of(0x80),
          },
        ]);
        await commit(ctx, { message: 'add lossy', author });
        await write(ctx, view, 'edited\n');
        await occupy(ctx, '\u00E9', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, '\u00E9')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path and a file the index lost and the disk lost', () => {
    describe('When push runs', () => {
      it('Then the lost file still leads and the W tree records the file at the gitlink path', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['g'], ['a0']);
        await unstagePath(ctx, 'a0');
        await ctx.fs.rm(`${ctx.layout.workDir}/a0`);
        await occupy(ctx, 'g', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'g')).toBe(FILE_MODE.REGULAR);
      });
    });

    describe('When push runs beside an edited file sorting after the gitlink', () => {
      it('Then the smallest listed path decides, not the first one found', async () => {
        // Arrange
        const ctx = await setupSameGitlinks(['g'], ['a0', 'm']);
        await unstagePath(ctx, 'a0');
        await ctx.fs.rm(`${ctx.layout.workDir}/a0`);
        await write(ctx, 'm', 'edited\n');
        await occupy(ctx, 'g', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'g')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a gitlink unmoved from HEAD with a file at its path behind a staged type change that keeps the blob', () => {
    describe('When push runs', () => {
      it('Then the W tree records the file at the gitlink path', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'a0', 't', 'add a0');
        await stageNewGitlink(ctx, 'g');
        await commit(ctx, { message: 'add gitlink', author });
        await ctx.fs.rm(`${ctx.layout.workDir}/a0`);
        await ctx.fs.symlink('t', `${ctx.layout.workDir}/a0`);
        await add(ctx, ['a0']);
        await occupy(ctx, 'g', 'file');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'g')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given a clean working tree', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes and writes no stash ref', async () => {
        // Arrange
        const ctx = await setupRepo();

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
        expect(await readStashStack(ctx)).toEqual([]);
      });
    });
  });

  describe('Given an unstaged working-tree change', () => {
    describe('When push runs', () => {
      it('Then it saves a stash and resets the working tree to HEAD', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await read(ctx, 'a.txt')).toBe('committed\n');
        const stack = await readStashStack(ctx);
        expect(stack).toHaveLength(1);
      });
    });
  });

  describe('Given a tracked file deleted from the working tree', () => {
    describe('When push runs', () => {
      it('Then the deletion is stashed (absent from the W tree) and the file is restored', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        // The W tree drops the deleted path; the reset restores it from HEAD.
        expect(await treeContent(ctx, w.tree, 'a.txt')).toBe('<absent>');
        expect(await read(ctx, 'a.txt')).toBe('committed\n');
      });
    });
  });

  describe('Given a tracked symlink retargeted in the working tree (no-dereference audit)', () => {
    describe('When push runs, and ctx.fs.read is wired to fail on the symlink path', () => {
      it('Then the W tree stores the new target without ever reading through the link', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.symlink('old-target', `${ctx.layout.workDir}/link`);
        await add(ctx, ['link']);
        await commit(ctx, { message: 'add link', author });
        await ctx.fs.rm(`${ctx.layout.workDir}/link`);
        await ctx.fs.symlink('new-target', `${ctx.layout.workDir}/link`);
        const guarded = refuseReadOnSymlink(ctx, `${ctx.layout.workDir}/link`);

        // Act
        const result = await stashPush(guarded, {});

        // Assert — read back through the SAME Context that wrote. The
        // loose-object fanout cache is per-Context and `writeObject`
        // invalidates only the writing one, so reading the freshly-written
        // stash objects through `ctx` consults a set that never learned about
        // them — a miss whenever `ctx` had already probed and cached that
        // oid's prefix as absent, which is why it failed intermittently.
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(guarded, result.stash);
        expect(await treeContent(guarded, w.tree, 'link')).toBe('new-target');
      });
    });
  });

  describe('Given an unstaged change saved as a stash', () => {
    describe('When the W commit is inspected', () => {
      it('Then it has [base, index] parents and its tree carries the modified content', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        expect(w.parents).toHaveLength(2);
        expect(await treeContent(ctx, w.tree, 'a.txt')).toBe('modified\n');
      });
    });
  });

  describe.each([
    ['MERGE_HEAD', false],
    ['REBASE_HEAD', true],
  ])('Given %s naming HEAD and an edited file', (marker, kept) => {
    describe('When stash push runs', () => {
      it(`Then the stash is saved and ${marker} ${kept ? 'stays' : 'is removed'}`, async () => {
        // Arrange
        const ctx = await setupRepo();
        const head = await resolveRef(ctx, 'HEAD' as RefName);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${marker}`, `${head}\n`);
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${marker}`)).toBe(kept);
      });
    });
  });

  describe('Given the default stash message format', () => {
    describe('When push runs on branch main', () => {
      it('Then the reflog message reads "WIP on main: <abbrev> <subject>"', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');

        // Act
        await stashPush(ctx, {});

        // Assert — full message pins the 7-char abbrev exactly.
        const head = await headId(ctx);
        const stack = await readStashStack(ctx);
        expect(stack[0]?.message).toBe(`WIP on main: ${head.slice(0, 7)} initial commit`);
      });
    });
  });

  describe('Given core.abbrev=12, an edited file and an untracked file', () => {
    describe('When push runs with untracked files', () => {
      it('Then every stash message and the reflog line hold the 12-character id', async () => {
        // Arrange
        const ctx = await setupRepo();
        await configure(ctx, '[core]\n\tabbrev = 12\n');
        invalidateConfigCache(ctx);
        await write(ctx, 'a.txt', 'modified\n');
        await write(ctx, 'untracked.txt', 'new\n');
        const headline = `${(await headId(ctx)).slice(0, 12)} initial commit`;
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('nothing saved');
        const { parents, message } = await commitOf(ctx, result.stash);
        expect(message).toBe(`WIP on main: ${headline}`);
        expect((await commitOf(ctx, parents[1] as ObjectId)).message).toBe(
          `index on main: ${headline}\n`,
        );
        expect((await commitOf(ctx, parents[2] as ObjectId)).message).toBe(
          `untracked files on main: ${headline}\n`,
        );
        const [entry] = await readReflog(ctx, 'refs/stash' as RefName);
        expect(entry?.message).toBe(`WIP on main: ${headline}`);
      });
    });
  });

  describe('Given core.abbrev=4 and a staged tree sharing 4 digits with HEAD', () => {
    describe('When push runs', () => {
      it('Then the message holds 4 digits, sized before the index tree is written', async () => {
        // Arrange
        const ctx = await setupRepo();
        await configure(ctx, '[core]\n\tabbrev = 4\n');
        invalidateConfigCache(ctx);
        const prefix = (await headId(ctx)).slice(0, 4);
        await write(ctx, 'a.txt', stagedContentWithTreePrefix(prefix));
        await add(ctx, ['a.txt']);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('nothing saved');
        const { parents, message } = await commitOf(ctx, result.stash);
        expect((await commitOf(ctx, parents[1] as ObjectId)).tree.slice(0, 4)).toBe(prefix);
        expect(message).toBe(`WIP on main: ${prefix} initial commit`);
      });
    });
  });

  describe('Given a custom stash message', () => {
    describe('When push runs with a message', () => {
      it('Then the reflog message reads "On main: <message>"', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');

        // Act
        await stashPush(ctx, { message: 'wip before refactor' });

        // Assert
        const stack = await readStashStack(ctx);
        expect(stack[0]?.message).toBe('On main: wip before refactor');
      });
    });
  });

  describe('Given a staged change', () => {
    describe('When push runs (default)', () => {
      it('Then the index is reset to HEAD and the index commit carries the staged content', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'staged\n');
        await add(ctx, ['a.txt']);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        // The index commit's parent is the base (HEAD) commit.
        expect(w.parents[0]).toBe(await headId(ctx));
        const indexCommit = await commitOf(ctx, w.parents[1] as ObjectId);
        expect(indexCommit.parents).toEqual([await headId(ctx)]);
        expect(await treeContent(ctx, indexCommit.tree, 'a.txt')).toBe('staged\n');
        // Index reset to HEAD: working file restored to committed content.
        expect(await read(ctx, 'a.txt')).toBe('committed\n');
      });
    });
  });

  describe('Given a staged change with keepIndex', () => {
    describe('When push runs', () => {
      it('Then the staged content survives in the index and working tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'staged\n');
        await add(ctx, ['a.txt']);

        // Act
        await stashPush(ctx, { keepIndex: true });

        // Assert
        expect(await read(ctx, 'a.txt')).toBe('staged\n');
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'a.txt');
        const blob = await readObject(ctx, entry?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('staged\n');
      });
    });
  });

  describe('Given a staged and an unstaged change', () => {
    const arrangeStaged = async (runner: MemoryHookRunner): Promise<Context> => {
      const ctx = createMemoryContext({ hooks: runner });
      await init(ctx);
      await commitFile(ctx, 'a.txt', 'committed\n', 'initial commit');
      await write(ctx, 'a.txt', 'staged\n');
      await add(ctx, ['a.txt']);
      await write(ctx, 'a.txt', 'unstaged\n');
      return ctx;
    };
    const postCheckoutSince = (runner: MemoryHookRunner, since: number) =>
      runner.calls.slice(since).filter((call) => call.name === 'post-checkout');

    describe('When stash push keeps the index', () => {
      it('Then post-checkout fires once with [head, head, 0]', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await arrangeStaged(runner);
        const head = await headId(ctx);
        const before = runner.calls.length;

        // Act
        await stashPush(ctx, { keepIndex: true });

        // Assert
        const post = postCheckoutSince(runner, before);
        expect(post).toHaveLength(1);
        expect(post[0]?.args).toEqual([head, head, '0']);
      });
    });

    describe('When stash push does not keep the index', () => {
      it('Then post-checkout does not fire', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = await arrangeStaged(runner);
        const before = runner.calls.length;

        // Act
        await stashPush(ctx, {});

        // Assert
        expect(postCheckoutSince(runner, before)).toHaveLength(0);
      });
    });
  });

  describe('Given nothing to stash', () => {
    describe('When stash push keeps the index', () => {
      it('Then post-checkout does not fire', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await commitFile(ctx, 'a.txt', 'committed\n', 'initial commit');
        const before = runner.calls.length;

        // Act
        const result = await stashPush(ctx, { keepIndex: true });

        // Assert
        expect(result.kind).not.toBe('saved');
        expect(runner.calls.slice(before).filter((c) => c.name === 'post-checkout')).toHaveLength(
          0,
        );
      });
    });
  });

  describe('Given untracked files with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the untracked file is captured (3-parent W) and removed from the working tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await write(ctx, 'new.txt', 'untracked\n');

        // Act
        const result = await stashPush(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        expect(w.parents).toHaveLength(3);
        const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
        expect(await treeContent(ctx, uTree, 'new.txt')).toBe('untracked\n');
        // The untracked commit holds ONLY untracked files — the tracked `a.txt` is excluded.
        expect(await treeContent(ctx, uTree, 'a.txt')).toBe('<absent>');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/new.txt`)).toBe(false);
      });
    });
  });

  describe.each(['index-only', 'in-head'] as const)(
    'Given a %s gitlink new whose directory holds x and an edited a.txt',
    (placement) => {
      const setup = async (): Promise<Context> => {
        const ctx = await setupRepo();
        await write(ctx, 'new/x', 'x\n');
        await replaceIndexEntries(ctx, [
          ...(await readIndex(ctx)).entries,
          indexEntryFromStat(
            await ctx.fs.lstat(`${ctx.layout.workDir}/new`),
            FILE_MODE.GITLINK as IndexEntry['mode'],
            GITLINK_A,
            'new' as FilePath,
          ),
        ]);
        if (placement === 'in-head') await commit(ctx, { message: 'gitlink', author });
        await write(ctx, 'a.txt', 'edited\n');
        return ctx;
      };

      describe('When push runs with includeUntracked', () => {
        it('Then the untracked commit is the empty tree and the directory content stays', async () => {
          // Arrange
          const ctx = await setup();
          const sut = stashPush;

          // Act
          const result = await sut(ctx, { includeUntracked: true });

          // Assert
          if (result.kind !== 'saved') throw new Error('expected saved');
          const w = await commitOf(ctx, result.stash);
          expect(w.parents).toHaveLength(3);
          expect((await commitOf(ctx, w.parents[2] as ObjectId)).tree).toBe(
            emptyTreeOid(ctx.hashConfig),
          );
          expect(await read(ctx, 'new/x')).toBe('x\n');
        });
      });

      describe('When push runs with includeUntracked and an untracked u.txt', () => {
        it('Then only u.txt is collected and removed while the directory content stays', async () => {
          // Arrange
          const ctx = await setup();
          await write(ctx, 'u.txt', 'u\n');
          const sut = stashPush;

          // Act
          const result = await sut(ctx, { includeUntracked: true });

          // Assert
          if (result.kind !== 'saved') throw new Error('expected saved');
          const w = await commitOf(ctx, result.stash);
          const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
          expect(await treeContent(ctx, uTree, 'u.txt')).toBe('u\n');
          expect(await treeContent(ctx, uTree, 'new/x')).toBe('<absent>');
          expect(await read(ctx, 'new/x')).toBe('x\n');
          expect(await lstatOrUndefined(ctx, 'u.txt')).toBeUndefined();
        });
      });
    },
  );

  describe.each([
    { ignoreCase: true, collected: '<absent>', kept: 'x\n' },
    { ignoreCase: false, collected: 'x\n', kept: undefined },
  ])(
    'Given core.ignorecase=$ignoreCase, a gitlink new and a directory NEW holding x',
    ({ ignoreCase, collected, kept }) => {
      describe('When push runs with includeUntracked', () => {
        it('Then the directory is pruned only when the case is ignored', async () => {
          // Arrange
          const ctx = await setupRepo();
          await write(ctx, 'NEW/x', 'x\n');
          await replaceIndexEntries(ctx, [
            ...(await readIndex(ctx)).entries,
            indexEntryFromStat(
              await ctx.fs.lstat(`${ctx.layout.workDir}/NEW`),
              FILE_MODE.GITLINK as IndexEntry['mode'],
              GITLINK_A,
              'new' as FilePath,
            ),
          ]);
          await updateConfigEntries(ctx, [
            { section: 'core', key: 'ignorecase', value: String(ignoreCase) },
          ]);
          await write(ctx, 'a.txt', 'edited\n');
          const sut = stashPush;

          // Act
          const result = await sut(ctx, { includeUntracked: true });

          // Assert
          if (result.kind !== 'saved') throw new Error('expected saved');
          const w = await commitOf(ctx, result.stash);
          const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
          expect(await treeContent(ctx, uTree, 'NEW/x')).toBe(collected);
          expect(
            (await lstatOrUndefined(ctx, 'NEW/x')) === undefined
              ? undefined
              : await read(ctx, 'NEW/x'),
          ).toBe(kept);
        });
      });
    },
  );

  describe('Given a tracked a.txt swapped on disk for a directory holding u', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then a.txt/u is collected as untracked, the directory being no gitlink', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);
        await write(ctx, 'a.txt/u', 'u\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
        expect(await treeContent(ctx, uTree, 'a.txt/u')).toBe('u\n');
      });
    });
  });

  describe('Given untracked m/z and deep/er/w with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the emptied directories m, deep/er and deep are gone from the work tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'm/z', 'z\n');
        await write(ctx, 'deep/er/w', 'w\n');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'm')).toBeUndefined();
        expect(await lstatOrUndefined(ctx, 'deep/er')).toBeUndefined();
        expect(await lstatOrUndefined(ctx, 'deep')).toBeUndefined();
        expect(await read(ctx, 'a.txt')).toBe('committed\n');
      });
    });
  });

  describe('Given untracked m/z beside tracked m/t with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then m and m/t remain', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'm/t', 't\n', 'track m/t');
        await write(ctx, 'm/z', 'z\n');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'm')).toBeDefined();
        expect(await read(ctx, 'm/t')).toBe('t\n');
        expect(await lstatOrUndefined(ctx, 'm/z')).toBeUndefined();
      });
    });
  });

  describe('Given untracked m/z beside an ignored m/.cache with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then m and m/.cache remain', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, '.gitignore', 'm/.cache\n', 'ignore cache');
        await write(ctx, 'm/z', 'z\n');
        await write(ctx, 'm/.cache', 'cache\n');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'm')).toBeDefined();
        expect(await read(ctx, 'm/.cache')).toBe('cache\n');
        expect(await lstatOrUndefined(ctx, 'm/z')).toBeUndefined();
      });
    });
  });

  describe('Given an edited tracked file, an untracked file and an empty directory with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the empty directory is gone from the work tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await write(ctx, 'top', 'top\n');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/emptydir`);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(result.kind).toBe('saved');
        expect(await lstatOrUndefined(ctx, 'emptydir')).toBeUndefined();
      });
    });
  });

  describe('Given an edited tracked file and a nested empty chain nest/inner with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then nest and nest/inner are both gone', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/nest/inner`);
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'nest/inner')).toBeUndefined();
        expect(await lstatOrUndefined(ctx, 'nest')).toBeUndefined();
      });
    });
  });

  describe('Given untracked w/u beside an empty w/e with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then w/e and w are gone', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'w/u', 'u\n');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/w/e`);
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'w/e')).toBeUndefined();
        expect(await lstatOrUndefined(ctx, 'w')).toBeUndefined();
      });
    });
  });

  describe('Given an ignored file in a directory with an edited tracked file and includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the directory and the ignored file stay', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, '.gitignore', '*.cache\n', 'ignore caches');
        await write(ctx, 'a.txt', 'modified\n');
        await write(ctx, 'm/.cache', 'cache\n');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await read(ctx, 'm/.cache')).toBe('cache\n');
      });
    });
  });

  describe('Given an ignored empty directory with an edited tracked file and includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the ignored directory stays', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, '.gitignore', 'build/\n', 'ignore build');
        await write(ctx, 'a.txt', 'modified\n');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/build`);
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'build')).toBeDefined();
      });
    });
  });

  describe('Given a submodule whose directory is empty and an edited file with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the submodule directory stays', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await write(ctx, 'a.txt', 'modified\n');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await lstatOrUndefined(ctx, 'sub')).toBeDefined();
      });
    });
  });

  describe('Given an unpopulated submodule directory and an edited file with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the directory of the tracked gitlink is never removed', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/sub`);
        await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_A);
        await commit(ctx, { message: 'add submodule', author });
        await write(ctx, 'a.txt', 'modified\n');
        const rmdir = vi.spyOn(ctx.fs, 'rmdir');
        const sut = stashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(rmdir.mock.calls.map(([path]) => path)).not.toContain(`${ctx.layout.workDir}/sub`);
        expect(await lstatOrUndefined(ctx, 'sub')).toBeDefined();
      });
    });
  });

  describe('Given only an empty directory with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then there is nothing to save and the directory stays', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/emptydir`);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
        expect(await lstatOrUndefined(ctx, 'emptydir')).toBeDefined();
      });
    });
  });

  describe('Given an edited tracked file and an empty directory without includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the empty directory stays', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await ctx.fs.mkdir(`${ctx.layout.workDir}/emptydir`);
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await lstatOrUndefined(ctx, 'emptydir')).toBeDefined();
      });
    });
  });

  describe('Given a tracked directory replaced by an untracked file of the same name', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then the directory content is restored and the file is kept in the untracked commit', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFile(ctx, 'd/x', 'x\n', 'initial commit');
        await ctx.fs.rm(`${ctx.layout.workDir}/d/x`);
        await ctx.fs.rm(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'untracked\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        expect(w.parents).toHaveLength(3);
        const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
        expect(await treeContent(ctx, uTree, 'd')).toBe('untracked\n');
        expect(await read(ctx, 'd/x')).toBe('x\n');
      });
    });
  });

  describe('Given a tracked file replaced by an untracked file in a directory of the same name', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then the tracked file is back in the work tree', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFile(ctx, 'f', 'f\n', 'initial commit');
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await write(ctx, 'f/y', 'untracked\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(result.kind).toBe('saved');
        expect(await read(ctx, 'f')).toBe('f\n');
      });
    });
  });

  describe('Given a tracked edit and no untracked file', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then the third parent is a parentless commit holding the empty tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        expect(w.parents).toHaveLength(3);
        const u = await commitOf(ctx, w.parents[2] as ObjectId);
        expect(u.tree).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
        expect(u.parents).toEqual([]);
        expect(u.message.startsWith('untracked files on main: ')).toBe(true);
      });
    });
  });

  describe('Given a clean tree', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then nothing is saved', async () => {
        // Arrange
        const ctx = await setupRepo();
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
      });
    });
  });

  describe('Given a tracked lossy path and an untracked file named like its decoded view', () => {
    describe('When push runs with includeUntracked', () => {
      it('Then the untracked file is stashed and removed from the working tree', async () => {
        // Arrange
        const ctx = await setupRepo();
        const view = '\uFFFD.txt';
        await write(ctx, view, 'untracked\n');
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${view}`);
        const tracked = await readIndex(ctx);
        const lossy: IndexEntry = {
          ...indexEntryFromStat(
            stat,
            FILE_MODE.REGULAR,
            await writeObject(ctx, {
              type: 'blob',
              id: '' as ObjectId,
              content: new TextEncoder().encode('tracked\n'),
            }),
            view as FilePath,
          ),
          pathBytes: Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74),
        };
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync(
            {
              version: 2,
              entries: [...tracked.entries, lossy],
              extensions: [],
              trailerSha: new Uint8Array(0),
            },
            ctx,
          ),
        );

        // Act
        const result = await stashPush(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        expect(w.parents).toHaveLength(3);
        const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
        expect(await treeContent(ctx, uTree, view)).toBe('untracked\n');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/${view}`)).toBe(false);
      });
    });
  });

  describe('Given untracked files without includeUntracked', () => {
    describe('When push runs with only untracked files', () => {
      it('Then there is nothing to stash', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'new.txt', 'untracked\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/new.txt`)).toBe(true);
      });
    });
  });

  describe('Given an unborn HEAD (no initial commit)', () => {
    describe('When push runs', () => {
      it('Then it throws NO_INITIAL_COMMIT', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await write(ctx, 'a.txt', 'x\n');
        await add(ctx, ['a.txt']);

        // Act
        const act = stashPush(ctx, {});

        // Assert
        await act.catch((err: TsgitError) => {
          expect(err.data).toEqual({ code: 'NO_INITIAL_COMMIT' });
        });
        await expect(act).rejects.toBeInstanceOf(TsgitError);
      });
    });
  });
});

const pushChange = async (ctx: Context, content: string): Promise<ObjectId> => {
  await write(ctx, 'a.txt', content);
  const result = await stashPush(ctx, {});
  if (result.kind !== 'saved') throw new Error('expected saved');
  return result.stash;
};

describe('stash list', () => {
  describe('Given an empty stack', () => {
    describe('When list runs', () => {
      it('Then it yields no entries', async () => {
        // Arrange
        const ctx = await setupRepo();

        // Act
        const result = await stashList(ctx);

        // Assert
        expect(result).toEqual({ entries: [] });
      });
    });
  });

  describe('Given two stashes', () => {
    describe('When list runs', () => {
      it('Then entries are newest-first with stash@{N} selectors', async () => {
        // Arrange
        const ctx = await setupRepo();
        const first = await pushChange(ctx, 'one\n');
        const second = await pushChange(ctx, 'two\n');

        // Act
        const result = await stashList(ctx);

        // Assert
        expect(result.entries.map((e) => e.selector)).toEqual(['stash@{0}', 'stash@{1}']);
        expect(result.entries.map((e) => e.stash)).toEqual([second, first]);
      });
    });
  });
});

describe('stash drop', () => {
  describe('Given a three-entry stack', () => {
    describe('When the middle entry is dropped', () => {
      it('Then it is removed and the stack re-indexes', async () => {
        // Arrange — newest-first after pushes: third@0, second@1, first@2
        const ctx = await setupRepo();
        const first = await pushChange(ctx, 'one\n');
        const second = await pushChange(ctx, 'two\n');
        const third = await pushChange(ctx, 'three\n');

        // Act
        const result = await stashDrop(ctx, { index: 1 });

        // Assert
        expect(result).toEqual({ dropped: second, remaining: 2 });
        expect((await stashList(ctx)).entries.map((e) => e.stash)).toEqual([third, first]);
      });
    });
  });

  describe('Given a single-entry stack', () => {
    describe('When the only entry is dropped', () => {
      it('Then the stack is emptied', async () => {
        // Arrange
        const ctx = await setupRepo();
        await pushChange(ctx, 'one\n');

        // Act
        const result = await stashDrop(ctx, {});

        // Assert
        expect(result.remaining).toBe(0);
        expect((await stashList(ctx)).entries).toEqual([]);
      });
    });

    describe('When an out-of-range entry is dropped', () => {
      it('Then it throws STASH_NOT_FOUND', async () => {
        // Arrange
        const ctx = await setupRepo();
        await pushChange(ctx, 'one\n');

        // Act
        const act = stashDrop(ctx, { index: 9 });

        // Assert
        await act.catch((err: TsgitError) => {
          expect(err.data).toEqual({ code: 'STASH_NOT_FOUND', index: 9, stackSize: 1 });
        });
        await expect(act).rejects.toBeInstanceOf(TsgitError);
      });
    });
  });

  describe('Given an empty stack AND a malformed core.maxTreeDepth', () => {
    describe('When drop runs', () => {
      it('Then it dies on the repo-settings class, not STASH_NOT_FOUND', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[core]\n\tmaxTreeDepth = 2.5\n');
        invalidateConfigCache(ctx);

        // Act
        const act = stashDrop(ctx, {});

        // Assert
        await act.catch((err: TsgitError) => {
          expect(err.data.code).toBe('CONFIG_BAD_NUMERIC_VALUE');
        });
        await expect(act).rejects.toBeInstanceOf(TsgitError);
      });
    });
  });
});

const commit2 = async (ctx: Context, content: string, message: string): Promise<void> => {
  await write(ctx, 'a.txt', content);
  await add(ctx, ['a.txt']);
  await commit(ctx, { message, author });
};

describe('stash apply', () => {
  describe('Given a stash whose work tree equals its base because a tracked file became a directory', () => {
    describe('When apply runs', () => {
      it('Then it applies without writing AUTO_MERGE and keeps the index entries', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.rm(`${ctx.layout.workDir}/a.txt`);
        await write(ctx, 'a.txt/y', 'inside\n');
        const saved = await stashPush(ctx, {});
        if (saved.kind !== 'saved') throw new Error('expected saved');
        const entriesBefore = (await readIndex(ctx)).entries.map((e) => [e.path, e.id]);

        // Act
        const sut = stashApply;
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'applied', stash: saved.stash });
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/AUTO_MERGE`)).toBe(false);
        const entriesAfter = (await readIndex(ctx)).entries.map((e) => [e.path, e.id]);
        expect(entriesAfter).toEqual(entriesBefore);
      });
    });
  });

  describe('Given a stash whose work file equals the committed bytes while the index staged another blob', () => {
    describe('When apply runs with restoreIndex', () => {
      it('Then the index holds the staged blob and the work file keeps the committed bytes', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'staged\n');
        await add(ctx, ['a.txt']);
        await write(ctx, 'a.txt', 'committed\n');
        await stashPush(ctx, {});
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'a.txt');
        expect(entry?.id).toBe(await hashBlob(ctx, new TextEncoder().encode('staged\n')));
        expect(await read(ctx, 'a.txt')).toBe('committed\n');
      });
    });
  });

  describe('Given a stash staging only an executable bit the work tree leaves unset', () => {
    describe('When apply runs with restoreIndex', () => {
      it('Then the reinstated entry carries the staged executable mode', async () => {
        // Arrange
        const ctx = await setupRepo();
        const index = await readIndex(ctx);
        const lock = await acquireIndexLock(ctx);
        await lock.commit(
          index.entries.map((e) => ({ ...e, mode: FILE_MODE.EXECUTABLE })),
          'replace',
        );
        await stashPush(ctx, {});
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'a.txt');
        expect(entry?.mode).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given a staged type swap stashed plain', () => {
    describe('When stash apply runs with restoreIndex', () => {
      it('Then the reinstated entry d carries the stat of the written file', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'x\n', 'add d/x');
        await ctx.fs.rm(`${ctx.layout.workDir}/d/x`);
        await ctx.fs.rm(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'now a file\n');
        await add(ctx, ['d', 'd/x']);
        await stashPush(ctx, {});
        const sut = stashApply;

        // Act
        const result = await sut(ctx, { restoreIndex: true });

        // Assert
        expect(result.kind).toBe('applied');
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'd');
        const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/d`);
        expect(entry?.mtimeSeconds).toBe(Math.floor(stat.mtimeMs / 1000));
        expect(entry?.fileSize).toBe(stat.size);
      });
    });
  });

  describe('Given a stash of an unstaged change applied onto a clean tree', () => {
    describe('When apply runs', () => {
      it('Then the change returns to the working tree and stays unstaged', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        const saved = await stashPush(ctx, {});
        if (saved.kind !== 'saved') throw new Error('expected saved');

        // Act
        const result = await stashApply(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'applied', stash: saved.stash });
        expect(await read(ctx, 'a.txt')).toBe('modified\n');
        // Index still at HEAD → the change is unstaged.
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'a.txt');
        const blob = await readObject(ctx, entry?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('committed\n');
        // Stash retained after apply.
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });

  describe('Given a stash of a staged change applied with restoreIndex', () => {
    describe('When apply runs', () => {
      it('Then the staged content is reinstated in the index', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'staged\n');
        await add(ctx, ['a.txt']);
        await stashPush(ctx, {});

        // Act
        await stashApply(ctx, { restoreIndex: true });

        // Assert
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'a.txt');
        const blob = await readObject(ctx, entry?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('staged\n');
      });
    });
  });

  describe('Given an empty stack', () => {
    describe('When apply runs', () => {
      it('Then it throws STASH_NOT_FOUND', async () => {
        // Arrange
        const ctx = await setupRepo();

        // Act
        const act = stashApply(ctx, {});

        // Assert
        await act.catch((err: TsgitError) => {
          expect(err.data).toEqual({ code: 'STASH_NOT_FOUND', index: 0, stackSize: 0 });
        });
        await expect(act).rejects.toBeInstanceOf(TsgitError);
      });
    });
  });

  describe('Given refs/stash points at a non-stash commit (single parent)', () => {
    describe('When apply runs', () => {
      it('Then it refuses with INVALID_COMMIT', async () => {
        // Arrange — push a malformed W with only a [base] parent.
        const ctx = await setupRepo();
        const baseCommit = await commitFile(ctx, 'b.txt', 'x\n', 'second');
        const malformed = await writeObject(ctx, {
          type: 'commit',
          id: '' as ObjectId,
          data: {
            tree: (await commitOf(ctx, baseCommit.id)).tree,
            parents: [baseCommit.id],
            author,
            committer: author,
            message: 'not a stash',
            extraHeaders: [],
          },
        });
        await pushStashRef(ctx, malformed, 'bogus');

        // Act
        const act = stashApply(ctx, {});

        // Assert
        await act.catch((err: TsgitError) => {
          expect(err.data.code).toBe('INVALID_COMMIT');
        });
        await expect(act).rejects.toBeInstanceOf(TsgitError);
      });
    });
  });

  describe('Given the working tree diverged on the stashed path', () => {
    describe('When apply runs and the merge conflicts', () => {
      it('Then markers are written, the index is unmerged, and the stash is retained', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'stashed\n');
        await stashPush(ctx, {});
        await commit2(ctx, 'current\n', 'diverge');

        // Act
        const result = await stashApply(ctx, {});

        // Assert
        expect(result.kind).toBe('conflict');
        if (result.kind !== 'conflict') return;
        expect(result.conflicts.map((c) => c.path)).toEqual(['a.txt']);
        expect(await read(ctx, 'a.txt')).toContain('<<<<<<<');
        const idx = await readIndex(ctx);
        expect(idx.entries.filter((e) => e.path === 'a.txt').map((e) => e.flags.stage)).toEqual([
          1, 2, 3,
        ]);
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });

      it('Then the markers are labelled Updated upstream / Stashed changes', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'stashed\n');
        await stashPush(ctx, {});
        await commit2(ctx, 'current\n', 'diverge');

        // Act
        await stashApply(ctx, {});

        // Assert
        const file = await read(ctx, 'a.txt');
        expect(file).toContain('<<<<<<< Updated upstream\n');
        expect(file).toContain('>>>>>>> Stashed changes\n');
      });
    });
  });

  describe('Given content already present at the stashed path (working file or symlink)', () => {
    describe('When apply runs', () => {
      it.each([
        {
          label: 'a dirty working file on the stashed path',
          build: async (): Promise<Context> => {
            const ctx = await setupRepo();
            await write(ctx, 'a.txt', 'stashed\n');
            await stashPush(ctx, {});
            await write(ctx, 'a.txt', 'local edit\n');
            return ctx;
          },
          paths: ['a.txt'],
          preserved: { path: 'a.txt', content: 'local edit\n' },
        },
      ])(
        'Then it refuses with STASH_APPLY_WOULD_OVERWRITE for $label',
        async ({ build, paths, preserved }) => {
          // Arrange
          const ctx = await build();

          // Act
          let caught: unknown;
          try {
            await stashApply(ctx, {});
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data).toEqual({
            code: 'STASH_APPLY_WOULD_OVERWRITE',
            paths,
            localChanges: paths,
            untracked: [],
          });
          if (preserved !== undefined) {
            expect(await read(ctx, preserved.path)).toBe(preserved.content);
          }
        },
      );
    });
  });

  describe('Given an untracked path whose leading component is an obstruction', () => {
    describe('When apply runs', () => {
      it.each([
        {
          label: 'a regular file',
          plant: async (ctx: Context): Promise<void> => write(ctx, 'm', 'occupant\n'),
          kept: { symlink: false, target: undefined },
        },
        {
          label: 'a link to a file',
          plant: async (ctx: Context): Promise<void> =>
            ctx.fs.symlink('a.txt', `${ctx.layout.workDir}/m`),
          kept: { symlink: true, target: 'a.txt' },
        },
        {
          label: 'a link to a directory',
          plant: async (ctx: Context): Promise<void> => {
            await ctx.fs.mkdir(`${ctx.layout.workDir}/elsewhere`);
            await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/m`);
          },
          kept: { symlink: true, target: 'elsewhere' },
        },
        {
          label: 'a dangling link',
          plant: async (ctx: Context): Promise<void> =>
            ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/m`),
          kept: { symlink: true, target: 'nowhere' },
        },
      ])(
        'Then it throws with blockedAt m, keeps $label and writes only the entries before it',
        async ({ plant, kept }) => {
          // Arrange
          const ctx = await stashFourUntracked();
          await plant(ctx);
          const sut = stashApply;

          // Act
          const data = await refusalDataOf(() => sut(ctx, {}));

          // Assert
          expect(data).toEqual({
            code: 'STASH_UNTRACKED_NOT_RESTORED',
            existing: [],
            blockedAt: 'm',
          });
          expect(await read(ctx, 'a')).toBe('a\n');
          const stat = await lstatOrUndefined(ctx, 'm');
          expect(stat?.isSymbolicLink).toBe(kept.symlink);
          if (kept.target !== undefined) {
            expect(await ctx.fs.readlink(`${ctx.layout.workDir}/m`)).toBe(kept.target);
          }
          for (const name of NOT_WRITTEN) {
            expect(await lstatOrUndefined(ctx, name)).toBeUndefined();
          }
        },
      );
    });
  });

  describe('Given content already present at a stashed untracked path', () => {
    describe('When apply runs', () => {
      it.each([
        {
          label: 'a dangling symlink',
          // The lstat-based presence probe sees the link where a
          // target-following probe would not (its target does not exist).
          squat: async (ctx: Context): Promise<void> =>
            ctx.fs.symlink('/nonexistent/target', `${ctx.layout.workDir}/new.txt`),
        },
        {
          label: 'an untracked file',
          squat: async (ctx: Context): Promise<void> => write(ctx, 'new.txt', 'in the way\n'),
        },
      ])('Then it throws STASH_UNTRACKED_NOT_RESTORED and keeps $label', async ({ squat }) => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'new.txt', 'untracked\n');
        await stashPush(ctx, { includeUntracked: true });
        await squat(ctx);
        const before = await lstatOrUndefined(ctx, 'new.txt');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_UNTRACKED_NOT_RESTORED', existing: ['new.txt'] });
        const after = await lstatOrUndefined(ctx, 'new.txt');
        expect(after?.isSymbolicLink).toBe(before?.isSymbolicLink);
        expect(after?.size).toBe(before?.size);
      });
    });
  });

  describe('Given a stashed untracked path recreated after the push', () => {
    describe('When apply runs', () => {
      it('Then the other untracked paths and the tracked edit are applied and the recreated file is kept', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        for (const name of ['a', 'm/z', 'u', 'z']) await write(ctx, name, `${name}\n`);
        await stashPush(ctx, { includeUntracked: true });
        await write(ctx, 'u', 'other\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_UNTRACKED_NOT_RESTORED', existing: ['u'] });
        expect(await read(ctx, 'a')).toBe('a\n');
        expect(await read(ctx, 'm/z')).toBe('m/z\n');
        expect(await read(ctx, 'z')).toBe('z\n');
        expect(await read(ctx, 'u')).toBe('other\n');
        expect(await read(ctx, 'a.txt')).toBe('edited\n');
      });
    });
  });

  describe('Given a staged directory-to-file stash', () => {
    describe('When apply runs after a file under the directory was edited', () => {
      it('Then it refuses with the local-changes class only', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'x\n', 'add d/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'file\n');
        await add(ctx, ['d']);
        await stashPush(ctx, {});
        await write(ctx, 'd/x', 'edited\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['d/x'],
          localChanges: ['d/x'],
          untracked: [],
        });
      });
    });

    describe('When apply runs after an untracked file appeared under the directory', () => {
      it('Then it refuses with the untracked class only', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'x\n', 'add d/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'file\n');
        await add(ctx, ['d']);
        await stashPush(ctx, {});
        await write(ctx, 'd/u', 'in the way\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['d'],
          localChanges: [],
          untracked: ['d'],
        });
      });
    });
  });

  describe('Given a stash holding a tracked edit and an untracked file', () => {
    const stashEditAndUntracked = async (): Promise<Context> => {
      const ctx = await setupRepo();
      await write(ctx, 'a.txt', 'stashed\n');
      await write(ctx, 'u', 'untracked\n');
      await stashPush(ctx, { includeUntracked: true });
      return ctx;
    };

    describe('When apply runs after the tracked file was edited again', () => {
      it('Then the merge refuses and the untracked file is restored', async () => {
        // Arrange
        const ctx = await stashEditAndUntracked();
        await write(ctx, 'a.txt', 'local edit\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toStrictEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a.txt'],
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect('untrackedNotRestored' in (data as object)).toBe(false);
        expect(await read(ctx, 'u')).toBe('untracked\n');
        expect(await read(ctx, 'a.txt')).toBe('local edit\n');
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });

    describe('When apply runs after the tracked file was committed differently', () => {
      it('Then the conflict is returned and the untracked file is restored', async () => {
        // Arrange
        const ctx = await stashEditAndUntracked();
        await commit2(ctx, 'current\n', 'diverge');
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({
          kind: 'conflict',
          conflicts: [{ path: 'a.txt', type: expect.any(String) }],
        });
        expect(await read(ctx, 'u')).toBe('untracked\n');
      });
    });

    describe('When apply runs after the tracked file was edited again and the untracked path recreated', () => {
      it('Then the refusal carries the restore report', async () => {
        // Arrange
        const ctx = await stashEditAndUntracked();
        await write(ctx, 'a.txt', 'local edit\n');
        await write(ctx, 'u', 'other\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a.txt'],
          localChanges: ['a.txt'],
          untracked: [],
          untrackedNotRestored: { existing: ['u'] },
        });
        expect(await read(ctx, 'u')).toBe('other\n');
      });
    });

    describe('When apply conflicts and the untracked path was recreated', () => {
      it('Then the conflict result carries the restore report', async () => {
        // Arrange
        const ctx = await stashEditAndUntracked();
        await commit2(ctx, 'current\n', 'diverge');
        await write(ctx, 'u', 'other\n');
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({
          kind: 'conflict',
          conflicts: [{ path: 'a.txt', type: expect.any(String) }],
          untrackedNotRestored: { existing: ['u'] },
        });
      });
    });

    describe('When pop conflicts and the untracked path was recreated', () => {
      it('Then the conflict result carries the report and the stash is kept', async () => {
        // Arrange
        const ctx = await stashEditAndUntracked();
        await commit2(ctx, 'current\n', 'diverge');
        await write(ctx, 'u', 'other\n');
        const sut = stashPop;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({
          kind: 'conflict',
          conflicts: [{ path: 'a.txt', type: expect.any(String) }],
          untrackedNotRestored: { existing: ['u'] },
        });
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });

  describe('Given a directory replaced by an untracked file of the same name', () => {
    describe('When apply runs on the reset tree', () => {
      it('Then the merge deletes the tracked entry and the file is restored', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'x\n', 'add d/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'file\n');
        await stashPush(ctx, { includeUntracked: true });
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'd')).toBe('file\n');
        expect(await lstatOrUndefined(ctx, 'd/x')).toBeUndefined();
      });
    });
  });

  describe('Given stashed untracked paths u, v, w and x with u and w already present', () => {
    describe('When apply runs', () => {
      it.each([
        {
          label: 'a directory holding a file',
          squat: async (ctx: Context): Promise<void> => write(ctx, 'u/inner', 'kept\n'),
        },
        {
          label: 'an empty directory',
          squat: async (ctx: Context): Promise<void> => ctx.fs.mkdir(`${ctx.layout.workDir}/u`),
        },
        {
          label: 'a dangling link',
          squat: async (ctx: Context): Promise<void> =>
            ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/u`),
        },
      ])(
        'Then it lists both present paths in order and still writes the free ones: $label at u',
        async ({ squat }) => {
          // Arrange
          const ctx = await setupRepo();
          for (const name of ['u', 'v', 'w', 'x']) await write(ctx, name, `${name}\n`);
          await stashPush(ctx, { includeUntracked: true });
          await squat(ctx);
          await write(ctx, 'w', 'other\n');
          const sut = stashApply;

          // Act
          const data = await refusalDataOf(() => sut(ctx, {}));

          // Assert
          expect(data).toStrictEqual({
            code: 'STASH_UNTRACKED_NOT_RESTORED',
            existing: ['u', 'w'],
          });
          expect(await read(ctx, 'v')).toBe('v\n');
          expect(await read(ctx, 'x')).toBe('x\n');
          expect(await read(ctx, 'w')).toBe('other\n');
        },
      );
    });
  });

  describe('Given stashed untracked paths m/y and m/z with no m on disk', () => {
    describe('When apply runs', () => {
      it('Then both are restored', async () => {
        // Arrange
        const ctx = await setupRepo();
        for (const name of ['m/y', 'm/z']) await write(ctx, name, `${name}\n`);
        await stashPush(ctx, { includeUntracked: true });
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'm/y')).toBe('m/y\n');
        expect(await read(ctx, 'm/z')).toBe('m/z\n');
      });
    });
  });

  describe('Given an include-untracked stash applied onto a clean tree', () => {
    describe('When apply runs', () => {
      it('Then the untracked file is restored', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'new.txt', 'untracked\n');
        await stashPush(ctx, { includeUntracked: true });

        // Act
        await stashApply(ctx, {});

        // Assert
        expect(await read(ctx, 'new.txt')).toBe('untracked\n');
      });
    });
  });

  describe('Given an include-untracked stash with a regular file', () => {
    describe('When apply runs', () => {
      it('Then routes through writeWorkingTreeEntryStream and restored bytes match source', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'streamed.txt', 'streamed content\n');
        await stashPush(ctx, { includeUntracked: true });
        const writeStreamSpy = vi.spyOn(writeFileMod, 'writeWorkingTreeEntryStream');

        // Act
        await stashApply(ctx, {});

        // Assert
        expect(writeStreamSpy).toHaveBeenCalled();
        expect(await read(ctx, 'streamed.txt')).toBe('streamed content\n');

        writeStreamSpy.mockRestore();
      });
    });
  });

  describe('Given an include-untracked stash with a large-ish blob (dropped size cap)', () => {
    describe('When apply runs', () => {
      it('Then restore succeeds with no size cap', async () => {
        // Arrange — large enough that any explicit cap would be visible; no OBJECT_TOO_LARGE expected
        const ctx = await setupRepo();
        const largeContent = 'x'.repeat(2048);
        await write(ctx, 'large.bin', largeContent);
        await stashPush(ctx, { includeUntracked: true });

        // Act — must not throw
        await stashApply(ctx, {});

        // Assert — called with exactly (ctx, id): no third options argument (no maxBytes)
        expect(await read(ctx, 'large.bin')).toBe(largeContent);
      });
    });
  });

  describe('Given an unreadable alternate and an untracked entry whose small packed blob is not in the primary store', () => {
    describe('When apply runs', () => {
      it("Then the path exists with size 0 and the call rejects with the alternate's error", async () => {
        // Arrange
        const alternateObjects = '/repo/alt/objects';
        const ctx = createMemoryContext({
          files: {
            '/repo/.git/objects/info/alternates': new TextEncoder().encode(`${alternateObjects}\n`),
          },
        });
        await init(ctx);
        await commitFile(ctx, 'a.txt', 'committed\n', 'initial commit');
        const absentBlob = 'c'.repeat(40) as ObjectId;
        const untrackedTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [treeEntry(FILE_MODE.REGULAR, 'packed.txt', absentBlob)],
        });
        await pushHostileUntrackedStash(ctx, untrackedTree);
        const write = vi.spyOn(ctx.fs, 'write');
        // A write through an alternate that cannot load is refused, so the fault is planted after the setup.
        await ctx.fs.write(
          `${alternateObjects}/pack/multi-pack-index`,
          Uint8Array.from([0x00, 0x49, 0x44, 0x58, 1, 1, 1, 0, ...new Array(8).fill(0)]),
        );

        // Act
        let failure: unknown;
        try {
          await stashApply({ ...ctx, session: createSession() }, {});
        } catch (error) {
          failure = error;
        }

        // Assert
        expect((failure as TsgitError).data).toMatchObject({ code: 'INVALID_MULTI_PACK_INDEX' });
        expect((await ctx.fs.read(`${ctx.layout.workDir}/packed.txt`)).length).toBe(0);
        expect(
          write.mock.calls
            .filter(([, , options]) => options?.mode !== undefined)
            .map(([path]) => path),
        ).toEqual([`${ctx.layout.workDir}/packed.txt`]);
      });
    });
  });

  describe('Given an untracked tree holding a lossy name and its U+FFFD twin present in the working tree', () => {
    describe('When apply runs', () => {
      it('Then the twin does not count as an overwrite and no fs probe names an escape', async () => {
        // Arrange
        const ctx = await setupRepo();
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('payload\n'),
        });
        const untrackedTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [
            treeEntry(FILE_MODE.REGULAR, Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74), blob),
          ],
        });
        await pushHostileUntrackedStash(ctx, untrackedTree);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/\uFFFD.txt`, 'twin');
        const lstatSpy = vi.spyOn(ctx.fs, 'lstat');
        const lexistsSpy = ctx.fs.lexists === undefined ? undefined : vi.spyOn(ctx.fs, 'lexists');
        const sut = stashApply;

        // Act
        const result = await sut({ ...ctx, session: createSession() }, {});

        // Assert
        const probed = [...lstatSpy.mock.calls, ...(lexistsSpy?.mock.calls ?? [])].flat();
        expect(probed.filter((arg) => /[\uDC80-\uDCFF]/.test(String(arg)))).toEqual([]);
        expect(result.kind).toBe('applied');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/\uFFFD.txt`)).toBe('twin');
      });
    });
  });

  describe('Given an include-untracked stash whose untracked tree carries a hostile entry name', () => {
    describe('When apply runs', () => {
      it.each([
        {
          label: 'a `.git/hooks/pre-commit` path',
          hostilePath: '.git/hooks/pre-commit',
          buildUntrackedTree: async (ctx: Context): Promise<ObjectId> => {
            const hookBlob = await writeObject(ctx, {
              type: 'blob',
              id: '' as ObjectId,
              content: new TextEncoder().encode('#!/bin/sh\necho pwned\n'),
            });
            const hooksTree = await writeObject(ctx, {
              type: 'tree',
              id: '' as ObjectId,
              entries: [treeEntry(FILE_MODE.REGULAR, 'pre-commit', hookBlob)],
            });
            const gitDirTree = await writeObject(ctx, {
              type: 'tree',
              id: '' as ObjectId,
              entries: [treeEntry(FILE_MODE.DIRECTORY, 'hooks', hooksTree)],
            });
            return writeObject(ctx, {
              type: 'tree',
              id: '' as ObjectId,
              entries: [treeEntry(FILE_MODE.DIRECTORY, '.git', gitDirTree)],
            });
          },
        },
        {
          label: 'a top-level `git~1` NTFS short-name alias entry',
          hostilePath: 'git~1',
          buildUntrackedTree: async (ctx: Context): Promise<ObjectId> => {
            const blob = await writeObject(ctx, {
              type: 'blob',
              id: '' as ObjectId,
              content: new TextEncoder().encode('payload\n'),
            });
            return writeObject(ctx, {
              type: 'tree',
              id: '' as ObjectId,
              entries: [treeEntry(FILE_MODE.REGULAR, 'git~1', blob)],
            });
          },
        },
      ])(
        'Then it refuses with INVALID_INDEX_ENTRY and writes nothing to the working tree for $label',
        async ({ buildUntrackedTree, hostilePath }) => {
          // Arrange
          const ctx = await setupRepo();
          const untrackedTree = await buildUntrackedTree(ctx);
          await pushHostileUntrackedStash(ctx, untrackedTree);

          // Act
          let caught: unknown;
          try {
            await stashApply(ctx, {});
          } catch (err) {
            caught = err;
          }

          // Assert — refused with the whole-tree name gate's error, and the
          // hostile path was never written (the validation pre-pass runs
          // over every entry before the write loop starts).
          expect(caught).toBeInstanceOf(TsgitError);
          expect((caught as TsgitError).data.code).toBe('INVALID_INDEX_ENTRY');
          expect(await ctx.fs.exists(`${ctx.layout.workDir}/${hostilePath}`)).toBe(false);
        },
      );
    });
  });

  describe('Given an include-untracked stash whose untracked tree holds x\\y', () => {
    const seedBackslashStash = async (): Promise<Context> => {
      const ctx = await setupRepo();
      const blob = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new TextEncoder().encode('payload\n'),
      });
      const untrackedTree = await writeObject(ctx, {
        type: 'tree',
        id: '' as ObjectId,
        entries: [treeEntry(FILE_MODE.REGULAR, 'x\\y', blob)],
      });
      await pushHostileUntrackedStash(ctx, untrackedTree);
      return ctx;
    };

    describe('When apply runs under Windows path syntax', () => {
      it('Then it refuses with the backslash reason and writes nothing', async () => {
        // Arrange
        const ctx = await seedBackslashStash();
        const sut = stashApply;

        // Act
        let caught: unknown;
        try {
          await sut({ ...ctx, windowsPathSyntax: true }, {});
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'INVALID_INDEX_ENTRY',
          offset: -1,
          reason: 'backslash rejected under Windows path syntax',
        });
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/x\\y`)).toBe(false);
      });
    });

    describe('When apply runs under POSIX path syntax', () => {
      it('Then it resolves and writes the blob', async () => {
        // Arrange
        const ctx = await seedBackslashStash();
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/x\\y`)).toBe('payload\n');
      });
    });
  });

  describe('Given an include-untracked stash whose untracked tree holds a non-UTF-8 name and a twin on disk named by its U+FFFD view', () => {
    describe('When apply runs', () => {
      it('Then it does not refuse, leaves the twin alone and writes no lone-surrogate name', async () => {
        // Arrange
        const ctx = await setupRepo();
        const blob = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: new TextEncoder().encode('raw\n'),
        });
        const untrackedTree = await writeObject(ctx, {
          type: 'tree',
          id: '' as ObjectId,
          entries: [
            treeEntry(FILE_MODE.REGULAR, Uint8Array.from([0xff, 0x2e, 0x74, 0x78, 0x74]), blob),
          ],
        });
        await pushHostileUntrackedStash(ctx, untrackedTree);
        await write(ctx, '\uFFFD.txt', 'twin\n');
        const spies = [
          vi.spyOn(ctx.fs, 'write'),
          vi.spyOn(ctx.fs, 'writeUtf8'),
          vi.spyOn(ctx.fs, 'mkdir'),
          vi.spyOn(ctx.fs, 'rm'),
        ];

        // Act
        const sut = stashApply;
        const result = await sut({ ...ctx, session: createSession() }, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, '\uFFFD.txt')).toBe('twin\n');
        const touched = spies.flatMap((spy) => spy.mock.calls.map(([path]) => String(path)));
        expect(touched.filter((path) => /[\uDC80-\uDCFF]/.test(path))).toEqual([]);
        expect(touched.filter((path) => path.includes('\uFFFD.txt'))).toEqual([]);
      });
    });
  });
});

const STASH_CLOCK_MS = 1_700_000_000_000;
const DRIFT_MS = 10_000;

/** A stash of an edit to a.txt, then clean b.txt rewritten with the same bytes later. */
const repoWithDriftedBystander = async (): Promise<Context> => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(STASH_CLOCK_MS);
  const ctx = await setupRepo();
  await commitFile(ctx, 'b.txt', 'bystander\n', 'add b');
  await write(ctx, 'a.txt', 'modified\n');
  await stashPush(ctx, {});
  vi.setSystemTime(STASH_CLOCK_MS + DRIFT_MS);
  await write(ctx, 'b.txt', 'bystander\n');
  return ctx;
};

const mtimeOf = async (ctx: Context, path: string): Promise<number> => {
  const found = (await readIndex(ctx)).entries.find((e) => e.path === path);
  if (found === undefined) throw new Error(`${path} is not tracked`);
  return found.mtimeSeconds;
};

describe('stash apply during a pending operation', () => {
  describe.each(['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'])(
    'Given %s naming HEAD and a stashed edit',
    (marker) => {
      describe('When stash apply runs', () => {
        it('Then it applies and the marker stays', async () => {
          // Arrange
          const ctx = await setupRepo();
          await write(ctx, 'a.txt', 'stashed\n');
          await stashPush(ctx, {});
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${marker}`, `${await headId(ctx)}\n`);
          const sut = stashApply;

          // Act
          const result = await sut(ctx, {});

          // Assert
          expect(result.kind).toBe('applied');
          expect(await read(ctx, 'a.txt')).toBe('stashed\n');
          expect(await ctx.fs.exists(`${ctx.layout.gitDir}/${marker}`)).toBe(true);
        });
      });
    },
  );
});

describe('stash apply and pop open with the index refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Given a stash and a clean bystander rewritten later with the same bytes', () => {
    describe('When stash apply runs', () => {
      it('Then the bystander entry records its new mtime', async () => {
        // Arrange
        const ctx = await repoWithDriftedBystander();
        const before = await mtimeOf(ctx, 'b.txt');
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await mtimeOf(ctx, 'b.txt')).toBeGreaterThan(before);
      });
    });

    describe('When stash pop runs', () => {
      it('Then the bystander entry is refreshed and the stash dropped', async () => {
        // Arrange
        const ctx = await repoWithDriftedBystander();
        const before = await mtimeOf(ctx, 'b.txt');
        const sut = stashPop;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await mtimeOf(ctx, 'b.txt')).toBeGreaterThan(before);
        expect((await stashList(ctx)).entries).toEqual([]);
      });
    });
  });

  describe('Given a stash whose path is dirty and a drifted bystander', () => {
    describe('When stash apply refuses', () => {
      it('Then the bystander entry is refreshed anyway', async () => {
        // Arrange
        const ctx = await repoWithDriftedBystander();
        await write(ctx, 'a.txt', 'dirty\n');
        const before = await mtimeOf(ctx, 'b.txt');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a.txt'],
          localChanges: ['a.txt'],
          untracked: [],
        });
        expect('untrackedNotRestored' in (data as object)).toBe(false);
        expect(await mtimeOf(ctx, 'b.txt')).toBeGreaterThan(before);
      });
    });
  });

  describe('Given an empty stack and a drifted bystander', () => {
    describe('When stash apply runs', () => {
      it('Then it refuses STASH_NOT_FOUND and leaves the index bytes unchanged', async () => {
        // Arrange
        const ctx = await repoWithDriftedBystander();
        await stashDrop(ctx, {});
        const indexPath = `${ctx.layout.gitDir}/index`;
        const before = await ctx.fs.read(indexPath);
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_NOT_FOUND',
          index: 0,
          stackSize: 0,
        });
        expect(await ctx.fs.read(indexPath)).toEqual(before);
      });
    });
  });
});

describe('stash pop', () => {
  describe('Given a clean apply', () => {
    describe('When pop runs', () => {
      it('Then the change is applied and the stash is dropped', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await stashPush(ctx, {});

        // Act
        const result = await stashPop(ctx, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'a.txt')).toBe('modified\n');
        expect((await stashList(ctx)).entries).toEqual([]);
      });
    });
  });

  describe('Given a link to a directory squatting the leading component of a stashed untracked path', () => {
    describe('When pop runs', () => {
      it('Then it throws STASH_UNTRACKED_NOT_RESTORED and the stash is kept', async () => {
        // Arrange
        const ctx = await stashFourUntracked();
        await ctx.fs.mkdir(`${ctx.layout.workDir}/elsewhere`);
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/m`);
        const sut = stashPop;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({
          code: 'STASH_UNTRACKED_NOT_RESTORED',
          existing: [],
          blockedAt: 'm',
        });
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });

  describe('Given CHERRY_PICK_HEAD naming HEAD and a stashed edit', () => {
    describe('When pop runs', () => {
      it('Then it applies, drops the stash and the marker stays', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'stashed\n');
        await stashPush(ctx, {});
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`, `${await headId(ctx)}\n`);
        const sut = stashPop;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'a.txt')).toBe('stashed\n');
        expect((await stashList(ctx)).entries).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/CHERRY_PICK_HEAD`)).toBe(true);
      });
    });
  });

  describe('Given a conflicting apply', () => {
    describe('When pop runs', () => {
      it('Then the conflict is reported and the stash is retained', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'stashed\n');
        await stashPush(ctx, {});
        await commit2(ctx, 'current\n', 'diverge');

        // Act
        const result = await stashPop(ctx, {});

        // Assert
        expect(result.kind).toBe('conflict');
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });
});

const makeBare = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
  return asBareContext(ctx);
};

const codeAndOp = async (p: Promise<unknown>): Promise<{ code?: string; operation?: string }> => {
  try {
    await p;
    return {};
  } catch (err) {
    return (err as { data?: { code?: string; operation?: string } }).data ?? {};
  }
};

describe('stash on a bare repository', () => {
  describe('Given a bare repo', () => {
    describe('When push runs', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=stash', async () => {
        // Arrange
        const ctx = await makeBare();

        // Act + Assert
        const data = await codeAndOp(stashPush(ctx, {}));
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe('stash');
      });
    });

    describe('When apply runs', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=stash apply', async () => {
        // Arrange
        const ctx = await makeBare();

        // Act + Assert
        const data = await codeAndOp(stashApply(ctx, {}));
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe('stash apply');
      });
    });

    describe('When drop runs', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=stash drop', async () => {
        // Arrange
        const ctx = await makeBare();

        // Act + Assert
        const data = await codeAndOp(stashDrop(ctx, {}));
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe('stash drop');
      });
    });

    describe('When list runs', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=stash list', async () => {
        // Arrange
        const ctx = await makeBare();

        // Act + Assert
        const data = await codeAndOp(stashList(ctx));
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe('stash list');
      });
    });

    describe('When pop runs', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=stash pop (not stash apply)', async () => {
        // Arrange — the gate sits in stashPop itself, ahead of the stashApply
        // delegation, so the operation string names 'pop', not 'apply'.
        const ctx = await makeBare();

        // Act + Assert
        const data = await codeAndOp(stashPop(ctx, {}));
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        expect(data.operation).toBe('stash pop');
      });
    });
  });
});

describe('autostash on a bare repository', () => {
  describe('Given a bare repo', () => {
    describe('When the autostash is created', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=rebase', async () => {
        // Arrange
        const ctx = await makeBare();
        const sut = createAutostash;

        // Act
        const data = await codeAndOp(sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'rebase' });
      });
    });

    describe('When the autostash is applied', () => {
      it('Then it throws WORK_TREE_REQUIRED with operation=rebase', async () => {
        // Arrange
        const ctx = await makeBare();
        const sut = applyAutostash;

        // Act
        const data = await codeAndOp(sut(ctx, '1'.repeat(40) as ObjectId));

        // Assert
        expect(data).toEqual({ code: 'WORK_TREE_REQUIRED', operation: 'rebase' });
      });
    });
  });
});

describe('stash push — HEAD resolution errors', () => {
  describe('Given a cyclic HEAD ref chain', () => {
    describe('When push runs', () => {
      it('Then the underlying ref error is re-thrown, not mapped to NO_INITIAL_COMMIT', async () => {
        // Arrange — HEAD → main → main (self-cycle).
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/main\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, 'ref: refs/heads/main\n');

        // Act + Assert
        const data = await codeAndOp(stashPush(ctx, {}));
        expect(data.code).not.toBe('NO_INITIAL_COMMIT');
        expect(data.code).toBe('REF_CYCLE_DETECTED');
      });
    });
  });
});

describe('stash lock hygiene', () => {
  describe('Given a no-op push on a clean tree', () => {
    describe('When a real push follows on the same repo', () => {
      it('Then the second push succeeds (the first released the index lock)', async () => {
        // Arrange
        const ctx = await setupRepo();
        expect((await stashPush(ctx, {})).kind).toBe('no-local-changes');

        // Act
        await write(ctx, 'a.txt', 'modified\n');
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a clean apply', () => {
    describe('When a push follows on the same repo', () => {
      it('Then the push succeeds (apply released the index lock)', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'modified\n');
        await stashPush(ctx, {});
        expect((await stashApply(ctx, {})).kind).toBe('applied');

        // Act — index lock must be free for this push.
        await write(ctx, 'a.txt', 'again\n');
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });
});

describe('stash apply — index staging', () => {
  describe('Given a staged change applied without restoreIndex', () => {
    describe('When apply runs', () => {
      it('Then the change returns unstaged (the index is NOT reinstated)', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'staged\n');
        await add(ctx, ['a.txt']);
        await stashPush(ctx, {});

        // Act — no restoreIndex.
        await stashApply(ctx, {});

        // Assert — working tree carries the change, but the index stays at HEAD.
        expect(await read(ctx, 'a.txt')).toBe('staged\n');
        const idx = await readIndex(ctx);
        const entry = idx.entries.find((e) => e.path === 'a.txt');
        const blob = await readObject(ctx, entry?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('committed\n');
      });
    });
  });
});

const TEN_LINES = Array.from({ length: 10 }, (_, i) => `l${i + 1}\n`).join('');

const withLine = (n: number, text: string): string =>
  TEN_LINES.split('\n')
    .map((line, i) => (i === n - 1 ? text : line))
    .join('\n');

const stageAndStash = async (
  ctx: Context,
  staged: Readonly<Record<string, string>>,
  worked: Readonly<Record<string, string>>,
  input: { readonly includeUntracked?: true } = {},
): Promise<void> => {
  for (const [path, content] of Object.entries(staged)) await write(ctx, path, content);
  if (Object.keys(staged).length > 0) await add(ctx, Object.keys(staged));
  for (const [path, content] of Object.entries(worked)) await write(ctx, path, content);
  await stashPush(ctx, input);
};

/** `f` staged as `I` then worked as `W` and `g` edited; `f` committed as `W` afterwards. */
const setupStagedConflict = async (input: { readonly includeUntracked?: true } = {}) => {
  const ctx = await setupRepo();
  await commitFile(ctx, 'f', TEN_LINES, 'add f');
  await commitFile(ctx, 'g', 'g0\n', 'add g');
  if (input.includeUntracked === true) await write(ctx, 'u', 'u\n');
  await stageAndStash(ctx, { f: 'I\n' }, { f: 'W\n', g: 'g1\n' }, input);
  await commitFile(ctx, 'f', 'W\n', 'commit W');
  return ctx;
};

const blobTextAt = async (ctx: Context, path: string): Promise<string> => {
  const entry = (await readIndex(ctx)).entries.find((e) => e.path === path);
  const blob = await readObject(ctx, entry?.id as ObjectId);
  return blob.type === 'blob' ? new TextDecoder().decode(blob.content) : '<not-blob>';
};

/** `f` staged as `L2` and `g` edited in the stash; afterwards `h` is staged, off HEAD. */
const setupStagedOffHead = async (input: { readonly includeUntracked?: true }) => {
  const ctx = await setupRepo();
  await commitFile(ctx, 'f', TEN_LINES, 'add f');
  await commitFile(ctx, 'g', 'g0\n', 'add g');
  if (input.includeUntracked === true) await write(ctx, 'u', 'u\n');
  await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, { g: 'g1\n' }, input);
  await write(ctx, 'h', 'h\n');
  await add(ctx, ['h']);
  return ctx;
};

describe('stash apply — index-side judge', () => {
  describe('Given a staged path that no longer applies to the current index', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then it refuses with the path before the work-tree merge writes anything', async () => {
        // Arrange
        const ctx = await setupStagedConflict();
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['f'] });
        expect(await read(ctx, 'g')).toBe('g0\n');
        expect(await lstatOrUndefined(ctx, '.git/AUTO_MERGE')).toBeUndefined();
        expect(await blobTextAt(ctx, 'f')).toBe('W\n');
      });
    });

    describe('When stashPop runs with restoreIndex', () => {
      it('Then it refuses and keeps the stash entry', async () => {
        // Arrange
        const ctx = await setupStagedConflict();
        const sut = stashPop;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['f'] });
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });

    describe('When stashApply runs without restoreIndex', () => {
      it('Then the work tree merge applies', async () => {
        // Arrange
        const ctx = await setupStagedConflict();
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'g')).toBe('g1\n');
      });
    });
  });

  describe('Given the same refusal with an untracked file in the stash', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the untracked file is not restored', async () => {
        // Arrange
        const ctx = await setupStagedConflict({ includeUntracked: true });
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['f'] });
        expect(await lstatOrUndefined(ctx, 'u')).toBeUndefined();
      });
    });
  });

  describe('Given a staged deletion of a path the current commit changed', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the index side refuses instead of the work-tree modify/delete conflict', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await commitFile(ctx, 'g', 'g0\n', 'add g');
        await rm(ctx, ['f']);
        await write(ctx, 'g', 'g1\n');
        await stashPush(ctx, {});
        await commitFile(ctx, 'f', withLine(9, 'L9\n'), 'change f');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['f'] });
        expect(await lstatOrUndefined(ctx, '.git/AUTO_MERGE')).toBeUndefined();
      });
    });
  });

  describe('Given a new path a and an edited path b that the current commit cannot take', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the paths come in index order, not the order the trees list them', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'b', 'b0\n', 'add b');
        await stageAndStash(ctx, { a: 'A\n', b: 'b1\n' }, {});
        await rm(ctx, ['b']);
        await commitFile(ctx, 'a', 'other\n', 'add a, drop b');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['a', 'b'] });
      });
    });
  });

  describe('Given two staged paths that both no longer apply', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then both paths are listed', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'f0\n', 'add f');
        await commitFile(ctx, 'g', 'g0\n', 'add g');
        await stageAndStash(ctx, { f: 'f1\n', g: 'g1\n' }, {});
        await commitFile(ctx, 'f', 'f2\n', 'change f');
        await commitFile(ctx, 'g', 'g2\n', 'change g');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({ code: 'STASH_INDEX_CONFLICT', paths: ['f', 'g'] });
      });
    });
  });

  describe('Given a staged path the current commit already holds', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the stash applies and the index is reinstated', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, {});
        await commitFile(ctx, 'f', withLine(2, 'L2\n'), 'commit L2');
        const sut = stashApply;

        // Act
        const result = await sut(ctx, { restoreIndex: true });

        // Assert
        expect(result.kind).toBe('applied');
        expect(await blobTextAt(ctx, 'f')).toBe(withLine(2, 'L2\n'));
      });
    });
  });

  describe('Given a staged path that equals the base while the work tree changed', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the stash applies', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await stageAndStash(ctx, {}, { f: withLine(2, 'L2\n') });
        await commitFile(ctx, 'h', 'h\n', 'add h');
        const sut = stashApply;

        // Act
        const result = await sut(ctx, { restoreIndex: true });

        // Assert
        expect(result.kind).toBe('applied');
        expect(await read(ctx, 'f')).toBe(withLine(2, 'L2\n'));
      });
    });
  });

  describe('Given a staged path and an unborn HEAD', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then it empties the index and refuses with the path the index held', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, {});
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/orphan\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a.txt', 'f'],
          localChanges: ['a.txt', 'f'],
          untracked: [],
        });
        expect((await readIndex(ctx)).entries).toStrictEqual([]);
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });

  describe('Given a staged path and a cyclic HEAD ref chain', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the ref cycle propagates instead of reading HEAD as unborn', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, {});
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/a\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/a`, 'ref: refs/heads/b\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/b`, 'ref: refs/heads/a\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toMatchObject({ code: 'REF_CYCLE_DETECTED' });
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });
  });

  describe('Given a staged path while the current index holds a change off HEAD', () => {
    const OFF_HEAD = {
      code: 'STASH_APPLY_WOULD_OVERWRITE',
      paths: ['h'],
      localChanges: ['h'],
      untracked: [],
    };

    describe('When stashApply runs with restoreIndex', () => {
      it('Then it resets the index to HEAD and refuses with the differing path', async () => {
        // Arrange
        const ctx = await setupStagedOffHead({});
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual(OFF_HEAD);
        expect((await readIndex(ctx)).entries.some((e) => e.path === 'h')).toBe(false);
        expect(await blobTextAt(ctx, 'f')).toBe(TEN_LINES);
        expect(await read(ctx, 'h')).toBe('h\n');
        expect(await read(ctx, 'f')).toBe(TEN_LINES);
        expect(await read(ctx, 'g')).toBe('g0\n');
        expect(await lstatOrUndefined(ctx, '.git/AUTO_MERGE')).toBeUndefined();
      });
    });

    describe('When stashPop runs with restoreIndex', () => {
      it('Then it refuses and keeps the stash entry', async () => {
        // Arrange
        const ctx = await setupStagedOffHead({});
        const sut = stashPop;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual(OFF_HEAD);
        expect((await stashList(ctx)).entries).toHaveLength(1);
      });
    });

    describe('When stashApply runs with restoreIndex on a stash that holds untracked files', () => {
      it('Then the untracked file is restored with its stashed bytes', async () => {
        // Arrange
        const ctx = await setupStagedOffHead({ includeUntracked: true });
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual(OFF_HEAD);
        expect(await read(ctx, 'u')).toBe('u\n');
      });
    });
  });

  describe('Given a new path a and an edited path z staged off HEAD in the current index', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the differing paths are listed in index order, not HEAD paths first', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await commitFile(ctx, 'z', 'z0\n', 'add z');
        await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, {});
        await write(ctx, 'a', 'A\n');
        await write(ctx, 'z', 'z1\n');
        await add(ctx, ['a', 'z']);
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['a', 'z'],
          localChanges: ['a', 'z'],
          untracked: [],
        });
      });
    });
  });

  describe('Given racily clean entries and a current index holding a change off HEAD', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the reset index is written without the lock re-reading the files its refresh verified', async () => {
        // Arrange — the clock stands still, so every entry is as new as the index file.
        vi.useFakeTimers({ toFake: ['Date'] });
        const ctx = await setupStagedOffHead({});
        const read = vi.spyOn(ctx.fs, 'read');
        const sut = stashApply;

        // Act
        try {
          await refusalDataOf(() => sut(ctx, { restoreIndex: true }));
        } finally {
          vi.useRealTimers();
        }

        // Assert — one pass for the opening scan, one for the reset's refresh, none for the lock.
        const readsOfG = read.mock.calls.filter(([path]) => path === `${ctx.layout.workDir}/g`);
        expect(readsOfG).toHaveLength(2);
      });
    });
  });

  describe('Given a work tree equal to its base while the current index holds a change off HEAD', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then it refuses instead of taking the unchanged-work-tree return', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', TEN_LINES, 'add f');
        await stageAndStash(ctx, { f: withLine(2, 'L2\n') }, { f: TEN_LINES });
        await write(ctx, 'h', 'h\n');
        await add(ctx, ['h']);
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toStrictEqual({
          code: 'STASH_APPLY_WOULD_OVERWRITE',
          paths: ['h'],
          localChanges: ['h'],
          untracked: [],
        });
      });
    });
  });
});

describe('stash pop — selector', () => {
  describe('Given a two-entry stack', () => {
    describe('When pop targets index 1', () => {
      it('Then the older entry is applied and dropped, leaving the newer', async () => {
        // Arrange
        const ctx = await setupRepo();
        const older = await pushChange(ctx, 'older\n');
        const newer = await pushChange(ctx, 'newer\n');

        // Act
        const result = await stashPop(ctx, { index: 1 });

        // Assert — older applied to the working tree + dropped; newer remains at index 0.
        expect(result.kind).toBe('applied');
        if (result.kind === 'applied') expect(result.dropped).toBe(older);
        expect(await read(ctx, 'a.txt')).toBe('older\n');
        const stack = await stashList(ctx);
        expect(stack.entries.map((e) => e.stash)).toEqual([newer]);
      });
    });
  });
});

describe('stash push — ignored files', () => {
  describe('Given a gitignored file with includeUntracked', () => {
    describe('When push runs', () => {
      it('Then the ignored file is neither stashed nor removed', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, '.gitignore', 'ignored.txt\n');
        await write(ctx, 'ignored.txt', 'secret\n');
        await write(ctx, 'tracked-untracked.txt', 'keep\n');

        // Act
        const result = await stashPush(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const u = (await commitOf(ctx, (await commitOf(ctx, result.stash)).parents[2] as ObjectId))
          .tree;
        expect(await treeContent(ctx, u, 'tracked-untracked.txt')).toBe('keep\n');
        // The ignored file is excluded from the stash and left on disk.
        expect(await treeContent(ctx, u, 'ignored.txt')).toBe('<absent>');
        expect(await read(ctx, 'ignored.txt')).toBe('secret\n');
      });
    });
  });
});

// ── Filter-aware stash push ────────────────────────────────────────────────

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const uppercase = (b: Uint8Array): Uint8Array => enc(dec(b).toUpperCase());

class FakeRunner implements CommandRunner {
  async run(request: CommandRequest): Promise<CommandResult> {
    return { exitCode: 0, stdout: uppercase(request.stdin ?? new Uint8Array(0)) };
  }
}

/**
 * Seeds a repo with a .gitattributes filter=myf + [filter "myf"] config,
 * commits the CLEANED (uppercased) bytes as HEAD, then writes the smudged
 * (original) bytes back to the working tree to simulate post-checkout state.
 * Returns the ctx with command runner wired.
 */
const seedFilterStash = async (name: string, smudgedContent: string): Promise<Context> => {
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

  await ctxWithRunner.fs.writeUtf8(`${baseCtx.layout.workDir}/${name}`, smudgedContent);
  await add(ctxWithRunner, [name]);
  await commit(ctxWithRunner, { message: 'seed', author });

  // Simulate post-checkout: working tree holds smudged bytes
  await ctxWithRunner.fs.writeUtf8(`${baseCtx.layout.workDir}/${name}`, smudgedContent);
  return ctxWithRunner;
};

describe('stashPush — clean filter re-application', () => {
  describe('Given a smudged-unmodified file under an active filter=myf and a command runner', () => {
    describe('When stashPush is called', () => {
      it('Then the stash reports no-local-changes (worktree treated as unchanged via clean re-application)', async () => {
        // Arrange — worktree holds smudged bytes matching the staged cleaned OID after clean
        const ctx = await seedFilterStash('stash-filtered.y', 'hello stash\n');

        // Act — projectWorkingTree must recognise the smudged file as unchanged
        const result = await stashPush(ctx);

        // Assert — no local changes detected (smudged == cleaned OID after filter)
        expect(result.kind).toBe('no-local-changes');
      });
    });
  });

  describe('Given a smudged-unmodified file under an active filter=myf but ctx.command is absent', () => {
    describe('When stashPush is called (no runner)', () => {
      it('Then the stash detects local changes (raw bytes differ from cleaned OID — regression guard)', async () => {
        // Arrange — build context WITHOUT command so raw-bytes path is taken
        const ctx = await seedFilterStash('norun-stash.y', 'hello norun\n');
        const { command: _cmd, ...ctxWithoutCommand } = ctx;
        const noRunnerCtx: Context = ctxWithoutCommand;

        // Act — raw bytes differ from cleaned OID => projectWorkingTree sees dirty
        const result = await stashPush(noRunnerCtx);

        // Assert — spuriously detected as modified (regression: raw path in use)
        expect(result.kind).toBe('saved');
      });
    });
  });
});

const configure = (ctx: Context, text: string) =>
  ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, text);

const setupLfRepo = async (config: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await commitFile(ctx, 'a.txt', 'a\nb\nc\n', 'initial commit');
  await configure(ctx, config);
  return ctx;
};

describe('stash apply line endings', () => {
  describe('Given core.autocrlf true and a stashed untracked file', () => {
    describe('When stash apply restores it', () => {
      it('Then the restored file is CRLF in the worktree', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'u.txt', 'a\r\nb\r\n');
        await stashPush(ctx, { includeUntracked: true });
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await read(ctx, 'u.txt')).toBe('a\r\nb\r\n');
      });
    });
  });
});

describe('stash push line endings', () => {
  describe('Given core.autocrlf true and a CRLF edit of an LF-tracked file', () => {
    describe('When stash push runs', () => {
      it('Then the W-tree blob is LF', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\r\nb\r\nc\r\nd\r\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const wTree = (await commitOf(ctx, result.stash)).tree;
        expect(await treeContent(ctx, wTree, 'a.txt')).toBe('a\nb\nc\nd\n');
      });
    });
  });

  describe('Given core.autocrlf true and an LF edit', () => {
    describe('When stash push runs', () => {
      it('Then the saved result carries the lf-to-crlf notice', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(result.eolNotices).toEqual([
          { path: 'a.txt', loss: 'lf-to-crlf', crlf: 0, loneLf: 4 },
        ]);
      });
    });
  });

  describe('Given core.autocrlf true, a CRLF edit of a.txt and an untouched LF b.txt', () => {
    describe('When stash push runs', () => {
      it('Then no notice is raised for the untouched b.txt', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFile(ctx, 'a.txt', 'a\nb\nc\n', 'first');
        await commitFile(ctx, 'b.txt', 'x\n', 'second');
        await configure(ctx, '[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\r\nb\r\nc\r\nd\r\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(result.eolNotices).toEqual([]);
      });
    });
  });

  describe('Given core.autocrlf true and core.safecrlf false', () => {
    describe('When stash push runs on an LF edit', () => {
      it('Then eolNotices is empty', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n\tsafecrlf = false\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(result.eolNotices).toEqual([]);
      });
    });
  });

  describe('Given core.autocrlf true and core.safecrlf true', () => {
    describe('When stash push runs on an LF edit', () => {
      it('Then it refuses, saves no stash and leaves the worktree and index untouched', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n\tsafecrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const indexBefore = await readIndex(ctx);
        const sut = stashPush;

        // Act
        const attempt = sut(ctx, {});

        // Assert
        const error = await attempt.then(
          () => undefined,
          (e: unknown) => e,
        );
        if (!(error instanceof TsgitError)) throw new Error('expected a TsgitError');
        expect(error.data).toEqual({
          code: 'EOL_ROUND_TRIP_UNSAFE',
          path: 'a.txt',
          loss: 'lf-to-crlf',
          crlf: 0,
          loneLf: 4,
        });
        expect(await readStashStack(ctx)).toEqual([]);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/refs/stash`)).toBe(false);
        expect(await read(ctx, 'a.txt')).toBe('a\nb\nc\nd\n');
        // git refreshes and rewrites the index before it refuses, so only the
        // file's own mtime may move; every entry and extension stays as it was.
        expect({ ...(await readIndex(ctx)), indexMtime: undefined }).toEqual({
          ...indexBefore,
          indexMtime: undefined,
        });
      });
    });
  });

  describe('Given core.autocrlf true, an LF untracked file and an LF tracked edit', () => {
    describe('When stash push -u runs', () => {
      it('Then the untracked notice precedes the tracked one', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        await write(ctx, 'zz.txt', 'u\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(result.eolNotices.map((n) => n.path)).toEqual(['zz.txt', 'a.txt']);
      });
    });
  });

  describe('Given core.autocrlf true and a CRLF untracked file', () => {
    describe('When stash push -u runs', () => {
      it('Then the untracked blob is LF and no notice is raised', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        await write(ctx, 'u.txt', 'u1\r\nu2\r\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const w = await commitOf(ctx, result.stash);
        const uTree = (await commitOf(ctx, w.parents[2] as ObjectId)).tree;
        expect(await treeContent(ctx, uTree, 'u.txt')).toBe('u1\nu2\n');
        expect(result.eolNotices.map((n) => n.path)).toEqual(['a.txt']);
      });
    });
  });
});

const OBJECT_FAN_OUT = /^[0-9a-f]{2}$/;

const looseObjectIds = async (ctx: Context): Promise<ReadonlyArray<ObjectId>> => {
  const objects = `${ctx.layout.gitDir}/objects`;
  const fanOuts = (await ctx.fs.readdir(objects)).filter((e) => OBJECT_FAN_OUT.test(e.name));
  const perFanOut = await Promise.all(
    fanOuts.map(async ({ name }) =>
      (await ctx.fs.readdir(`${objects}/${name}`)).map((e) => `${name}${e.name}` as ObjectId),
    ),
  );
  return perFanOut.flat();
};

interface WrittenCommit {
  readonly tree: ObjectId;
  readonly parents: ReadonlyArray<ObjectId>;
  readonly message: string;
}

/** The commits written after `before`, as the parts git's stash pushes leave behind. */
const commitsWrittenSince = async (
  ctx: Context,
  before: ReadonlyArray<ObjectId>,
): Promise<ReadonlyArray<WrittenCommit>> => {
  const fresh = (await looseObjectIds(ctx)).filter((id) => !before.includes(id));
  const objects = await Promise.all(fresh.map((id) => readObject(ctx, id)));
  return objects.flatMap((o) =>
    o.type === 'commit'
      ? [{ tree: o.data.tree, parents: o.data.parents, message: o.data.message }]
      : [],
  );
};

const attemptStashPush = (ctx: Context, input: Parameters<typeof stashPush>[1]) =>
  stashPush(ctx, input).then(
    () => undefined,
    (e: unknown) => e,
  );

describe('stash push object-write order', () => {
  const SAFE_CRLF = '[core]\n\tautocrlf = true\n\tsafecrlf = true\n';

  describe('Given core.safecrlf true and a lossy tracked edit', () => {
    describe('When stash push refuses', () => {
      it('Then exactly one commit was written and it is the index commit', async () => {
        // Arrange
        const ctx = await setupLfRepo(SAFE_CRLF);
        const head = await headId(ctx);
        const headTree = (await commitOf(ctx, head)).tree;
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const before = await looseObjectIds(ctx);
        const sut = attemptStashPush;

        // Act
        const error = await sut(ctx, {});

        // Assert
        expect(error).toBeInstanceOf(TsgitError);
        const written = await commitsWrittenSince(ctx, before);
        expect(written).toHaveLength(1);
        expect(written[0]?.tree).toBe(headTree);
        expect(written[0]?.parents).toEqual([head]);
        expect(written[0]?.message).toMatch(/^index on main: [0-9a-f]+ initial commit/);
      });
    });
  });

  describe('Given core.safecrlf true, a lossy tracked edit and an untracked file', () => {
    describe('When stash push -u refuses on the tracked file', () => {
      it('Then the index commit and the untracked commit were written', async () => {
        // Arrange
        const ctx = await setupLfRepo(SAFE_CRLF);
        const head = await headId(ctx);
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        await write(ctx, 'u.txt', 'u\r\n');
        const before = await looseObjectIds(ctx);
        const sut = attemptStashPush;

        // Act
        const error = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(error).toBeInstanceOf(TsgitError);
        const written = await commitsWrittenSince(ctx, before);
        expect(written.map((c) => c.parents)).toEqual(expect.arrayContaining([[head], []]));
        expect(written).toHaveLength(2);
        const untrackedCommit = written.find((c) => c.parents.length === 0);
        expect(await treeContent(ctx, untrackedCommit?.tree as ObjectId, 'u.txt')).toBe('u\n');
      });
    });
  });

  describe('Given core.safecrlf true and a lossy untracked file with a clean tracked tree', () => {
    describe('When stash push -u refuses on the untracked file', () => {
      it('Then only the index commit was written', async () => {
        // Arrange
        const ctx = await setupLfRepo(SAFE_CRLF);
        const head = await headId(ctx);
        await write(ctx, 'u.txt', 'u\n');
        const before = await looseObjectIds(ctx);
        const sut = attemptStashPush;

        // Act
        const error = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(error).toBeInstanceOf(TsgitError);
        const written = await commitsWrittenSince(ctx, before);
        expect(written).toHaveLength(1);
        expect(written[0]?.parents).toEqual([head]);
      });
    });
  });

  describe('Given a clean tree', () => {
    describe('When stash push finds no local changes', () => {
      it('Then no object was written', async () => {
        // Arrange
        const ctx = await setupRepo();
        const before = await looseObjectIds(ctx);
        const sut = attemptStashPush;

        // Act
        await sut(ctx, { includeUntracked: true });

        // Assert
        expect(await looseObjectIds(ctx)).toEqual(before);
      });
    });
  });
});

describe('stash push filter validation', () => {
  describe('Given [filter "u"] required = foo, no attributes and no tracked file to hash', () => {
    describe('When stash push -u hashes an untracked file', () => {
      it('Then it refuses after the index commit and writes no stash', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commit(ctx, { message: 'empty', author, allowEmpty: true });
        await configure(ctx, '[filter "u"]\n\trequired = foo\n');
        await write(ctx, 'n.txt', 'n\n');
        const head = await headId(ctx);
        const before = await looseObjectIds(ctx);
        const sut = attemptStashPush;

        // Act
        const error = await sut(ctx, { includeUntracked: true });

        // Assert
        if (!(error instanceof TsgitError)) throw new Error('expected a TsgitError');
        expect(error.data).toMatchObject({
          code: 'CONFIG_BAD_BOOLEAN_VALUE',
          key: 'filter.u.required',
          value: 'foo',
        });
        const written = await commitsWrittenSince(ctx, before);
        expect(written.map((c) => c.parents)).toEqual([[head]]);
        expect(await readStashStack(ctx)).toEqual([]);
      });
    });
  });
});

describe('stash push line-ending guards', () => {
  describe('Given a tracked file the work tree reports above the size cap', () => {
    describe('When stash push runs', () => {
      it('Then it refuses WORKING_TREE_FILE_TOO_LARGE before any conversion runs', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const oversize = MAX_WORKING_TREE_BLOB_BYTES + 1;
        const hostileFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
            return async (path: string) => {
              const real = await target.lstat(path);
              return path.endsWith('/a.txt') ? { ...real, size: oversize } : real;
            };
          },
        });
        const convert = vi.spyOn(convertBlobMod, 'convertToGit');
        const sut = stashPush;
        let caught: unknown;

        // Act
        try {
          await sut({ ...ctx, fs: hostileFs }, {});
        } catch (error) {
          caught = error;
        }

        // Assert
        if (!(caught instanceof TsgitError)) throw new Error('expected a TsgitError');
        expect(caught.data).toEqual({
          code: 'WORKING_TREE_FILE_TOO_LARGE',
          path: 'a.txt',
          size: oversize,
          limit: MAX_WORKING_TREE_BLOB_BYTES,
        });
        const writeRouteCalls = convert.mock.calls.filter(
          ([, request]) => request.route === 'write',
        );
        expect(writeRouteCalls).toEqual([]);
        convert.mockRestore();
      });
    });
  });

  describe('Given a tracked file the work tree reports exactly at the size cap', () => {
    describe('When stash push runs', () => {
      it('Then it saves the stash, the cap refusing only strictly larger files', async () => {
        // Arrange
        const ctx = await setupLfRepo('[core]\n\tautocrlf = true\n');
        await write(ctx, 'a.txt', 'a\nb\nc\nd\n');
        const cappedFs = new Proxy(ctx.fs, {
          get(target, prop, receiver) {
            if (prop !== 'lstat') return Reflect.get(target, prop, receiver);
            return async (path: string) => {
              const real = await target.lstat(path);
              return path.endsWith('/a.txt')
                ? { ...real, size: MAX_WORKING_TREE_BLOB_BYTES }
                : real;
            };
          },
        });
        const sut = stashPush;

        // Act
        const result = await sut({ ...ctx, fs: cappedFs }, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a CRLF blob in the index, text=auto and a CRLF edit', () => {
    describe('When stash push runs', () => {
      it('Then the W-tree blob keeps CRLF', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await commitFile(ctx, 'a.txt', 'a\r\nb\r\n', 'initial commit');
        await write(ctx, '.gitattributes', '* text=auto\n');
        await write(ctx, 'a.txt', 'a\r\nb\r\nc\r\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        const wTree = (await commitOf(ctx, result.stash)).tree;
        expect(await treeContent(ctx, wTree, 'a.txt')).toBe('a\r\nb\r\nc\r\n');
      });
    });
  });
});

describe('stash push beyond a symbolic link', () => {
  describe('Given a tracked path whose leading directory became a symlink to a copy', () => {
    const arrange = async (): Promise<Context> => {
      const ctx = await setupRepo();
      await commitFile(ctx, 'd/f', 'x\n', 'add d/f');
      await write(ctx, 'copy/f', 'x\n');
      await ctx.fs.rm(`${ctx.layout.workDir}/d/f`);
      await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
      await ctx.fs.symlink('copy', `${ctx.layout.workDir}/d`);
      return ctx;
    };

    const refusalOf = async (ctx: Context): Promise<unknown> => {
      try {
        await stashPush(ctx, {});
      } catch (error) {
        return error instanceof TsgitError ? error.data : error;
      }
      return undefined;
    };

    describe('When push runs', () => {
      it('Then it refuses with the path beyond the symbolic link', async () => {
        // Arrange
        const ctx = await arrange();

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual({ code: 'PATHSPEC_BEYOND_SYMLINK', path: 'd/f' });
      });

      it('Then it writes no stash ref and leaves the index bytes unchanged', async () => {
        // Arrange
        const ctx = await arrange();
        const indexPath = `${ctx.layout.gitDir}/index`;
        const before = await ctx.fs.read(indexPath);

        // Act
        await refusalOf(ctx);

        // Assert
        expect(await readStashStack(ctx)).toEqual([]);
        expect(await ctx.fs.read(indexPath)).toEqual(before);
      });
    });

    describe('When push runs and another file is edited', () => {
      it('Then it refuses the same way', async () => {
        // Arrange
        const ctx = await arrange();
        await write(ctx, 'a.txt', 'edited\n');

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual({ code: 'PATHSPEC_BEYOND_SYMLINK', path: 'd/f' });
      });
    });
  });

  describe('Given a path beyond a symlink followed by a later edited file', () => {
    describe('When push runs', () => {
      it('Then the later file is never hashed into the object store', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/f', 'x\n', 'add d/f');
        await commitFile(ctx, 'z', 'v1\n', 'add z');
        await write(ctx, 'copy/f', 'x\n');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await ctx.fs.symlink('copy', `${ctx.layout.workDir}/d`);
        await write(ctx, 'z', 'never hashed\n');
        const laterBlob = await hashBlob(ctx, new TextEncoder().encode('never hashed\n'), {
          write: false,
        });
        const sut = stashPush;

        // Act
        const outcome = await sut(ctx, {}).catch((error: unknown) => error);

        // Assert
        expect(outcome instanceof TsgitError && outcome.data).toEqual({
          code: 'PATHSPEC_BEYOND_SYMLINK',
          path: 'd/f',
        });
        await expect(readObject(ctx, laterBlob)).rejects.toMatchObject({
          data: { code: 'OBJECT_NOT_FOUND' },
        });
      });
    });
  });

  describe('Given a tracked symlink that is a leaf, not a leading directory', () => {
    describe('When push runs after the link was retargeted', () => {
      it('Then it stashes normally', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.symlink('old-target', `${ctx.layout.workDir}/link`);
        await add(ctx, ['link']);
        await commit(ctx, { message: 'add link', author });
        await ctx.fs.rm(`${ctx.layout.workDir}/link`);
        await ctx.fs.symlink('new-target', `${ctx.layout.workDir}/link`);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });
});

describe('stashPush — the work-tree tree follows git’s path set', () => {
  const savedWorkTree = async (ctx: Context) => {
    const result = await stashPush(ctx, {});
    if (result.kind !== 'saved') throw new Error('expected saved');
    return flattenTree(ctx, (await commitOf(ctx, result.stash)).tree);
  };

  const refusalOf = async (ctx: Context): Promise<unknown> => {
    try {
      await stashPush(ctx, {});
    } catch (error) {
      return error instanceof TsgitError ? error.data : error;
    }
    return undefined;
  };

  const idOfIndexed = async (ctx: Context, path: string): Promise<ObjectId | undefined> =>
    (await readIndex(ctx)).entries.find((entry) => entry.path === path)?.id;

  describe('Given a directory standing at a tracked path', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree keeps the index entry', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await write(ctx, 'f/u', 'untracked\n');
        await write(ctx, 'a.txt', 'edited\n');
        const indexed = await idOfIndexed(ctx, 'f');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.get('f' as FilePath)?.id).toBe(indexed);
      });
    });
  });

  describe('Given a directory standing at a tracked path and nothing else changed', () => {
    describe('When push runs', () => {
      it('Then the directory counts as a local change and the file is restored', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await write(ctx, 'f/u', 'untracked\n');

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await read(ctx, 'f')).toBe('v1\n');
      });
    });
  });

  describe('Given an assume-valid committed file replaced by a directory', () => {
    describe('When push runs', () => {
      it('Then it reports no local changes and leaves the directory and the index untouched', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        const tracked = await readIndex(ctx);
        const assumed = tracked.entries.map((entry) =>
          entry.path === 'f' ? { ...entry, flags: { ...entry.flags, assumeValid: true } } : entry,
        );
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync({ ...tracked, entries: assumed }, ctx),
        );
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await write(ctx, 'f/inner', 'inner\n');
        const indexBefore = await ctx.fs.read(`${ctx.layout.gitDir}/index`);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
        expect(await read(ctx, 'f/inner')).toBe('inner\n');
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(indexBefore);
      });
    });
  });

  describe.each([
    [
      'deleted',
      'f/g',
      async (ctx: Context) => {
        await ctx.fs.rm(`${ctx.layout.workDir}/f/g`);
      },
    ],
    [
      'below a directory replaced by a symlink',
      'f/g',
      async (ctx: Context) => {
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
        await write(ctx, 'other/g', 'v1\n');
        await ctx.fs.symlink('other', `${ctx.layout.workDir}/f`);
      },
    ],
    [
      'below a removed directory',
      'f/g',
      async (ctx: Context) => {
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
      },
    ],
  ] as const)('Given an assume-valid committed file %s', (_label, path, disturb) => {
    describe('When push runs', () => {
      it('Then it reports no local changes and leaves the index untouched', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, path, 'v1\n', 'add file');
        const tracked = await readIndex(ctx);
        const assumed = tracked.entries.map((entry) =>
          entry.path === path ? { ...entry, flags: { ...entry.flags, assumeValid: true } } : entry,
        );
        await ctx.fs.write(
          `${ctx.layout.gitDir}/index`,
          await serializeIndexFixtureAsync({ ...tracked, entries: assumed }, ctx),
        );
        await disturb(ctx);
        const indexBefore = await ctx.fs.read(`${ctx.layout.gitDir}/index`);

        // Act
        const result = await stashPush(ctx, {});

        // Assert
        expect(result).toEqual({ kind: 'no-local-changes' });
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(indexBefore);
      });
    });
  });

  describe('Given a staged new file deleted from the work tree', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree keeps the index entry', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'n', 'new\n');
        await add(ctx, ['n']);
        await ctx.fs.rm(`${ctx.layout.workDir}/n`);
        const indexed = await idOfIndexed(ctx, 'n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.get('n' as FilePath)?.id).toBe(indexed);
      });
    });
  });

  describe('Given a staged new file beneath a directory replaced by a symbolic link', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree keeps the index entry and nothing is refused', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'd/x', 'new\n');
        await add(ctx, ['d/x']);
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);
        const indexed = await idOfIndexed(ctx, 'd/x');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.get('d/x' as FilePath)?.id).toBe(indexed);
      });
    });
  });

  describe('Given a committed file removed from the index and still on disk', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree records the file with its on-disk content', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        await unstagePath(ctx, 'f');
        await write(ctx, 'f', 'on disk\n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        const blob = await readObject(ctx, result.entries.get('f' as FilePath)?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('on disk\n');
      });
    });
  });

  describe('Given a CRLF file removed from the index and still on disk under core.autocrlf true', () => {
    describe('When push runs', () => {
      it('Then the work-tree blob is LF, as no index blob exists to keep its CRLF', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'a\r\nb\r\n', 'add crlf f');
        await unstagePath(ctx, 'f');
        await configure(ctx, '[core]\n\tautocrlf = true\n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        const blob = await readObject(ctx, result.entries.get('f' as FilePath)?.id as ObjectId);
        expect(blob.type === 'blob' && new TextDecoder().decode(blob.content)).toBe('a\nb\n');
      });
    });
  });

  describe('Given a gitlink with no checkout and a tracked file edited', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree drops the gitlink as git does', async () => {
        // Arrange
        const ctx = await setupRepoWithSubmodule(GITLINK_A);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub/.git`);
        await ctx.fs.rm(`${ctx.layout.workDir}/sub`);
        await write(ctx, 'a.txt', 'edited\n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.get('sub' as FilePath)).toBeUndefined();
      });
    });
  });

  describe('Given a committed symbolic link removed from the index and still on disk', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree records it with the link mode', async () => {
        // Arrange
        const ctx = await setupRepo();
        await ctx.fs.symlink('target', `${ctx.layout.workDir}/l`);
        await add(ctx, ['l']);
        await commit(ctx, { message: 'add link', author });
        await unstagePath(ctx, 'l');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.get('l' as FilePath)?.mode).toBe(FILE_MODE.SYMLINK);
      });
    });
  });

  describe('Given a committed file removed from the index and replaced on disk by a directory', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree does not record the path', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        await unstagePath(ctx, 'f');
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await write(ctx, 'f/u', 'untracked\n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.has('f' as FilePath)).toBe(false);
      });
    });
  });

  describe('Given a committed file removed from the index and absent on disk', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree does not record the path', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'f', 'v1\n', 'add f');
        await unstagePath(ctx, 'f');
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.has('f' as FilePath)).toBe(false);
      });
    });
  });

  describe('Given a committed file removed from the index beneath a directory replaced by a symbolic link', () => {
    describe('When push runs', () => {
      it('Then it refuses with the path beyond the symbolic link', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'v1\n', 'add d/x');
        await unstagePath(ctx, 'd/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);

        // Act
        const data = await refusalOf(ctx);

        // Assert
        expect(data).toEqual({ code: 'PATHSPEC_BEYOND_SYMLINK', path: 'd/x' });
      });
    });
  });

  describe('Given a committed file removed from the index beneath a regular file', () => {
    describe('When push runs', () => {
      it('Then the work-tree tree does not record the path', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'v1\n', 'add d/x');
        await unstagePath(ctx, 'd/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await write(ctx, 'd', 'occupant\n');

        // Act
        const sut = savedWorkTree;
        const result = await sut(ctx);

        // Assert
        expect(result.entries.has('d/x' as FilePath)).toBe(false);
      });
    });
  });
});

describe('snapshotLocalChanges', () => {
  const workDirOf = (ctx: Context): string => `${ctx.layout.workDir}`;
  const committer: AuthorIdentity = {
    name: 'Bob',
    email: 'bob@example.com',
    timestamp: 1_700_000_100,
    timezoneOffset: '+0000',
  };

  describe('Given a modified tracked file', () => {
    describe('When the snapshot is taken with a distinct author and committer', () => {
      it('Then the WIP commit carries both identities and the index commit too', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');

        // Act
        const result = await snapshotLocalChanges(ctx, workDirOf(ctx), { author, committer });

        // Assert
        const wip = await commitOf(ctx, result as ObjectId);
        const index = await commitOf(ctx, wip.parents[1] as ObjectId);
        expect([wip.author, wip.committer]).toEqual([author, committer]);
        expect([index.author, index.committer]).toEqual([author, committer]);
        expect(wip.parents[0]).toBe(await headId(ctx));
        expect(index.parents).toEqual([await headId(ctx)]);
      });

      it('Then it writes no stash ref, resets nothing and the tree stays edited', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');

        // Act
        await snapshotLocalChanges(ctx, workDirOf(ctx), { author, committer });

        // Assert
        expect(await readStashStack(ctx)).toEqual([]);
        expect(await read(ctx, 'a.txt')).toBe('edited\n');
      });
    });
  });

  describe('Given a racy tracked file rewritten to other bytes of the same size', () => {
    describe('When the snapshot is taken', () => {
      it('Then the index write smudges the modified entry, as git does', async () => {
        // Arrange — a.txt is as new as the index file; b.txt, rewritten later with the same
        // bytes, is refreshed, so the index is written.
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(1_700_000_000_000);
          const ctx = await setupRepo();
          await commitFile(ctx, 'b.txt', 'b\n', 'add b');
          await write(ctx, 'a.txt', 'COMMITTED\n');
          vi.setSystemTime(1_700_000_010_000);
          await write(ctx, 'b.txt', 'b\n');

          // Act
          await snapshotLocalChanges(ctx, workDirOf(ctx), { author, committer });

          // Assert
          const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'a.txt');
          expect(entry?.fileSize).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  describe('Given a clean tree', () => {
    describe('When the snapshot is taken', () => {
      it('Then it returns undefined and writes no object', async () => {
        // Arrange
        const ctx = await setupRepo();
        const before = await looseObjectIds(ctx);

        // Act
        const result = await snapshotLocalChanges(ctx, workDirOf(ctx), { author, committer });

        // Assert
        expect(result).toBeUndefined();
        expect(await looseObjectIds(ctx)).toEqual(before);
      });
    });
  });
});

describe('restoreSnapshot', () => {
  const committer: AuthorIdentity = {
    name: 'Bob',
    email: 'bob@example.com',
    timestamp: 1_700_000_100,
    timezoneOffset: '+0000',
  };

  const blobIdOf = async (ctx: Context, content: string): Promise<ObjectId> =>
    writeObject(ctx, {
      type: 'blob',
      content: new TextEncoder().encode(content),
      id: '' as ObjectId,
    });

  const stagedIdOf = async (ctx: Context, path: string): Promise<ObjectId | undefined> =>
    (await readIndex(ctx)).entries.find((entry) => entry.path === path)?.id;

  const snapshotThenReset = async (ctx: Context): Promise<ObjectId> => {
    const workDir = `${ctx.layout.workDir}`;
    const snapshot = (await snapshotLocalChanges(ctx, workDir, { author, committer })) as ObjectId;
    await hardResetWorktreeToCommit(ctx, await headId(ctx));
    return snapshot;
  };

  describe('Given a snapshot of a staged change and of a staged change edited again', () => {
    describe('When the tree was reset to HEAD and the snapshot is restored', () => {
      it('Then the work tree and the index hold the changes the snapshot recorded', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'b.txt', 'b-committed\n', 'add b');
        await write(ctx, 'a.txt', 'a-staged\n');
        await add(ctx, ['a.txt']);
        await write(ctx, 'b.txt', 'b-staged\n');
        await add(ctx, ['b.txt']);
        await write(ctx, 'b.txt', 'b-edited\n');
        const snapshot = await snapshotThenReset(ctx);
        expect(await read(ctx, 'b.txt')).toBe('b-committed\n');

        // Act
        await restoreSnapshot(ctx, `${ctx.layout.workDir}`, snapshot);

        // Assert
        expect(await read(ctx, 'a.txt')).toBe('a-staged\n');
        expect(await read(ctx, 'b.txt')).toBe('b-edited\n');
        expect(await stagedIdOf(ctx, 'a.txt')).toBe(await blobIdOf(ctx, 'a-staged\n'));
        expect(await stagedIdOf(ctx, 'b.txt')).toBe(await blobIdOf(ctx, 'b-staged\n'));
      });
    });
  });

  describe('Given a snapshot of an unstaged edit', () => {
    describe('When the snapshot is restored over the reset tree', () => {
      it('Then the edit is back, unstaged, and no object was written', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        const snapshot = await snapshotThenReset(ctx);
        const before = await looseObjectIds(ctx);

        // Act
        await restoreSnapshot(ctx, `${ctx.layout.workDir}`, snapshot);

        // Assert
        expect(await read(ctx, 'a.txt')).toBe('edited\n');
        expect(await stagedIdOf(ctx, 'a.txt')).toBe(await blobIdOf(ctx, 'committed\n'));
        expect(await looseObjectIds(ctx)).toEqual(before);
      });
    });
  });
});

describe('stash push beyond a symbolic link, object order', () => {
  describe('Given a tracked path whose leading directory became a dangling symlink', () => {
    describe('When push refuses', () => {
      it('Then exactly the index commit was written first', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'd/x', 'v1\n', 'add d/x');
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
        await ctx.fs.symlink('nowhere', `${ctx.layout.workDir}/d`);
        const before = await looseObjectIds(ctx);

        // Act
        const refusal = await attemptStashPush(ctx, {});

        // Assert
        const written = await commitsWrittenSince(ctx, before);
        expect((refusal as TsgitError).data).toEqual({
          code: 'PATHSPEC_BEYOND_SYMLINK',
          path: 'd/x',
        });
        expect(written.map((c) => c.message)).toEqual([expect.stringMatching(/^index on main: /)]);
      });
    });
  });
});

describe('stash push over a skip-worktree file edited in the work tree', () => {
  const seedFAndG = async (): Promise<Context> => {
    const ctx = await setupRepo();
    await commitFile(ctx, 'f', 'f\n', 'add f');
    await commitFile(ctx, 'g', 'g\n', 'add g');
    await write(ctx, 'f', 'staged\n');
    await add(ctx, ['f']);
    return ctx;
  };

  describe('Given f staged, skip-worktree and edited and g edited', () => {
    describe('When stash push runs', () => {
      it('Then it refuses naming f, refs/stash holds the new stash, and the index and both work files are unchanged', async () => {
        // Arrange
        const ctx = await seedFAndG();
        await skipWorktree(ctx, 'f');
        await write(ctx, 'f', 'LOCAL\n');
        await write(ctx, 'g', 'edited\n');
        const indexBefore = (await readIndex(ctx)).entries;
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
        expect((await readStashStack(ctx)).length).toBe(1);
        expect((await readIndex(ctx)).entries).toEqual(indexBefore);
        expect(await read(ctx, 'f')).toBe('LOCAL\n');
        expect(await read(ctx, 'g')).toBe('edited\n');
      });
    });
  });

  describe('Given f staged, assume-unchanged and edited and g edited', () => {
    describe('When stash push runs', () => {
      it('Then it refuses naming f', async () => {
        // Arrange
        const ctx = await seedFAndG();
        await assumeValid(ctx, 'f');
        await write(ctx, 'f', 'LOCAL\n');
        await write(ctx, 'g', 'edited\n');
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
      });
    });
  });

  describe('Given f staged, skip-worktree and untouched and g edited', () => {
    describe('When stash push runs', () => {
      it('Then it saves, g returns to its committed content and f keeps its bit', async () => {
        // Arrange
        const ctx = await seedFAndG();
        await skipWorktree(ctx, 'f');
        await write(ctx, 'g', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await read(ctx, 'g')).toBe('g\n');
        const flagged = (await readIndex(ctx)).entries.find((e) => e.path === 'f');
        expect(flagged?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given f staged, skip-worktree and edited and g edited, for an autostash', () => {
    describe('When createAutostash runs', () => {
      it('Then it refuses naming f', async () => {
        // Arrange
        const ctx = await seedFAndG();
        await skipWorktree(ctx, 'f');
        await write(ctx, 'f', 'LOCAL\n');
        await write(ctx, 'g', 'edited\n');
        const sut = createAutostash;

        // Act
        const data = await refusalDataOf(() => sut(ctx));

        // Assert
        expect(data).toEqual({ code: 'WORKING_TREE_DIRTY', localChanges: ['f'], untracked: [] });
      });
    });
  });
});

describe('stash push ref tail', () => {
  describe('Given HEAD on main and an edited file', () => {
    describe('When stash push saves', () => {
      it('Then HEAD reflog gains a reset entry with old = new = HEAD and main reflog is unchanged', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        const head = await headId(ctx);
        const headBefore = await readReflog(ctx, 'HEAD' as RefName);
        const mainBefore = await readReflog(ctx, 'refs/heads/main' as RefName);
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        const added = (await readReflog(ctx, 'HEAD' as RefName)).slice(headBefore.length);
        expect(added.map((e) => [e.oldId, e.newId, e.message])).toEqual([
          [head, head, 'reset: moving to HEAD'],
        ]);
        expect(await readReflog(ctx, 'refs/heads/main' as RefName)).toEqual(mainBefore);
      });

      it('Then ORIG_HEAD names HEAD', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        const head = await headId(ctx);
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(`${head}\n`);
      });
    });
  });

  describe('Given a detached HEAD and an edited file', () => {
    describe('When stash push saves', () => {
      it('Then ORIG_HEAD names HEAD and HEAD reflog gains no entry', async () => {
        // Arrange
        const ctx = await setupRepo();
        const head = await headId(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${head}\n`);
        await write(ctx, 'a.txt', 'edited\n');
        const headBefore = await readReflog(ctx, 'HEAD' as RefName);
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await readReflog(ctx, 'HEAD' as RefName)).toEqual(headBefore);
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(`${head}\n`);
      });
    });
  });

  describe('Given a clean tree', () => {
    describe('When stash push finds nothing to save', () => {
      it('Then neither ORIG_HEAD nor a HEAD reflog entry is written', async () => {
        // Arrange
        const ctx = await setupRepo();
        const headBefore = await readReflog(ctx, 'HEAD' as RefName);
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await readReflog(ctx, 'HEAD' as RefName)).toEqual(headBefore);
      });
    });
  });

  describe('Given HEAD on main and an edited file', () => {
    describe('When createAutostash saves', () => {
      it('Then neither ORIG_HEAD nor a HEAD reflog entry is written', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        const headBefore = await readReflog(ctx, 'HEAD' as RefName);
        const sut = createAutostash;

        // Act
        await sut(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/ORIG_HEAD`)).toBe(false);
        expect(await readReflog(ctx, 'HEAD' as RefName)).toEqual(headBefore);
      });
    });
  });
});

describe('stash apply under a cone that excludes a/', () => {
  const sparseRepo = async (stashed: (ctx: Context) => Promise<void>): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await write(ctx, 'a/f', 'f1\n');
    await write(ctx, 'a/g', 'g1\n');
    await write(ctx, 'b/f', 'f1\n');
    await add(ctx, ['a/f', 'a/g', 'b/f']);
    await commit(ctx, { message: 'base', author });
    await stashed(ctx);
    await stashPush(ctx, {});
    await sparseCheckoutSet(ctx, { patterns: ['b'] });
    return ctx;
  };

  const entryOf = async (ctx: Context, path: string) =>
    (await readIndex(ctx)).entries.find((e) => e.path === path);

  const present = async (ctx: Context, path: string): Promise<void> => {
    const index = await readIndex(ctx);
    const lock = await acquireIndexLock(ctx);
    await lock.commit(
      index.entries.map((e) =>
        e.path === path ? { ...e, flags: { ...e.flags, skipWorktree: false } } : e,
      ),
      'replace',
    );
  };

  const exists = (ctx: Context, path: string): Promise<boolean> =>
    ctx.fs.exists(`${ctx.layout.workDir}/${path}`);

  describe('Given a stash that changes an excluded path', () => {
    describe('When stash apply runs', () => {
      it('Then the path is written and loses its skip-worktree bit', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'a/f', 'f2\n');
          await write(c, 'b/f', 'f2\n');
        });
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await read(ctx, 'a/f')).toBe('f2\n');
        expect((await entryOf(ctx, 'a/f'))?.flags.skipWorktree).toBe(false);
      });
    });
  });

  describe('Given a stash that stages an addition outside the cone', () => {
    describe('When stash apply runs', () => {
      it('Then the addition is written and stays staged without the bit', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'a/n', 'n1\n');
          await add(c, ['a/n']);
          await write(c, 'b/f', 'f2\n');
        });
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await read(ctx, 'a/n')).toBe('n1\n');
        const entry = await entryOf(ctx, 'a/n');
        expect(entry?.flags.skipWorktree).toBe(false);
        expect(entry?.id).toBe(await hashBlob(ctx, new TextEncoder().encode('n1\n')));
      });
    });
  });

  describe('Given an unchanged excluded path whose file is present and clean', () => {
    describe('When stash apply runs', () => {
      it('Then the path stays removed from the work tree and skip-worktree', async () => {
        // Arrange
        const ctx = await sparseRepo((c) => write(c, 'b/f', 'f2\n'));
        await write(ctx, 'a/g', 'g1\n');
        await present(ctx, 'a/g');
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect((await entryOf(ctx, 'a/g'))?.flags.skipWorktree).toBe(true);
        expect(await exists(ctx, 'a/g')).toBe(false);
      });
    });
  });

  describe('Given a stash that changes an excluded path and an in-cone path that conflicts', () => {
    describe('When stash apply stops on the conflict', () => {
      it('Then the excluded change is neither written nor cleared of its bit', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'a/f', 'f2\n');
          await write(c, 'b/f', 'f2\n');
        });
        await commitFile(ctx, 'b/f', 'main\n', 'advance');
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('conflict');
        expect(await exists(ctx, 'a/f')).toBe(false);
        expect((await entryOf(ctx, 'a/f'))?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a stash staging a change to an excluded path', () => {
    describe('When stash apply runs with restoreIndex', () => {
      it('Then the staged entry is skip-worktree and its file absent', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'a/f', 'f2\n');
          await add(c, ['a/f']);
          await write(c, 'a/f', 'f3\n');
          await write(c, 'b/f', 'f2\n');
        });
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        const entry = await entryOf(ctx, 'a/f');
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(entry?.id).toBe(await hashBlob(ctx, new TextEncoder().encode('f2\n')));
        expect(await exists(ctx, 'a/f')).toBe(false);
      });
    });
  });

  describe('Given a dirty excluded file kept present and a stash staging an in-cone change', () => {
    describe('When stash apply runs with restoreIndex', () => {
      it('Then the dirty file keeps its entry present and its content', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'b/f', 'f2\n');
          await add(c, ['b/f']);
        });
        await write(ctx, 'a/g', 'dirty\n');
        await present(ctx, 'a/g');
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect((await entryOf(ctx, 'a/g'))?.flags.skipWorktree).toBe(false);
        expect(await read(ctx, 'a/g')).toBe('dirty\n');
        expect(await read(ctx, 'b/f')).toBe('f2\n');
      });
    });
  });

  describe('Given an unchanged excluded entry and a stash staging an in-cone change', () => {
    describe('When stash apply runs with restoreIndex', () => {
      it('Then the excluded entry stays skip-worktree', async () => {
        // Arrange
        const ctx = await sparseRepo(async (c) => {
          await write(c, 'b/f', 'f2\n');
          await add(c, ['b/f']);
        });
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect((await entryOf(ctx, 'a/f'))?.flags.skipWorktree).toBe(true);
        expect(await exists(ctx, 'a/f')).toBe(false);
      });
    });
  });
});

describe('stash push under a cone that excludes a/', () => {
  const sparseRepoWithPresentFile = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    await write(ctx, 'a/f', 'f1\n');
    await write(ctx, 'b/f', 'f1\n');
    await add(ctx, ['a/f', 'b/f']);
    await commit(ctx, { message: 'base', author });
    await sparseCheckoutSet(ctx, { patterns: ['b'] });
    await write(ctx, 'a/f', 'f2\n');
    const index = await readIndex(ctx);
    const lock = await acquireIndexLock(ctx);
    await lock.commit(
      index.entries.map((e) =>
        e.path === 'a/f' ? { ...e, flags: { ...e.flags, skipWorktree: false } } : e,
      ),
      'replace',
    );
    return ctx;
  };

  describe('Given sparse on and an out-of-pattern entry without the bit holding a change', () => {
    describe('When stash push runs', () => {
      it('Then the file is removed and the entry is skip-worktree at HEAD blob', async () => {
        // Arrange
        const ctx = await sparseRepoWithPresentFile();
        const sut = stashPush;

        // Act
        await sut(ctx, {});

        // Assert
        const entry = (await readIndex(ctx)).entries.find((e) => e.path === 'a/f');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a/f`)).toBe(false);
        expect(entry?.flags.skipWorktree).toBe(true);
        expect(entry?.id).toBe(await hashBlob(ctx, new TextEncoder().encode('f1\n')));
      });
    });
  });
});

describe('stash push core.fileMode', () => {
  const FROZEN_CLOCK_MS = 1_700_000_000_000;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('Given core.filemode = false and an executable entry whose work file lost the exec bit and changed content', () => {
    describe('When stash push runs', () => {
      it('Then the work-tree tree records 100755', async () => {
        // Arrange
        const ctx = await setupRepo();
        await setIndexMode(ctx, FILE_MODE.EXECUTABLE);
        await disableExecutableBit(ctx);
        await write(ctx, 'a.txt', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'a.txt')).toBe(FILE_MODE.EXECUTABLE);
      });
    });
  });

  describe('Given core.filemode = false and a regular entry whose work file gained the exec bit and changed content', () => {
    describe('When stash push runs', () => {
      it('Then the work-tree tree records 100644', async () => {
        // Arrange
        const ctx = await setupRepo();
        await disableExecutableBit(ctx);
        await write(ctx, 'a.txt', 'edited\n');
        makeWorkFilesExecutable(ctx);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        if (result.kind !== 'saved') throw new Error('expected saved');
        expect(await modeAt(ctx, result.stash, 'a.txt')).toBe(FILE_MODE.REGULAR);
      });
    });
  });

  describe('Given one and then three edited tracked files', () => {
    describe('When stash push runs over each', () => {
      it('Then core.fileMode reads do not grow with the entry count', async () => {
        // Arrange
        const sut = stashPush;
        const readsFor = async (count: number): Promise<number> => {
          // A frozen clock makes every entry racy in both runs, so the reads cannot depend on the second boundary.
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(FROZEN_CLOCK_MS);
          const ctx = await setupRepo();
          const names = Array.from({ length: count }, (_, i) => `f${i}.txt`);
          for (const name of names) await commitFile(ctx, name, 'committed\n', `add ${name}`);
          for (const name of names) await write(ctx, name, 'edited\n');
          const spy = vi.spyOn(trustMod, 'readExecutableBitTrust');
          await sut(ctx, {});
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

describe('Given a stash whose work tree differs from its base', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('When stash apply merges it onto the current index', () => {
    it('Then the merge is told the index was refreshed first', async () => {
      // Arrange
      const ctx = createMemoryContext();
      await init(ctx);
      await write(ctx, 'f', 'f1\n');
      await add(ctx, ['f']);
      await commit(ctx, { message: 'base', author });
      await write(ctx, 'f', 'f2\n');
      await stashPush(ctx, {});
      const merge = vi.spyOn(applyMergeMod, 'applyMergeToWorktree');
      const sut = stashApply;

      // Act
      await sut(ctx, {});

      // Assert
      expect(merge.mock.calls[0]?.[1]).toMatchObject({ refreshedIndex: true });
    });
  });
});

describe('Given intent-to-add entries in the index', () => {
  const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' as ObjectId;

  /** `git add -N`: each placeholder names the empty blob and records no stat size. */
  const markIntentToAdd = async (ctx: Context, paths: ReadonlyArray<string>): Promise<void> => {
    await add(ctx, [...paths]);
    const index = await readIndex(ctx);
    const entries = index.entries.map((entry) =>
      paths.includes(entry.path)
        ? { ...entry, id: EMPTY_BLOB, fileSize: 0, flags: { ...entry.flags, intentToAdd: true } }
        : entry,
    );
    await ctx.fs.write(
      `${ctx.layout.gitDir}/index`,
      await serializeIndexFixtureAsync({ ...index, entries }, ctx),
    );
  };

  const stashRefExists = (ctx: Context): Promise<boolean> =>
    ctx.fs.exists(`${ctx.layout.gitDir}/refs/stash`);

  describe('When push runs while their files stand in the work tree', () => {
    it('Then it refuses on the first one in index order and leaves the repository untouched', async () => {
      // Arrange
      const ctx = await setupRepo();
      await write(ctx, 'z', 'z\n');
      await write(ctx, 'b', '');
      await markIntentToAdd(ctx, ['z', 'b']);
      await write(ctx, 'a.txt', 'edited\n');
      const indexBefore = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
      const sut = stashPush;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { includeUntracked: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['b'],
        untracked: [],
      });
      expect(await stashRefExists(ctx)).toBe(false);
      expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(indexBefore);
      expect(await read(ctx, 'a.txt')).toBe('edited\n');
      expect(await read(ctx, 'z')).toBe('z\n');
    });
  });

  describe('When push runs while a regular file stands where the entry needs a directory', () => {
    it('Then it refuses on that entry', async () => {
      // Arrange
      const ctx = await setupRepo();
      await write(ctx, 'd/e', 'e\n');
      await markIntentToAdd(ctx, ['d/e']);
      await ctx.fs.rmRecursive(`${ctx.layout.workDir}/d`);
      await write(ctx, 'd', 'file\n');
      const sut = stashPush;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, {});
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['d/e'],
        untracked: [],
      });
      expect(await stashRefExists(ctx)).toBe(false);
    });
  });

  describe('When push runs after the entry file was deleted', () => {
    it('Then the stash is saved', async () => {
      // Arrange
      const ctx = await setupRepo();
      await write(ctx, 'e', 'e\n');
      await markIntentToAdd(ctx, ['e']);
      await ctx.fs.rm(`${ctx.layout.workDir}/e`);
      const sut = stashPush;

      // Act
      const result = await sut(ctx, {});

      // Assert
      expect(result.kind).toBe('saved');
      expect(await stashRefExists(ctx)).toBe(true);
    });
  });

  describe('When an autostash is taken', () => {
    it('Then the autostash refuses on the entry', async () => {
      // Arrange
      const ctx = await setupRepo();
      await write(ctx, 'e', 'e\n');
      await markIntentToAdd(ctx, ['e']);
      const sut = createAutostash;

      // Act
      let caught: unknown;
      try {
        await sut(ctx);
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'WORKING_TREE_DIRTY',
        localChanges: ['e'],
        untracked: [],
      });
      expect(await stashRefExists(ctx)).toBe(false);
    });
  });
});

describe('a snapshot of local changes beside a missing blob', () => {
  const setUpTree = async (): Promise<Context> => {
    const ctx = createMemoryContext();
    await init(ctx);
    for (const path of ['d/f', 'd/g', 'd/s/h', 'q', 'e/y', 'z']) {
      await write(ctx, path, `${path}\n`);
    }
    await add(ctx, ['d/f', 'd/g', 'd/s/h', 'q', 'e/y', 'z']);
    await commit(ctx, { message: 'base', author });
    return ctx;
  };

  const blobIdOf = async (ctx: Context, path: string): Promise<ObjectId> => {
    const entry = (await readIndex(ctx)).entries.find((e) => e.path === path);
    return (entry as IndexEntry).id;
  };

  const loseBlob = async (ctx: Context, path: string): Promise<ObjectId> => {
    const id = await blobIdOf(ctx, path);
    await ctx.fs.rm(`${ctx.layout.gitDir}/objects/${id.slice(0, 2)}/${id.slice(2)}`);
    forgetLooseOidPrefix(ctx, id);
    return id;
  };

  describe('Given a blob missing beside the edited file in its own directory', () => {
    describe('When stash push runs', () => {
      it('Then it refuses with the missing id and leaves the edit and no stash ref', async () => {
        // Arrange
        const ctx = await setUpTree();
        const missing = await loseBlob(ctx, 'd/g');
        await write(ctx, 'd/f', 'edited\n');
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await read(ctx, 'd/f')).toBe('edited\n');
        expect(await readStashStack(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a blob that is present but unreadable beside the edited file', () => {
    describe('When stash push runs', () => {
      it('Then it saves, since the blob is there', async () => {
        // Arrange
        const ctx = await setUpTree();
        const id = await blobIdOf(ctx, 'd/g');
        const object = `${ctx.layout.gitDir}/objects/${id.slice(0, 2)}/${id.slice(2)}`;
        await ctx.fs.writeUtf8(object, 'garbage');
        await write(ctx, 'd/f', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect(await read(ctx, 'd/f')).toBe('d/f\n');
      });
    });
  });

  describe('Given a blob missing in a directory above the edited file', () => {
    describe('When stash push runs', () => {
      it.each([
        { lost: 'd/g', edited: 'd/s/h' },
        { lost: 'z', edited: 'd/f' },
      ])(
        'Then it refuses with the id of $lost for an edit of $edited',
        async ({ lost, edited }) => {
          // Arrange
          const ctx = await setUpTree();
          const missing = await loseBlob(ctx, lost);
          await write(ctx, edited, 'edited\n');
          const sut = stashPush;

          // Act
          const data = await refusalDataOf(() => sut(ctx, {}));

          // Assert
          expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
          expect(await readStashStack(ctx)).toEqual([]);
        },
      );
    });
  });

  describe('Given a blob missing beside a staged change', () => {
    describe('When stash push runs', () => {
      it.each([
        {
          title: 'an edit',
          stage: async (ctx: Context) => {
            await write(ctx, 'd/f', 'edited\n');
            await add(ctx, ['d/f']);
          },
        },
        {
          title: 'an addition',
          stage: async (ctx: Context) => {
            await write(ctx, 'd/n', 'new\n');
            await add(ctx, ['d/n']);
          },
        },
        { title: 'a removal', stage: (ctx: Context) => rm(ctx, ['d/f']) },
        {
          title: 'a removal from the index',
          stage: (ctx: Context) => rm(ctx, ['d/f'], { cached: true }),
        },
        {
          title: 'an edit below',
          stage: async (ctx: Context) => {
            await write(ctx, 'd/s/h', 'edited\n');
            await add(ctx, ['d/s/h']);
          },
        },
      ])('Then it refuses for $title', async ({ stage }) => {
        // Arrange
        const ctx = await setUpTree();
        const missing = await loseBlob(ctx, 'd/g');
        await stage(ctx);
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
        expect(await readStashStack(ctx)).toEqual([]);
      });
    });
  });

  describe('Given a skip-worktree blob missing beside an edit', () => {
    const askedForNothing: PromisorRemote = {
      fetch: async () => {
        throw new Error('the promisor was asked');
      },
    };

    const arrange = async (): Promise<{ ctx: Context; missing: ObjectId }> => {
      const ctx = await setUpTree();
      await skipWorktree(ctx, 'd/g');
      const missing = await loseBlob(ctx, 'd/g');
      await write(ctx, 'd/f', 'edited\n');
      return { ctx, missing };
    };

    describe('When stash push runs in a partial clone', () => {
      it('Then it saves and never asks the promisor', async () => {
        // Arrange
        const { ctx } = await arrange();
        await updateConfigEntries(ctx, [
          { section: 'remote', subsection: 'o', key: 'promisor', value: 'true' },
        ]);
        const sut = stashPush;

        // Act
        const result = await sut({ ...ctx, promisor: askedForNothing }, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });

    describe('When stash push runs in a partial clone whose store cannot be listed there', () => {
      it('Then it saves without looking for the blob', async () => {
        // Arrange
        const { ctx, missing } = await arrange();
        await updateConfigEntries(ctx, [
          { section: 'remote', subsection: 'o', key: 'promisor', value: 'true' },
        ]);
        // The clock names the stash commits: let none of them fall into the directory that cannot be listed.
        vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
        const fanout = `${ctx.layout.gitDir}/objects/${missing.slice(0, 2)}`;
        const readdir = ctx.fs.readdir.bind(ctx.fs);
        vi.spyOn(ctx.fs, 'readdir').mockImplementation((directory, ...rest) => {
          if (directory === fanout) throw new Error('the store was probed');
          return readdir(directory, ...rest);
        });
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });

    describe('When stash push runs with no promisor remote configured', () => {
      it('Then it refuses with the missing id', async () => {
        // Arrange
        const { ctx, missing } = await arrange();
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut(ctx, {}));

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
      });
    });
  });

  describe('Given a visible blob missing beside an edit in a partial clone', () => {
    const arrange = async (): Promise<{ ctx: Context; missing: ObjectId }> => {
      const ctx = await setUpTree();
      await updateConfigEntries(ctx, [
        { section: 'remote', subsection: 'o', key: 'promisor', value: 'true' },
      ]);
      const missing = await loseBlob(ctx, 'd/g');
      await write(ctx, 'd/f', 'edited\n');
      return { ctx, missing };
    };

    describe('When stash push runs and the promisor supplies the blob', () => {
      it('Then it saves and the blob is in the store', async () => {
        // Arrange
        const { ctx, missing } = await arrange();
        const supplying: PromisorRemote = {
          fetch: async (ids) => {
            const content = new TextEncoder().encode('d/g\n');
            await writeObject(ctx, { type: 'blob', content, id: '' as ObjectId });
            return { attempted: true, requested: ids.length, fetched: 1 };
          },
        };
        const sut = stashPush;

        // Act
        const result = await sut({ ...ctx, promisor: supplying }, {});

        // Assert
        expect(result.kind).toBe('saved');
        expect((await readObject(ctx, missing)).type).toBe('blob');
      });
    });

    describe('When stash push runs and the promisor has no such blob', () => {
      it('Then it refuses with the missing id', async () => {
        // Arrange
        const { ctx, missing } = await arrange();
        const emptyHanded: PromisorRemote = {
          fetch: async (ids) => ({ attempted: true, requested: ids.length, fetched: 0 }),
        };
        const sut = stashPush;

        // Act
        const data = await refusalDataOf(() => sut({ ...ctx, promisor: emptyHanded }, {}));

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
      });
    });
  });

  describe('Given a blob missing outside every rebuilt directory', () => {
    describe('When stash push runs', () => {
      it.each([
        {
          title: 'below the edit',
          lost: 'd/s/h',
          change: (ctx: Context) => write(ctx, 'd/f', 'edited\n'),
        },
        {
          title: 'in another directory',
          lost: 'd/g',
          change: (ctx: Context) => write(ctx, 'e/y', 'edited\n'),
        },
        {
          title: 'beside a root edit',
          lost: 'd/g',
          change: (ctx: Context) => write(ctx, 'q', 'edited\n'),
        },
        {
          title: 'beside a staged root edit',
          lost: 'd/g',
          change: async (ctx: Context) => {
            await write(ctx, 'q', 'edited\n');
            await add(ctx, ['q']);
          },
        },
        {
          title: 'beside a root deletion',
          lost: 'd/g',
          change: (ctx: Context) => ctx.fs.rm(`${ctx.layout.workDir}/q`),
        },
        {
          title: 'beside a directory standing where the edited file was',
          lost: 'd/g',
          change: async (ctx: Context) => {
            await ctx.fs.rm(`${ctx.layout.workDir}/d/f`);
            await write(ctx, 'd/f/x', 'untracked\n');
          },
        },
      ])('Then it saves when the blob is lost $title', async ({ lost, change }) => {
        // Arrange
        const ctx = await setUpTree();
        await loseBlob(ctx, lost);
        await change(ctx);
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a gitlink beside the edit whose commit is no blob of the store', () => {
    describe('When stash push runs', () => {
      it('Then it saves', async () => {
        // Arrange
        const ctx = await setUpTree();
        await checkOutSubmoduleAt(ctx, GITLINK_A);
        await stageGitlink(ctx, FILE_MODE.GITLINK, GITLINK_A);
        await commit(ctx, { message: 'add submodule', author });
        await write(ctx, 'd/f', 'edited\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given only an untracked file to save beside a missing blob', () => {
    describe('When stash push runs with includeUntracked', () => {
      it('Then it saves', async () => {
        // Arrange
        const ctx = await setUpTree();
        await loseBlob(ctx, 'z');
        await write(ctx, 'u', 'untracked\n');
        const sut = stashPush;

        // Act
        const result = await sut(ctx, { includeUntracked: true });

        // Assert
        expect(result.kind).toBe('saved');
      });
    });
  });

  describe('Given a blob missing beside an edit', () => {
    describe('When the snapshot is taken', () => {
      it('Then snapshotLocalChanges refuses with the missing id', async () => {
        // Arrange
        const ctx = await setUpTree();
        const missing = await loseBlob(ctx, 'd/g');
        await write(ctx, 'd/f', 'edited\n');
        const sut = snapshotLocalChanges;

        // Act
        const data = await refusalDataOf(() =>
          sut(ctx, `${ctx.layout.workDir}`, { author, committer: author }),
        );

        // Assert
        expect(data).toEqual({ code: 'OBJECT_NOT_FOUND', id: missing });
      });
    });
  });
});

describe('stash apply over a hand-flagged skip-worktree path', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const flaggedAndRemoved = async (
    staged = false,
    ctx: Context = createMemoryContext(),
  ): Promise<Context> => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    await init(ctx);
    await commitFile(ctx, 'p', 'x\n', 'base');
    await write(ctx, 'p', 'y\n');
    if (staged) await add(ctx, ['p']);
    await stashPush(ctx, {});
    await skipWorktree(ctx, 'p');
    await ctx.fs.rm(`${ctx.layout.workDir}/p`);
    return ctx;
  };

  const stashOf = async (ctx: Context): Promise<ObjectId> => {
    const [top] = await readStashStack(ctx);
    if (top === undefined) throw new Error('no stash');
    return top.stash;
  };

  describe('Given a stash that changes a path the work tree hides', () => {
    describe('When stash apply runs', () => {
      it('Then the result names the file moved aside', async () => {
        // Arrange
        const ctx = await flaggedAndRemoved();
        const stash = await stashOf(ctx);
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({
          kind: 'applied',
          stash,
          movedAside: [{ path: 'p', to: 'p.stash.999999' }],
        });
      });
    });

    describe('When stash pop runs', () => {
      it('Then the result passes the moved-aside file through beside dropped', async () => {
        // Arrange
        const ctx = await flaggedAndRemoved();
        const stash = await stashOf(ctx);
        const sut = stashPop;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(result).toEqual({
          kind: 'applied',
          stash,
          dropped: stash,
          movedAside: [{ path: 'p', to: 'p.stash.999999' }],
        });
      });
    });
  });

  describe('Given a stash that changes no hidden path', () => {
    describe('When stash apply runs', () => {
      it('Then the result carries no moved-aside key', async () => {
        // Arrange
        const ctx = await setupRepo();
        await write(ctx, 'a.txt', 'edited\n');
        await stashPush(ctx, {});
        const sut = stashApply;

        // Act
        const result = await sut(ctx, {});

        // Assert
        expect(Object.keys(result)).toEqual(['kind', 'stash']);
      });
    });
  });

  describe('Given a stash with a staged change to a hidden path', () => {
    describe('When stash apply restores the index', () => {
      it('Then the result carries no moved-aside key', async () => {
        // Arrange
        const ctx = await flaggedAndRemoved(true);
        const sut = stashApply;

        // Act
        const result = await sut(ctx, { restoreIndex: true });

        // Assert
        expect(Object.keys(result)).toEqual(['kind', 'stash']);
      });
    });
  });

  describe('Given the same stash applied as an autostash', () => {
    describe('When the autostash is applied', () => {
      it('Then it reports nothing and the side copy is on disk', async () => {
        // Arrange
        const logger = { info: vi.fn(), warn: vi.fn() };
        const ctx = await flaggedAndRemoved(false, { ...createMemoryContext(), logger });
        const w = await stashOf(ctx);
        const sut = applyAutostash;

        // Act
        const result = await sut(ctx, w);

        // Assert
        expect(result).toBeUndefined();
        expect(logger.info).toHaveBeenCalledWith('Applied autostash.');
        expect(logger.warn).not.toHaveBeenCalled();
        expect(await read(ctx, 'p.stash.999999')).toBe('y\n');
      });
    });
  });
});

const flagOf = async (ctx: Context, path: string): Promise<boolean | undefined> =>
  (await readIndex(ctx)).entries.find((e) => e.path === path)?.flags.skipWorktree;

/** `p` committed as `x`, staged as `y` and stashed; the base is then flagged, `p` removed. */
const stagedFlaggedAndRemoved = async (): Promise<Context> => {
  const ctx = await setupRepo();
  await commitFile(ctx, 'p', 'x\n', 'add p');
  await write(ctx, 'p', 'y\n');
  await add(ctx, ['p']);
  await stashPush(ctx, {});
  await skipWorktree(ctx, 'p');
  await ctx.fs.rm(`${ctx.layout.workDir}/p`);
  return ctx;
};

describe('stash apply — flags of a staged path', () => {
  describe('Given a staged path flagged skip-worktree and absent', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the path loses the bit and holds the staged bytes', async () => {
        // Arrange
        const ctx = await stagedFlaggedAndRemoved();
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect(await flagOf(ctx, 'p')).toBe(false);
        expect(await read(ctx, 'p')).toBe('y\n');
      });
    });
  });

  describe('Given a path changed only in the stash work tree and flagged', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the path keeps the bit and holds the work tree bytes', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'p', 'x\n', 'add p');
        await write(ctx, 'a.txt', 'k2\n');
        await add(ctx, ['a.txt']);
        await write(ctx, 'p', 'y\n');
        await stashPush(ctx, {});
        await skipWorktree(ctx, 'p');
        await ctx.fs.rm(`${ctx.layout.workDir}/p`);
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect(await flagOf(ctx, 'p')).toBe(true);
        expect(await read(ctx, 'p')).toBe('y\n');
      });
    });
  });

  describe('Given a staged path flagged skip-worktree and present with other content', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then it refuses and the index on disk holds the path without the bit', async () => {
        // Arrange
        const ctx = await stagedFlaggedAndRemoved();
        await write(ctx, 'p', 'local\n');
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toMatchObject({ code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'] });
        expect(await flagOf(ctx, 'p')).toBe(false);
      });
    });
  });

  describe('Given a staged path and a flagged path the stash leaves alone', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the other path keeps the bit', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'q', 'x\n', 'add q');
        await commitFile(ctx, 'p', 'x\n', 'add p');
        await write(ctx, 'p', 'y\n');
        await add(ctx, ['p']);
        await stashPush(ctx, {});
        await skipWorktree(ctx, 'q');
        await ctx.fs.rm(`${ctx.layout.workDir}/q`);
        const sut = stashApply;

        // Act
        await sut(ctx, { restoreIndex: true });

        // Assert
        expect(await flagOf(ctx, 'q')).toBe(true);
      });
    });
  });

  describe('Given a refusal with no flagged entry', () => {
    describe('When stashApply runs with restoreIndex', () => {
      it('Then the index file bytes are unchanged', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'p', 'x\n', 'add p');
        await write(ctx, 'p', 'y\n');
        await add(ctx, ['p']);
        await stashPush(ctx, {});
        await write(ctx, 'p', 'local\n');
        const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
        const sut = stashApply;

        // Act
        const data = await refusalDataOf(() => sut(ctx, { restoreIndex: true }));

        // Assert
        expect(data).toMatchObject({ code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'] });
        expect(await ctx.fs.read(`${ctx.layout.gitDir}/index`)).toEqual(before);
      });
    });
  });
});

describe('stash apply — index writes', () => {
  describe.each([
    ['without restoreIndex', {}],
    ['with restoreIndex', { restoreIndex: true }],
  ] as const)(
    'Given a refusal with no flagged entry and a cache tree a staged-then-unstaged path invalidated',
    (label, input) => {
      describe(`When stashApply runs ${label}`, () => {
        it('Then the cache tree root stays invalid, the index left as the refresh wrote it', async () => {
          // Arrange
          const ctx = await setupRepo();
          await commitFile(ctx, 'p', 'x\n', 'add p');
          await write(ctx, 'p', 'y\n');
          await add(ctx, ['p']);
          await stashPush(ctx, {});
          await write(ctx, 'q', 'q\n');
          await add(ctx, ['q']);
          await rm(ctx, ['q'], { cached: true });
          await write(ctx, 'p', 'local\n');
          const sut = stashApply;

          // Act
          const data = await refusalDataOf(() => sut(ctx, input));

          // Assert
          expect(data).toMatchObject({ code: 'STASH_APPLY_WOULD_OVERWRITE', paths: ['p'] });
          const { extensions } = await readIndex(ctx);
          expect(carriedCacheTreeOf(extensions, 20)?.entryCount).toBe(-1);
        });
      });
    },
  );

  describe('Given a path changed only on the stash index side and flagged', () => {
    describe('When stashApply runs without restoreIndex', () => {
      it('Then the path keeps the bit', async () => {
        // Arrange — p staged as y, then worked back to x: only the stash index differs at p
        const ctx = await setupRepo();
        await commitFile(ctx, 'p', 'x\n', 'add p');
        await write(ctx, 'a.txt', 'k2\n');
        await stageAndStash(ctx, { p: 'y\n' }, { p: 'x\n' });
        await skipWorktree(ctx, 'p');
        await ctx.fs.rm(`${ctx.layout.workDir}/p`);
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        expect(await flagOf(ctx, 'p')).toBe(true);
      });
    });
  });

  describe('Given a stash holding a staged change', () => {
    describe('When stashApply takes it back off the index', () => {
      it('Then the root of the cache tree is invalid, as git leaves it', async () => {
        // Arrange
        const ctx = await setupRepo();
        await commitFile(ctx, 'p', 'x\n', 'add p');
        await stageAndStash(ctx, { p: 'y\n' }, {});
        const sut = stashApply;

        // Act
        await sut(ctx, {});

        // Assert
        const { extensions } = await readIndex(ctx);
        expect(carriedCacheTreeOf(extensions, 20)?.entryCount).toBe(-1);
      });
    });
  });
});
