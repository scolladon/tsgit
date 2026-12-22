import type { IndexEntry } from './index-entry.js';
import { indexPathKey } from './index-path-key.js';

/** A merged entry: the only kind a writer that does not resolve conflicts may build. */
export type StageZeroEntry = IndexEntry & {
  readonly flags: IndexEntry['flags'] & { readonly stage: 0 };
};

export const isStageZero = (entry: IndexEntry): entry is StageZeroEntry => entry.flags.stage === 0;

/**
 * git's `add_index_entry` over an index with unmerged paths: the rewrite sees and returns merged
 * entries only; every unmerged entry of a path the result does not hold at stage 0 is kept as read.
 * A stage-0 entry at an unmerged path resolves it, as git's add does.
 */
export const rewriteStageZero = (
  read: ReadonlyArray<IndexEntry>,
  rewrite: (merged: ReadonlyArray<StageZeroEntry>) => ReadonlyArray<StageZeroEntry>,
): IndexEntry[] => {
  const merged = rewrite(read.filter(isStageZero));
  const resolved = new Set(merged.map(indexPathKey));
  return [
    ...merged,
    ...read.filter((entry) => !isStageZero(entry) && !resolved.has(indexPathKey(entry))),
  ];
};
