import { emptyPathspec, pathspecOutsideRepo } from '../../../domain/commands/error.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { normalizePathCopy } from '../../../domain/path/normalize-path-copy.js';
import { compilePathspec } from '../../../domain/pathspec/index.js';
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

const SEPARATOR = '/';

/**
 * A pattern as git's `prefix_path` collapses it, or git's death on one it cannot place
 * inside the work tree. git matches the gitlink as a directory, so a literal `dir/` still
 * names it, while a glob is matched against the bare path.
 */
const gitlinkPattern = (pattern: string): string => {
  const normalized = pattern.startsWith(SEPARATOR) ? undefined : normalizePathCopy(pattern);
  if (normalized === undefined) throw pathspecOutsideRepo(pattern as FilePath);
  if (hasGlobSpecial(normalized)) return normalized;
  return normalized.replace(DIRECTORY_SUFFIX, '');
};

/** git's `parse_pathspec` reads every value for an empty one before it places any. */
const gitlinkPatterns = (patterns: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (patterns.includes('')) throw emptyPathspec();
  return patterns.map(gitlinkPattern);
};

/**
 * `compilePathspec` strips one leading `!` as an exclusion; git negates only through
 * `:!` magic, so each pattern gets one `!` to strip and keeps its own as a literal byte.
 */
const EXCLUSION_MARK = '!';

const matchesGitlink = (patterns: ReadonlyArray<string>, path: FilePath): boolean =>
  compilePathspec(gitlinkPatterns(patterns).map((pattern) => `${EXCLUSION_MARK}${pattern}`)).some(
    ({ compiled }) => compiled.test(path),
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
