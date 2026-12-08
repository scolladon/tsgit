/**
 * Three-way tree merge applied to the working tree + index. Shared by
 * `stash apply`, `cherry-pick`, `revert` and `rebase`. Composes the pure domain `mergeTrees` / `mergeContent` with the
 * working-tree writers; it writes NO commit, ref, or `MERGE_HEAD` — the caller
 * owns those.
 *
 * Three outcomes:
 * - `clean`    — the merged tree, materialised onto the working tree as the
 *                delta against `currentIndex` (only changed paths are touched,
 *                and only those the sparse patterns select; the others are
 *                left skip-worktree), plus the post-write stage-0 index entries for the caller to
 *                commit (or discard, as `stash apply` does).
 * - `conflict` — markers written to the working tree + stage-1/2/3 unmerged
 *                index entries (the caller commits them).
 * - `would-overwrite` — a path the merge would change is dirty in the working
 *                tree (git's "local changes would be overwritten" guard);
 *                nothing is written.
 */

import type { EscapedFlatTree } from '../../domain/diff/flat-tree.js';
import { conflictsToIndexEntries } from '../../domain/diff/index.js';
import { unsupportedOperation } from '../../domain/error.js';
import { type GitIndex, type IndexEntry, skipWorktreeEntry } from '../../domain/git-index/index.js';
import { escapedPathOf, viewOfEscaped } from '../../domain/git-index/index-path-key.js';
import { pathComparatorFor } from '../../domain/git-index/index-writer.js';
import { validateTreePath } from '../../domain/git-index/path-validator.js';
import {
  type ConflictFile,
  conflictFiles,
  leavesNothingAtItsPath,
} from '../../domain/merge/conflict-files.js';
import type {
  ConflictType,
  MergeConflict,
  MergeLabels,
  MergeOutcome,
} from '../../domain/merge/index.js';
import { mergeEscapedTrees } from '../../domain/merge/three-way-tree.js';
import { hasEscapedBytes } from '../../domain/objects/encoding.js';
import { FILE_MODE, type FilePath, type ObjectId } from '../../domain/objects/index.js';
import type { SparseMatcher } from '../../domain/sparse/index.js';
import type { Context } from '../../ports/context.js';
import { removeDeletedFile, removeGitlinkDirectory } from './apply-changeset.js';
import {
  buildBlobUnchanged,
  buildContentMerger,
  type ContentMergeSettings,
  type RenormalizeSettings,
} from './build-content-merger.js';
import { detectMergeRenames } from './detect-merge-renames.js';
import {
  changedPaths,
  findWouldOverwrite,
  removedPathsOf,
  resultModesOf,
} from './find-would-overwrite.js';
import { flattenEscapedTree } from './flatten-tree.js';
import { writeAutoMerge } from './internal/auto-merge-ref.js';
import { limiterFor } from './internal/concurrency.js';
import { lstatIfReachable } from './internal/fs-probes.js';
import { indexPathRulesOf } from './internal/index-path-rules.js';
import { joinPath } from './internal/join-working-tree-path.js';
import { lazily } from './internal/lazily.js';
import { pathsKeptAsOurs, pathsLeftAlone, removeHiddenDirectories } from './internal/left-alone.js';
import { forgetAfterLink } from './internal/link-first-wave.js';
import { readMergeRenormalize, readUiDiffAlgorithm } from './internal/merge-rename-config.js';
import { mergedBlobEntries } from './internal/merged-blob-entries.js';
import {
  pruneEmptiedDirectories,
  type SurvivingDirectories,
  survivingDirectoriesOf,
} from './internal/prune-emptied-directories.js';
import {
  attributeBlobLookup,
  buildAttributeProvider,
  type IndexBlobLookup,
  isAttributesPath,
} from './internal/read-gitattributes.js';
import { renormalizeAttributeLookup } from './internal/renormalize-attributes.js';
import { requireWorkTree } from './internal/repo-state.js';
import { type MergeEntryKinds, mergeEntryKinds } from './internal/sparse-entry-kinds.js';
import { retireSparseMovers, withRetiredSkipped } from './internal/sparse-movers.js';
import { stagingSplitRenames } from './internal/split-rename-blobs.js';
import { withConflictStopStats } from './internal/stat-conflict-index.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from './internal/symlinked-leading-path.js';
import { stage0Entry, zeroStat } from './internal/synthetic-index-entry.js';
import { validateMergeWritePaths } from './internal/validate-merge-write-paths.js';
import {
  createWorkingTreeWriter,
  type WorkingTreeWriter,
} from './internal/write-converted-entry.js';
import { removeWorkingTreeFile } from './internal/write-working-tree-file.js';
import { type MaterializeTreeResult, materializeTreeJudging } from './materialize-tree.js';
import { mergeCollidingRenameSources } from './merge-colliding-rename-sources.js';
import { readIndex } from './read-index.js';
import { loadSparseMatcher } from './read-sparse-checkout.js';
import { readEolSettings } from './resolve-conversion.js';
import { synthesizeResultTree, synthesizeTreeFromIndex } from './synthesize-tree-from-index.js';

