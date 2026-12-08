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
import { posixIndexPathRules, validateTreePath } from '../../../domain/git-index/path-validator.js';
import { conflictFiles } from '../../../domain/merge/conflict-files.js';
import {
  type ConflictType,
  MAX_CONFLICT_OUTPUT_BYTES,
  type MergeConflict,
  type MergeOutcome,
  recordsOwnPaths,
} from '../../../domain/merge/index.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import {
  FILE_MODE,
  type FileMode,
  type FilePath,
  type ObjectId,
} from '../../../domain/objects/index.js';
import type { SparseMatcher } from '../../../domain/sparse/index.js';
import type { Context } from '../../../ports/context.js';
import {
  type ChangedOutcome,
  createMergeResultWriter,
  type DeletedOutcome,
  gitlinkSurvivorId,
  isDeleted,
  isExcluded,
  isMaterialised,
  removeChangedOutcome,
  removeDisplacedFile,
  survivingPathsOf,
} from '../../primitives/apply-merge-to-worktree.js';
import {
  findTrackedBeyondSymlink,
  findWouldOverwrite,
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
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import { validateConflictWritePaths } from '../../primitives/internal/validate-merge-write-paths.js';
import type { WorkingTreeWriter } from '../../primitives/internal/write-converted-entry.js';
import { writeDistinctTypesSides } from '../../primitives/internal/write-distinct-types-sides.js';
import { materializeTree } from '../../primitives/materialize-tree.js';
import { readBlob } from '../../primitives/read-blob.js';
import { readIndex } from '../../primitives/read-index.js';
import { loadSparseMatcher } from '../../primitives/read-sparse-checkout.js';
import { acquireIndexLock } from './index-update.js';
import { requireWorkTree } from './repo-state.js';
import type { WorktreeRefusal } from './reset-worktree.js';

/** Conflicts whose working-tree file is the one side that still holds the path. */
const SURVIVOR_CONFLICT_TYPES: ReadonlySet<ConflictType> = new Set([
  'modify-delete',
  'rename-delete',
  'rename-rename',
  'file-location',
]);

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
): Promise<
  { readonly kind: 'written'; readonly entries: ReadonlyArray<IndexEntry> } | WorktreeRefusal
