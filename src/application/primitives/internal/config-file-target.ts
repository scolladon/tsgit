/** Which file a write of a config path goes to: git follows the links of the path to it. */
import { basename, dirname, fileNotFound } from '../../../domain/error.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfPresent } from './fs-probes.js';
import { gitPathSyntaxOf } from './git-path-syntax.js';
import { joinPath } from './join-working-tree-path.js';
import { probeOf, realPathOf } from './real-path.js';

/** git's `MAXDEPTH` when it resolves the path of a file to lock. */
const MAX_LINKS = 5;

/** The link's own text, resolved as the kernel does: `..` leaves a linked directory's target. */
const linkedPath = async (ctx: Context, link: string): Promise<string> => {
  const text = await ctx.fs.readlink(link);
  const spelled = gitPathSyntaxOf(ctx).isAbsolute(text) ? text : `${dirname(link)}/${text}`;
  const directory = await realPathOf(ctx, `${dirname(spelled)}/`);
  if (directory === undefined) throw fileNotFound(spelled);
  return joinPath(directory, basename(spelled));
};

/** Refuses a missing directory, which taking the lock would otherwise create. */
const inStandingDirectory = async (ctx: Context, path: string): Promise<string> => {
  const directory = `${dirname(path)}/`;
  await probeOf(ctx, directory).lstat(directory);
  return path;
};

const followLinks = async (ctx: Context, path: string, linksLeft: number): Promise<string> => {
  const stat = await lstatIfPresent(ctx.fs, path);
  if (stat === undefined) return inStandingDirectory(ctx, path);
  if (!stat.isSymbolicLink || linksLeft === 0) return path;
  return followLinks(ctx, await linkedPath(ctx, path), linksLeft - 1);
};

/** Past {@link MAX_LINKS} the link reached is the file, which the rename then replaces. */
export const configFileTarget = (ctx: Context, path: string): Promise<string> =>
  followLinks(ctx, path, MAX_LINKS);
