/**
 * ort's rename/add with a source both sides changed (`merge-ort.c`
 * `process_renames`, collision branch): the source is content-merged at its
 * old path — conflict markers included — and the result, stored as a blob,
 * meets the other side's addition as an add/add at the destination. The
 * domain merge stays storage-free, so the blob is written here and handed
 * back as each rename's `mergedSource`.
 */
import type { FlatTree, FlatTreeEntry } from '../../domain/diff/flat-tree.js';
import { applyDirectoryRenames } from '../../domain/merge/directory-renames.js';
import {
  type CollidingSourceMerge,
  type ContentMerger,
  collidingSourceMerges,
  type MergeRename,
  type MergeRenames,
} from '../../domain/merge/index.js';
import {
  canNeedSourceMerge,
  type TakenSplit,
  takenSplits,
} from '../../domain/merge/merge-renames.js';
import type { ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import { writeObject } from './write-object.js';

interface MergeSides {
  readonly ours: FlatTree;
  readonly theirs: FlatTree;
}

interface MergeTrees extends MergeSides {
  readonly base: FlatTree | undefined;
}

// The merger reads each side's bytes through the ids on the merge context.
const UNREAD = new Uint8Array(0);

const mergeSource = async (
  ctx: Context,
  { merge, mode }: CollidingSourceMerge,
  contentMerger: ContentMerger,
): Promise<FlatTreeEntry> => {
  const result = await contentMerger(merge, UNREAD, UNREAD, UNREAD);
  const content = result.status === 'clean' ? result.bytes : result.markedBytes;
  const id = await writeObject(ctx, { type: 'blob', content, id: '' as ObjectId });
  return { id, mode };
};

/** A binary the merge leaves as ours, at ours' mode, leaves both sides as they are. */
const splitEntry = async (
  ctx: Context,
  split: TakenSplit,
  contentMerger: ContentMerger,
): Promise<FlatTreeEntry | undefined> => {
  if (split.settled !== undefined) return { id: split.settled, mode: split.mode };
  const result = await contentMerger(split.merge, UNREAD, UNREAD, UNREAD);
  if (
    result.status === 'conflict' &&
    result.id === split.merge.ourId &&
    split.mode === split.merge.ourMode
  )
    return undefined;
  const content = result.status === 'clean' ? result.bytes : result.markedBytes;
  const id = await writeObject(ctx, { type: 'blob', content, id: '' as ObjectId });
  return { id, mode: split.mode };
};

/** The merged source of each rename that meets a taken destination on these trees. */
const mergedSources = async (
  ctx: Context,
  base: FlatTree,
  { ours, theirs }: MergeSides,
  renames: MergeRenames,
  contentMerger: ContentMerger,
): Promise<ReadonlyMap<MergeRename, FlatTreeEntry>> => {
  const merged = new Map<MergeRename, FlatTreeEntry>();
  for (const merge of collidingSourceMerges(base, ours, theirs, renames))
    merged.set(merge.rename, await mergeSource(ctx, merge, contentMerger));
  for (const split of takenSplits(base, ours, theirs, renames)) {
    const entry = await splitEntry(ctx, split, contentMerger);
    if (entry !== undefined) for (const rename of split.renames) merged.set(rename, entry);
  }
  return merged;
};

/** Directory renames only move a rename's new path, so both lists pair up by position. */
const withMergedSources = (
  renames: ReadonlyArray<MergeRename>,
  located: ReadonlyArray<MergeRename>,
  merged: ReadonlyMap<MergeRename, FlatTreeEntry>,
): ReadonlyArray<MergeRename> =>
  renames.map((rename, index) => {
    const mergedSource = merged.get(located[index] as MergeRename);
    return mergedSource === undefined ? rename : { ...rename, mergedSource };
  });

export const mergeCollidingRenameSources = async (
  ctx: Context,
  { base, ours, theirs }: MergeTrees,
  renames: MergeRenames,
  contentMerger: ContentMerger,
): Promise<MergeRenames> => {
  if (base === undefined || !canNeedSourceMerge(base, ours, theirs, renames)) return renames;
  // ort moves paths along directory renames first: that alone can take a destination, or free one.
  const located = applyDirectoryRenames(base, ours, theirs, renames);
  const merged = await mergedSources(ctx, base, located, located.renames, contentMerger);
  if (merged.size === 0) return renames;
  return {
    ...renames,
    ours: withMergedSources(renames.ours, located.renames.ours, merged),
    theirs: withMergedSources(renames.theirs, located.renames.theirs, merged),
  };
};