const UNSUPPORTED_CONFLICT_TYPES: ReadonlySet<ConflictType> = new Set(['gitlink']);

export interface ApplyMergeInput {
  readonly baseTree: ObjectId | undefined;
  readonly oursTree: ObjectId;
  readonly theirsTree: ObjectId;
  readonly currentIndex: GitIndex;
  /** Per-operation conflict labels for any content markers written. */
  readonly labels?: MergeLabels;
  /** The operation refreshes the index before it merges, as git's `stash apply` does and a cherry-pick or rebase does not. */
  readonly refreshedIndex?: boolean;
}

export type ApplyMergeResult =
  | {
      readonly kind: 'clean';
      /** The merge's own result, what git records as `AUTO_MERGE`. */
      readonly mergedTree: ObjectId;
      /** The tree the index holds after the merge — the one git commits — carrying whatever the index already staged on paths the merge left alone. */
      readonly indexTree: ObjectId;
      readonly result: MaterializeTreeResult;
    }
  | {
      readonly kind: 'conflict';
      readonly conflicts: ReadonlyArray<MergeConflict>;
      readonly indexEntries: ReadonlyArray<IndexEntry>;
    }
  | {
      readonly kind: 'would-overwrite';
      readonly localChanges: ReadonlyArray<FilePath>;
      readonly untracked: ReadonlyArray<FilePath>;
    };

/** Stage-0 entries for the clean outcomes a committed blob already backs. */
const blobBackedEntries = (outcomes: ReadonlyArray<MergeOutcome>): ReadonlyArray<IndexEntry> =>
  outcomes.flatMap((outcome) =>
    outcome.status === 'unchanged' || outcome.status === 'resolved-known'
      ? [stage0Entry(outcome.path, outcome.id, outcome.mode)]
      : [],
  );

/** Write the clean outcomes' merged blobs and synthesise the merged root tree. */
const synthesiseMergedTree = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
): Promise<ObjectId> => {
  const leaves = [...blobBackedEntries(outcomes), ...(await mergedBlobEntries(ctx, outcomes))];
  return synthesizeTreeFromIndex(ctx, leaves);
};

/** A `MergeOutcome` known to change a path the merge actually writes — the
 *  'conflict' variant is excluded before this type is ever reached (its own
 *  path lives on `MergeConflict`, handled separately). */
export type ChangedOutcome = Exclude<MergeOutcome, { readonly status: 'conflict' }>;
export type DeletedOutcome = Extract<ChangedOutcome, { readonly status: 'resolved-deleted' }>;
type WrittenOutcome = Exclude<ChangedOutcome, { readonly status: 'resolved-deleted' }>;

export const isDeleted = (outcome: MergeOutcome): outcome is DeletedOutcome =>
  outcome.status === 'resolved-deleted';

