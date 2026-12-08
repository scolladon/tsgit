import type { FlatTreeEntry } from '../../../domain/diff/flat-tree.js';
import { conflictedPaths } from '../../../domain/diff/index.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { escapedPathOf } from '../../../domain/git-index/index-path-key.js';
import { type ConflictFile, conflictFiles } from '../../../domain/merge/conflict-files.js';
import type { MergeConflict } from '../../../domain/merge/index.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfPresent } from './fs-probes.js';
import { joinPath } from './join-working-tree-path.js';
import { requireWorkTree } from './repo-state.js';
import { serializeAndHash } from './serialize-and-hash.js';
import { createLeadingPathScanner, type LeadingPathScanner } from './symlinked-leading-path.js';

/** A merged blob is named without being written: writing it would probe the object store. */
const idOfFile = async (ctx: Context, file: ConflictFile): Promise<ObjectId> => {
  if (file.status === 'resolved-known') return file.id;
  const blob = { type: 'blob', content: file.bytes, id: '' as ObjectId } as const;
  return (await serializeAndHash(ctx, blob)).id;
};

const isKept = async (
  ctx: Context,
  file: ConflictFile | undefined,
  ourEntry: FlatTreeEntry | undefined,
): Promise<boolean> => {
  if (file === undefined || ourEntry === undefined) return file === ourEntry;
  if (file.mode !== ourEntry.mode) return false;
  return (await idOfFile(ctx, file)) === ourEntry.id;
};

const keptPathsOf = async (
  ctx: Context,
  conflict: MergeConflict,
  ours: ReadonlyMap<FilePath, FlatTreeEntry>,
): Promise<ReadonlyArray<FilePath>> => {
  const files = conflictFiles(conflict);
  const paths = [...conflictedPaths(conflict)];
  const verdicts = await Promise.all(
    paths.map((path) =>
      isKept(
        ctx,
        files.find((file) => file.path === path),
        ours.get(path),
      ),
    ),
  );
  return paths.filter((_, position) => verdicts[position]);
};

/** The conflicted paths whose merge result is the entry ours' tree already holds: git's checkout sees no change there. */
export const pathsKeptAsOurs = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
  ours: ReadonlyMap<FilePath, FlatTreeEntry>,
): Promise<ReadonlySet<FilePath>> => {
  const perConflict = await Promise.all(
    conflicts.map((conflict) => keptPathsOf(ctx, conflict, ours)),
  );
  return new Set(perConflict.flat());
};

interface ConflictStop {
  readonly conflicts: ReadonlyArray<MergeConflict>;
  readonly kept: ReadonlySet<FilePath>;
  readonly index: () => Promise<GitIndex>;
  readonly sparse: SparseMatcher | undefined;
}

/** The index entries at which the merge leaves a file. */
const filedEntries = async ({
  conflicts,
  index,
}: ConflictStop): Promise<ReadonlyArray<IndexEntry>> => {
  const filed = new Set(conflicts.flatMap(conflictFiles).map(({ path }) => path));
  const { entries } = await index();
  return entries.filter((entry) => filed.has(escapedPathOf(entry)));
};

/** The kept paths of skip-worktree entries the merge could check out. */
const skipWorktreePaths = (
  entries: ReadonlyArray<IndexEntry>,
  { kept }: ConflictStop,
): ReadonlyArray<FilePath> =>
  entries
    .filter((entry) => entry.flags.skipWorktree)
    .map(escapedPathOf)
    .filter((path) => kept.has(path) && !hasEscapedBytes(path));

/** The paths of checked out entries that the patterns no longer select. */
const newlyHiddenPaths = (
  entries: ReadonlyArray<IndexEntry>,
  { sparse }: ConflictStop,
): ReadonlyArray<FilePath> =>
  sparse === undefined
    ? []
    : entries
        .filter((entry) => !entry.flags.skipWorktree)
        .map(escapedPathOf)
        .filter((path) => !sparse(path));

/**
 * Nothing is looked up or judged beyond a link at a leading directory. A directory at the path, and
 * a file at a leading one, are the user's own and stay.
 */
const isCheckedOut = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  path: FilePath,
  sparse: SparseMatcher | undefined,
): Promise<boolean> => {
  const isHidden = sparse === undefined || !sparse(path);
  const obstruction = await scanner.obstructingLeadingComponent(path);
  if (obstruction !== undefined) return isHidden && obstruction.kind === 'symlink';
  const occupant = await lstatIfPresent(ctx.fs, joinPath(requireWorkTree(ctx, 'merge'), path));
  if (occupant === undefined) return true;
  return isHidden && !occupant.isDirectory;
};

/** The paths a stop does not write: those kept, but a skip-worktree file the merge checks out, and those the patterns now hide. */
export const pathsLeftAlone = async (
  ctx: Context,
  stop: ConflictStop,
): Promise<ReadonlySet<FilePath>> => {
  if (stop.kept.size === 0 && stop.sparse === undefined) return stop.kept;
  const entries = await filedEntries(stop);
  const scanner = createLeadingPathScanner(ctx);
  const leftAlone = new Set([...stop.kept, ...newlyHiddenPaths(entries, stop)]);
  for (const path of skipWorktreePaths(entries, stop)) {
    if (await isCheckedOut(ctx, scanner, path, stop.sparse)) leftAlone.delete(path);
  }
  return leftAlone;
};
