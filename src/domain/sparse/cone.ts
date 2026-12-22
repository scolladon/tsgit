import { invalidOption } from '../commands/error.js';
import type { FilePath } from '../objects/object-id.js';
import { asciiLower } from '../pretty/ascii.js';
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
  // Stryker disable next-line ArithmeticOperator: equivalent — starting `count` at `length + 1` only prepends `dir` itself (`slice(0, count > length)` returns the whole array), which the sole caller `buildConeSpec` already filters via `recursive.has`.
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

/**
 * Build a cone spec from the user's directory list. `R` (recursive) is the
 * normalised directories; `P` (parents) is every proper ancestor of an `R`
 * directory that is not itself in `R`.
 */
export const buildConeSpec = (dirs: ReadonlyArray<string>): ConeSpec => {
  const recursive = new Set(dirs.map(normalizeConeDir));
  const parents = new Set<string>();
  for (const dir of recursive) {
    for (const ancestor of properAncestors(dir)) {
      if (!recursive.has(ancestor)) parents.add(ancestor);
    }
  }
  return { mode: 'cone', recursive, parents };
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
 * then every dir in `sort(P union R)` — a parent dir emits its `/d/` line
 * plus the negated wildcard line, a recursive dir emits only `/d/`.
 */
export const serializeCone = (spec: ConeSpec): string => {
  const all = [...spec.parents, ...spec.recursive].sort();
  let body = '';
  for (const dir of all) {
    body += `/${dir}/\n`;
    if (spec.parents.has(dir)) body += `!/${dir}/*/\n`;
  }
  return CONE_HEADER + body;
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
