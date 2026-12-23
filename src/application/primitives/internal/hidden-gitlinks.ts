import { primaryPath } from '../../../domain/diff/change-path.js';
import type { DiffChange } from '../../../domain/diff/index.js';
import { viewOfEscaped } from '../../../domain/git-index/index-path-key.js';
import { FILE_MODE } from '../../../domain/objects/file-mode.js';
import type { FilePath } from '../../../domain/objects/index.js';

/** Whether git's diff leaves the gitlink at `path` out, because its submodule is ignored. */
export type HidesGitlink = (path: FilePath) => Promise<boolean>;

/** Whether every side the change has is a gitlink. */
const isGitlinkChange = (change: DiffChange): boolean =>
  (!('oldMode' in change) || change.oldMode === FILE_MODE.GITLINK) &&
  (!('newMode' in change) || change.newMode === FILE_MODE.GITLINK);

/** The changes of an escaped-path diff, less the gitlinks of the submodules git ignores. */
export const withoutHiddenGitlinks = async (
  changes: ReadonlyArray<DiffChange>,
  hidesGitlink: HidesGitlink,
): Promise<ReadonlyArray<DiffChange>> => {
  const listed: DiffChange[] = [];
  for (const change of changes) {
    if (isGitlinkChange(change) && (await hidesGitlink(viewOfEscaped(primaryPath(change)))))
      continue;
    listed.push(change);
  }
  return listed;
};
