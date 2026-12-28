import {
  type AttributeSource,
  buildMacroRegistry,
  type MacroRegistry,
  type ParsedAttributes,
  type ParseGitattributesOptions,
  parseGitattributes,
} from '../../../domain/attributes/index.js';
import { gitattributesFileTooLarge } from '../../../domain/commands/error.js';
import { TsgitError } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index-entry.js';
import { escapedPathOf, type IndexPath } from '../../../domain/git-index/index-path-key.js';
import { decodeEscapingInvalid, markLength } from '../../../domain/objects/encoding.js';
import { FILE_MODE, isDirectory, isRegularFileMode } from '../../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../config-read.js';
import { commonGitDir } from '../path-layout.js';
import { readBlob } from '../read-blob.js';
import { readRawIndex } from '../read-index.js';
import { readDeclaredObjectHeader } from '../read-object.js';
import { MAX_GITATTRIBUTES_BYTES } from '../types.js';
import { undefinedWhenBlobAbsent } from './absent-blob.js';
import { indexRuleEntries } from './index-rule-entries.js';
import { joinPath } from './join-working-tree-path.js';
import { lazily } from './lazily.js';
import { expandUserPath, loadCappedEscapedUtf8 } from './read-capped-file.js';
import { findTreeEntry } from './resolve-tree-path.js';

/** Load + parse one attributes file; `undefined` when absent, symlink, or a directory. git skips a
 *  leading byte order mark in a file, not in a blob. */
const loadAndParse = async (
  ctx: Context,
  path: string,
  options: ParseGitattributesOptions,
): Promise<ParsedAttributes | undefined> => {
  const text = await loadCappedEscapedUtf8(
    ctx,
    path,
    MAX_GITATTRIBUTES_BYTES,
    gitattributesFileTooLarge,
  );
  return text === undefined ? undefined : parseGitattributes(text.slice(markLength(text)), options);
};

/**
 * Bare repositories (no work tree, `attr.tree` unset) read no work-tree or
 * HEAD-tree `.gitattributes` at all — verified against real git 2.55: a
 * committed root `.gitattributes` resolves `unspecified` in a bare clone
 * unless `attr.tree`/`--attr-source` names a tree explicitly, which tsgit
 * does not yet support. `info/attributes` and `core.attributesFile` are
 * unaffected — neither lives in the work tree — so only this source is
 * skipped, never the whole provider.
 */
const workTreeDirReader: DirReader = (ctx, dir, options) => {
  const workDir = ctx.layout.workDir;
  if (workDir === undefined) return Promise.resolve(undefined);
  return loadAndParse(
    ctx,
    joinPath(workDir, dir === '' ? '.gitattributes' : `${dir}/.gitattributes`),
    options,
  );
};

type DirReader = (
  ctx: Context,
  dir: FilePath | '',
  options: ParseGitattributesOptions,
) => Promise<ParsedAttributes | undefined>;

const GITATTRIBUTES_FILE = '.gitattributes';

/** Refuses on the header's claim so a hostile tree never allocates an oversize blob. */
const assertDeclaredSizeWithinCap = async (ctx: Context, id: ObjectId): Promise<void> => {
  const { declaredSize } = await readDeclaredObjectHeader(ctx, id);
  if (declaredSize > MAX_GITATTRIBUTES_BYTES) {
    throw gitattributesFileTooLarge(
      GITATTRIBUTES_FILE as FilePath,
      declaredSize,
      MAX_GITATTRIBUTES_BYTES,
    );
  }
};

const NO_SEPARATOR = -1;

/** The directory holding `path`: `a/b/c` → `a/b`, a top-level name → the root `''`. */
const parentDir = (path: string): string => {
  const slash = path.lastIndexOf('/');
  return slash === NO_SEPARATOR ? '' : path.slice(0, slash);
};

const DIRECTORY_MARKER = '/';

/** The directory a queried path sits in — a `dir/` key names `dir` inside its parent. */
const containingDir = (path: string): string =>
  parentDir(path.endsWith(DIRECTORY_MARKER) ? path.slice(0, -DIRECTORY_MARKER.length) : path);

