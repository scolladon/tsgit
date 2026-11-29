import { workingTreeDirty } from '../../../domain/commands/error.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import type { Context } from '../../../ports/context.js';
import { lstatBeyondLink } from '../../primitives/internal/is-entry-stat-clean.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';

/**
 * git's stash resets a temporary index to the index tree, which holds no intent-to-add entry:
 * `verify_uptodate` then refuses the first one whose path lstat does not answer ENOENT, since an
 * intent-to-add entry never matches what stands in the work tree.
 */
export const refuseIntentToAddInWorkTree = async (
  ctx: Context,
  workDir: string,
  entries: ReadonlyArray<IndexEntry>,
): Promise<void> => {
  for (const entry of entries.filter((entry) => entry.flags.intentToAdd)) {
    const stat = await lstatBeyondLink(ctx, joinPath(workDir, entry.path));
    if (stat !== undefined) throw workingTreeDirty({ localChanges: [entry.path], untracked: [] });
  }
};
