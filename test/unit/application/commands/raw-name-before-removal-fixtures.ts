/** Repositories where a command is about to remove a directory, unforced, that holds names which are not UTF-8. */
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { sparseCheckoutSet } from '../../../../src/application/commands/sparse-checkout.js';
import { stashList, stashPush } from '../../../../src/application/commands/stash.js';
import { submoduleDeinit } from '../../../../src/application/commands/submodule.js';
import { worktreeAdd, worktreeRemove } from '../../../../src/application/commands/worktree.js';
import { flattenEscapedTree } from '../../../../src/application/primitives/flatten-tree.js';
import { hashBlob } from '../../../../src/application/primitives/hash-blob.js';
import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
import { stage0Entry } from '../../../../src/application/primitives/internal/synthetic-index-entry.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import {
  indexPathOfEscaped,
  pathBytesOf,
} from '../../../../src/domain/git-index/index-path-key.js';
import {
  compareBytes,
  encode,
  encodeEscaped,
  hasEscapedBytes,
} from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { FilePath } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import {
  SUBMODULE_AUTHOR as AUTHOR,
  recordGitlink,
  withSubmodule,
  workPath,
} from './submodule-fixtures.js';

export interface Site {
  readonly ctx: Context;
  /** The directory the command is about to remove. */
  readonly directory: string;
}

export interface Removal {
  readonly command: string;
  /** Tracks `files` and `.gitignore` in the directory, clean, one whose name is not UTF-8 in the index alone. */
  readonly seed: (files: ReadonlyArray<string>, ignore: string) => Promise<Site>;
  readonly run: (ctx: Context) => Promise<unknown>;
  /** The code it refuses untracked content with; one that keeps the directory refuses nothing. */
  readonly refusal: string | undefined;
}

const writeAll = async (
  ctx: Context,
  directory: string,
  files: ReadonlyArray<string>,
): Promise<void> => {
  for (const file of files) {
    if (!hasEscapedBytes(file)) await ctx.fs.writeUtf8(`${directory}/${file}`, 'tracked');
  }
};

/** Writes an index holding `entries` alone. */
export const replaceIndexEntries = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  const sorted = [...entries].sort((a, b) => compareBytes(pathBytesOf(a), pathBytesOf(b)));
  await lock.commit(sorted, 'update');
};

/** Tracks the files of `directory` whose paths are not UTF-8, as git would: `add` cannot name them. */
export const trackRaw = async (
  ctx: Context,
  files: ReadonlyArray<string>,
  directory = 'd',
): Promise<void> => {
  const paths = files.map((file) => (directory === '' ? file : `${directory}/${file}`) as FilePath);
  const id = await hashBlob(ctx, encode('tracked'), { write: true });
  const { entries } = await readIndex(ctx);
  const raw = paths.filter(hasEscapedBytes).map(
    (path): IndexEntry => ({
      ...stage0Entry(path, id, FILE_MODE.REGULAR),
      ...indexPathOfEscaped(path),
    }),
  );
  if (raw.length > 0) await replaceIndexEntries(ctx, [...entries, ...raw]);
};

const commitTracked = async (files: ReadonlyArray<string>, ignore: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.write(`${ctx.layout.workDir}/.gitignore`, encodeEscaped(ignore));
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/keep/a`, 'a');
  await writeAll(ctx, `${ctx.layout.workDir}/d`, files);
  await add(ctx, ['.'], { force: true });
  await trackRaw(ctx, files);
  await commit(ctx, { message: 'base', author: AUTHOR });
  return ctx;
};

const withTrackingSubmodule = async (
  files: ReadonlyArray<string>,
  ignore: string,
): Promise<Site> => {
  const { ctx, child } = await withSubmodule();
  await ctx.fs.write(workPath(ctx, 'sub/.gitignore'), encodeEscaped(ignore));
  await writeAll(ctx, workPath(ctx, 'sub/d'), files);
  await add(child, ['.'], { force: true });
  await trackRaw(child, files);
  const { id } = await commit(child, { message: 'more', author: AUTHOR });
  await recordGitlink(ctx, 'sub', id);
  await ctx.fs.writeUtf8(
    workPath(ctx, '.gitmodules'),
    '[submodule "sub"]\n\tpath = sub\n\turl = ../up\n',
  );
  return { ctx, directory: workPath(ctx, 'sub/d') };
};

/** Tracks `files` in `d` on `main`, and a file at `d` on `other`. */
const withDirectoryAsFileOnOther = async (
  files: ReadonlyArray<string>,
  ignore: string,
): Promise<Site> => {
  const ctx = await commitTracked(files, ignore);
  await branchCreate(ctx, { name: 'other' });
  await checkout(ctx, { rev: 'other' });
  await rm(ctx, ['d'], { recursive: true });
  const { entries } = await readIndex(ctx);
  await replaceIndexEntries(
    ctx,
    entries.filter((entry) => !entry.path.startsWith('d/')),
  );
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d`, 'file');
  await add(ctx, ['d'], { force: true });
  await commit(ctx, { message: 'd is a file', author: AUTHOR });
  await checkout(ctx, { rev: 'main' });
  return { ctx, directory: `${ctx.layout.workDir}/d` };
};

