import { conflictedPaths } from '../../../domain/diff/index-diff.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPathKey,
  indexPathKey,
  isLossy,
} from '../../../domain/git-index/index-path-key.js';
import { conflictFiles } from '../../../domain/merge/conflict-files.js';
import type { MergeConflict } from '../../../domain/merge/index.js';
import { FILE_MODE, type FilePath } from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import { removeGitlinkDirectory } from '../apply-changeset.js';
import { flagOutAgainst } from './flag-out.js';
import { joinPath } from './join-working-tree-path.js';
import { pruneEmptiedDirectories, type SurvivingDirectories } from './prune-emptied-directories.js';
import { requireWorkTree } from './repo-state.js';
import { type AssumedKinds, withEntryKinds } from './sparse-entry-kinds.js';
import { notUpToDate, warnLeftDespiteSparse } from './sparse-left-dirty.js';
import { createLeadingPathScanner } from './symlinked-leading-path.js';
import { removeWorkingTreeFile } from './write-working-tree-file.js';

/** What a conflict stop did to the out-of-pattern files the index still shows. */
export interface SparseRetirement {
  /** Removed from the work tree: their stage-0 entries take the skip-worktree bit. */
  readonly retired: ReadonlySet<IndexPathKey>;
  /** Kept because not up to date: their entries stay as they are. */
  readonly leftDirty: ReadonlySet<IndexPathKey>;
}

/** A retired path's emptied parents may all go: the merge keeps no tracked path under them. */
const NO_SURVIVING_DIRECTORIES: SurvivingDirectories = new Set();

export const NOTHING_RETIRED: SparseRetirement = { retired: new Set(), leftDirty: new Set() };

interface RetirementScope {
  readonly currentIndex: GitIndex;
  readonly conflicts: ReadonlyArray<MergeConflict>;
  /** The conflicted paths the stop did not write: they retire as any other path does. */
  readonly leftAlone?: ReadonlySet<FilePath>;
  /** What git took as up to date before looking at the work tree. */
  readonly assumed?: AssumedKinds;
}

/** A conflicted path the stop wrote must stay in view, so it never retires. */
const writtenConflictPaths = ({ conflicts, leftAlone }: RetirementScope): ReadonlySet<FilePath> =>
  new Set(
    conflicts
      .flatMap((conflict) => [...conflictedPaths(conflict)])
      .filter((path) => leftAlone?.has(path) !== true),
  );

const moverCandidates = (
  scope: RetirementScope,
  sparse: SparseMatcher,
): ReadonlyArray<IndexEntry> => {
  const written = writtenConflictPaths(scope);
  return scope.currentIndex.entries.filter(
    (entry) =>
      entry.flags.stage === 0 &&
      !entry.flags.skipWorktree &&
      !isLossy(entry) &&
      !sparse(escapedPathOf(entry)) &&
      !written.has(escapedPathOf(entry)),
  );
};

/** The pre-merge index may still list a path the merge replaced by a symlinked directory; git never reaches through the link, so neither does this. */
const reachableCandidates = async (
  ctx: Context,
  candidates: ReadonlyArray<IndexEntry>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const scanner = createLeadingPathScanner(ctx);
  const throughLink = await Promise.all(
    candidates.map((entry) => scanner.hasSymlinkedLeadingPath(escapedPathOf(entry))),
  );
  return candidates.filter((_, position) => !throughLink[position]);
};

/** The paths git removes as gitlinks: an entry's own, or a merge result's, whatever our entry there is. */
const gitlinkPaths = (
  retired: ReadonlyArray<IndexEntry>,
  conflicts: ReadonlyArray<MergeConflict>,
): ReadonlySet<FilePath> => {
  const entries = retired.map((entry) => ({ path: escapedPathOf(entry), mode: entry.mode }));
  return new Set(
    [...entries, ...conflicts.flatMap(conflictFiles)]
      .filter(({ mode }) => mode === FILE_MODE.GITLINK)
      .map(({ path }) => path),
  );
};

/** git's unlink_entry: a gitlink goes by rmdir, so a populated directory or a file stays; the leading directories it empties are pruned either way. */
const removeRetired = async (
  ctx: Context,
  workdir: string,
  retired: ReadonlyArray<IndexEntry>,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<void> => {
  const gitlinks = gitlinkPaths(retired, conflicts);
  const paths = retired.map(escapedPathOf);
  for (const path of paths) {
    if (gitlinks.has(path)) {
      await removeGitlinkDirectory(ctx, joinPath(workdir, path), path);
    } else {
      await removeWorkingTreeFile(ctx, path);
    }
  }
  await pruneEmptiedDirectories(ctx, workdir, paths, NO_SURVIVING_DIRECTORIES);
};

/** git's sparse loop on a conflict stop: an out-of-pattern file the patterns now hide leaves the work tree unless it holds local changes. */
export const retireSparseMovers = async (
  ctx: Context,
  scope: RetirementScope,
  sparse: SparseMatcher | undefined,
): Promise<SparseRetirement> => {
  if (sparse === undefined) return NOTHING_RETIRED;
  const workdir = requireWorkTree(ctx, 'merge');
  const judging = await withEntryKinds(
    ctx,
    'merge',
    sparse,
    [scope.currentIndex.entries],
    scope.assumed,
  );
  const candidates = await reachableCandidates(ctx, moverCandidates(scope, judging));
  const leftDirty = await notUpToDate(ctx, workdir, candidates, scope.currentIndex.indexMtime);
  const isClean = (entry: IndexEntry): boolean => !leftDirty.has(indexPathKey(entry));
  const clean = candidates.filter(isClean);
  await removeRetired(ctx, workdir, clean, scope.conflicts);
  warnLeftDespiteSparse(ctx, candidates.filter((entry) => !isClean(entry)).map(escapedPathOf));
  return { retired: new Set(clean.map(indexPathKey)), leftDirty };
};

/** The stop's index with every retired path skip-worktree. */
export const withRetiredSkipped = (
  entries: ReadonlyArray<IndexEntry>,
  retirement: SparseRetirement,
  currentIndex: GitIndex,
): ReadonlyArray<IndexEntry> => {
  const flagOut = flagOutAgainst(currentIndex);
  return entries.map((entry) =>
    entry.flags.stage === 0 && retirement.retired.has(indexPathKey(entry)) ? flagOut(entry) : entry,
  );
};
