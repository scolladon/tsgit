/** What a failed `init` or `clone` takes back, and how a clone holds its place. */
import { targetDirectoryNotEmpty } from '../../../domain/commands/error.js';
import { notADirectory } from '../../../domain/error.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import { encodeEscaped } from '../../../domain/objects/encoding.js';
import type { FilePath, RefName } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import { removeIfEmptyDirectory } from '../../primitives/internal/empty-directories.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { statOrUnreachable } from '../../primitives/internal/gitlink-head.js';

type Undo = () => Promise<void>;

const isEmptyDirectory = async (ctx: Context, dir: string): Promise<boolean> =>
  (await lstatIfReachable(ctx.fs, dir))?.isDirectory === true &&
  (await ctx.fs.readdir(dir)).length === 0;

const emptyAgain = async (ctx: Context, dir: string): Promise<void> => {
  for (const { name } of await ctx.fs.readdir(dir)) await ctx.fs.rmRecursive(`${dir}/${name}`);
};

/**
 * Looks at the git directory before anything is made there, and answers how to take back what is
 * made next. As in git, a directory that was missing goes and one that was empty is emptied. One
 * that held anything is left alone: a repository may stand in it, or below it.
 */
export const gitDirUndo = async (ctx: Context): Promise<Undo> => {
  const { gitDir } = ctx.layout;
  if ((await lstatIfReachable(ctx.fs, gitDir)) === undefined) {
    return () => ctx.fs.rmRecursive(gitDir);
  }
  if (await isEmptyDirectory(ctx, gitDir)) return () => emptyAgain(ctx, gitDir);
  return async () => undefined;
};

/** The refusal of a target that is taken. A bare clone's target is the git directory: it has no work tree to name. */
const occupied = ({ layout: { gitDir, workDir } }: Context): Error =>
  targetDirectoryNotEmpty((workDir ?? gitDir) as FilePath);

/** git clones into a git directory that is missing or empty, and asks no other what it holds. */
const standsEmpty = async (ctx: Context): Promise<boolean> => {
  const { gitDir } = ctx.layout;
  const standing = await statOrUnreachable(ctx, gitDir);
  if (standing === undefined) return false;
  if (!standing.isDirectory) throw notADirectory(gitDir as FilePath);
  if ((await ctx.fs.readdir(gitDir)).length > 0) throw occupied(ctx);
  return true;
};

/** As git, a clone takes back the directories it makes, except those above its target. */
const undoOnceHeld = async (ctx: Context): Promise<Undo> => {
  const { gitDir, workDir } = ctx.layout;
  if (await standsEmpty(ctx)) return () => emptyAgain(ctx, gitDir);
  if (workDir === undefined || (await lstatIfReachable(ctx.fs, workDir)) !== undefined) {
    return () => ctx.fs.rmRecursive(gitDir);
  }
  return async () => {
    await ctx.fs.rmRecursive(gitDir);
    await removeIfEmptyDirectory(ctx, workDir);
  };
};

/** Only one can create the file: whoever finds it there does not own the directory. */
const createHead = async (ctx: Context, branch: RefName): Promise<void> => {
  const text = encodeEscaped(`ref: refs/heads/${branch}\n`);
  try {
    await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/HEAD`, text);
  } catch (error) {
    throw errorDataCode(error) === 'FILE_EXISTS' ? occupied(ctx) : error;
  }
};

/**
 * Take the git directory for a clone before its peer is asked anything, and answer how to take
 * back what is made there. A `HEAD` alone makes no repository: a process that ends here leaves
 * what git passes over, refuses to clone into, and can `init`.
 */
export const holdGitDir = async (ctx: Context, branch: RefName): Promise<Undo> => {
  const undo = await undoOnceHeld(ctx);
  await createHead(ctx, branch);
  return undo;
};