/** Merges `other` with a commit of `main` it does not hold. */
export const MERGE: Removal = {
  command: 'merge',
  seed: async (files, ignore) => {
    const site = await withDirectoryAsFileOnOther(files, ignore);
    await site.ctx.fs.writeUtf8(`${site.ctx.layout.workDir}/z`, 'z');
    await add(site.ctx, ['z']);
    await commit(site.ctx, { message: 'ahead', author: AUTHOR });
    return site;
  },
  run: (ctx) => mergeRun(ctx, { rev: 'other', message: 'm', author: AUTHOR }),
  refusal: 'WORKING_TREE_DIRTY',
};

export const REMOVALS: ReadonlyArray<Removal> = [
  {
    command: 'sparseCheckout.set',
    seed: async (files, ignore) => {
      const ctx = await commitTracked(files, ignore);
      return { ctx, directory: `${ctx.layout.workDir}/d` };
    },
    run: (ctx) => sparseCheckoutSet(ctx, { patterns: ['keep'], cone: true }),
    refusal: undefined,
  },
  {
    command: 'checkout',
    seed: withDirectoryAsFileOnOther,
    run: (ctx) => checkout(ctx, { rev: 'other' }),
    refusal: 'CHECKOUT_OVERWRITE_DIRTY',
  },
  {
    command: 'worktree.remove',
    seed: async (files, ignore) => {
      const ctx = await commitTracked(files, ignore);
      const { path } = await worktreeAdd(ctx, { path: 'w', detach: true });
      return { ctx, directory: `${path}/d` };
    },
    run: (ctx) => worktreeRemove(ctx, 'w'),
    refusal: 'WORKTREE_DIRTY',
  },
  {
    command: 'submodule.deinit',
    seed: withTrackingSubmodule,
    run: (ctx) => submoduleDeinit(ctx, { paths: ['sub'] }),
    refusal: 'SUBMODULE_HAS_MODIFICATIONS',
  },
  {
    command: 'rm of a submodule',
    seed: withTrackingSubmodule,
    run: (ctx) => rm(ctx, ['sub']),
    refusal: 'RM_LOCAL_MODIFICATIONS',
  },
];

/** A repository on `main` that tracks `keep/a` and the files of `d`. */
export const seedStash = (files: ReadonlyArray<string>, ignore = ''): Promise<Context> =>
  commitTracked(files, ignore);

export const STASH: Pick<Removal, 'run'> = {
  run: (ctx) => stashPush(ctx, { includeUntracked: true }),
};

export const onDiskIn = async (ctx: Context, directory: string): Promise<ReadonlyArray<string>> =>
  (await ctx.fs.exists(workPath(ctx, directory)))
    ? (await ctx.fs.readdir(workPath(ctx, directory))).map(({ name }) => name)
    : [];

/** The names in `d` of the untracked files the newest stash holds. */
export const stashedUntracked = async (ctx: Context): Promise<ReadonlyArray<string>> => {
  const { entries } = await stashList(ctx);
  const newest = entries[0];
  if (newest === undefined) return [];
  const stash = await readObject(ctx, newest.stash);
  if (stash.type !== 'commit') throw new Error('expected a commit');
  const parent = stash.data.parents[2];
  if (parent === undefined) return [];
  const untracked = await readObject(ctx, parent);
  if (untracked.type !== 'commit') throw new Error('expected a commit');
  const { entries: files } = await flattenEscapedTree(ctx, untracked.data.tree);
  return [...files.keys()].map((path) => path.slice('d/'.length));
};
