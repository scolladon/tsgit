import type { MergeConflict, TreeMergeResult } from '../../../domain/merge/index.js';
import type { ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { writeObject } from '../write-object.js';

/**
 * A rename/rename(1to2)'s merged content is staged at both destinations: write
 * that blob and stage it in place of the side's own.
 */
const stageSplitRenameBlobs = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
): Promise<ReadonlyMap<MergeConflict, MergeConflict>> => {
  const staged = new Map<MergeConflict, MergeConflict>();
  for (const conflict of conflicts) {
    if (conflict.type !== 'rename-rename' || conflict.conflictContent === undefined) continue;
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
