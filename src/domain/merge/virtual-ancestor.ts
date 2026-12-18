import { kindOf } from '../diff/mode-kind.js';
import type { FileMode, FilePath, ObjectId } from '../objects/index.js';
import type { ConflictType, MergeConflict, MergeOutcome, TreeMergeResult } from './merge-types.js';

/** One entry of the virtual merge base: a blob already stored, or bytes still to write. */
export type VirtualLeaf =
  | { readonly path: FilePath; readonly mode: FileMode; readonly id: ObjectId }
  | { readonly path: FilePath; readonly mode: FileMode; readonly bytes: Uint8Array };

type Settler = (conflict: MergeConflict) => VirtualLeaf | undefined;

const idLeaf = (
  path: FilePath,
  mode: FileMode | undefined,
  id: ObjectId | undefined,
): VirtualLeaf | undefined =>
  mode === undefined || id === undefined ? undefined : { path, mode, id };

const bytesLeaf = (
  path: FilePath,
  mode: FileMode | undefined,
  bytes: Uint8Array | undefined,
): VirtualLeaf | undefined =>
  mode === undefined || bytes === undefined ? undefined : { path, mode, bytes };

/** Git's virtual base keeps the merged content, marker lines included, with branch 1's mode. */
const settleMarked: Settler = (conflict) => {
  const mode = conflict.mergedMode ?? conflict.ourMode;
  return (
    bytesLeaf(conflict.path, mode, conflict.conflictContent) ??
    idLeaf(conflict.path, mode, conflict.mergedId ?? conflict.ourId)
  );
};

const settleBase: Settler = (conflict) => idLeaf(conflict.path, conflict.baseMode, conflict.baseId);

/** Two symlinks or gitlinks have no content to merge: git falls back to the base, or to nothing without one. */
const settleContent: Settler = (conflict) => {
  const isFile = conflict.ourMode === undefined || kindOf(conflict.ourMode) === 'file';
  return isFile ? settleMarked(conflict) : settleBase(conflict);
};

/** Git parks the base entry, not the file side's, at the path the file moved aside to. */
const settleFileDirectory: Settler = (conflict) => {
  const movedPath = conflict.theirPath ?? conflict.ourPath ?? conflict.path;
  if (conflict.baseId !== undefined) return idLeaf(movedPath, conflict.baseMode, conflict.baseId);
  const held = bytesLeaf(
    movedPath,
    conflict.ourPath === undefined ? conflict.theirMode : conflict.ourMode,
    conflict.conflictContent,
  );
  if (held !== undefined) return held;
  return conflict.theirPath === undefined
    ? idLeaf(movedPath, conflict.ourMode, conflict.ourId)
    : idLeaf(movedPath, conflict.theirMode, conflict.theirId);
};

const settleRenameRename: Settler = (conflict) => {
  const staged = conflict.ourId === undefined ? conflict.theirMode : conflict.ourMode;
  return (
    idLeaf(conflict.path, conflict.mergedMode, conflict.mergedId) ??
    bytesLeaf(conflict.path, staged, conflict.conflictContent) ??
    idLeaf(conflict.path, staged, conflict.ourId ?? conflict.theirId)
  );
};

/** A path conflict that settled clean keeps its merged blob; a forced one has none and gives its base. */
const settleRenameDelete: Settler = (conflict) =>
  idLeaf(conflict.path, conflict.mergedMode, conflict.mergedId) ??
  bytesLeaf(conflict.path, conflict.mergedMode, conflict.conflictContent) ??
  settleBase(conflict);

const SETTLERS: Readonly<Record<ConflictType, Settler>> = {
  content: settleContent,
  'add-add': settleContent,
  'file-location': settleMarked,
  'modify-delete': settleBase,
  gitlink: settleBase,
  'type-change': settleBase,
  'distinct-types': settleBase,
  binary: settleBase,
  'file-directory': settleFileDirectory,
  'rename-delete': settleRenameDelete,
  'rename-rename': settleRenameRename,
};

const settleOutcome = (outcome: MergeOutcome): VirtualLeaf | undefined => {
  switch (outcome.status) {
    case 'unchanged':
    case 'resolved-known':
      return { path: outcome.path, mode: outcome.mode, id: outcome.id };
    case 'resolved-merged':
      return { path: outcome.path, mode: outcome.mode, bytes: outcome.bytes };
    case 'resolved-deleted':
      return undefined;
    case 'conflict':
      return SETTLERS[outcome.conflict.type](outcome.conflict);
  }
};

/** The tree git's inner merge hands to the outer one: every conflict settled to one entry or none. */
export const settleVirtualAncestor = (result: TreeMergeResult): ReadonlyArray<VirtualLeaf> =>
  result.outcomes.flatMap((outcome) => settleOutcome(outcome) ?? []);