const isTrackedGitlink = async (ctx: Context, path: FilePath): Promise<boolean> => {
  const { entries } = await readIndex(ctx);
  return entries.some((entry) => entry.mode === FILE_MODE.GITLINK && escapedPathOf(entry) === path);
};

/** git's unlink_entry: a directory stays where a file is deleted, even an empty one; where a submodule is, it goes when empty. */
const removeDeleted = async (ctx: Context, path: FilePath): Promise<void> => {
  const abs = joinPath(requireWorkTree(ctx, 'merge'), path);
  const occupant = await lstatIfReachable(ctx.fs, abs);
  if (occupant?.isDirectory !== true) return removeWorkingTreeFile(ctx, path);
  if (await isTrackedGitlink(ctx, path)) await removeGitlinkDirectory(ctx, abs, path);
  else await removeDeletedFile(ctx, abs, path);
};

/**
 * Validate then remove one deleted outcome. Every outcome path is sourced from
 * a tree walk (the merge's `ours`/`theirs` flatten), never from a parsed
 * index, so it is validated here too — it has NOT already passed this check
 * anywhere upstream. A delete carries no mode of its own; REGULAR stands in
 * because the only mode-sensitive rule this call can trigger — the
 * `.gitmodules`-symlink rejection — is a write-time concern that does not
 * apply to a removal. A path beyond a symlinked leading directory is left
 * alone, as git skips it: nothing is removed or pruned through the link.
 */
export const removeChangedOutcome = async (
  ctx: Context,
  outcome: DeletedOutcome,
  scanner: LeadingPathScanner,
  surviving: SurvivingDirectories,
): Promise<void> => {
  validateTreePath(outcome.path, FILE_MODE.REGULAR);
  if (hasEscapedBytes(outcome.path)) return;
  if (await scanner.hasSymlinkedLeadingPath(outcome.path)) return;
  await removeDeleted(ctx, outcome.path);
  await pruneEmptiedDirectories(
    ctx,
    // Stryker disable next-line StringLiteral: equivalent — removeWorkingTreeFile above already required the work tree and threw under its own operation name.
    requireWorkTree(ctx, 'removeChangedOutcome'),
    [outcome.path],
    surviving,
  );
};

/** The paths the merge writes: every written outcome, and each file a conflict leaves. An outcome the merge leaves alone may be absent from disk. */
export function* survivingPathsOf(
  outcomes: ReadonlyArray<MergeOutcome>,
  files: ReadonlyArray<ConflictFile>,
): Generator<string> {
  for (const outcome of outcomes) {
    if (outcome.status !== 'conflict' && outcome.status !== 'resolved-deleted') yield outcome.path;
  }
  for (const file of files) yield file.path;
}

/** The path a conflict leaves nothing at is vacated before the conflict's files are written; each moved copy is written with the conflict. */
export const removeDisplacedFile = async (ctx: Context, conflict: MergeConflict): Promise<void> => {
  if (!leavesNothingAtItsPath(conflict)) return;
  validateTreePath(conflict.path, FILE_MODE.REGULAR);
  if (conflict.ourMode === FILE_MODE.GITLINK) {
    await removeGitlinkAt(ctx, conflict.path);
    return;
  }
  await removeFileAt(ctx, conflict.path);
};

// git's unlink_entry: a directory standing at the file's path stays, and so does what lies beyond a link.
const removeFileAt = async (ctx: Context, path: FilePath): Promise<void> => {
  if (hasEscapedBytes(path)) return;
  if (await createLeadingPathScanner(ctx).hasSymlinkedLeadingPath(path)) return;
  await removeDeletedFile(ctx, joinPath(requireWorkTree(ctx, 'merge'), path), path);
};

// A submodule's directory goes only when empty: its files are the user's, as in git's remove_or_warn.
const removeGitlinkAt = async (ctx: Context, path: FilePath): Promise<void> => {
  if (hasEscapedBytes(path)) return;
  await removeGitlinkDirectory(ctx, joinPath(requireWorkTree(ctx, 'merge'), path), path);
};

