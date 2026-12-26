/**
 * `--match` / `--exclude` filtering of a candidate ref by its short name with git's
 * wildmatch dialect (no pathname mode): `*` and `?` cross `/`, `[...]` is a
 * character class and `\x` escapes. With no include patterns every name is
 * included; an include must match for inclusion; any matching exclude drops the
 * name (exclusion wins).
 */
import { compileRefGlob } from '../refs/ref-glob.js';

export interface NameFilter {
  matches(name: string): boolean;
}

export const buildNameFilter = (
  include: ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
): NameFilter => {
  const includeMatchers = include.map(compileRefGlob);
  const excludeMatchers = exclude.map(compileRefGlob);
  return {
    matches(name: string): boolean {
      const included = includeMatchers.length === 0 || includeMatchers.some((m) => m(name));
      if (!included) return false;
      return !excludeMatchers.some((m) => m(name));
    },
  };
};

export const tagNameMatches = (
  name: string,
  include: ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
): boolean => buildNameFilter(include, exclude).matches(name);

/** The namespaces a pattern reaches; it is matched against the name below them. */
const MATCHED_NAMESPACES: ReadonlyArray<string> = ['refs/tags/', 'refs/heads/', 'refs/remotes/'];

/** Which refs `--match` / `--exclude` keep: with a pattern of either kind, none outside
 *  {@link MATCHED_NAMESPACES}, as git's `get_name` rules. */
export const refNameFilter = (
  include: ReadonlyArray<string>,
  exclude: ReadonlyArray<string>,
): ((ref: string) => boolean) => {
  if (include.length === 0 && exclude.length === 0) return () => true;
  const filter = buildNameFilter(include, exclude);
  return (ref) => {
    const namespace = MATCHED_NAMESPACES.find((prefix) => ref.startsWith(prefix));
    return namespace !== undefined && filter.matches(ref.slice(namespace.length));
  };
};
