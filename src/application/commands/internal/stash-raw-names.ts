/**
 * What a stash cannot hold: a name that is not UTF-8 is neither saved from the work tree nor written
 * back to it, so a push that would save one or reset over one is refused.
 */
import type { EscapedFlatTree } from '../../../domain/diff/flat-tree.js';
import { isGitlink } from '../../../domain/diff/index.js';
import { unsupportedOperation } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPathKey,
  keyOfPath,
} from '../../../domain/git-index/index-path-key.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { FilePath } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { lstatIfReachable } from '../../primitives/internal/fs-probes.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { parentDirectory } from '../../primitives/internal/prune-emptied-directories.js';

const UNTRACKED_RAW = 'an untracked path holds a byte that is not UTF-8';
const REPLACED_RAW = 'a tracked path that holds a byte that is not UTF-8 would be replaced';

/** Whether a file no key of `tracked` names stands at `path` or beneath it; an empty directory holds none. */
const holdsUntrackedFile = async (
  ctx: Context,
  workDir: string,
  path: FilePath,
  tracked: ReadonlySet<IndexPathKey>,
): Promise<boolean> => {
  if (tracked.has(keyOfPath(path))) return false;
  const absPath = joinPath(workDir, path);
  if ((await lstatIfReachable(ctx.fs, absPath))?.isDirectory !== true) return true;
  for (const { name } of await ctx.fs.readdir(absPath)) {
    if (await holdsUntrackedFile(ctx, workDir, `${path}/${name}` as FilePath, tracked)) return true;
  }
  return false;
};

/** Refuses when saving the untracked files would have to save one of `rawPaths`, or what it holds. */
export const refuseUntrackedRaw = async (
  ctx: Context,
  workDir: string,
  rawPaths: ReadonlyArray<FilePath>,
  tracked: ReadonlySet<IndexPathKey>,
): Promise<void> => {
  for (const path of rawPaths) {
    if (await holdsUntrackedFile(ctx, workDir, path, tracked)) {
      throw unsupportedOperation('stash', UNTRACKED_RAW);
    }
  }
};

const isBeneathOneOf = (files: ReadonlySet<string>, path: string): boolean => {
  for (let dir = parentDirectory(path as FilePath); dir !== ''; dir = parentDirectory(dir)) {
    if (files.has(dir)) return true;
  }
  return false;
};

/**
 * Refuses when a tracked raw file stands below a directory that the index or `head` holds as a file:
 * the reset puts that file there, and nothing saved what the raw one held.
 */
export const refuseReplacedRaw = async (
  ctx: Context,
  workDir: string,
  entries: ReadonlyArray<IndexEntry>,
  head: EscapedFlatTree | undefined,
): Promise<void> => {
  // Without a staged change the index and HEAD hold the same paths, and neither replaces the other.
  if (head === undefined || ctx.fs.holdsRawBytes !== true) return;
  const paths = new Set<FilePath>([...entries.map(escapedPathOf), ...head.entries.keys()]);
  const files = new Set<string>([
    ...entries.filter(({ mode }) => !isGitlink(mode)).map(escapedPathOf),
    ...[...head.entries].filter(([, { mode }]) => !isGitlink(mode)).map(([path]) => path),
  ]);
  for (const path of paths) {
    if (!hasEscapedBytes(path) || !isBeneathOneOf(files, path)) continue;
    if ((await lstatIfReachable(ctx.fs, joinPath(workDir, path))) === undefined) continue;
    throw unsupportedOperation('stash', REPLACED_RAW);
  }
};
