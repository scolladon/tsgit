import { workingTreeDirty } from '../../../domain/commands/error.js';
import { conflictsToIndexEntries } from '../../../domain/diff/index.js';
import { TsgitError } from '../../../domain/error.js';
import {
  type GitIndex,
  type IndexEntry,
  STAGE0_FLAGS,
  type StatData,
  skipWorktreeEntry,
} from '../../../domain/git-index/index.js';
import {
  escapedPathOf,
  indexPathOfEscaped,
  keyOfPath,
} from '../../../domain/git-index/index-path-key.js';
import { validateTreePath } from '../../../domain/git-index/path-validator.js';
import { type ConflictFile, conflictFiles } from '../../../domain/merge/conflict-files.js';
import type { MergeConflict, MergeOutcome } from '../../../domain/merge/index.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { FileMode, FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import {
  type ChangedOutcome,
  createMergeResultWriter,
  type DeletedOutcome,
  isDeleted,
  isExcluded,
  isMaterialised,
  removeChangedOutcome,
  removeDisplacedFile,
  survivingPathsOf,
  trackedGitlinks,
} from '../../primitives/apply-merge-to-worktree.js';
import {
  findTrackedBeyondSymlink,
  findWouldOverwrite,
  removedPathsOf,
  resultModesOf,
} from '../../primitives/find-would-overwrite.js';
import { boundedMapFor } from '../../primitives/internal/concurrency.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import {
  hasLinkMode,
  runLinkFirstWave,
  type WaveWrite,
} from '../../primitives/internal/link-first-wave.js';
import { createIgnoredProbe } from '../../primitives/internal/occupant-clash.js';
import {
  type SurvivingDirectories,
  survivingDirectoriesOf,
} from '../../primitives/internal/prune-emptied-directories.js';
import {
  type AssumedKinds,
  mergeEntryKinds,
} from '../../primitives/internal/sparse-entry-kinds.js';
import {
  NOTHING_RETIRED,
  retireSparseMovers,
  type SparseRetirement,
} from '../../primitives/internal/sparse-movers.js';
import { conflictStopStatOf } from '../../primitives/internal/stat-conflict-index.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import type { WorkingTreeWriter } from '../../primitives/internal/write-converted-entry.js';
import { type HiddenDeletions, materializeTreeJudging } from '../../primitives/materialize-tree.js';
import { readIndex } from '../../primitives/read-index.js';
import { loadSparseMatcher } from '../../primitives/read-sparse-checkout.js';
import { acquireIndexLock } from './index-update.js';
import { refreshedIndex } from './refresh-index.js';
import { requireWorkTree } from './repo-state.js';
import type { WorktreeRefusal } from './reset-worktree.js';

/** git's `checkout_fast_forward` refreshes the index in memory before its two-way write. */
export type IndexBasis = 'as-written' | 'refreshed';

/**
 * Materialise a non-conflict merge result (clean true-merge or fast-forward) to
 * the working tree + index: write the target tree's delta against the current
 * index and return the post-write stage-0 entries for the caller to commit under
 * its index lock, or the refusal when a local change or untracked path is in the
 * way. Mirrors the clean branch of `applyMergeToWorktree`; the conflict path
 * keeps its own sparse-aware writers.
 */
export const attemptNonConflictTree = async (
  ctx: Context,
  targetTree: ObjectId,
  headTree: ObjectId,
  hidden: HiddenDeletions = 'leave',
  basis: IndexBasis = 'as-written',
): Promise<
  { readonly kind: 'written'; readonly entries: ReadonlyArray<IndexEntry> } | WorktreeRefusal
> => {
  const read = await readIndex(ctx);
  const currentIndex =
    basis === 'refreshed' ? (await refreshedIndex(ctx, read)).currentIndex : read;
  const matcher = await loadSparseMatcher(ctx);
  try {
    // git's two-way rule: a path HEAD and the target agree on keeps its index entry and work file.
    const result = await materializeTreeJudging(
      ctx,
      {
        targetTree,
        currentIndex,
        headTree,
        refreshedIndex: true,
        force: false,
        ...(matcher !== undefined ? { sparse: matcher } : {}),
      },
      'oneway',
      hidden,
    );
    return { kind: 'written', entries: result.newIndexEntries };
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'CHECKOUT_OVERWRITE_DIRTY') {
      return {
        kind: 'refused',
        localChanges: err.data.localChanges,
        untracked: err.data.untracked,
      };
    }
    throw err;
  }
};

/**
 * A write that failed part-way is a refusal the caller rewinds from; an abort is the caller's own
 * and stops everything as it is.
 */
