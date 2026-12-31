/**
 * What the kernel refuses of a path that git's own walk, name by name, lets through: a text too
 * long, more links in one lookup than the host follows.
 */
import { TsgitError } from '../../../domain/error.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import { encodeEscaped } from '../../../domain/objects/encoding.js';
import type { Context } from '../../../ports/context.js';
import type { FileSystem } from '../../../ports/file-system.js';
import { joinedPath } from './alternate-chain.js';
import { gitPathSyntaxOf } from './git-path-syntax.js';
import { probeOf, realPathOf } from './real-path.js';

const CLIMB = '..';
/** Asked for below a directory, it needs the right to search it, as a climb out of it does. */
const ITSELF = '.';

/** Whether the host takes a path as long as `text`: `directory`, which exists, is asked for under as many bytes. */
export const takesPathAsLongAs = async (
  fs: FileSystem,
  directory: string,
  text: string,
): Promise<boolean> => {
  const padding = encodeEscaped(text).length - encodeEscaped(directory).length;
  if (padding <= 0) return true;
  try {
    await fs.stat(`${directory}${'/'.repeat(padding)}`);
    return true;
  } catch (error) {
    if (errorDataCode(error) === 'PATH_TOO_LONG') return false;
    throw error;
  }
};

/** Whether the host opens `path`, every link on the way followed: any refusal of its says no. */
export const isOpened = async (ctx: Context, path: string): Promise<boolean> => {
  try {
    await probeOf(ctx, path).stat(path);
    return true;
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return false;
  }
};

/** `names` cut after each run of `..`: the kernel opens what stands before a run on its own. */
const stretchesOf = (names: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
  const starts = names.flatMap((name, at) =>
    name !== CLIMB && names[at - 1] === CLIMB ? [at] : [],
  );
  return [0, ...starts].map((start, index) => names.slice(start, starts[index]));
};

/**
 * Whether the host opens `absolute` as it is spelled. An adapter takes a `..` as text, so the
 * path is asked for stretch by stretch, each from the real place the one before it leads to.
 */
export const isOpenedAsSpelled = async (ctx: Context, absolute: string): Promise<boolean> => {
  const syntax = gitPathSyntaxOf(ctx);
  const { root, rest } = syntax.splitRoot(absolute);
  let place = root;
  for (const stretch of stretchesOf(syntax.components(rest))) {
    const named = stretch.filter((name) => name !== CLIMB);
    if (!(await isOpened(ctx, joinedPath(place, [...named, ITSELF])))) return false;
    const next = await realPathOf(ctx, joinedPath(place, stretch));
    if (next === undefined) return false;
    place = next;
  }
  return true;
};
