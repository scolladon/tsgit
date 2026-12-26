/**
 * Which ref names a backend has a path for. A port path is a string, and Node
 * writes an escaped byte as U+FFFD: the file of another ref, or the directory
 * of another worktree.
 */
import { unsupportedOperation } from '../../../domain/error.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { RefName } from '../../../domain/objects/object-id.js';
import { parseWorktreeRef, type WorktreeRefTarget } from '../../../domain/refs/per-worktree-ref.js';

export const hasLoosePath = (name: RefName): boolean => !hasEscapedBytes(name);

/** Refuses when one of `names` has no path; the refusal does not echo it. */
export const assertLoosePaths = (names: ReadonlyArray<RefName>): void => {
  if (names.every(hasLoosePath)) return;
  throw unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8');
};

/** Whether the store `target` selects has a path; the rest of the name needs one on files alone. */
export const hasStorePath = (target: WorktreeRefTarget): boolean =>
  target.kind !== 'other' || !hasEscapedBytes(target.id);

/** Refuses when the store of one of `names` has no path; the refusal does not echo it. */
export const assertStorePaths = (names: ReadonlyArray<RefName>): void => {
  if (names.map(parseWorktreeRef).every(hasStorePath)) return;
  throw unsupportedOperation(
    'write a ref of another worktree',
    'the worktree id holds a byte that is not UTF-8',
  );
};
