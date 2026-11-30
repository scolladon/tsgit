import { noOperationInProgress } from '../../domain/commands/error.js';
import { unsupportedOperation } from '../../domain/index.js';
import type { ObjectId, RefName } from '../../domain/objects/index.js';
import { resetMovingTo } from '../../domain/reflog/reflog-messages.js';
import { MERGE, MERGE_ABORT } from '../../domain/sequencer/operation-labels.js';
import type { Context } from '../../ports/context.js';
import { assertOperationalRepositoryWithDiffConfig } from '../primitives/internal/diff-config-gate.js';
import { updateRef } from '../primitives/update-ref.js';
import { removeBranchState } from './internal/branch-state.js';
import { takeMergeAutostash } from './internal/merge-autostash.js';
import { readMergeHead, readOrigHead } from './internal/merge-state.js';
import { readHeadRaw } from './internal/repo-state.js';
import { mergeResetWorktreeToCommit } from './internal/reset-worktree.js';
import { applyAutostash } from './stash.js';

export interface MergeAbortResult {
  /** The commit `ORIG_HEAD` recorded; HEAD now points at this id. */
  readonly origHead: ObjectId;
  /** The branch HEAD is on (always defined — detached merges are rejected upstream). */
  readonly branch: RefName;
}

/**
 * Abort a conflicting merge. Restores the working tree, index, and branch
 * ref to `ORIG_HEAD`, then clears the branch state as git's `reset --merge` does. `ORIG_HEAD`
 * is preserved on disk as a cross-operation recovery aid (ADR-173).
 *
 * Refuses when no merge is in progress (`MERGE_HEAD` absent) or when the
 * merge state is incomplete (`ORIG_HEAD` absent — corrupt half-state).
 *
 * The merge-reset machinery is inlined rather than delegated to `reset` so
 * the call can bypass `assertNoPendingOperation` (which would itself
 * fire on the very `MERGE_HEAD` we're about to clear). See ADR-170.
 */
export const mergeAbort = async (ctx: Context): Promise<MergeAbortResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'ui',
    workTree: MERGE_ABORT,
    settingsFirst: true,
  });
  const mergeHead = await readMergeHead(ctx);
  // Load-bearing under the ADR-027 write order: `merge`'s conflict path
  // writes `ORIG_HEAD` *before* `MERGE_HEAD`. A crash between the two leaves
  // `ORIG_HEAD` on disk with `MERGE_HEAD` absent — without this guard,
  // `mergeAbort` would silently hard-reset to `ORIG_HEAD` instead of
  // surfacing the inconsistent state to the caller.
  if (mergeHead === undefined) throw noOperationInProgress(MERGE);
  const origHead = await readOrigHead(ctx);
  if (origHead === undefined) throw noOperationInProgress(MERGE);
  const head = await readHeadRaw(ctx);
  if (head.kind !== 'symbolic') {
    throw unsupportedOperation(MERGE_ABORT, 'cannot abort with detached HEAD');
  }
  // git takes MERGE_AUTOSTASH before its reset, so the reset cannot file it away.
  const autostash = await takeMergeAutostash(ctx);
  await mergeResetWorktreeToCommit(ctx, origHead);
  // git's `merge --abort` delegates to a `reset` whose rev argument is the
  // symbolic `HEAD`, so the coupled-HEAD reflog reads `reset: moving to HEAD`
  // (the literal `HEAD`, not the oid) — and the write itself goes through
  // the literal `HEAD` too, as git's own reset does.
  await updateRef(ctx, 'HEAD' as RefName, origHead, { reflogMessage: resetMovingTo('HEAD') });
  await removeBranchState(ctx, 'silent');
  if (autostash !== undefined) await applyAutostash(ctx, autostash);
  return { origHead, branch: head.target };
};
