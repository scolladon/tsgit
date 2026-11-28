import type { RenameDetection } from '../../../domain/config/rename-detection.js';
import type { DiffChange, TreeDiff } from '../../../domain/diff/diff-change.js';
import type { SimilarityScore } from '../../../domain/diff/similarity.js';
import type { Context } from '../../../ports/context.js';
import { detectSimilarityRenames } from '../../primitives/detect-similarity-renames.js';

export interface StagedPairing {
  readonly mode: RenameDetection;
  readonly limit: number | undefined;
}

export const DEFAULT_PAIRING: StagedPairing = { mode: 'renames', limit: undefined };

/** What a dirty check pairs with: nothing, since pairing never changes whether a tree is clean. */
export const NO_PAIRING: StagedPairing = { mode: 'off', limit: undefined };

const PERCENT = 100;

/** git's `similarity_index`: the score as a whole percentage, rounded down. */
export const similarityPercent = ({ score, maxScore }: SimilarityScore): number =>
  Math.floor((score * PERCENT) / maxScore);

const hasPairingShape = (changes: ReadonlyArray<DiffChange>, mode: RenameDetection): boolean => {
  let adds = false;
  let deletes = false;
  let modifies = false;
  for (const change of changes) {
    adds ||= change.type === 'add';
    deletes ||= change.type === 'delete';
    modifies ||= change.type === 'modify';
  }
  if (mode === 'copies') return adds && (deletes || modifies);
  return adds && deletes;
};

/** git's status rename pass over the staged column; a diff with nothing to pair is returned as is, with no detector call. */
export const pairStagedRenames = (
  ctx: Context,
  staged: TreeDiff,
  { mode, limit }: StagedPairing,
): Promise<TreeDiff> => {
  if (mode === 'off' || !hasPairingShape(staged.changes, mode)) return Promise.resolve(staged);
  return detectSimilarityRenames(ctx, staged, {
    copies: mode === 'copies' ? 'on' : 'off',
    ...(limit !== undefined && { limit }),
  });
};