export const failedWrite = (ctx: Context, cause: unknown): WorktreeRefusal => {
  if (ctx.signal?.aborted) throw cause;
  return { kind: 'refused', localChanges: [], untracked: [], cause };
};

/** The sparse matcher a conflict stop writes by, with the raw one and what a retirement must judge alike. */
export interface ConflictStopKinds {
  readonly matcher: SparseMatcher | undefined;
  readonly rawMatcher: SparseMatcher | undefined;
  readonly assumed: AssumedKinds;
}

/** git refreshes the index before a merge, so a skip-worktree gitlink counts as a directory and any other is judged by what stands at its path. */
export const loadConflictStopKinds = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
): Promise<ConflictStopKinds> => {
  const rawMatcher = await loadSparseMatcher(ctx);
  if (rawMatcher === undefined) return { matcher: undefined, rawMatcher, assumed: {} };
  const { entries } = await readIndex(ctx);
  const { judging, assumed } = await mergeEntryKinds(ctx, rawMatcher, entries, outcomes, true);
  return { matcher: judging, rawMatcher, assumed };
};

/** The octopus merge leaves nothing alone: `git-merge-one-file` writes every file it conflicts. */
const NOTHING_LEFT_ALONE: ReadonlySet<FilePath> = new Set();

/** The index is read only when sparse is on: without a matcher nothing can retire. */
export const retireOnConflictStop = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
  { rawMatcher, assumed }: ConflictStopKinds,
  leftAlone: ReadonlySet<FilePath> = NOTHING_LEFT_ALONE,
): Promise<SparseRetirement> => {
  if (rawMatcher === undefined) return NOTHING_RETIRED;
  const currentIndex = await readIndex(ctx);
  return retireSparseMovers(ctx, { currentIndex, conflicts, leftAlone, assumed }, rawMatcher);
};

/** A dirty out-of-pattern file stays in the work tree, so its entry keeps no skip-worktree bit. */
export const keepingLeftDirty = (
  matcher: SparseMatcher | undefined,
  leftDirty: SparseRetirement['leftDirty'],
): SparseMatcher | undefined =>
  matcher === undefined ? matcher : (path) => matcher(path) || leftDirty.has(keyOfPath(path));

/**
 * The refusal, before any write, when materialising the merge would clobber a
 * tracked working file with local changes, or squat an untracked file on a
 * path the merge adds — pure, lock-free reads, so the refusal is atomic. A
 * skip-worktree file `sparse` leaves out is not judged.
 */
export const findOverwriteRefusal = async (
  ctx: Context,
  changed: ReadonlySet<FilePath>,
  outcomes: ReadonlyArray<MergeOutcome>,
  sparse?: SparseMatcher,
): Promise<WorktreeRefusal | undefined> => {
  const currentIndex = await readIndex(ctx);
  await assertNoneBeyondSymlink(ctx, changed, currentIndex);
  const { localChanges, untracked } = await findWouldOverwrite(
    ctx,
    changed,
    currentIndex,
    removedPathsOf(outcomes),
    resultModesOf(outcomes),
    sparse,
  );
  if (localChanges.length === 0 && untracked.length === 0) return undefined;
  return { kind: 'refused', localChanges, untracked };
};

/**
 * git's merge cannot save a work tree where a tracked path now lies beyond a
 * symlink and dies before touching anything; that path is a local change.
 */
export const assertNoneBeyondSymlink = async (
  ctx: Context,
  changed: ReadonlySet<FilePath>,
  currentIndex: GitIndex,
): Promise<void> => {
  const localChanges = await findTrackedBeyondSymlink(ctx, changed, currentIndex);
  if (localChanges.length > 0) throw workingTreeDirty({ localChanges, untracked: [] });
};

/**
 * Run `write` under the index lock and commit the entries it returns. The
 * lock is always released — `commit` flips it to a no-op on success.
 */
export const underIndexLock = async (
  ctx: Context,
  write: () => Promise<ReadonlyArray<IndexEntry>>,
): Promise<void> => {
  const lock = await acquireIndexLock(ctx);
  try {
    await lock.commit(await write(), 'replace');
  } finally {
    await lock.release();
  }
};

/** Only a deletion can empty a directory; a sparse-excluded outcome is skipped, so it keeps none alive. */
const survivingFor = (
  deleted: ReadonlyArray<DeletedOutcome>,
  touched: ReadonlyArray<ChangedOutcome>,
  files: ReadonlyArray<ConflictFile>,
  matcher: SparseMatcher | undefined,
): SurvivingDirectories =>
  survivingDirectoriesOf(
    deleted.length === 0
      ? []
      : survivingPathsOf(
          touched.filter((outcome) => isMaterialised(outcome, matcher)),
          files,
        ),
  );