/** Materialise one changed clean outcome that is not a deletion; its path is gated upfront by `validateMergeWritePaths`. */
const writeChangedOutcome = async (
  outcome: WrittenOutcome,
  writer: WorkingTreeWriter,
  scanner: LeadingPathScanner,
): Promise<void> => {
  if (outcome.status === 'resolved-merged') {
    await writer.writeBytes(outcome.path, outcome.bytes, outcome.mode, scanner);
  } else {
    // Known and unchanged outcomes alike: an unchanged one is changed only once a rename moved it.
    await writer.writeBlob(outcome.path, outcome.id, outcome.mode, scanner);
  }
  forgetAfterLink(scanner, [outcome.mode]);
};

/**
 * Write the changed clean outcomes + conflict markers to the working tree.
 * One scanner for the whole call: its per-directory memo serves every write
 * below (clean outcomes and conflict markers alike), so a deep tree with
 * many paths under the same symlinked directory costs one `lstat` per
 * distinct directory, not one per path.
 */
const writeConflictWorktree = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  changed: ReadonlySet<FilePath>,
  leftAlone: ReadonlySet<FilePath>,
): Promise<void> => {
  const scanner = createLeadingPathScanner(ctx);
  const files = conflicts.flatMap(conflictFiles).filter((file) => !leftAlone.has(file.path));
  const touched = outcomes.filter(
    (outcome): outcome is ChangedOutcome =>
      outcome.status !== 'conflict' && changed.has(outcome.path),
  );
  // Every deletion lands before the writer reads attributes, as git unlinks
  // before its first checkout: a deleted `.gitattributes` must not govern the writes.
  const deleted = touched.filter(isDeleted);
  const surviving = survivingDirectoriesOf(
    // Stryker disable next-line ArrayDeclaration: equivalent — with no deletion the surviving set is never read.
    deleted.length === 0 ? [] : survivingPathsOf(touched, files),
  );
  for (const outcome of deleted) await removeChangedOutcome(ctx, outcome, scanner, surviving);
  const displacing = conflicts.filter(({ path }) => !leftAlone.has(path));
  for (const conflict of displacing) await removeDisplacedFile(ctx, conflict);
  const writer = await createMergeResultWriter(ctx, outcomes, conflicts);
  for (const outcome of touched) {
    if (!isDeleted(outcome)) await writeChangedOutcome(outcome, writer, scanner);
  }
  for (const file of files) await writeChangedOutcome(file, writer, scanner);
};

/** True when sparse checkout is on and the patterns exclude the path. */
export const isExcluded = (sparse: SparseMatcher | undefined, path: FilePath): boolean =>
  sparse !== undefined && !sparse(path);

/** git writes a clean outcome only inside the patterns; a conflict is not judged by it. */
export const isMaterialised = (
  outcome: ChangedOutcome,
  sparse: SparseMatcher | undefined,
): boolean => !isExcluded(sparse, outcome.path);

/** The changed paths the conflict stop writes or removes: an excluded clean write is dropped. */
const materialisedPaths = (
  outcomes: ReadonlyArray<MergeOutcome>,
  changed: ReadonlySet<FilePath>,
  sparse: SparseMatcher | undefined,
): ReadonlySet<FilePath> => {
  const dropped = new Set(
    outcomes
      .filter((outcome): outcome is ChangedOutcome => outcome.status !== 'conflict')
      .filter((outcome) => !isDeleted(outcome) && !isMaterialised(outcome, sparse))
      .map((outcome) => outcome.path),
  );
  return new Set([...changed].filter((path) => !dropped.has(path)));
};

