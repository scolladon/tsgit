import type { FlatTreeEntry } from '../../../domain/diff/flat-tree.js';
import { conflictedPaths } from '../../../domain/diff/index-diff.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { escapedPathOf } from '../../../domain/git-index/index-path-key.js';
import { type ConflictFile, conflictFiles } from '../../../domain/merge/conflict-files.js';
import type { MergeConflict } from '../../../domain/merge/index.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import {
  FILE_MODE,
  type FileMode,
  type FilePath,
  type ObjectId,
} from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfPresent, lstatIfReachable } from './fs-probes.js';
import { joinPath } from './join-working-tree-path.js';
import { type ClashScope, classifyOccupant, createIgnoredProbe } from './occupant-clash.js';
import { requireWorkTree } from './repo-state.js';
import { serializeAndHash } from './serialize-and-hash.js';
import { createLeadingPathScanner } from './symlinked-leading-path.js';
import { createTrackedRawProbe } from './tracked-raw-names.js';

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

/** The skip-worktree entries at a kept path that the merge could check out. */
const keptSkipWorktree = (
  entries: ReadonlyArray<IndexEntry>,
  { kept }: ConflictStop,
): ReadonlyArray<IndexEntry> =>
  entries.filter((entry) => {
    const path = escapedPathOf(entry);
    return entry.flags.skipWorktree && kept.has(path) && !hasEscapedBytes(path);
  });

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

const occupantScopeOf = (ctx: Context, entries: ReadonlyArray<IndexEntry>): ClashScope => {
  // Stryker disable next-line StringLiteral: equivalent — a merge refuses a repository with no work tree before any write, so the operation name is never rendered.
  const workdir = requireWorkTree(ctx, 'merge');
  return {
    workdir,
    removed: new Set(),
    isIgnoredPath: createIgnoredProbe(ctx),
    scanner: createLeadingPathScanner(ctx),
    holdsTrackedRaw: createTrackedRawProbe(ctx, workdir, async () => entries),
    tracked: async () => undefined,
  };
};

/** Nothing stands at the path, or a directory holding nothing but ignored files. */
const isVacant = async (
  ctx: Context,
  scope: ClashScope,
  { path, mode }: { readonly path: FilePath; readonly mode: FileMode },
): Promise<boolean> => {
  const occupant = await lstatIfPresent(ctx.fs, joinPath(scope.workdir, path));
  if (occupant === undefined) return true;
  if (!occupant.isDirectory) return false;
  return (await classifyOccupant(ctx, { kind: 'add', path, mode }, scope)).kind !== 'clash';
};

/**
 * Nothing is looked up or judged beyond a link at a leading directory. A file at a leading
 * directory is the user's own and stays.
 */
const isCheckedOut = async (
  ctx: Context,
  scope: ClashScope,
  entry: IndexEntry,
  sparse: SparseMatcher | undefined,
): Promise<boolean> => {
  const path = escapedPathOf(entry);
  const isHidden = sparse === undefined || !sparse(path);
  const obstruction = await scope.scanner.obstructingLeadingComponent(path);
  if (obstruction !== undefined) return isHidden && obstruction.kind === 'symlink';
  return isHidden || isVacant(ctx, scope, { path, mode: entry.mode });
};

/** The paths a stop does not write: those kept, but a skip-worktree file the merge checks out, and those the patterns now hide. */
export const pathsLeftAlone = async (
  ctx: Context,
  stop: ConflictStop,
): Promise<ReadonlySet<FilePath>> => {
  if (stop.kept.size === 0 && stop.sparse === undefined) return stop.kept;
  const entries = await filedEntries(stop);
  const scope = occupantScopeOf(ctx, entries);
  const leftAlone = new Set([...stop.kept, ...newlyHiddenPaths(entries, stop)]);
  for (const entry of keptSkipWorktree(entries, stop)) {
    if (await isCheckedOut(ctx, scope, entry, stop.sparse)) leftAlone.delete(escapedPathOf(entry));
  }
  return leftAlone;
};

interface WrittenStop {
  readonly conflicts: ReadonlyArray<MergeConflict>;
  readonly leftAlone: ReadonlySet<FilePath>;
  readonly index: () => Promise<GitIndex>;
}

/** The skip-worktree paths at which the stop writes a file; a gitlink keeps the directory it stands for. */
const hiddenWrites = async ({
  conflicts,
  leftAlone,
  index,
}: WrittenStop): Promise<ReadonlyArray<FilePath>> => {
  const files = conflicts.flatMap(conflictFiles).filter(({ mode }) => mode !== FILE_MODE.GITLINK);
  const written = new Set(files.map(({ path }) => path).filter((path) => !leftAlone.has(path)));
  const { entries } = await index();
  return entries
    .filter((entry) => entry.flags.skipWorktree)
    .map(escapedPathOf)
    .filter((path) => written.has(path) && !hasEscapedBytes(path));
};

/**
 * git's checkout_entry: a directory standing where a stop checks out a skip-worktree file goes,
 * with all it holds. One beyond a link at a leading directory stays: it is not in the work tree.
 */
export const removeHiddenDirectories = async (ctx: Context, stop: WrittenStop): Promise<void> => {
  // Stryker disable next-line StringLiteral: equivalent — a merge refuses a repository with no work tree before any write, so the operation name is never rendered.
  const workdir = requireWorkTree(ctx, 'merge');
  const scanner = createLeadingPathScanner(ctx);
  for (const path of await hiddenWrites(stop)) {
    if (await scanner.hasSymlinkedLeadingPath(path)) continue;
    const absPath = joinPath(workdir, path);
    const occupant = await lstatIfReachable(ctx.fs, absPath);
    if (occupant?.isDirectory === true) await ctx.fs.rmRecursive(absPath);
  }
};
