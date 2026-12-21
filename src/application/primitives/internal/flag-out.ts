import {
  flaggedOutEntry,
  type GitIndex,
  type IndexEntry,
  type SkipWorktreeTarget,
} from '../../../domain/git-index/index-entry.js';
import { type IndexPathKey, indexPathKey } from '../../../domain/git-index/index-path-key.js';

const stageZeroByPath = (index: GitIndex): ReadonlyMap<IndexPathKey, IndexEntry> =>
  new Map(
    index.entries
      .filter((entry) => entry.flags.stage === 0)
      .map((entry) => [indexPathKey(entry), entry]),
  );

/** The flag-out rule against the index a writer started from; its stage-0 entries are keyed on the first flag-out. */
export const flagOutAgainst = (current: GitIndex): ((target: SkipWorktreeTarget) => IndexEntry) => {
  let held: ReadonlyMap<IndexPathKey, IndexEntry> | undefined;
  return (target) => {
    held ??= stageZeroByPath(current);
    return flaggedOutEntry(held.get(indexPathKey(target)), target);
  };
};
