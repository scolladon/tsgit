const normalizeSeparators = (p: string): string => p.replace(/\\/g, '/');

/**
 * Containment check: `path` is inside `cwd` iff `path === cwd` OR
 * `path.startsWith(cwd + '/')`. Naive prefix check is sufficient when
 * `cwd` is absolute and normalized (no trailing separator, no `..`
 * components); the facade enforces these via `validateOptions` and
 * `defaultCwd`.
 *
 * Windows fix: callers may produce paths with a mix of `\` (Node's
 * `path.resolve` output) and `/` (template-string-built paths like
 * `${gitDir}/HEAD`). Normalize both sides to forward slash so the prefix
 * check compares like-with-like. POSIX paths are unaffected — they
 * already use `/`.
 */
export const isContainedIn = (path: string, cwd: string): boolean => {
  const a = normalizeSeparators(path);
  const b = normalizeSeparators(cwd);
  if (a === b) return true;
  const normalizedCwd = b.endsWith('/') ? b : `${b}/`;
  return a.startsWith(normalizedCwd);
};
