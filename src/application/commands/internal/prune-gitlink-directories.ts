import type { IndexEntry } from '../../../domain/git-index/index.js';
import { FILE_MODE, type FilePath } from '../../../domain/objects/index.js';
import type { IgnorePredicate } from './add-ignore.js';

/** An entry's path as a walk of the decoded view asks about it. */
export const decodedPathOf = (entry: IndexEntry): FilePath => entry.path;

/**
 * The index's word is authoritative for a gitlink: its directory is never
 * walked into, whatever `.git` it holds (the walk itself stays index-unaware
 * and does not follow a `.git` symlink). Prunes before delegating, so a
 * gitlink never reaches the wrapped predicate's ignored-path bookkeeping.
 * `spellingOf` spells an entry as the asking walk spells a directory.
 */
export const pruneGitlinkDirectories = (
  ignore: IgnorePredicate,
  entries: Iterable<IndexEntry>,
  spellingOf: (entry: IndexEntry) => FilePath,
): IgnorePredicate => {
  const gitlinks = new Set<FilePath>();
  for (const entry of entries) {
    if (entry.mode === FILE_MODE.GITLINK && entry.flags.stage === 0) {
      gitlinks.add(spellingOf(entry));
    }
  }
  return (path, isDirectory, exactPath) =>
    (isDirectory && gitlinks.has(path)) || ignore(path, isDirectory, exactPath);
};
