import type { FilePath } from '../../../domain/objects/object-id.js';
import { normalizePathCopy } from '../../../domain/path/normalize-path-copy.js';
import { compilePathspec, matchesPathspec } from '../../../domain/pathspec/index.js';
import { hasGlobSpecial } from '../../../domain/pathspec/wildcard.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { getAllConfigValues } from '../../primitives/config-scoped-read.js';

const ACTIVE_PATHSPECS_KEY = 'submodule.active';
const DIRECTORY_SUFFIX = /\/$/;

/**
 * The `submodule.active` pathspecs, or `undefined` when git falls through to the url:
 * the key is unset, or one of its values is valueless and git's multi-value read fails.
 */
const activePathspecs = async (ctx: Context): Promise<ReadonlyArray<string> | undefined> => {
  const { values } = await getAllConfigValues({ ctx, key: ACTIVE_PATHSPECS_KEY });
  const patterns = values.flatMap(({ value }) => (value === null ? [] : [value]));
  if (patterns.length === 0 || patterns.length !== values.length) return undefined;
  return patterns;
};

/**
 * A pattern as git's `prefix_path` collapses it. git matches the gitlink as a directory,
 * so a literal `dir/` still names it, while a glob is matched against the bare path.
 */
const gitlinkPatterns = (pattern: string): ReadonlyArray<string> => {
  const normalized = normalizePathCopy(pattern);
  if (normalized === undefined) return [];
  if (hasGlobSpecial(normalized)) return [normalized];
  return [normalized.replace(DIRECTORY_SUFFIX, '')];
};

const matchesGitlink = (patterns: ReadonlyArray<string>, path: FilePath): boolean =>
  matchesPathspec(compilePathspec(patterns.flatMap(gitlinkPatterns)), path);

/**
 * git's `is_submodule_active`: `submodule.<name>.active`, else the `submodule.active`
 * pathspecs, else whether `submodule.<name>.url` is set.
 */
export const isSubmoduleActive = async (
  ctx: Context,
  name: string,
  path: FilePath,
): Promise<boolean> => {
  const own = (await readConfig(ctx)).submodule?.get(name);
  if (own?.active !== undefined) return own.active;
  const patterns = await activePathspecs(ctx);
  if (patterns !== undefined) return matchesGitlink(patterns, path);
  return own?.url !== undefined;
};