> => {
  const currentIndex = await readIndex(ctx);
  const matcher = await loadSparseMatcher(ctx);
  try {
    // git's two-way rule: a path HEAD and the target agree on keeps its index entry and work file.
    const result = await materializeTree(ctx, {
      targetTree,
      currentIndex,
      headTree,
      refreshedIndex: true,
      force: false,
      ...(matcher !== undefined ? { sparse: matcher } : {}),
    });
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

/** The index is read only when sparse is on: without a matcher nothing can retire. */
export const retireOnConflictStop = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
  { rawMatcher, assumed }: ConflictStopKinds,
): Promise<SparseRetirement> => {
  if (rawMatcher === undefined) return NOTHING_RETIRED;
  const currentIndex = await readIndex(ctx);
  return retireSparseMovers(ctx, { currentIndex, conflicts, assumed }, rawMatcher);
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
 * path the merge adds — pure, lock-free reads, so the refusal is atomic.
 */
export const findOverwriteRefusal = async (
  ctx: Context,
  changed: ReadonlySet<FilePath>,
  outcomes: ReadonlyArray<MergeOutcome>,
): Promise<WorktreeRefusal | undefined> => {
  const currentIndex = await readIndex(ctx);
  await assertNoneBeyondSymlink(ctx, changed, currentIndex);
  const removed = new Set(outcomes.filter(isDeleted).map((outcome) => outcome.path));
  const { localChanges, untracked } = await findWouldOverwrite(
    ctx,
    changed,
    currentIndex,
    removed,
    resultModesOf(outcomes),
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
  conflicts: ReadonlyArray<MergeConflict>,
  matcher: SparseMatcher | undefined,
): SurvivingDirectories =>
  survivingDirectoriesOf(
    deleted.length === 0
      ? []
      : survivingPathsOf(
          touched.filter((outcome) => isMaterialised(outcome, matcher)),
          conflicts.flatMap(conflictFiles),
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

export const writeConflictingWorkingTree = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  changed: ReadonlySet<FilePath>,
  matcher: SparseMatcher | undefined,
): Promise<void> => {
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
  const surviving = survivingFor(deleted, touched, conflicts, matcher);
  await runBounded(ctx, deleted, (outcome) =>
    removeChangedOutcome(ctx, outcome, scanner, surviving),
  );
  await runBounded(ctx, conflicts, (conflict) => removeDisplacedFile(ctx, conflict));
  // Stryker disable next-line MethodExpression: equivalent — a deleted path's leading file would be refused by the pre-flight (git's `d/x` ENOTDIR 'local changes'), so a deletion never finds an ignored leading file to displace and the filter only narrows the scan.
  await displaceIgnoredLeadingFiles(ctx, [...touched.filter(isWrite), ...conflicts], scanner);
  const writer = await createMergeResultWriter(ctx, outcomes, conflicts);
  // Bounded parallelism — independent path writes overlap, but the pool
  // caps in-flight at the ioBound policy so a 10k-path merge doesn't
  // exhaust file descriptors.
  // Conflicted paths are materialised even when sparse-excluded — a conflict
  // the user cannot see is unresolvable, so `writeConflictToTree` takes no
  // matcher.
  await runLinkFirstWave(
    ctx,
    [
      touched.filter(isWrite).map((outcome) => outcomeWave(outcome, matcher, writer, scanner)),
      conflicts.map((conflict) => conflictWave(ctx, conflict, writer, scanner)),
    ],
    scanner,
  );
};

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

const conflictWave = (
  ctx: Context,
  conflict: MergeConflict,
  writer: WorkingTreeWriter,
  scanner: LeadingPathScanner,
): WaveWrite => {
  const modes = [conflict.mergedMode, conflict.ourMode, conflict.theirMode];
  const mode = conflict.mergedMode ?? conflict.ourMode ?? conflict.theirMode;
  return {
    path: conflict.path,
    isLink: hasLinkMode(modes),
    // Stryker disable next-line ArrowFunction: equivalent — every conflict wave runs after the merge write gate, which already validated this conflict under the host's rules (a superset of the posix rules), so this re-check never throws.
    validate: () => validateConflictWritePaths(posixIndexPathRules, conflict),
    needsDirectories: isWritablePath(conflict.path) && mode !== undefined,
    run: () => writeConflictToTree(ctx, conflict, writer, scanner),
  };
};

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

export const writeConflictToTree = async (
  ctx: Context,
  conflict: MergeConflict,
  writer: WorkingTreeWriter,
  scanner?: LeadingPathScanner,
): Promise<void> => {
  // Materialise with the merged mode when the merge resolved one, else the
  // surviving side's (ours, or theirs for modify-delete with ours deleted) so
  // the kind (symlink / exec bit) is preserved. Every conflict constructor
  // pairs ids with modes, so bytes being derivable implies a mode exists; the
  // guard checks anyway and skips the blob read when no mode is present.
  //
  // Path validation runs unconditionally, whether or not a mode is derivable:
  // `conflictsToIndexEntries` still writes an index entry for a mode-less
  // conflict, so its path reaches `.git/index` regardless of whether this
  // function goes on to write working-tree bytes. REGULAR stands in when no
  // mode is derivable — the only mode-sensitive rule is the write-time-only
  // `.gitmodules`-symlink rejection, inapplicable when nothing is written.
  const mode = conflict.mergedMode ?? conflict.ourMode ?? conflict.theirMode;
  validateConflictWritePaths(posixIndexPathRules, conflict);
  if (recordsOwnPaths(conflict)) {
    await writeDistinctTypesSides(writer, conflict, scanner);
    return;
  }
  if (mode === undefined) return;
  const survivorId = gitlinkSurvivorId(conflict);
  if (survivorId !== undefined) {
    await writer.writeBlob(conflict.path, survivorId, FILE_MODE.GITLINK, scanner);
    return;
  }
  const bytes = await materialiseConflictBytes(ctx, conflict);
  if (bytes === undefined) return;
  await writer.writeBytes(conflict.path, bytes, mode, scanner);
};

// Stryker disable next-line ObjectLiteral: equivalent — the 256 MiB cap is unobservable without a 256 MiB fixture; cap mechanics covered by read-blob.test.ts.
const READ_BLOB_OPTS = { maxBytes: MAX_CONFLICT_OUTPUT_BYTES } as const;

const readOursBlob = (ctx: Context, conflict: MergeConflict): Promise<Uint8Array> | undefined => {
  if (conflict.ourId === undefined) return undefined;
  return readBlob(ctx, conflict.ourId, READ_BLOB_OPTS).then((b) => b.content);
};

const materialiseMarkedOrOurs = async (
  ctx: Context,
  conflict: MergeConflict,
): Promise<Uint8Array | undefined> => {
  if (conflict.conflictContent !== undefined) return conflict.conflictContent;
  return readOursBlob(ctx, conflict);
};

/** Derive the working-tree bytes for a conflicting path. Exported for direct unit testing. */
export const materialiseConflictBytes = async (
  ctx: Context,
  conflict: MergeConflict,
): Promise<Uint8Array | undefined> => {
  if (conflict.type === 'content') return materialiseMarkedOrOurs(ctx, conflict);
  if (conflict.type === 'add-add') return materialiseMarkedOrOurs(ctx, conflict);
  if (conflict.type === 'binary') return readOursBlob(ctx, conflict);
  if (conflict.type === 'type-change') return readOursBlob(ctx, conflict);
  if (SURVIVOR_CONFLICT_TYPES.has(conflict.type)) {
    // Preserve the surviving side's bytes (whichever has an id).
    const survivorId = conflict.ourId ?? conflict.theirId;
    if (survivorId === undefined) return undefined;
    return (await readBlob(ctx, survivorId, READ_BLOB_OPTS)).content;
  }
  return undefined;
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
