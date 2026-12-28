import { type SparseDirectoryFault, sparseDirectoryInvalid } from '../commands/error.js';
import { stripTrailingSpaces } from '../ignore/parse-gitignore.js';
import type { FilePath } from '../objects/object-id.js';
import { normalizePathCopy } from '../path/normalize-path-copy.js';
import { asciiLower } from '../pretty/ascii.js';
import { compareRefNames } from '../refs/ref-name-order.js';
import type { SparseMatcher, SparseMatchOptions, SparseSpec } from './sparse-pattern.js';

type ConeSpec = Extract<SparseSpec, { mode: 'cone' }>;

const NEGATION = '!';

const GLOB_CHARACTER = /[*?[\]]/;

const patternFaultOf = (dir: string): SparseDirectoryFault | undefined => {
  if (dir.startsWith('/')) return 'leading-slash';
  if (dir.startsWith(NEGATION)) return 'leading-exclamation-mark';
  return GLOB_CHARACTER.test(dir) ? 'glob-character' : undefined;
};

/**
 * Refuse what git refuses as a cone directory, judging each argument as given.
 * git looks at the characters of every argument before it looks one up in the
 * index, so a pattern is refused ahead of a tracked path that stands before it.
 */
export const assertConeArguments = (
  dirs: ReadonlyArray<string>,
  isTracked: (dir: string) => boolean,
): void => {
  for (const dir of dirs) {
    const fault = patternFaultOf(dir);
    if (fault !== undefined) throw sparseDirectoryInvalid(dir, fault);
  }
  const tracked = dirs.find(isTracked);
  if (tracked !== undefined) throw sparseDirectoryInvalid(tracked, 'tracked-path');
};

/** git's `isspace`: a vertical tab, a form feed and a no-break space belong to the name. */
const GIT_WHITESPACE = ' \t\r\n';

/** The text without the white space at its ends: a scan, since a regex is quadratic on a long inner run. */
const trimGitWhitespace = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (start < end && GIT_WHITESPACE.includes(text.charAt(start))) start += 1;
  while (end > start && GIT_WHITESPACE.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
};

const NUL = '\0';

/** The directory one argument names, from the root of the repository; empty for the root itself. */
const normalizeConeDir = (raw: string, windowsPathSyntax: boolean): string => {
  if (raw.includes(NUL)) throw sparseDirectoryInvalid(raw, 'nul-byte');
  const trimmed = trimGitWhitespace(raw);
  const resolved = normalizePathCopy(windowsPathSyntax ? trimmed.replaceAll('\\', '/') : trimmed);
  if (resolved === undefined) throw sparseDirectoryInvalid(raw, 'outside-repository');
  return resolved.replace(/\/$/, '');
};

/**
 * The cone directories a user's arguments name, in the order given. As git
 * does, white space at both ends is cut, then the path is resolved; an argument
 * that names the root is left out, for every cone holds the root files. An
 * argument that climbs out of the repository is refused, and so is a NUL, which
 * no git command line can hold and which would cut the line of the pattern file.
 * With `windowsPathSyntax` a backslash is a separator, elsewhere it is a
 * character of the name.
 */
export const normalizeConeDirs = (
  dirs: ReadonlyArray<string>,
  options: { readonly windowsPathSyntax?: boolean } = {},
): ReadonlyArray<string> =>
  dirs
    .map((dir) => normalizeConeDir(dir, options.windowsPathSyntax === true))
    .filter((dir) => dir !== '');

const sameCase = (dir: string): string => dir;

/**
 * The proper ancestors of `dir`, shallowest first and the root left out:
 * `a/b/c` gives `a`, then `a/b`. Each is cut only when it is asked for, so a
 * walk that stops early never pays for a deep path.
 */
function* ancestorsOf(dir: string): Generator<string> {
  for (let slash = dir.indexOf('/'); slash !== -1; slash = dir.indexOf('/', slash + 1)) {
    yield dir.slice(0, slash);
  }
}