/**
 * git's checkout removes an ignored file standing where a leading directory is due; the
 * pre-flight refused any other file in the way, and the deleted ones are already gone.
 */
const displaceIgnoredLeadingFiles = async (
  ctx: Context,
  writes: ReadonlyArray<{ readonly path: FilePath }>,
  scanner: LeadingPathScanner,
): Promise<void> => {
  const isIgnoredPath = createIgnoredProbe(ctx);
  // Stryker disable next-line StringLiteral: equivalent — mergeRun's `requireWorkTree(ctx, 'merge')` refuses a work-tree-less repository before any strategy or write reaches here, so the operation name is never rendered.
  const workDir = requireWorkTree(ctx, 'merge');
  for (const { path } of writes) {
    if (hasEscapedBytes(path)) continue;
    const obstruction = await scanner.obstructingLeadingComponent(path);
    if (obstruction?.kind !== 'file') continue;
    const absPath = joinPath(workDir, obstruction.path);
    // Stryker disable next-line ConditionalExpression: equivalent — the pre-flight (`findOverwriteRefusal`) refuses every write path whose leading file is neither deleted nor ignored, so only an ignored file reaches this guard and removing it is what the guard would do anyway.
    if (!(await isIgnoredPath(absPath, false))) continue;
    await ctx.fs.rm(absPath);
    scanner.invalidate(obstruction.path);
  }
};

/** The paths of the stage-0 entries the wave wrote: a write the patterns keep and the writer can name. */
export const writeConflictingWorkingTree = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  changed: ReadonlySet<FilePath>,
  matcher: SparseMatcher | undefined,
  leftAlone: ReadonlySet<FilePath> = NOTHING_LEFT_ALONE,
): Promise<ReadonlySet<FilePath>> => {
  // Only outcomes the merge actually changes reach the working tree; an
  // outcome the merge leaves alone (e.g. `unchanged` on both sides) must
  // not be rewritten from its committed blob, or it would clobber bytes the
  // user modified locally at a path the merge never touched. Conflict
  // outcomes carry no path and are materialised by the conflicts batch below.
  const touched = outcomes.filter(
    (outcome): outcome is ChangedOutcome =>
      outcome.status !== 'conflict' && changed.has(outcome.path),
  );
  // One scanner for the whole call, shared by both bounded batches below:
  // its per-directory memo means a deep tree with many paths under the
  // same symlinked directory costs one `lstat` per distinct directory, not
  // one per path.
  const scanner = createLeadingPathScanner(ctx);
  // Every deletion lands before the writer reads attributes, as git unlinks
  // before its first checkout: a deleted `.gitattributes` must not govern the writes.
  const deleted = touched.filter(isDeleted);
  const groups = conflicts
    .map(
      (conflict): ReadonlyArray<ConflictFile> =>
        conflictFiles(conflict).filter((file) => !leftAlone.has(file.path)),
    )
    .filter(isFileGroup);
  const files = groups.flat();
  const surviving = survivingFor(deleted, touched, files, matcher);
  const gitlinks = trackedGitlinks(ctx);
  await runBounded(ctx, deleted, (outcome) =>
    removeChangedOutcome(ctx, outcome, scanner, surviving, gitlinks),
  );
  const displacing = conflicts.filter(({ path }) => !leftAlone.has(path));
  await runBounded(ctx, displacing, (conflict) => removeDisplacedFile(ctx, conflict));
  // Stryker disable next-line MethodExpression: equivalent — a deleted path's leading file would be refused by the pre-flight (git's `d/x` ENOTDIR 'local changes'), so a deletion never finds an ignored leading file to displace and the filter only narrows the scan.
  await displaceIgnoredLeadingFiles(ctx, [...touched.filter(isWrite), ...files], scanner);
  const writer = await createMergeResultWriter(ctx, outcomes, conflicts);
  // Bounded parallelism — independent path writes overlap, but the pool
  // caps in-flight at the ioBound policy so a 10k-path merge doesn't
  // exhaust file descriptors.
  // A conflict's wave takes no matcher: the patterns hide a conflicted path
  // only through `leftAlone`, which its files were already filtered by.
  await runLinkFirstWave(
    ctx,
    [
      touched.filter(isWrite).map((outcome) => outcomeWave(outcome, matcher, writer, scanner)),
      groups.map((group) => conflictWave(group, writer, scanner)),
    ],
    scanner,
  );
  return writtenPaths(touched, matcher);
};

