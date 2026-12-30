import { targetDirectoryNotEmpty } from '../../../domain/commands/error.js';
import { dirname, notADirectory } from '../../../domain/error.js';
import type { FilePath } from '../../../domain/objects/index.js';
import { notARepository } from '../../../domain/repository/error.js';
import { submoduleObjectFormatMismatch } from '../../../domain/submodule/error.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { statOrUnreachable } from '../../primitives/internal/gitlink-head.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { leadingDirectoriesOf } from '../../primitives/materialize-tree.js';
import { type CloneResult, clone } from '../clone.js';
import {
  connectWorkTreeAndGitDir,
  isPopulated,
  refuseNestedModuleDir,
} from './submodule-absorb.js';
import { checkedOutRepository } from './submodule-checkout.js';

/**
 * git refuses a submodule whose object format differs from the
 * superproject's — a cross-width gitlink oid cannot be represented in the
 * superproject's own tree (`error: cannot add a submodule of a different
 * hash algorithm`). `clone` always ADOPTS the peer's algorithm for the
 * child's own on-disk repository (its own doc comment), so by the time this
 * runs the absorbed gitdir already holds the submodule's true width. The
 * check compares `clone`'s REPORTED adopted format against the
 * superproject's — never a width read through `child`, whose Context still
 * carries the SUPERPROJECT's inherited `hashConfig` here (Context is
 * immutable, and `clone`'s internally-adopted context never escapes it), and
 * never an inference from a fetched oid's width. Reading the width off
 * `fetchedRefs` would leave a hole: `writeFetchedRefs` drops `HEAD`, unsafe
 * names, and every namespace outside `refs/heads/*` and `refs/tags/*`, so a
 * peer advertising only e.g. `refs/pull/1/head` clones successfully with an
 * EMPTY `fetchedRefs` and the guard would silently pass. The submodule URL
 * comes from `.gitmodules`, so that peer is attacker-influenceable.
 */
const assertSameObjectFormat = (ctx: Context, cloned: CloneResult): void => {
  const remote = cloned.objectFormat;
  if (remote === ctx.hashConfig.algorithm) return;
  throw submoduleObjectFormatMismatch(ctx.hashConfig.algorithm, remote);
};

/** git cannot make the leading directories of a clone beneath a file: refused before the clone. */
export const assertNoFileAbove = async (
  ctx: Context,
  workDir: string,
  path: string,
): Promise<void> => {
  for (const above of leadingDirectoriesOf(path)) {
    const found = await lstatIfReachable(ctx.fs, joinPath(workDir, above));
    if (found?.isFile === true) throw notADirectory(path);
  }
};

/** The submodule to clone: `url` is the resolved one. */
export interface SubmoduleToClone {
  readonly name: string;
  readonly path: FilePath;
  readonly url: string;
}

/**
 * Clone a submodule into its absorbed gitdir (`child`) and connect the worktree to it:
 * the `.git` gitfile, then the module's `core.worktree`. Shared by `add` and `update`'s
 * clone-if-missing step; the caller then materialises / checks out the worktree.
 */
export const cloneSubmoduleInto = async (
  ctx: Context,
  workDir: string,
  child: Context,
  { name, path, url }: SubmoduleToClone,
): Promise<void> => {
  await refuseNestedModuleDir(ctx, name);
  // git makes this before its clone looks at the target, so a refused target leaves it behind.
  await ctx.fs.mkdir(dirname(child.layout.gitDir));
  if (await isPopulated(ctx, joinPath(workDir, path))) {
    throw targetDirectoryNotEmpty(path);
  }
  await assertNoFileAbove(ctx, workDir, path);
  // A file in the module's place refuses the clone, and git has made the work tree by then.
  if ((await lstatIfReachable(ctx.fs, child.layout.gitDir)) !== undefined) {
    await ctx.fs.mkdir(joinPath(workDir, path));
  }
  const cloned = await clone(child, { url });
  assertSameObjectFormat(ctx, cloned);
  await connectWorkTreeAndGitDir(ctx, path, child.layout.gitDir);
};

/** The repository `<path>/.git` leads to; a path without one is refused. */
export const reachedRepository = async (ctx: Context, path: FilePath): Promise<Context> => {
  const reached = await checkedOutRepository(ctx, path);
  if (reached === undefined) throw notARepository(`${path}/.git` as FilePath);
  return reached;
};

/** git takes any directory for the module, a repository or not: it never clones into one. */
export const isModuleThere = async (ctx: Context, moduleDir: string): Promise<boolean> =>
  (await statOrUnreachable(ctx, moduleDir))?.isDirectory === true;