/**
 * Each directory's tree, found by one exact-name lookup in its parent's tree,
 * so a walk-ordered lookup reads one level per directory instead of
 * re-descending from the root. Only an exact descent is cached — a directory
 * reached any other way is left to the root descent, which owns the
 * prefix-boundary fallback.
 */
// Pending lookups are cached too, so concurrent lookups of one directory share a read.
const createDirTreeIndex = (tree: ObjectId) => {
  const dirTrees = new Map<string, Promise<ObjectId | undefined>>([['', Promise.resolve(tree)]]);
  const lookUp = async (ctx: Context, dir: string): Promise<ObjectId | undefined> => {
    const parent = await dirTrees.get(parentDir(dir));
    if (parent === undefined) return undefined;
    const entry = await findTreeEntry(ctx, parent, dir.slice(dir.lastIndexOf('/') + 1));
    return entry !== undefined && isDirectory(entry.mode) ? entry.id : undefined;
  };
  return (ctx: Context, dir: string): Promise<ObjectId | undefined> => {
    const cached = dirTrees.get(dir);
    if (cached !== undefined) return cached;
    const pending = lookUp(ctx, dir);
    dirTrees.set(dir, pending);
    return pending;
  };
};

/** Reads a `.gitattributes` blob under the same size guard whichever store named it. */
const parseBlobAttributes = async (
  ctx: Context,
  id: ObjectId,
  options: ParseGitattributesOptions,
): Promise<ParsedAttributes> => {
  await assertDeclaredSizeWithinCap(ctx, id);
  const { content } = await readBlob(ctx, id);
  return parseGitattributes(decodeEscapingInvalid(content), options);
};

const treeDirReader = (tree: ObjectId): DirReader => {
  const dirTreeOf = createDirTreeIndex(tree);
  return async (ctx, dir, options) => {
    const dirTree = await dirTreeOf(ctx, dir);
    const entry = await (dirTree === undefined
      ? findTreeEntry(ctx, tree, `${dir}/${GITATTRIBUTES_FILE}`)
      : findTreeEntry(ctx, dirTree, GITATTRIBUTES_FILE));
    // Symlink-mode entries are never read: git refuses to follow them for attributes.
    if (entry === undefined || !isRegularFileMode(entry.mode)) return undefined;
    return parseBlobAttributes(ctx, entry.id, options);
  };
};

/** The blob id the index records for a path, when it records one. */
export type IndexBlobLookup = (
  path: FilePath,
) => ObjectId | undefined | Promise<ObjectId | undefined>;

/** Which store a provider reads each directory's `.gitattributes` from, and in what order. */
export type AttributeDirection =
  | { readonly kind: 'worktree-first'; readonly index: IndexBlobLookup }
  | { readonly kind: 'index-first'; readonly index: IndexBlobLookup }
  | { readonly kind: 'tree'; readonly tree: ObjectId };

const indexDirReader =
  (lookup: IndexBlobLookup): DirReader =>
  async (ctx, dir, options) => {
    const id = await lookup(
      (dir === '' ? GITATTRIBUTES_FILE : `${dir}/${GITATTRIBUTES_FILE}`) as FilePath,
    );
    return id === undefined
      ? undefined
      : undefinedWhenBlobAbsent(() => parseBlobAttributes(ctx, id, options));
  };

/** The fallback is consulted only when the primary store holds no such file. */
const firstOf =
  (primary: DirReader, fallback: DirReader): DirReader =>
  async (ctx, dir, options) =>
    (await primary(ctx, dir, options)) ?? fallback(ctx, dir, options);

const dirReaderFor = (direction: AttributeDirection | undefined): DirReader => {
  switch (direction?.kind) {
    case undefined:
      return workTreeDirReader;
    case 'worktree-first':
      return firstOf(workTreeDirReader, indexDirReader(direction.index));
    case 'index-first':
      return firstOf(indexDirReader(direction.index), workTreeDirReader);
    case 'tree':
      return treeDirReader(direction.tree);
  }
};

const readInfo = (
  ctx: Context,
  options: ParseGitattributesOptions,
): Promise<ParsedAttributes | undefined> =>
  loadAndParse(ctx, `${commonGitDir(ctx)}/info/attributes`, options);

