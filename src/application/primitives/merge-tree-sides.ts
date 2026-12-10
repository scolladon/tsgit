import type { EscapedFlatTree } from '../../domain/diff/flat-tree.js';
import type { MergeLabels } from '../../domain/merge/merge-labels.js';
import type { TreeMergeResult } from '../../domain/merge/merge-types.js';
import { mergeEscapedTrees } from '../../domain/merge/three-way-tree.js';
import type { ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import {
  buildBlobUnchanged,
  buildContentMerger,
  type ContentMergeSettings,
  type RenormalizeSettings,
} from './build-content-merger.js';
import { detectMergeRenames, type MergeRenameOverrides } from './detect-merge-renames.js';
import { flattenEscapedTree } from './flatten-tree.js';
import { renormalizeAttributeLookup } from './internal/renormalize-attributes.js';
import { mergeCollidingRenameSources } from './merge-colliding-rename-sources.js';
import { shiftMergeSide } from './shift-merge-side.js';

/** The trees of a three-way merge; an absent base is an empty ancestor. */
export interface TreeMergeSides {
  readonly ours: ObjectId;
  readonly theirs: ObjectId;
  readonly base: ObjectId | undefined;
}

/** What shapes a merge of trees, outer or inner alike. */
export interface TreeMergeConfig {
  readonly labels: MergeLabels;
  readonly settings: Omit<ContentMergeSettings, 'renormalize'>;
  readonly renames: MergeRenameOverrides;
  readonly renormalize: boolean;
  /** `-X subtree`: the prefix to shift the other side and the ancestor by, once lined up with ours. */
  readonly subtreeShift: string | undefined;
}

interface FlatSides {
  readonly base: EscapedFlatTree | undefined;
  readonly ours: EscapedFlatTree;
  readonly theirs: EscapedFlatTree;
}

export interface TreeMerge {
  readonly merged: TreeMergeResult;
  readonly ours: EscapedFlatTree;
}

const flatOrUndefined = (
  ctx: Context,
  tree: ObjectId | undefined,
): Promise<EscapedFlatTree | undefined> =>
  tree === undefined ? Promise.resolve(undefined) : flattenEscapedTree(ctx, tree);

/** The sides flattened, the other side and the ancestor shifted onto ours when asked. */
const readSides = async (
  ctx: Context,
  sides: TreeMergeSides,
  subtreeShift: string | undefined,
): Promise<FlatSides> => {
  const [ours, theirs, base] = await Promise.all([
    flattenEscapedTree(ctx, sides.ours),
    flattenEscapedTree(ctx, sides.theirs),
    flatOrUndefined(ctx, sides.base),
  ]);
  if (subtreeShift === undefined) return { base, ours, theirs };
  const branch1 = { tree: sides.ours, flat: ours };
  const [shiftedTheirs, shiftedBase] = await Promise.all([
    shiftMergeSide(ctx, branch1, { tree: sides.theirs, flat: theirs }, subtreeShift),
    shiftMergeSide(ctx, branch1, { tree: sides.base, flat: base }, subtreeShift),
  ]);
  return { base: shiftedBase, ours, theirs: shiftedTheirs };
};

interface ContentMerge {
  readonly merger: ReturnType<typeof buildContentMerger>;
  readonly renormalize: RenormalizeSettings | undefined;
}

/** The content merger, under the attributes the three sides merge into when renormalizing. */
const contentMergeFor = (ctx: Context, config: TreeMergeConfig, flat: FlatSides): ContentMerge => {
  const renormalize = config.renormalize
    ? { attributes: renormalizeAttributeLookup(flat.base, flat.ours, flat.theirs) }
    : undefined;
  const settings =
    renormalize === undefined ? config.settings : { ...config.settings, renormalize };
  return { merger: buildContentMerger(ctx, config.labels, settings), renormalize };
};

/** Flatten, shift, detect renames, then merge: the pipeline both the outer and the inner merge run. */
export const mergeTreeSides = async (
  ctx: Context,
  sides: TreeMergeSides,
  config: TreeMergeConfig,
): Promise<TreeMerge> => {
  const flat = await readSides(ctx, sides, config.subtreeShift);
  const { base, ours, theirs } = flat;
  const { merger, renormalize } = contentMergeFor(ctx, config, flat);
  const detected = await detectMergeRenames(ctx, base, ours, theirs, config.renames);
  const renames = await mergeCollidingRenameSources(ctx, flat, detected, merger);
  const merged = await mergeEscapedTrees(
    base,
    ours,
    theirs,
    merger,
    config.labels,
    renames,
    config.settings.variant,
    renormalize && buildBlobUnchanged(ctx, renormalize),
  );
  return { merged, ours };
};
