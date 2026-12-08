import type { FlatTreeEntry } from '../../../domain/diff/flat-tree.js';
import { conflictedPaths } from '../../../domain/diff/index.js';
import { type ConflictFile, conflictFiles } from '../../../domain/merge/conflict-files.js';
import type { MergeConflict } from '../../../domain/merge/index.js';
import type { FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { serializeAndHash } from './serialize-and-hash.js';

/** A merged blob is named without being written: writing it would probe the object store. */
const idOfFile = async (ctx: Context, file: ConflictFile): Promise<ObjectId> => {
  if (file.status === 'resolved-known') return file.id;
  const blob = { type: 'blob', content: file.bytes, id: '' as ObjectId } as const;
  return (await serializeAndHash(ctx, blob)).id;
};

const isKept = async (
  ctx: Context,
  file: ConflictFile | undefined,
  ourEntry: FlatTreeEntry | undefined,
): Promise<boolean> => {
  if (file === undefined || ourEntry === undefined) return file === ourEntry;
  if (file.mode !== ourEntry.mode) return false;
  return (await idOfFile(ctx, file)) === ourEntry.id;
};

const keptPathsOf = async (
  ctx: Context,
  conflict: MergeConflict,
  ours: ReadonlyMap<FilePath, FlatTreeEntry>,
): Promise<ReadonlyArray<FilePath>> => {
  const files = conflictFiles(conflict);
  const paths = [...conflictedPaths(conflict)];
  const verdicts = await Promise.all(
    paths.map((path) =>
      isKept(
        ctx,
        files.find((file) => file.path === path),
        ours.get(path),
      ),
    ),
  );
  return paths.filter((_, position) => verdicts[position]);
};

/** The conflicted paths whose merge result is the entry ours' tree already holds: git's checkout sees no change there. */
export const pathsKeptAsOurs = async (
  ctx: Context,
  conflicts: ReadonlyArray<MergeConflict>,
  ours: ReadonlyMap<FilePath, FlatTreeEntry>,
): Promise<ReadonlySet<FilePath>> => {
  const perConflict = await Promise.all(
    conflicts.map((conflict) => keptPathsOf(ctx, conflict, ours)),
  );
  return new Set(perConflict.flat());
};