const readGlobal = async (
  ctx: Context,
  options: ParseGitattributesOptions,
): Promise<ParsedAttributes | undefined> => {
  const raw = (await readConfig(ctx)).core?.attributesFile;
  if (raw === undefined || raw === '') return undefined;
  const resolved = expandUserPath(ctx, raw);
  if (resolved === undefined) return undefined;
  return loadAndParse(ctx, resolved, options);
};

/**
 * True when `segment` is `..`, or Win32 path canonicalisation reduces it to
 * `..` by stripping trailing dots/spaces (e.g. `'.. '`, `'...'`) — a
 * `CreateFile`/`GetFullPathName`-style traversal segment a naive `=== '..'`
 * check would miss.
 */
const isDotDotSegment = (segment: string): boolean =>
  // Stryker disable next-line MethodExpression: equivalent — reached only when segment.startsWith('..') already holds, so the class trivially matches the leading two dots; testing the whole segment is identical to testing the remainder.
  segment === '..' || (segment.startsWith('..') && /^[. ]*$/.test(segment.slice(2)));

const WINDOWS_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:/;

/**
 * True when a directory chain entry — built from a diff-change path the raw
 * merge-join never validates — would lexically resolve outside the worktree
 * once joined onto `workDir`: a leading absolute segment (POSIX `/` or a
 * Windows drive letter), or a `..` (or Win32-canonicalises-to-`..`) segment.
 * Real git diffs such trees cleanly; this is the boundary that lets tsgit do
 * the same without ever asking the filesystem about a path outside the
 * worktree. Never called with `''` — the root's stack is pre-seeded before
 * any lookup, so no load ever reaches this guard for it.
 */
const dirEscapesWorktree = (dir: string): boolean => {
  const normalized = dir.replace(/\\/g, '/');
  if (normalized.startsWith('/') || WINDOWS_DRIVE_ABSOLUTE_RE.test(normalized)) return true;
  // Stryker disable next-line StringLiteral: equivalent — a genuine dot-dot segment always contains '..', so normalized.includes('..') is implied whenever .some(isDotDotSegment) is true; forcing it always-true cannot change the && result.
  return normalized.includes('..') && normalized.split('/').some(isDotDotSegment);
};

/** Resolves the precedence-ordered attribute sources + macro registry for a path. */
export interface AttributeProvider {
  readonly sourcesForPath: (path: FilePath) => Promise<{
    readonly sources: ReadonlyArray<AttributeSource>;
    readonly macros: MacroRegistry;
  }>;
}

type DirLoader = (dir: string) => Promise<ParsedAttributes | undefined>;

/**
 * Each directory's sources from its own `.gitattributes` up to the root's,
 * deepest first, built on its parent's stack so a walk-ordered lookup loads
 * and copies one level instead of re-deriving the whole chain. A fresh chain
 * still loads deepest first.
 */
const createDirectoryStacks = (
  loadDir: DirLoader,
  rootStack: ReadonlyArray<AttributeSource>,
): ((dir: string) => Promise<ReadonlyArray<AttributeSource>>) => {
  // Pending loads are cached too, so concurrent lookups under one directory share its read.
  const stacks = new Map<string, Promise<ReadonlyArray<AttributeSource>>>([
    ['', Promise.resolve(rootStack)],
  ]);
  const load = async (dir: string): Promise<ReadonlyArray<AttributeSource>> => {
    const parsed = await loadDir(dir);
    const above = await stackOf(parentDir(dir));
    return parsed === undefined ? above : [{ basedir: dir, rules: parsed.rules }, ...above];
  };
  const stackOf = (dir: string): Promise<ReadonlyArray<AttributeSource>> => {
    const cached = stacks.get(dir);
    if (cached !== undefined) return cached;
    const pending = load(dir);
    stacks.set(dir, pending);
    return pending;
  };
  return stackOf;
};

/**
 * Build an `AttributeProvider` for a context. `info/attributes`, the global
 * `core.attributesFile`, and the root `.gitattributes` are read once; macros
 * (built-in + those three files) are assembled once. Per-path lookups stack the
 * sources highest→lowest precedence — `info/attributes`, then each directory
 * from the path's own up to the root, then global — loading and caching each
 * directory's `.gitattributes` on demand.
 */
