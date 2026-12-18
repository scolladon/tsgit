import type { ConflictType, MergeConflict, TreeMergeResult } from '../../../domain/merge/index.js';
import type { ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { writeObject } from '../write-object.js';

const CARRIES_MERGED_BLOB: ReadonlySet<ConflictType> = new Set(['rename-rename', 'file-directory']);

/** A path both sides hold settles as their own add/add: each stage is the side's blob, not the merge. */
const isHeldByBoth = ({ ourId, theirId }: MergeConflict): boolean =>
  ourId !== undefined && theirId !== undefined;

const carriesMergedBlob = (conflict: MergeConflict): boolean =>
  CARRIES_MERGED_BLOB.has(conflict.type) && !isHeldByBoth(conflict);

/**
 * A split rename's, or a moved-aside file's, merged content is staged where the file
 * sits: write that blob and stage it in place of the side's own.
 */
const stageSplitRenameBlobs = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<ReadonlyMap<MergeConflict, MergeConflict>> => {
  const staged = new Map<MergeConflict, MergeConflict>();
  for (const conflict of conflicts) {
    if (!carriesMergedBlob(conflict) || conflict.conflictContent === undefined) continue;
    const blob = { type: 'blob', content: conflict.conflictContent, id: '' as ObjectId } as const;
    const id = await writeObject(ctx, blob);
    staged.set(
      conflict,
      conflict.ourId === undefined ? { ...conflict, theirId: id } : { ...conflict, ourId: id },
    );
  }
  return staged;
};

/** The merge result with every split rename's merged blob written and staged. */
export const stagingSplitRenames = async (
  ctx: Context,
  result: TreeMergeResult,
): Promise<Pick<TreeMergeResult, 'outcomes' | 'conflicts'>> => {
  const staged = await stageSplitRenameBlobs(ctx, result.conflicts);
  return {
    outcomes: result.outcomes.map((outcome) =>
      outcome.status === 'conflict'
        ? { ...outcome, conflict: staged.get(outcome.conflict) ?? outcome.conflict }
        : outcome,
    ),
    conflicts: result.conflicts.map((conflict) => staged.get(conflict) ?? conflict),
  };
};
