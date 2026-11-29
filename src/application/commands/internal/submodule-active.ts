import type { FilePath } from '../../../domain/objects/object-id.js';
import { compilePathspec, matchesPathspec } from '../../../domain/pathspec/index.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { getAllConfigValues } from '../../primitives/config-scoped-read.js';

const ACTIVE_PATHSPECS_KEY = 'submodule.active';
const DIRECTORY_SUFFIX = /\/+$/;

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

/** git matches the gitlink as a directory, so a trailing `/` still names it. */
const matchesGitlink = (patterns: ReadonlyArray<string>, path: FilePath): boolean =>
  matchesPathspec(
    compilePathspec(patterns.map((pattern) => pattern.replace(DIRECTORY_SUFFIX, ''))),
    path,
  );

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
