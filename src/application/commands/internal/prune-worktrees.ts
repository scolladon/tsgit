/**
 * The `worktree prune --expire <gc.worktreePruneExpire>` step `git gc` runs
 * after its repack and prune: every `<commonDir>/worktrees/<id>` entry git's
 * `should_prune_worktree` condemns is deleted, then every surviving entry
 * that names the same worktree as an earlier one (or as the main worktree)
 * goes as a duplicate, and an emptied `worktrees/` dir is removed.
 *
 * Condemned regardless of expiry: a non-directory entry, and an unlocked
 * admin dir whose `gitdir` file is missing, unopenable or empty. Condemned
 * only once expired: an unlocked admin dir whose `gitdir` names a vanished
 * worktree — expired when its `index` mtime is at or before the cutoff, or
 * when that `index` cannot be stat'ed at all.
 *
 * A condemned entry that links to a directory has that directory emptied
 * through the link before the link goes, as git deletes there: the one
 * write this step makes outside the repository, through a capability
 * confined to the link's target.
 *
 * @writes
 *   surface: worktree
 *   kind:    equivalent-under-readback
 *   format:  git-worktree-admin
 */
import { comparePaths } from '../../../domain/diff/path-compare.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { stripTrailingCrlf } from '../../../domain/worktree/gitfile.js';
import { resolveWorktreePath } from '../../../domain/worktree/resolve-path.js';
import type { Context } from '../../../ports/context.js';
import type { DirEntry, FileStat } from '../../../ports/file-system.js';
import { realpathAllowingMissingLeaf } from '../../primitives/internal/alternate-chain.js';
import { removeIfEmptyDirectory } from '../../primitives/internal/empty-directories.js';
import { readEscapedUtf8 } from '../../primitives/internal/fs-probes.js';
import { gitPathSyntaxOf } from '../../primitives/internal/git-path-syntax.js';
import { isUnopenableFile } from '../../primitives/internal/linked-worktrees.js';
import { worktreeScopedFs } from '../../primitives/internal/worktree-context.js';
import {
  type WorktreePathOrder,
  worktreePathOrderOf,
} from '../../primitives/internal/worktree-path-order.js';
import { narrowAlternatePathProbe } from '../../primitives/object-store.js';
import { commonGitDir } from '../../primitives/path-layout.js';
import { stripGitSuffix } from './fsck/roots.js';

export interface PruneWorktreesOptions {
  /** Unix-seconds expiry: a vanished worktree whose `index` mtime is at or before it is pruned. */
  readonly cutoff: number;
  /** `core.ignoreCase` — duplicate detection folds ASCII case, as git's path comparison does. */
  readonly ignoreCase: boolean;
}

/** A surviving admin entry and the `.git` path its `gitdir` names, spelled as git compares it. */
interface KeptWorktree {
  readonly id: string;
  readonly dotGit: string;
}

const PRUNE = 'prune';
const LOCKED = 'locked';
type Verdict = typeof PRUNE | typeof LOCKED | KeptWorktree;

/** Sorts before every real id, so the main worktree wins a duplicate tie as in git's `prune_cmp`. */
const MAIN_WORKTREE_ID = '';
const MS_PER_SECOND = 1000;

/** The `gitdir` pointer without trailing line ends, or `undefined` when git cannot open it. */
const readGitdirPointer = async (ctx: Context, adminDir: string): Promise<string | undefined> => {
  try {
    return stripTrailingCrlf(await readEscapedUtf8(ctx.fs, `${adminDir}/gitdir`));
  } catch (err) {
    if (isUnopenableFile(err)) return undefined;
    throw err;
  }
};

/** git's `file_exists`: a `.git` path it cannot stat reads as vanished. */
const isPresent = async (ctx: Context, dotGit: string): Promise<boolean> => {
  try {
    return await worktreeScopedFs(ctx, stripGitSuffix(dotGit)).exists(dotGit);
  } catch (err) {
    if (isUnopenableFile(err)) return false;
    throw err;
  }
};

/** git prunes a vanished worktree whose `index` it cannot stat, whatever the cutoff. */
const isExpired = async (ctx: Context, adminDir: string, cutoff: number): Promise<boolean> => {
  try {
    const { mtimeMs } = await ctx.fs.stat(`${adminDir}/index`);
    return Math.floor(mtimeMs / MS_PER_SECOND) <= cutoff;
  } catch (err) {
    if (isUnopenableFile(err)) return true;
    throw err;
  }
};

/** git's `stat` through a link: `undefined` where it finds nothing it can open. */
const statFollowing = async (ctx: Context, path: string): Promise<FileStat | undefined> => {
  try {
    return await ctx.fs.stat(path);
  } catch (err) {
    if (isUnopenableFile(err)) return undefined;
    throw err;
  }
};

/** git's `is_directory` on a registry entry, which follows a symlink. */
const isAdminDirectory = async (ctx: Context, path: string, entry: DirEntry): Promise<boolean> =>
  entry.isSymbolicLink ? (await statFollowing(ctx, path))?.isDirectory === true : entry.isDirectory;