/** What the directories read so far give; local to one build. */
interface ConeCoverage {
  readonly keyOf: (dir: string) => string;
  readonly listed: ReadonlySet<string>;
  /** Under each key, the first spelling met. */
  readonly parents: Map<string, string>;
}

/**
 * Take the parents one directory gives; `false` when a listed directory stands
 * above it and covers it. The ancestors met before that one are parents all the
 * same: nothing listed is above them.
 */
const takeParents = ({ keyOf, listed, parents }: ConeCoverage, dir: string): boolean => {
  for (const ancestor of ancestorsOf(dir)) {
    const key = keyOf(ancestor);
    if (listed.has(key)) return false;
    if (!parents.has(key)) parents.set(key, ancestor);
  }
  return true;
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
  const coverage: ConeCoverage = { keyOf, listed: new Set(dirs.map(keyOf)), parents: new Map() };
  const recursive = new Set(dirs.filter((dir) => takeParents(coverage, dir)));
  return { mode: 'cone', recursive, parents: new Set(coverage.parents.values()) };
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

const everything = (): boolean => true;

/**
 * Build a matcher for a cone spec. A path is included iff its parent
 * directory is the root, OR is a parent dir, OR is under a recursive dir. A
 * `full` spec includes every path, which is settled once, at build time.
 *
 * The membership test is an in-place prefix walk — from the path's parent
 * directory it walks up via `lastIndexOf('/')` (the matcher runs once per
 * target entry in `materializeTree`'s hot path). The exact matcher allocates
 * nothing per call; with `ignoreCase` the sets are folded once at build time
 * and each call allocates one lowercased directory.
 */
export const coneMatcher = (spec: ConeSpec, options: SparseMatchOptions = {}): SparseMatcher => {
  if (spec.full === true) return everything;
  if (options.ignoreCase !== true) {
    return (path: FilePath): boolean => inCone(spec.parents, spec.recursive, dirname(path));
  }
  const parents = foldAll(spec.parents);
  const recursive = foldAll(spec.recursive);
  return (path: FilePath): boolean => inCone(parents, recursive, asciiLower(dirname(path)));
};

/** Whether the cone holds a directory: the rule `coneMatcher` applies to a file's parent directory, `full` included. */
export const coneDirectoryMatcher = (
  spec: ConeSpec,
  options: SparseMatchOptions = {},
): ((directory: string) => boolean) => {
  if (spec.full === true) return everything;
  if (options.ignoreCase !== true) {
    return (directory) => inCone(spec.parents, spec.recursive, directory);
  }
  const parents = foldAll(spec.parents);
  const recursive = foldAll(spec.recursive);
  return (directory) => inCone(parents, recursive, asciiLower(directory));
};

const ROOT_LINE = '/*';
const NEGATED_ROOT_LINE = '!/*/';
const CONE_HEADER = `${ROOT_LINE}\n${NEGATED_ROOT_LINE}\n`;

/** Put a backslash before what git reads as a glob; `]` alone opens nothing and stays bare. */
const escapeConeDir = (dir: string): string => dir.replace(/[*?[\\]/g, '\\$&');

const writtenNames = (dirs: ReadonlySet<string>): ReadonlyArray<string> =>
  [...dirs].sort(compareRefNames).map(escapeConeDir);

/**
 * Serialize a cone spec into git's exact cone-file shape: the header pair,
 * then the parents, each as its `/d/` line and the negated wildcard line, then
 * the recursive directories as `/d/`. Each list is in git's byte order of the
 * plain names, and each name is escaped after the sort. `full` is not written.
 */
export const serializeCone = (spec: ConeSpec): string => {
  const parents = writtenNames(spec.parents).map((dir) => `/${dir}/\n!/${dir}/*/\n`);
  const recursive = writtenNames(spec.recursive).map((dir) => `/${dir}/\n`);
  return [CONE_HEADER, ...parents, ...recursive].join('');
};

const COMMENT_MARK = '#';
const CHILDREN = '/*';

/**
 * What makes a pattern no directory name: a glob character the character right
 * before it does not escape, or a backslash that escapes no such character.
 * git looks one character back only, so the bracket of `\\[` counts as escaped.
 */
const NOT_A_DIRECTORY = /[^\\](?:[*?[]|\\(?![*?[\\]))/;

/** What each line of a cone file read so far adds up to; local to one parse. */
interface ConeDraft {
  /** The name git compares: the directory itself, or its lower case. */
  readonly keyOf: (dir: string) => string;
  /** Under each key, one spelling per line: git counts a repeated directory. */
  readonly recursive: Map<string, string[]>;
  readonly parents: Map<string, string>;
  full: boolean;
}

/** The lines git keeps: an empty line or a comment is skipped before anything is cut from it. */
const coneLines = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith(COMMENT_MARK))
    .map((line) => stripTrailingSpaces(beforeNul(line.replace(/\r$/, ''))));

const beforeNul = (line: string): string => {
  const end = line.indexOf(NUL);
  return end === -1 ? line : line.slice(0, end);
};

/** Undo the escapes, then cut a final wildcard: in git's order, so an escaped star is cut as well. */
const unescapeConePath = (pattern: string): string => {
  const plain = pattern.replace(/\\(.)/g, '$1');
  const isBelow = plain.length > CHILDREN.length && plain.endsWith(CHILDREN);
  return plain.slice(1, isBelow ? -CHILDREN.length : undefined);
};

const isDirectoryPattern = (pattern: string): boolean => {
  if (pattern === '/' || !pattern.startsWith('/')) return false;
  const judged = pattern.endsWith(CHILDREN) ? pattern.slice(0, -1) : pattern;
  return !NOT_A_DIRECTORY.test(judged);
};

/** Take one line into the draft; `false` when the line is not of a cone file. */
const readConeLine = (draft: ConeDraft, line: string): boolean => {
  if (line === ROOT_LINE || line === NEGATED_ROOT_LINE) {
    draft.full = line === ROOT_LINE;
    return true;
  }
  const negated = line.startsWith(NEGATION);
  const pattern = line.slice(negated ? NEGATION.length : 0, -1);
  if (!line.endsWith('/') || !isDirectoryPattern(pattern)) return false;
  const dir = unescapeConePath(pattern);
  const isParentLine = pattern.length > CHILDREN.length && pattern.endsWith(CHILDREN);
  if (isParentLine) return negated && turnIntoParent(draft, dir);
  return !negated && addDirectory(draft, dir);
};

const addDirectory = ({ keyOf, recursive, parents }: ConeDraft, dir: string): boolean => {
  const key = keyOf(dir);
  if (parents.has(key)) return false;
  const spellings = recursive.get(key);
  if (spellings === undefined) recursive.set(key, [dir]);
  else spellings.push(dir);
  return true;
};

/** A parent line takes back one directory line, the last: a repeated directory stays whole. */
const turnIntoParent = ({ keyOf, recursive, parents }: ConeDraft, dir: string): boolean => {
  const key = keyOf(dir);
  if (recursive.get(key)?.pop() === undefined) return false;
  parents.set(key, dir);
  return true;
};

/**
 * Read a pattern file as a cone, with git's grammar. The header is optional and
 * its last root line decides whether everything is in. `/d/` adds a directory,
 * whose name has a backslash before `*`, `?`, `[` and `\`; a later negated
 * wildcard line below it turns it into a parent. With `ignoreCase` the names of
 * the lines are compared without their ASCII case. Returns `undefined` when one
 * line is of another form — the caller then matches the same text as patterns.
 */
export const parseCone = (text: string, options: SparseMatchOptions = {}): ConeSpec | undefined => {
  const draft: ConeDraft = {
    keyOf: options.ignoreCase === true ? asciiLower : sameCase,
    recursive: new Map(),
    parents: new Map(),
    full: false,
  };
  if (!coneLines(text).every((line) => readConeLine(draft, line))) return undefined;
  return {
    mode: 'cone',
    recursive: new Set([...draft.recursive.values()].flat()),
    parents: new Set(draft.parents.values()),
    ...(draft.full ? { full: true } : {}),
  };
};