/** Stage-0 (clean) + stage-1/2/3 (conflicts) index entries, path/stage-sorted. */
const buildUnmergedIndex = (
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  merged: ReadonlyArray<IndexEntry>,
  sparse: SparseMatcher | undefined,
): ReadonlyArray<IndexEntry> => {
  const stage0 = [...blobBackedEntries(outcomes), ...merged].map((entry) =>
    isExcluded(sparse, escapedPathOf(entry)) ? skipWorktreeEntry(entry) : entry,
  );
  const combined = [...stage0, ...conflictsToIndexEntries(conflicts, zeroStat)];
  const byPath = pathComparatorFor(combined);
  // Stryker disable next-line ArithmeticOperator: equivalent — the stage branch only compares equal-path entries, which always arrive stage-ascending (conflictsToIndexEntries sorts conflict stages and rejects duplicate paths; stage-0 entries all share stage 0), so the comparator is a no-op on an already-ordered run regardless of sign.
  combined.sort((a, b) => byPath(a, b) || a.flags.stage - b.flags.stage);
  return combined;
};

const rejectUnsupported = (conflicts: ReadonlyArray<MergeConflict>): void => {
  for (const conflict of conflicts) {
    if (UNSUPPORTED_CONFLICT_TYPES.has(conflict.type)) {
      throw unsupportedOperation(
        'apply-merge',
        `conflict type '${conflict.type}' not supported (path=${viewOfEscaped(conflict.path)})`,
      );
    }
  }
};

/**
 * The `.gitattributes` blobs of the merge RESULT: a content-conflicted one
 * contributes its marker-bearing bytes, as git checks out the result tree.
 */
const resultAttributeLookup = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<IndexBlobLookup> => {
  // Stryker disable next-line MethodExpression: equivalent — attributeBlobLookup re-applies isAttributesPath and the blob-backed/merged entry builders skip conflicts, so the lookup is identical; the pre-filter only keeps the merged-blob writes off non-attribute paths.
  const attributeOutcomes = [...outcomes, ...conflicts.flatMap(conflictFiles)].filter(
    (outcome) => outcome.status !== 'conflict' && isAttributesPath(outcome.path),
  );
  return attributeBlobLookup([
    ...blobBackedEntries(attributeOutcomes),
    ...(await mergedBlobEntries(ctx, attributeOutcomes)),
  ]);
};

/**
 * One writer per merge: converts and smudges each write as a checkout of the
 * merge result would, so attributes come from the result's `.gitattributes`
 * first, the working tree as fallback. Its smudge limiter is sized off cpuBound
 * because a smudge spawn is process-bound, not I/O-bound.
 */
export const createMergeResultWriter = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<WorkingTreeWriter> => {
  const index = await resultAttributeLookup(ctx, outcomes, conflicts);
  return createWorkingTreeWriter(ctx, {
    provider: lazily(() => buildAttributeProvider(ctx, { kind: 'index-first', index })),
    settings: lazily(() => readEolSettings(ctx)),
    limiter: limiterFor(ctx, 'cpuBound'),
  });
};

/**
 * git's ort result tree for a conflicted merge: every clean entry (`merged`
 * carries the line-merged blobs) plus each conflicted path as its working-tree
 * file holds it.
 */
export const conflictResultTree = async (
  ctx: Context,
  outcomes: ReadonlyArray<MergeOutcome>,
  conflicts: ReadonlyArray<MergeConflict>,
  merged: ReadonlyArray<IndexEntry>,
): Promise<ObjectId> => {
  const files = conflicts.flatMap(conflictFiles);
  const leaves = [
    ...blobBackedEntries([...outcomes, ...files]),
    ...merged,
    ...(await mergedBlobEntries(ctx, files)),
  ];
  return synthesizeResultTree(ctx, leaves);
};

