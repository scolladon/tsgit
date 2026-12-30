/** What a failed `init` or `clone` takes back. */
import type { Context } from '../../../ports/context.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';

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
export const gitDirUndo = async (ctx: Context): Promise<() => Promise<void>> => {
  const { gitDir } = ctx.layout;
  if ((await lstatIfReachable(ctx.fs, gitDir)) === undefined) {
    return () => ctx.fs.rmRecursive(gitDir);
  }
  if (await isEmptyDirectory(ctx, gitDir)) return () => emptyAgain(ctx, gitDir);
  return async () => undefined;
};