const buildAttributeProviderFrom = async (
  ctx: Context,
  readDir: DirReader,
): Promise<AttributeProvider> => {
  const options = { caseFold: (await readConfig(ctx)).core?.ignoreCase === true };
  const info = await readInfo(ctx, options);
  const global = await readGlobal(ctx, options);
  const root = await readDir(ctx, '', options);
  const macros = buildMacroRegistry([info, root, global].flatMap((file) => file?.macros ?? []));
  const stackOf = createDirectoryStacks(
    (dir) =>
      dirEscapesWorktree(dir) ? Promise.resolve(undefined) : readDir(ctx, dir as FilePath, options),
    rootSourceOf(root),
  );
  const highest = rootSourceOf(info);
  const lowest = rootSourceOf(global);
  const sourcesForPath = async (
    path: FilePath,
  ): Promise<{ sources: ReadonlyArray<AttributeSource>; macros: MacroRegistry }> => ({
    sources: [...highest, ...(await stackOf(containingDir(path))), ...lowest],
    macros,
  });
  return { sourcesForPath };
};

/** A file read at the top of the work tree, as the one source it contributes. */
const rootSourceOf = (file: ParsedAttributes | undefined): ReadonlyArray<AttributeSource> =>
  file === undefined ? [] : [{ basedir: '', rules: file.rules }];

export const buildAttributeProvider = (
  ctx: Context,
  direction?: AttributeDirection,
): Promise<AttributeProvider> => buildAttributeProviderFrom(ctx, dirReaderFor(direction));

/**
 * An index that is absent or cannot be read gives no rules: `add` builds this provider before it
 * takes the lock, and its own read refuses later.
 */
const INDEX_MISSING_CODES = new Set([
  'FILE_NOT_FOUND',
  'INVALID_INDEX_HEADER',
  'INVALID_INDEX_ENTRY',
]);

export const isAttributesPath = (path: string): boolean =>
  path === GITATTRIBUTES_FILE || path.endsWith(`/${GITATTRIBUTES_FILE}`);

type AttributeBlobEntry = IndexPath & {
  readonly id: ObjectId;
  readonly mode?: string;
};

const attributeBlobMap = (
  entries: ReadonlyArray<AttributeBlobEntry>,
): ReadonlyMap<string, ObjectId> =>
  new Map(
    entries
      .filter((entry) => isAttributesPath(entry.path) && entry.mode !== FILE_MODE.GITLINK)
      .map((entry) => [escapedPathOf(entry), entry.id]),
  );

const readIndexAttributeBlobs = async (ctx: Context): Promise<ReadonlyMap<string, ObjectId>> => {
  try {
    const { entries } = await readRawIndex(ctx);
    // Stryker disable next-line MethodExpression: equivalent — attributeBlobMap re-applies isAttributesPath and indexRuleEntries picks per path, so the pre-filter only keeps the rule-entry map off non-attribute entries.
    return attributeBlobMap(indexRuleEntries(entries.filter((e) => isAttributesPath(e.path))));
  } catch (err) {
    if (err instanceof TsgitError && INDEX_MISSING_CODES.has(err.data.code)) return new Map();
    throw err;
  }
};

/** A lookup over every `.gitattributes` the given entries record, root and nested. */
export const attributeBlobLookup = (
  entries: ReadonlyArray<AttributeBlobEntry>,
): IndexBlobLookup => {
  const blobs = attributeBlobMap(entries);
  return (path) => blobs.get(path);
};

/**
 * The check-in provider: work tree first, the index as git's fallback for
 * files absent from disk. The index is read on the first fallback lookup, or
 * not at all when the caller already holds it.
 */
export const buildCheckinAttributeProvider = (
  ctx: Context,
  index?: { readonly entries: ReadonlyArray<IndexEntry> },
): Promise<AttributeProvider> => {
  const blobs = lazily(() =>
    index === undefined
      ? readIndexAttributeBlobs(ctx)
      : Promise.resolve(
          // Stryker disable next-line MethodExpression: equivalent — attributeBlobMap re-applies isAttributesPath and indexRuleEntries picks per path, so the pre-filter only keeps the rule-entry map off non-attribute entries.
          attributeBlobMap(indexRuleEntries(index.entries.filter((e) => isAttributesPath(e.path)))),
        ),
  );
  return buildAttributeProvider(ctx, {
    kind: 'worktree-first',
    index: async (path) => (await blobs()).get(path),
  });
};
