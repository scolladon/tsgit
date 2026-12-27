import { encodeEscaped } from '../../../domain/objects/encoding.js';
import { deriveWorkingMode } from '../../../domain/objects/file-mode.js';
import type { FileMode, FilePath, ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { hashBlob } from '../../primitives/hash-blob.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';

interface RawFile {
  /** Spelled exactly: the comparison of plain entries reads a decoded path. */
  readonly path: FilePath;
  readonly id: ObjectId;
  readonly mode: FileMode;
}

/**
 * How the file at a raw path compares with a recorded one, byte for byte: no filter runs. A directory
 * there is no file, as git counts it.
 */
export const rawFileOnDisk = async (
  ctx: Context,
  workDir: string,
  { path, id, mode }: RawFile,
): Promise<'absent' | 'same' | 'other'> => {
  if (ctx.fs.holdsRawBytes !== true) return 'absent';
  const absPath = joinPath(workDir, path);
  const stat = await lstatIfReachable(ctx.fs, absPath);
  if (stat === undefined || stat.isDirectory) return 'absent';
  if (deriveWorkingMode(stat) !== mode) return 'other';
  const bytes = stat.isSymbolicLink
    ? encodeEscaped(await ctx.fs.readlink(absPath))
    : await ctx.fs.read(absPath);
  return (await hashBlob(ctx, bytes)) === id ? 'same' : 'other';
};