const writtenPaths = (
  touched: ReadonlyArray<ChangedOutcome>,
  matcher: SparseMatcher | undefined,
): ReadonlySet<FilePath> =>
  new Set(
    touched
      .filter(isWrite)
      .filter((outcome) => isWritablePath(outcome.path) && isMaterialised(outcome, matcher))
      .map((outcome) => outcome.path),
  );

/** The writer skips a path holding escaped bytes, so no leading directory is made for it on any route. */
const isWritablePath = (path: FilePath): boolean => !hasEscapedBytes(path);

const outcomeWave = (
  outcome: PathedWrite,
  matcher: SparseMatcher | undefined,
  writer: WorkingTreeWriter,
  scanner: LeadingPathScanner,
): WaveWrite => ({
  path: outcome.path,
  isLink: hasLinkMode([outcome.mode]),
  validate: () => validateTreePath(outcome.path, outcome.mode),
  needsDirectories: isWritablePath(outcome.path) && isMaterialised(outcome, matcher),
  run: () => writeOutcomeToTree(outcome, matcher, writer, scanner),
});

/** The files one conflict leaves sit in one directory; ours is written first, so a failure reading it leaves the path intact. */
type FileGroup = readonly [ConflictFile, ...ConflictFile[]];

const isFileGroup = (files: ReadonlyArray<ConflictFile>): files is FileGroup => files.length > 0;

const conflictWave = (
  group: FileGroup,
  writer: WorkingTreeWriter,
  scanner: LeadingPathScanner,
): WaveWrite => ({
  ...outcomeWave(group[0], undefined, writer, scanner),
  isLink: hasLinkMode(group.map(({ mode }) => mode)),
  run: async () => {
    for (const file of group) await writeOutcomeToTree(file, undefined, writer, scanner);
  },
});

/**
 * Bounded parallel for-each: run side-effecting `fn` over `items` with at
 * most the ioBound policy in flight. A thin void specialization of
 * `boundedMapFor` (discards results).
 */
const runBounded = async <T>(
  ctx: Context,
  items: ReadonlyArray<T>,
  fn: (item: T) => Promise<void>,
): Promise<void> => {
  await boundedMapFor(ctx, 'ioBound', items, fn);
};

type WrittenOutcome = Exclude<MergeOutcome, DeletedOutcome>;

type PathedWrite = Exclude<WrittenOutcome, { readonly status: 'conflict' }>;

const isWrite = (outcome: ChangedOutcome): outcome is PathedWrite => !isDeleted(outcome);

/**
 * Write a single merge outcome to the working tree. Exported for direct unit
 * testing.
 *
 * Sparse handling splits on where the content lives:
 * - `unchanged` / `resolved-known` are backed by a committed blob, so an
 *   excluded path is skipped — the working tree keeps only in-pattern files.
 * - `resolved-merged` is written only inside the patterns; outside them its
 *   line-merged bytes are already a blob in the index, staged skip-worktree.
 * - `resolved-deleted` is not handled here: the delete wave removes those
 *   before any write, so callers never pass one.
 */
export const writeOutcomeToTree = async (
  outcome: WrittenOutcome,
  matcher: SparseMatcher | undefined,
  writer: WorkingTreeWriter,
  scanner?: LeadingPathScanner,
): Promise<void> => {
  // Every outcome path is sourced from a tree walk (the merge's `ours`/
  // `theirs` flatten), never from a parsed index, so it is validated here
  // regardless of status. `conflict` is skipped because this function no-ops
  // on it (the conflict itself is validated by the parallel conflicts batch).
  if (outcome.status === 'conflict') return;
  validateTreePath(outcome.path, outcome.mode);
  if (isExcluded(matcher, outcome.path)) return;
  if (outcome.status === 'resolved-merged') {
    await writer.writeBytes(outcome.path, outcome.bytes, outcome.mode, scanner);
    return;
  }
  await writer.writeBlob(outcome.path, outcome.id, outcome.mode, scanner);
};

/** git's merge conflict stop: the stat of each file it wrote, the prior entry's elsewhere; the stop's own flags stay. */
export const withConflictStopStatData = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  currentIndex: GitIndex,
  written: ReadonlySet<FilePath>,
): Promise<ReadonlyArray<IndexEntry>> => {
  const statOf = conflictStopStatOf(ctx, currentIndex, written);
  return Promise.all(
    entries.map(async (built) => ({ ...(await statOf(built)), flags: built.flags })),
  );
};