/** Materialise a conflicted merge: working tree, `AUTO_MERGE`, and the unmerged index it stages. */
const materialiseConflict = async (
  ctx: Context,
  merged: {
    readonly outcomes: ReadonlyArray<MergeOutcome>;
    readonly conflicts: ReadonlyArray<MergeConflict>;
  },
  changed: ReadonlySet<FilePath>,
  currentIndex: GitIndex,
  kept: ReadonlySet<FilePath>,
  rawSparse: SparseMatcher | undefined,
  { judging: sparse, assumed }: MergeEntryKinds,
): Promise<ApplyMergeResult> => {
  // Whole-set path gate, hoisted above the write wave: a hostile name
  // anywhere in the batch refuses before the FIRST byte is written, not
  // partway through it.
  validateMergeWritePaths(indexPathRulesOf(ctx), merged.outcomes, merged.conflicts, changed);
  const materialised = materialisedPaths(merged.outcomes, changed, sparse);
  const index = async (): Promise<GitIndex> => currentIndex;
  const { conflicts } = merged;
  const leftAlone = await pathsLeftAlone(ctx, { conflicts, kept, index, sparse });
  await removeHiddenDirectories(ctx, { conflicts, leftAlone, index });
  await writeConflictWorktree(ctx, merged.outcomes, merged.conflicts, materialised, leftAlone);
  const mergedBlobs = await mergedBlobEntries(ctx, merged.outcomes);
  await writeAutoMerge(
    ctx,
    await conflictResultTree(ctx, merged.outcomes, merged.conflicts, mergedBlobs),
  );
  const retirement = await retireSparseMovers(
    ctx,
    { currentIndex, conflicts: merged.conflicts, leftAlone, assumed },
    rawSparse,
  );
  return {
    kind: 'conflict',
    conflicts: merged.conflicts,
    indexEntries: withRetiredSkipped(
      await withConflictStopStats(
        ctx,
        buildUnmergedIndex(merged.outcomes, merged.conflicts, mergedBlobs, sparse),
        currentIndex,
        materialised,
      ),
      retirement,
    ),
  };
};

/** git's sequencer and stash read `merge.renormalize` through `merge_recursive_config`; there is no `-X` to override it. */
const configuredRenormalize = async (
  ctx: Context,
  trees: {
    readonly base: EscapedFlatTree | undefined;
    readonly ours: EscapedFlatTree;
    readonly theirs: EscapedFlatTree;
  },
): Promise<RenormalizeSettings | undefined> =>
  (await readMergeRenormalize(ctx))
    ? { attributes: renormalizeAttributeLookup(trees.base, trees.ours, trees.theirs) }
    : undefined;

