import type { EscapedFlatTree } from '../../domain/diff/flat-tree.js';
import {
  abbreviateOid,
  EMPTY_TREE_LABEL,
  INNER_LABELS,
  MERGED_COMMON_ANCESTORS,
} from '../../domain/merge/merge-labels.js';
import type { OrtStrategyOptions } from '../../domain/merge/strategy-options.js';
import { mergeEscapedTrees } from '../../domain/merge/three-way-tree.js';
import { settleVirtualAncestor, type VirtualLeaf } from '../../domain/merge/virtual-ancestor.js';
import { unexpectedObjectType } from '../../domain/objects/error.js';
import type { ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import {
  buildBlobUnchanged,
  buildContentMerger,
  type ContentMergeSettings,
  type RenormalizeSettings,
} from './build-content-merger.js';
import { detectMergeRenames } from './detect-merge-renames.js';
import { flattenEscapedTree } from './flatten-tree.js';
import { renormalizeAttributeLookup } from './internal/renormalize-attributes.js';
import { stage0Entry } from './internal/synthetic-index-entry.js';
import { mergeBasesFrom, type VirtualCommit } from './merge-base.js';
import { mergeCollidingRenameSources } from './merge-colliding-rename-sources.js';
import { readObject } from './read-object.js';
import { shiftMergeSide } from './shift-merge-side.js';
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

const flatOrUndefined = (
  ctx: Context,
  tree: ObjectId | undefined,
): Promise<EscapedFlatTree | undefined> =>
  tree === undefined ? Promise.resolve(undefined) : flattenEscapedTree(ctx, tree);

/** Only what shapes an inner merge's content: git's `-X` variant stays out. */
const innerSettings = (
  strategy: OrtStrategyOptions,
  depth: number,
  renormalize: RenormalizeSettings | undefined,
): ContentMergeSettings => ({
  ...(strategy.lineKey !== undefined ? { lineKey: strategy.lineKey } : {}),
  ...(strategy.diffAlgorithm !== undefined ? { diffAlgorithm: strategy.diffAlgorithm } : {}),
  ...(renormalize !== undefined ? { renormalize } : {}),
  depth,
});

interface InnerTrees {
  readonly base: EscapedFlatTree | undefined;
  readonly ours: EscapedFlatTree;
  readonly theirs: EscapedFlatTree;
}

/** The sides flattened, branch 2 and the ancestor lined up with branch 1 under `-X subtree`. */
const innerTrees = async (
  ctx: Context,
  { base, ours, theirs }: InnerSides,
  subtreeShift: string | undefined,
): Promise<InnerTrees> => {
  const flat = {
    base: await flatOrUndefined(ctx, base.tree),
    ours: await flattenEscapedTree(ctx, ours),
    theirs: await flattenEscapedTree(ctx, theirs),
  };
  if (subtreeShift === undefined) return flat;
  const branch1 = { tree: ours, flat: flat.ours };
  return {
    ...flat,
    theirs: await shiftMergeSide(ctx, branch1, { tree: theirs, flat: flat.theirs }, subtreeShift),
    base: await shiftMergeSide(ctx, branch1, { tree: base.tree, flat: flat.base }, subtreeShift),
  };
};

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
  const trees = await innerTrees(ctx, { base, ours, theirs }, strategy.subtreeShift);
  const renormalize = strategy.renormalize
    ? { attributes: renormalizeAttributeLookup(trees.base, trees.ours, trees.theirs) }
    : undefined;
  const labels = { ...INNER_LABELS, base: base.label };
  const merger = buildContentMerger(ctx, labels, innerSettings(strategy, depth, renormalize));
  const detected = await detectMergeRenames(ctx, trees.base, trees.ours, trees.theirs, {
    ...strategy.renames,
    directoryRenames: 'none',
  });
  const renames = await mergeCollidingRenameSources(ctx, trees, detected, merger);
  const merged = await mergeEscapedTrees(
    trees.base,
    trees.ours,
    trees.theirs,
    merger,
    labels,
    renames,
    undefined,
    renormalize && buildBlobUnchanged(ctx, renormalize),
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
  if (second === undefined) return { tree: await treeOf(ctx, only), label: abbreviateOid(only) };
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
