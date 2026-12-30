import { pathspecNoMatch } from '../../../domain/commands/error.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { FILE_MODE, type FilePath } from '../../../domain/objects/index.js';
import { isUnsafeSubmoduleName } from '../../../domain/submodule/name.js';
import { type GitmodulesRow, gitmodulesRowAt } from '../../primitives/parse-gitmodules.js';

/** A `.gitmodules` row that is actionable by the write verbs (has a safe path). */
export interface PathedRow extends GitmodulesRow {
  readonly path: string;
}

/**
 * A row the write verbs may act on: it has a `path` that is safe to join onto
 * the worktree root. The `path` is rejected by the same containment rules as
 * the subsection name (no `..`/empty segment, absolute, drive-prefixed,
 * backslash, a NUL), so `deinit`'s working-tree removal and the status
 * child Context can never escape the superproject — git's path hardening.
 */
const isActionableRow = (row: GitmodulesRow): row is PathedRow =>
  row.path !== undefined && !isUnsafeSubmoduleName(row.path);

/** git's `module_list_compute`: the gitlinks of the index in its order, one per path. */
export const selectGitlinks = (
  { entries }: GitIndex,
  paths: ReadonlyArray<string> | undefined,
): ReadonlyArray<IndexEntry> => {
  const missing = paths?.find((path) => !entries.some((entry) => entry.path === path));
  if (missing !== undefined) throw pathspecNoMatch(missing);
  if (paths !== undefined) return namedGitlinks(entries, paths);
  // the gitlink stages of an unmerged path sit side by side in index order
  return onePerPath(entries.filter((entry) => entry.mode === FILE_MODE.GITLINK));
};

/** The first entry of each path; the stages of one path are adjacent. */
const onePerPath = (entries: ReadonlyArray<IndexEntry>): ReadonlyArray<IndexEntry> =>
  entries.filter((entry, at) => entry.path !== entries[at - 1]?.path);

/** A path git is given by name is spent on its first stage: a gitlink behind a file is not taken. */
const namedGitlinks = (
  entries: ReadonlyArray<IndexEntry>,
  paths: ReadonlyArray<string>,
): ReadonlyArray<IndexEntry> =>
  onePerPath(entries).filter(
    (entry) => entry.mode === FILE_MODE.GITLINK && paths.includes(entry.path),
  );

/** The `.gitmodules` row git finds at that path, when it is actionable. */
export const rowAt = (
  rows: ReadonlyArray<GitmodulesRow>,
  path: FilePath,
): PathedRow | undefined => {
  const row = gitmodulesRowAt(rows, path);
  return row !== undefined && isActionableRow(row) ? row : undefined;
};