/** git keeps an absolute `gitdir` as written — only a relative one is resolved. */
const isAbsolutePointer = (pointer: string): boolean => pointer.startsWith('/');

/** git realpaths the admin dir, so a relative `gitdir` resolves beside a link's target. */
const dotGitOf = async (ctx: Context, adminDir: string, pointer: string): Promise<string> =>
  resolveWorktreePath(
    isAbsolutePointer(pointer) ? adminDir : await realAdminDir(ctx, adminDir),
    pointer,
  );

const realAdminDir = async (ctx: Context, adminDir: string): Promise<string> =>
  (await realpathAllowingMissingLeaf(
    gitPathSyntaxOf(ctx),
    ctx.alternatePathProbe?.(adminDir) ?? narrowAlternatePathProbe(ctx.fs),
    adminDir,
    adminDir,
    ctx.symlinkHopLimit,
  )) ?? adminDir;

/** git's `should_prune_worktree` for an admin directory; a locked one is kept but never compared for duplicates. */
const verdictFor = async (ctx: Context, id: string, cutoff: number): Promise<Verdict> => {
  const adminDir = `${commonGitDir(ctx)}/worktrees/${id}`;
  if (await ctx.fs.exists(`${adminDir}/locked`)) return LOCKED;
  const pointer = await readGitdirPointer(ctx, adminDir);
  if (pointer === undefined || pointer === '') return PRUNE;
  const dotGit = await dotGitOf(ctx, adminDir, pointer);
  if (!(await isPresent(ctx, dotGit)) && (await isExpired(ctx, adminDir, cutoff))) return PRUNE;
  return { id, dotGit: isAbsolutePointer(pointer) ? pointer : dotGit };
};

/**
 * git's `remove_dir_recurse` opening a linked entry: everything under the
 * directory it names goes, a nested link unlinked rather than followed, and
 * the emptied directory stays, as its `rmdir` on the link fails. The deletes
 * run through a capability confined to that directory.
 */
const emptyLinkedDirectory = async (ctx: Context, link: string): Promise<void> => {
  const target = await realAdminDir(ctx, link);
  const targetFs = worktreeScopedFs(ctx, target);
  for (const entry of await targetFs.readdir(target)) {
    await targetFs.rmRecursive(`${target}/${entry.name}`);
  }
};

/**
 * git's `delete_git_dir`: a dangling link is left, as git finds nothing to
 * open behind it; a link to a directory has that directory emptied, then
 * goes; any other entry is removed.
 */
const deleteAdminEntry = async (ctx: Context, path: string): Promise<void> => {
  if (!(await ctx.fs.lstat(path)).isSymbolicLink) return ctx.fs.rmRecursive(path);
  const target = await statFollowing(ctx, path);
  if (target === undefined) return;
  if (target.isDirectory) await emptyLinkedDirectory(ctx, path);
  await ctx.fs.rm(path);
};

const byBytes = (left: string, right: string): number =>
  comparePaths(left as FilePath, right as FilePath);

const byDotGitThenId =
  (order: WorktreePathOrder) =>
  (a: KeptWorktree, b: KeptWorktree): number =>
    order.compare(a.dotGit, b.dotGit) || byBytes(a.id, b.id);

/** git's `prune_dups`: every entry naming the same path as the one sorted before it. */
const duplicateIds = (
  kept: ReadonlyArray<KeptWorktree>,
  order: WorktreePathOrder,
): ReadonlyArray<string> => {
  const sorted = [...kept].sort(byDotGitThenId(order));
  const duplicates: string[] = [];
  sorted.reduce((previous, current) => {
    if (order.compare(previous.dotGit, current.dotGit) === 0) duplicates.push(current.id);
    return current;
  });
  return duplicates;
};

/** git's `delete_worktrees_dir_if_empty`: one `rmdir`, its failure ignored, as another removal may win. */
export const deleteWorktreesDirIfEmpty = async (ctx: Context): Promise<void> => {
  await removeIfEmptyDirectory(ctx, `${commonGitDir(ctx)}/worktrees`);
};

export const pruneWorktrees = async (ctx: Context, opts: PruneWorktreesOptions): Promise<void> => {
  const root = `${commonGitDir(ctx)}/worktrees`;
  if (!(await ctx.fs.exists(root))) return;
  const kept: KeptWorktree[] = [{ id: MAIN_WORKTREE_ID, dotGit: commonGitDir(ctx) }];
  for (const entry of await ctx.fs.readdir(root)) {
    const path = `${root}/${entry.name}`;
    const isAdmin = await isAdminDirectory(ctx, path, entry);
    const verdict = isAdmin ? await verdictFor(ctx, entry.name, opts.cutoff) : PRUNE;
    if (verdict === PRUNE) await deleteAdminEntry(ctx, path);
    else if (verdict !== LOCKED) kept.push(verdict);
  }
  for (const id of duplicateIds(kept, worktreePathOrderOf(opts)))
    await deleteAdminEntry(ctx, `${root}/${id}`);
  await deleteWorktreesDirIfEmpty(ctx);
};
