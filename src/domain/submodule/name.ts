const DRIVE_LETTER_PREFIX = /^[A-Za-z]:/;
const NUL = '\0';

/**
 * Reject submodule names that could escape the repository when joined into
 * `${gitDir}/modules/<name>` or carry bytes the FS layer mishandles: empty,
 * `.`/`..`, any `.`/`..`/empty path segment, backslash, absolute (POSIX-style
 * or drive-prefixed), leading `-` or NUL. Mirrors git's `submodule-config`
 * name validation (CVE-2018-17456 lineage) plus the NUL guard
 * `submodule-config.c` carries for path-safety on FS calls. Every other control
 * character is part of the name, as in git.
 *
 * Returns `true` for known-unsafe names. A `false` return does NOT mean
 * "trusted" — callers must still apply containment via the bounded FS.
 */
export const isUnsafeSubmoduleName = (name: string): boolean => {
  // `name === ''` and `name.startsWith('/')` are subsumed by the segment loop
  // below: `''.split('/')` is `['']` (empty segment) and `'/x'.split('/')` is
  // `['', 'x']` (leading empty segment) — both trigger the empty-segment rule.
  if (name.startsWith('-')) return true;
  if (name.includes('\\')) return true;
  if (name.includes(NUL)) return true;
  if (DRIVE_LETTER_PREFIX.test(name)) return true;
  for (const segment of name.split('/')) {
    if (segment === '') return true;
    if (segment === '.') return true;
    if (segment === '..') return true;
  }
  return false;
};