/** No path: no strategy but octopus and resolve stages an entry afresh. */
const NONE_RESTAGED: ReadonlySet<FilePath> = new Set();

/**
 * The flags a conflict stop keeps from the current index: a merged entry keeps assume-unchanged
 * while it holds what it held, and, where no sparse patterns decide it, skip-worktree unless the
 * strategy `restaged` it.
 */
export const withHandSetFlags = async (
  ctx: Context,
  entries: ReadonlyArray<IndexEntry>,
  matcher: SparseMatcher | undefined,
  restaged: ReadonlySet<FilePath> = NONE_RESTAGED,
): Promise<ReadonlyArray<IndexEntry>> => {
  const hidden = await handFlaggedEntries(ctx);
  if (hidden.size === 0) return entries;
  return entries.map((entry) => {
    const path = escapedPathOf(entry);
    const before = entry.flags.stage === 0 ? hidden.get(path) : undefined;
    if (before === undefined) return entry;
    const skipWorktree =
      matcher === undefined
        ? before.flags.skipWorktree && !restaged.has(path)
        : entry.flags.skipWorktree;
    const assumeValid =
      before.flags.assumeValid && before.id === entry.id && before.mode === entry.mode;
    return { ...entry, flags: { ...entry.flags, skipWorktree, assumeValid } };
  });
};

const handFlaggedEntries = async (ctx: Context): Promise<ReadonlyMap<FilePath, IndexEntry>> => {
  const { entries } = await readIndex(ctx);
  return new Map(
    entries
      .filter(({ flags }) => flags.skipWorktree || flags.assumeValid)
      .map((entry) => [escapedPathOf(entry), entry]),
  );
};

const zeroStat = (mode: FileMode): StatData => ({
  ctimeSeconds: 0,
  ctimeNanoseconds: 0,
  mtimeSeconds: 0,
  mtimeNanoseconds: 0,
  dev: 0,
  ino: 0,
  mode,
  uid: 0,
  gid: 0,
  fileSize: 0,
});

/** Build the conflict-state index entries. Exported for direct unit testing. */
export const buildConflictIndexEntries = (
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  matcher: SparseMatcher | undefined,
  merged: ReadonlyArray<IndexEntry>,
): ReadonlyArray<IndexEntry> => {
  // Blob-backed clean outcomes stage here; `merged` carries the line-merged
  // paths, already blobs in the store (resolved-deleted contributes nothing).
  const stage0: IndexEntry[] = merged.map((entry) =>
    isExcluded(matcher, escapedPathOf(entry)) ? skipWorktreeEntry(entry) : entry,
  );
  for (const outcome of outcomes) {
    if (outcome.status === 'unchanged' || outcome.status === 'resolved-known') {
      // An excluded clean path is recorded skip-worktree so `status` does not
      // report the (deliberately un-written) file as deleted.
      stage0.push(
        isExcluded(matcher, outcome.path)
          ? skipWorktreeEntry({
              ...indexPathOfEscaped(outcome.path),
              id: outcome.id,
              mode: outcome.mode,
            })
          : {
              ...zeroStat(outcome.mode),
              id: outcome.id,
              flags: STAGE0_FLAGS,
              ...indexPathOfEscaped(outcome.path),
            },
      );
    }
  }

  const stageConflicts = conflictsToIndexEntries(conflicts, zeroStat);
  // serializeIndex sorts by path only (V8's sort is stable so the
  // upstream stage ordering survives) but the canonical git index
  // requires (path, stage) order. Sort explicitly here to make the
  // invariant load-bearing on our own code rather than V8's
  // stable-sort guarantee.
  const combined = [...stage0, ...stageConflicts];
  combined.sort((a, b) => {
    // Stryker disable next-line EqualityOperator: equivalent — for equal paths `<=`/`>=` both return -1; same-path entries always arrive stage-ascending (conflictsToIndexEntries sorts, stage-0 precedes them), so -1 already matches the correct order.
    if (a.path < b.path) return -1;
    // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent — for any distinct-path pair V8's sort derives the order from the `a.path < b.path → -1` rule above (evaluated in whichever argument order yields `<`), so this `>` branch never changes the observable sort result.
    if (a.path > b.path) return 1;
    // Stryker disable next-line ArithmeticOperator: equivalent — the stage branch only compares equal-path entries, which always arrive stage-ascending (conflictsToIndexEntries sorts conflict stages and rejects duplicate paths; stage-0 entries all share stage 0), so the comparator is a no-op on an already-ordered run regardless of sign.
    return a.flags.stage - b.flags.stage;
  });
  return combined;
};
