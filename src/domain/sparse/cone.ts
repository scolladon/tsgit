import { invalidOption } from '../commands/error.js';
import type { FilePath } from '../objects/object-id.js';
import { asciiLower } from '../pretty/ascii.js';
import { compareRefNames } from '../refs/ref-name-order.js';
import type { SparseMatcher, SparseMatchOptions, SparseSpec } from './sparse-pattern.js';

type ConeSpec = Extract<SparseSpec, { mode: 'cone' }>;

/**
 * Non-empty proper ancestor directory paths of `dir`, deepest first.
 * `properAncestors('a/b/c') = ['a/b', 'a']`. The repository root (`''`) is
 * deliberately excluded — `coneMatcher` handles root files separately.
 */
const properAncestors = (dir: string): ReadonlyArray<string> => {
  const segments = dir.split('/');
  const ancestors: string[] = [];
  for (let count = segments.length - 1; count > 0; count -= 1) {
    ancestors.push(segments.slice(0, count).join('/'));
  }
  return ancestors;
};

/**
 * Normalise a user-supplied cone directory: POSIX separators, strip leading
 * and trailing `/`. Rejects `.`/`..`/empty segments and the glob
 * metacharacters `*`/`?` — a cone input is a directory, not a pattern. A
 * directory that normalises to the empty string splits to a single empty
 * segment, so the empty-segment guard rejects it.
 */
const normalizeConeDir = (raw: string): string => {
  const posix = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  for (const segment of posix.split('/')) {
    rejectBadSegment(segment, raw);
  }
  return posix;
};

const rejectBadSegment = (segment: string, raw: string): void => {
  // Clamp the reflected directory name: a pathologically long input must not
  // amplify into a megabyte-sized error payload when the caller logs the error.
  const shown = raw.slice(0, 128);
  if (segment === '' || segment === '.' || segment === '..') {
    throw invalidOption('patterns', `cone directory has an invalid segment: ${shown}`);
  }
  if (segment.includes('*') || segment.includes('?')) {
    throw invalidOption(
      'patterns',
      `cone directory must not contain glob metacharacters: ${shown}`,
    );
  }
  // A newline/NUL in a cone directory would corrupt the serialised pattern
  // file — `serializeCone` emits one directory per line.
  if (/[\n\r\0]/.test(segment)) {
    throw invalidOption('patterns', `cone directory must not contain control characters: ${shown}`);
  }
};

/** The cone directories a user's arguments name, in the order given. */
export const normalizeConeDirs = (dirs: ReadonlyArray<string>): ReadonlyArray<string> =>
  dirs.map(normalizeConeDir);

const sameCase = (dir: string): string => dir;

/** Each proper ancestor of `dirs` once under `keyOf`, in its first spelling. */
const firstSpelledAncestors = (
  dirs: ReadonlyArray<string>,
  keyOf: (dir: string) => string,
): ReadonlyArray<string> => {
  const spellings = new Map<string, string>();
  for (const ancestor of dirs.flatMap(properAncestors)) {
    const key = keyOf(ancestor);
    if (!spellings.has(key)) spellings.set(key, ancestor);
  }
  return [...spellings.values()];
};

/**
 * Build a cone spec from normalized directories. As git does, a directory with
 * a proper ancestor in the list is dropped, for that ancestor covers it, and
 * the parents are the ancestors no listed directory covers. With `ignoreCase`
 * the coverage folds ASCII case and a parent keeps its first spelling, but two
 * spellings of one listed directory both stay.
 */
export const buildConeSpec = (
  dirs: ReadonlyArray<string>,
  options: SparseMatchOptions = {},
): ConeSpec => {
  const keyOf = options.ignoreCase === true ? asciiLower : sameCase;
  const listed = new Set(dirs.map(keyOf));
  const isListed = (dir: string): boolean => listed.has(keyOf(dir));
  const isUncovered = (dir: string): boolean => !properAncestors(dir).some(isListed);
  const parents = firstSpelledAncestors(dirs, keyOf).filter(
    (dir) => !isListed(dir) && isUncovered(dir),
  );
  return {
    mode: 'cone',
    recursive: new Set(dirs.filter(isUncovered)),
    parents: new Set(parents),
  };
};

