import type { FlatTreeEntry } from '../../../domain/diff/flat-tree.js';
import { sortedRecordedPaths } from '../../../domain/diff/index.js';
import type { MergeOutcome } from '../../../domain/merge/index.js';
import type { FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { isDeleted } from '../../primitives/apply-merge-to-worktree.js';
import {
  changedPaths,
  findWouldOverwrite,
  resultModesOf,
} from '../../primitives/find-would-overwrite.js';
import { indexPathRulesOf } from '../../primitives/internal/index-path-rules.js';
import { validateMergeWritePaths } from '../../primitives/internal/validate-merge-write-paths.js';
import { readIndex } from '../../primitives/read-index.js';
import { loadSparseMatcher } from '../../primitives/read-sparse-checkout.js';
import { acquireIndexLock } from './index-update.js';
import {
  attemptNonConflictTree,
  buildConflictIndexEntries,
  findOverwriteRefusal,
  keepingLeftDirty,
  loadConflictStopKinds,
  retireOnConflictStop,
  underIndexLock,
  withConflictStopStatData,
  withHandSetFlags,
  writeConflictingWorkingTree,
} from './merge-worktree-write.js';
import type { OctopusResult } from './octopus-merge.js';
import type { WorktreeRefusal } from './reset-worktree.js';

type FlatEntries = ReadonlyMap<FilePath, FlatTreeEntry>;

/**
 * Whether the work tree can take `merged` over `ours` without losing a local change: git's
 * `read-tree -u` refuses before `write-tree` or `merge-one-file` write a merged object.
 */
export const workTreeTakes = async (
  ctx: Context,
  ours: FlatEntries,
  merged: FlatEntries,
): Promise<boolean> => {
  const outcomes = outcomesBetween(ours, merged, new Set());
  const changed = changedPaths(outcomes, [], ours);
  const removed = new Set(outcomes.filter(isDeleted).map((outcome) => outcome.path));
  const found = await findWouldOverwrite(
    ctx,
    changed,
    await readIndex(ctx),
    removed,
    resultModesOf(outcomes),
    await loadSparseMatcher(ctx),
  );
  return found.localChanges.length === 0 && found.untracked.length === 0;
};

/** The working-tree moves from `ours` to `target`: each path added or changed, then each removed. */
export const outcomesBetween = (
  ours: FlatEntries,
  target: FlatEntries,
  spared: ReadonlySet<FilePath>,
): MergeOutcome[] => [
  ...[...target].map(
    ([path, { id, mode }]): MergeOutcome => ({ status: 'resolved-known', path, id, mode }),
  ),
  ...[...ours.keys()]
    .filter((path) => !target.has(path) && !spared.has(path))
    .map((path): MergeOutcome => ({ status: 'resolved-deleted', path })),
];

interface OctopusConflictStop {
  readonly ours: FlatEntries;
  readonly result: Extract<OctopusResult, { readonly kind: 'conflict' }>;
}

/**
 * The octopus's last head left conflicts: the working tree takes the merged
 * entries (and, for a path `git-merge-one-file` refused, what it held), each
 * content conflict its marked bytes. `writeStop` records the stop state once
 * the conflicted index is on disk, given the sorted recorded paths; the refusal
 * comes back before any write.
 */
export const writeOctopusConflict = async (
  ctx: Context,
  { ours, result }: OctopusConflictStop,
  writeStop: (paths: ReadonlyArray<FilePath>) => Promise<void>,
): Promise<WorktreeRefusal | undefined> => {
  const marked = result.conflicts.filter((conflict) => conflict.conflictContent !== undefined);
  const outcomes = outcomesBetween(ours, result.worktree, new Set(marked.map((c) => c.path)));
  const changed = changedPaths(outcomes, result.conflicts, ours);
  const refusal = await findOverwriteRefusal(ctx, changed, outcomes);
  if (refusal !== undefined) return refusal;
  validateMergeWritePaths(indexPathRulesOf(ctx), outcomes, result.conflicts, changed);
  const kinds = await loadConflictStopKinds(ctx, outcomes);
  const { matcher } = kinds;
  const merged = outcomesBetween(new Map(), result.merged, new Set());
  await underIndexLock(ctx, async () => {
    const written = await writeConflictingWorkingTree(ctx, outcomes, marked, changed, matcher);
    const retirement = await retireOnConflictStop(ctx, result.conflicts, kinds);
    const kept = keepingLeftDirty(matcher, retirement.leftDirty);
    const built = buildConflictIndexEntries(merged, result.conflicts, kept, []);
    const entries = await withConflictStopStatData(ctx, built, await readIndex(ctx), written);
    return withHandSetFlags(ctx, entries, kept, result.restaged);
  });
  await writeStop(sortedRecordedPaths(result.conflicts));
  return undefined;
};

/**
 * Materialise a clean merge's `target` tree over `head` to the work tree and the index, the
 * index lock committed and released on return; the refusal, nothing written, when a local
 * change or untracked path is in the way.
 */
export const writeOctopusTree = async (
  ctx: Context,
  trees: { readonly target: ObjectId; readonly head: ObjectId },
): Promise<WorktreeRefusal | undefined> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const written = await attemptNonConflictTree(ctx, trees.target, trees.head);
    if (written.kind === 'refused') return written;
    await lock.commit(written.entries, 'replace');
    return undefined;
  } finally {
    await lock.release();
  }
};
