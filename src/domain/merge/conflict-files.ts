import type { FileMode, FilePath, ObjectId } from '../objects/index.js';
import { type MergeConflict, type MergeOutcome, recordsOwnPaths } from './merge-types.js';

/** What a checkout of the merge result writes: a named blob, or bytes the domain cannot name. */
export type ConflictFile = Extract<MergeOutcome, { status: 'resolved-known' | 'resolved-merged' }>;

const knownFile = (path?: FilePath, id?: ObjectId, mode?: FileMode): ReadonlyArray<ConflictFile> =>
  path === undefined || id === undefined || mode === undefined
    ? []
    : [{ status: 'resolved-known', path, id, mode }];

/** The entries a conflict leaves in the merge result. */
export const conflictFiles = (conflict: MergeConflict): ReadonlyArray<ConflictFile> => {
  const { path, ourId, theirId, ourMode, theirMode, conflictContent: bytes } = conflict;
  if (recordsOwnPaths(conflict)) {
    return [
      ...knownFile(conflict.ourPath, ourId, ourMode),
      ...knownFile(conflict.theirPath, theirId, theirMode),
    ];
  }
  const mode = conflict.mergedMode ?? ourMode ?? theirMode;
  if (bytes !== undefined && mode !== undefined) {
    return [{ status: 'resolved-merged', path, bytes, mode }];
  }
  return knownFile(path, conflict.mergedId ?? ourId ?? theirId, mode);
};

/** A conflict that moves our file aside and puts nothing in its place. */
export const leavesNothingAtItsPath = (conflict: MergeConflict): boolean =>
  recordsOwnPaths(conflict) &&
  conflict.ourPath !== undefined &&
  !conflictFiles(conflict).some((file) => file.path === conflict.path);