export const applyMergeToWorktree = async (
  ctx: Context,
  input: ApplyMergeInput,
): Promise<ApplyMergeResult> => {
  const [base, ours, theirs] = await Promise.all([
    input.baseTree !== undefined
      ? flattenEscapedTree(ctx, input.baseTree)
      : Promise.resolve(undefined),
    flattenEscapedTree(ctx, input.oursTree),
    flattenEscapedTree(ctx, input.theirsTree),
  ]);
  const detected = await detectMergeRenames(ctx, base, ours, theirs);
  const diffAlgorithm = await readUiDiffAlgorithm(ctx);
  const trees = { base, ours, theirs };
  const renormalize = await configuredRenormalize(ctx, trees);
  const settings: ContentMergeSettings = {
    ...(diffAlgorithm === undefined ? {} : { diffAlgorithm }),
    ...(renormalize === undefined ? {} : { renormalize }),
  };
  const contentMerger = buildContentMerger(ctx, input.labels, settings);
  const renames = await mergeCollidingRenameSources(ctx, trees, detected, contentMerger);
  const treeMerge = await mergeEscapedTrees(
    base,
    ours,
    theirs,
    contentMerger,
    input.labels,
    renames,
    undefined,
    renormalize && buildBlobUnchanged(ctx, renormalize),
  );
  const merged = {
    ...(await stagingSplitRenames(ctx, treeMerge)),
    cleanMerge: treeMerge.cleanMerge,
  };
  // Stryker disable next-line ConditionalExpression: equivalent — `rejectUnsupported` over an empty conflict list is a no-op, so the `if(true)` variant behaves identically on a clean merge; `if(false)` is killed by the gitlink-rejection test.
  if (!merged.cleanMerge) rejectUnsupported(merged.conflicts);

  const kept = await pathsKeptAsOurs(ctx, merged.conflicts, ours.entries);
  const changed = changedPaths(merged.outcomes, merged.conflicts, ours.entries, kept);
  const refreshedIndex = input.refreshedIndex === true;
  const sparse = await loadSparseMatcher(ctx);
  const kinds = await mergeEntryKinds(
    ctx,
    sparse,
    input.currentIndex.entries,
    merged.outcomes,
    refreshedIndex,
  );
  const overwrite = await findWouldOverwrite(
    ctx,
    changed,
    input.currentIndex,
    removedPathsOf(merged.outcomes),
    resultModesOf(merged.outcomes),
    kinds.judging,
  );
  if (overwrite.localChanges.length > 0 || overwrite.untracked.length > 0) {
    return {
      kind: 'would-overwrite',
      localChanges: overwrite.localChanges,
      untracked: overwrite.untracked,
    };
  }

  if (merged.cleanMerge) {
    const mergedTree = await synthesiseMergedTree(ctx, merged.outcomes);
    const { newIndexEntries, written, deleted } = await materializeTreeJudging(
      ctx,
      {
        targetTree: mergedTree,
        currentIndex: input.currentIndex,
        ...(sparse !== undefined ? { sparse } : {}),
        // git's two-way rule: a path ours and the result agree on keeps its index entry and work file.
        headTree: input.oursTree,
        ...(refreshedIndex ? { refreshedIndex } : {}),
        // Stryker disable next-line BooleanLiteral: equivalent — `findWouldOverwrite` has either returned each dirty path as `would-overwrite` above or let it pass because the sparse patterns hide it and `materializeTreeJudging` leaves it out or deletes it with no version to compare, so `force: false` would behave identically (nothing to refuse).
        force: true,
      },
      'oneway',
      'remove',
    );
    await writeAutoMerge(ctx, mergedTree);
    const indexTree = keepsStagedChanges(ours, changed, newIndexEntries)
      ? await synthesizeTreeFromIndex(ctx, newIndexEntries)
      : mergedTree;
    return { kind: 'clean', mergedTree, indexTree, result: { newIndexEntries, written, deleted } };
  }
  return materialiseConflict(ctx, merged, changed, input.currentIndex, kept, sparse, kinds);
};

/**
 * Whether the index git leaves after the merge differs from the merge's own tree: a path the
 * merge left as ours has it, where the index staged another version, an addition or a removal.
 */
const keepsStagedChanges = (
  ours: EscapedFlatTree,
  changed: ReadonlySet<FilePath>,
  newIndexEntries: ReadonlyArray<IndexEntry>,
): boolean => {
  let unchangedSeen = 0;
  for (const entry of newIndexEntries) {
    const path = escapedPathOf(entry);
    // Stryker disable next-line ConditionalExpression: equivalent — a spurious true only re-synthesizes the index into the tree the merge already produced (same oid)
    if (changed.has(path)) continue;
    const kept = ours.entries.get(path);
    // Stryker disable next-line ConditionalExpression: equivalent — a spurious true only re-synthesizes the index into the tree the merge already produced (same oid)
    if (kept === undefined || kept.id !== entry.id || kept.mode !== entry.mode) return true;
    // Stryker disable next-line AssignmentOperator: equivalent — a miscount can only add a spurious true, which re-synthesizes the same tree
    unchangedSeen += 1;
  }
  // Stryker disable next-line ConditionalExpression: equivalent — a spurious true only re-synthesizes the index into the tree the merge already produced (same oid)
  return unchangedSeen !== unchangedCount(ours, changed);
};

/** How many of ours' paths the merge left alone; fewer of them in the index means a staged removal rode along. */
const unchangedCount = (ours: EscapedFlatTree, changed: ReadonlySet<FilePath>): number => {
  let count = ours.entries.size;
  // Stryker disable next-line ConditionalExpression,AssignmentOperator: equivalent — a miscount can only add a spurious true, which re-synthesizes the same tree
  for (const path of changed) if (ours.entries.has(path)) count -= 1;
  return count;
};