/** Directory portion of a path; `''` for a root-level file. */
const dirname = (path: string): string => {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
};

const inCone = (
  parents: ReadonlySet<string>,
  recursive: ReadonlySet<string>,
  dir: string,
): boolean => {
  if (dir === '') return true;
  if (parents.has(dir)) return true;
  let ancestor = dir;
  while (true) {
    if (recursive.has(ancestor)) return true;
    const slash = ancestor.lastIndexOf('/');
    if (slash === -1) return false;
    ancestor = ancestor.slice(0, slash);
  }
};

const foldAll = (dirs: ReadonlySet<string>): ReadonlySet<string> =>
  new Set([...dirs].map(asciiLower));

/**
 * Build a matcher for a cone spec. A path is included iff its parent
 * directory is the root, OR is a parent dir, OR is under a recursive dir.
 *
 * The membership test is an in-place prefix walk — from the path's parent
 * directory it walks up via `lastIndexOf('/')` (the matcher runs once per
 * target entry in `materializeTree`'s hot path). The exact matcher allocates
 * nothing per call; with `ignoreCase` the sets are folded once at build time
 * and each call allocates one lowercased directory.
 */
export const coneMatcher = (spec: ConeSpec, options: SparseMatchOptions = {}): SparseMatcher => {
  if (options.ignoreCase !== true) {
    return (path: FilePath): boolean => inCone(spec.parents, spec.recursive, dirname(path));
  }
  const parents = foldAll(spec.parents);
  const recursive = foldAll(spec.recursive);
  return (path: FilePath): boolean => inCone(parents, recursive, asciiLower(dirname(path)));
};

/** Whether the cone holds a directory: the rule `coneMatcher` applies to a file's parent directory. */
export const coneDirectoryMatcher = (
  spec: ConeSpec,
  options: SparseMatchOptions = {},
): ((directory: string) => boolean) => {
  if (options.ignoreCase !== true) {
    return (directory) => inCone(spec.parents, spec.recursive, directory);
  }
  const parents = foldAll(spec.parents);
  const recursive = foldAll(spec.recursive);
  return (directory) => inCone(parents, recursive, asciiLower(directory));
};

const CONE_HEADER = '/*\n!/*/\n';

/**
 * Serialize a cone spec into git's exact cone-file shape: the header pair,
 * then the parents, each as its `/d/` line and the negated wildcard line, then
 * the recursive directories as `/d/`. Each list is in git's byte order.
 */
export const serializeCone = (spec: ConeSpec): string => {
  const parents = [...spec.parents].sort(compareRefNames).map((dir) => `/${dir}/\n!/${dir}/*/\n`);
  const recursive = [...spec.recursive].sort(compareRefNames).map((dir) => `/${dir}/\n`);
  return [CONE_HEADER, ...parents, ...recursive].join('');
};

/**
 * Recognise git's cone-file grammar back into a cone spec. Returns
 * `undefined` for any text that is not exactly cone-shaped — the caller then
 * falls back to non-cone matching of the same text.
 */
export const parseCone = (text: string): ConeSpec | undefined => {
  // A CRLF-terminated file leaves a trailing `\r` on every line; strip it
  // before the cone-grammar checks so a valid cone file is not misclassified.
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines[0] !== '/*' || lines[1] !== '!/*/') return undefined;
  const recursive = new Set<string>();
  const parents = new Set<string>();
  let index = 2;
  while (index < lines.length) {
    const line = lines[index] as string;
    if (line === '') {
      index += 1;
      continue;
    }
    const dir = parseConeDirLine(line);
    if (dir === undefined) return undefined;
    index += 1;
    if (lines[index] === `!/${dir}/*/`) {
      parents.add(dir);
      index += 1;
    } else {
      recursive.add(dir);
    }
  }
  return { mode: 'cone', recursive, parents };
};

/** Extract `<d>` from a `/<d>/` line, or `undefined` when it is not one. */
const parseConeDirLine = (line: string): string | undefined => {
  if (!line.startsWith('/') || !line.endsWith('/')) return undefined;
  const inner = line.slice(1, -1);
  if (inner === '' || inner.startsWith('!')) return undefined;
  return inner;
};
