/**
 * Which ref names a backend has a path for. A raw byte of a name is an escape in
 * a port path, and only the file system knows whether it can name that byte: one
 * that cannot would open the file of another ref, or the directory of another
 * worktree.
 */
import { unsupportedOperation } from '../../../domain/error.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { RefName } from '../../../domain/objects/object-id.js';
import { parseWorktreeRef, type WorktreeRefTarget } from '../../../domain/refs/per-worktree-ref.js';
import type { FileSystem } from '../../../ports/file-system.js';

/** Whether `fs` has a path for `text`. */
export const hasPath = (fs: FileSystem, text: string): boolean =>
  !hasEscapedBytes(text) || fs.holdsRawBytes === true;

/** Refuses when one of `names` has no path on `fs`; the refusal does not echo it. */
export const assertLoosePaths = (fs: FileSystem, names: ReadonlyArray<RefName>): void => {
  if (names.every((name) => hasPath(fs, name))) return;
  throw unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8');
};

/** Whether the store `target` selects has a path on `fs`; the rest of the name needs one on files alone. */
export const hasStorePath = (fs: FileSystem, target: WorktreeRefTarget): boolean =>
  target.kind !== 'other' || hasPath(fs, target.id);

/** Refuses when the store of one of `names` has no path on `fs`; the refusal does not echo it. */
export const assertStorePaths = (fs: FileSystem, names: ReadonlyArray<RefName>): void => {
  if (names.every((name) => hasStorePath(fs, parseWorktreeRef(name)))) return;
  throw unsupportedOperation(
    'write a ref of another worktree',
    'the worktree id holds a byte that is not UTF-8',
  );
};
