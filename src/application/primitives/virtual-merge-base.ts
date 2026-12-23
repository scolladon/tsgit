import {
  EMPTY_TREE_LABEL,
  INNER_LABELS,
  MERGED_COMMON_ANCESTORS,
} from '../../domain/merge/merge-labels.js';
import type { OrtStrategyOptions } from '../../domain/merge/strategy-options.js';
import { settleVirtualAncestor, type VirtualLeaf } from '../../domain/merge/virtual-ancestor.js';
import { unexpectedObjectType } from '../../domain/objects/error.js';
import type { ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import { abbreviateObjectId } from './abbreviate-object-id.js';
import { stage0Entry } from './internal/synthetic-index-entry.js';
import { mergeBasesFrom, type VirtualCommit } from './merge-base.js';
import { mergeTreeSides, type TreeMergeConfig } from './merge-tree-sides.js';
import { readObject } from './read-object.js';
import { synthesizeResultTree } from './synthesize-tree-from-index.js';
import { writeObject } from './write-object.js';

/** The ancestor tree of a merge, with the label git prints for it in diff3 markers. */
export interface MergeBaseTree {
  readonly tree: ObjectId | undefined;
  readonly label: string;
}

interface InnerSides {
  readonly base: MergeBaseTree;
  readonly ours: ObjectId;
  readonly theirs: ObjectId;
}

interface Folded {
  readonly tree: ObjectId;
  readonly one: ObjectId | VirtualCommit;
}

const treeOf = async (ctx: Context, commitId: ObjectId): Promise<ObjectId> => {
  const object = await readObject(ctx, commitId);
  if (object.type !== 'commit') throw unexpectedObjectType('commit', object.type, commitId);
  return object.data.tree;
};

/** Only what shapes an inner merge's content: git's `-X` variant stays out. */
const innerConfig = (
  strategy: OrtStrategyOptions,
  base: MergeBaseTree,
  depth: number,
): TreeMergeConfig => ({
  labels: { ...INNER_LABELS, base: base.label },
  settings: {
    ...(strategy.lineKey !== undefined ? { lineKey: strategy.lineKey } : {}),
    ...(strategy.diffAlgorithm !== undefined ? { diffAlgorithm: strategy.diffAlgorithm } : {}),
    depth,
  },
  renames: { ...strategy.renames, directoryRenames: 'none' },
  renormalize: strategy.renormalize === true,
  subtreeShift: strategy.subtreeShift,
});

const writeLeaf = async (ctx: Context, leaf: VirtualLeaf) => {
  if ('id' in leaf) return stage0Entry(leaf.path, leaf.id, leaf.mode);
  const id = await writeObject(ctx, { type: 'blob', content: leaf.bytes, id: '' as ObjectId });
  return stage0Entry(leaf.path, id, leaf.mode);
};

const writeVirtualTree = async (
  ctx: Context,
  leaves: ReadonlyArray<VirtualLeaf>,
): Promise<ObjectId> => {
  const entries = [];
  for (const leaf of leaves) entries.push(await writeLeaf(ctx, leaf));
  return synthesizeResultTree(ctx, entries);
};

const innerMerge = async (
  ctx: Context,
  { base, ours, theirs }: InnerSides,
  strategy: OrtStrategyOptions,
  depth: number,
): Promise<ObjectId> => {
  const { merged } = await mergeTreeSides(
    ctx,
    { base: base.tree, ours, theirs },
    innerConfig(strategy, base, depth),
  );
  return writeVirtualTree(ctx, settleVirtualAncestor(merged));
};

/** git's `merge_ort_internal` loop: each merge base merged into the running virtual one. */
const foldOldestFirst = async (
  ctx: Context,
  bases: ReadonlyArray<ObjectId>,
  strategy: OrtStrategyOptions,
  depth: number,
): Promise<ObjectId> => {
  const [first, ...rest] = bases as [ObjectId, ...ObjectId[]];
  let folded: Folded = { tree: await treeOf(ctx, first), one: first };
  for (const next of rest) {
    const inner = await mergeBasesFrom(ctx, folded.one, next);
    const base = await resolveAt(ctx, inner, strategy, depth + 1);
    const ours = folded.tree;
    const theirs = await treeOf(ctx, next);
    const tree = await innerMerge(ctx, { base, ours, theirs }, strategy, depth);
    folded = { tree, one: { parents: [folded.one, next] } };
  }
  return folded.tree;
};

/** Merge bases come newest first; git folds the oldest one first. */
const resolveAt = async (
  ctx: Context,
  bases: ReadonlyArray<ObjectId>,
  strategy: OrtStrategyOptions,
  depth: number,
): Promise<MergeBaseTree> => {
  const [only, second] = bases;
  if (only === undefined) return { tree: undefined, label: EMPTY_TREE_LABEL };
  if (second === undefined) {
    return { tree: await treeOf(ctx, only), label: await abbreviateObjectId(ctx, only) };
  }
  const tree = await foldOldestFirst(ctx, [...bases].reverse(), strategy, depth);
  return { tree, label: MERGED_COMMON_ANCESTORS };
};

/**
 * The tree a merge uses as its ancestor, git's virtual merge base: the one merge
 * base's tree, or the several merged oldest first and written without a commit.
 */
export const resolveMergeBaseTree = (
  ctx: Context,
  bases: ReadonlyArray<ObjectId>,
  strategy: OrtStrategyOptions,
): Promise<MergeBaseTree> => resolveAt(ctx, bases, strategy, 1);
