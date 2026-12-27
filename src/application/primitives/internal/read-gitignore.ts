import { gitignoreFileTooLarge } from '../../../domain/commands/error.js';
import { TsgitError } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index-entry.js';
import { escapedPathOf } from '../../../domain/git-index/index-path-key.js';
import { type IgnoreRuleset, parseGitignore } from '../../../domain/ignore/index.js';
import { decodeEscapingInvalid, markLength } from '../../../domain/objects/encoding.js';
import { FILE_MODE } from '../../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../config-read.js';
import { commonGitDir } from '../path-layout.js';
import { readBlob } from '../read-blob.js';
import { readRawIndex } from '../read-index.js';
import { readDeclaredObjectHeader } from '../read-object.js';
import { MAX_GITIGNORE_BYTES } from '../types.js';
import { undefinedWhenBlobAbsent } from './absent-blob.js';
import { joinPath } from './join-working-tree-path.js';
import { expandUserPath, loadCappedEscapedUtf8, sanitizedErrorPath } from './read-capped-file.js';
import { requireWorkTree } from './repo-state.js';

export type IgnoreParseOptions = { readonly caseFold?: boolean };

const GITIGNORE_FILE = '.gitignore';

/** The `.gitignore` path of a directory relative to the working tree; `''` is the root. */
export const gitignorePathOf = (dir: FilePath | ''): string =>
  dir === '' ? GITIGNORE_FILE : `${dir}/${GITIGNORE_FILE}`;

/**
 * Load and parse the `.gitignore` file in a directory relative to the
 * working tree. `dir === ''` targets the repo root. Returns `undefined`
 * when the file does not exist (the common case for most directories).
 */
export const readGitignore = async (
  ctx: Context,
  dir: FilePath | '',
  options: IgnoreParseOptions = {},
): Promise<IgnoreRuleset | undefined> => {
  const path = joinPath(requireWorkTree(ctx, 'readGitignore'), gitignorePathOf(dir));
  return loadAndParse(ctx, path, options);
};

/** Load `.git/info/exclude` (per-clone excludes that don't ship with the repo). */
export const readInfoExclude = async (
  ctx: Context,
  options: IgnoreParseOptions = {},
): Promise<IgnoreRuleset | undefined> =>
  loadAndParse(ctx, `${commonGitDir(ctx)}/info/exclude`, options);

/**
 * Load the global excludes file pointed at by `core.excludesFile` in
 * the repo's config. Returns `undefined` when:
 * - the config key is unset or empty (feature-off, matching git),
 * - the path starts with `~/` but `ctx.layout.homeDir` is undefined
 *  (silent miss),
 * - or the file does not exist.
 */
export const readGlobalExcludes = async (
  ctx: Context,
  options: IgnoreParseOptions = {},
): Promise<IgnoreRuleset | undefined> => {
  const config = await readConfig(ctx);
  const raw = config.core?.excludesFile;
  if (raw === undefined || raw === '') return undefined;
  const resolved = expandUserPath(ctx, raw);
  if (resolved === undefined) return undefined;
  return loadAndParse(ctx, resolved, options);
};

/** A byte that is not UTF-8 stays its escape: decoded, a pattern would name another file. */
const parseEscaped = (text: string, options: IgnoreParseOptions): IgnoreRuleset =>
  parseGitignore(text.slice(markLength(text)), options);

const loadAndParse = async (
  ctx: Context,
  path: string,
  options: IgnoreParseOptions,
): Promise<IgnoreRuleset | undefined> => {
  const text = await loadCappedEscapedUtf8(ctx, path, MAX_GITIGNORE_BYTES, gitignoreFileTooLarge);
  return text === undefined ? undefined : parseEscaped(text, options);
};

const INDEX_MISSING_CODES = new Set([
  'FILE_NOT_FOUND',
  'INVALID_INDEX_HEADER',
  'INVALID_INDEX_ENTRY',
]);

const isGitignorePath = (path: string): boolean =>
  path === GITIGNORE_FILE || path.endsWith(`/${GITIGNORE_FILE}`);

/** The ids of the stage-0 .gitignore entries that carry the skip-worktree bit, by exact path. */
export const skippedGitignoreIds = (
  entries: ReadonlyArray<IndexEntry>,
): ReadonlyMap<string, ObjectId> =>
  new Map(
    entries
      .filter(
        (e) =>
          e.flags.stage === 0 &&
          e.flags.skipWorktree &&
          e.mode !== FILE_MODE.GITLINK &&
          isGitignorePath(e.path),
      )
      .map((e) => [escapedPathOf(e), e.id]),
  );

/** The same, from the index on disk; no index yet gives none. */
export const readSkippedGitignoreIds = async (
  ctx: Context,
): Promise<ReadonlyMap<string, ObjectId>> => {
  try {
    return skippedGitignoreIds((await readRawIndex(ctx)).entries);
  } catch (err) {
    if (err instanceof TsgitError && INDEX_MISSING_CODES.has(err.data.code)) return new Map();
    throw err;
  }
};

/** A .gitignore blob read from the object store, capped as the file is, parsed as the file is. */
export const readGitignoreBlob = (
  ctx: Context,
  id: ObjectId,
  options: IgnoreParseOptions,
): Promise<IgnoreRuleset | undefined> =>
  undefinedWhenBlobAbsent(async () => {
    const { declaredSize } = await readDeclaredObjectHeader(ctx, id);
    if (declaredSize > MAX_GITIGNORE_BYTES) {
      throw gitignoreFileTooLarge(
        sanitizedErrorPath(GITIGNORE_FILE),
        declaredSize,
        MAX_GITIGNORE_BYTES,
      );
    }
    return parseEscaped(decodeEscapingInvalid((await readBlob(ctx, id)).content), options);
  });
