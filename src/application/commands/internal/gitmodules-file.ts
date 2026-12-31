/** `.gitmodules` as the commands that edit it check it and stage it. */

import { fileNotFound } from '../../../domain/error.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import { NO_PARSER_OFFSET } from '../../../domain/git-index/path-validator.js';
import { isStageZero, type StageZeroEntry } from '../../../domain/git-index/stage-zero-rewrite.js';
import { type FileMode, indexModeFromStat } from '../../../domain/objects/file-mode.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import { gitmodulesNotStaged } from '../../../domain/submodule/error.js';
import type { Context } from '../../../ports/context.js';
import { compareAndRefresh, scopeOf } from '../../primitives/compare-working-tree-entry.js';
import { convertToGit } from '../../primitives/internal/convert-blob.js';
import { lstatIfPresent, readWithNoFollow } from '../../primitives/internal/fs-probes.js';
import { indexEntryFromStat } from '../../primitives/internal/index-entry-from-stat.js';
import { indexPathRulesOf } from '../../primitives/internal/index-path-rules.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { buildCheckinAttributeProvider } from '../../primitives/internal/read-gitattributes.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { readExecutableBitTrust } from '../../primitives/read-executable-bit-trust.js';
import { readEolSettings, resolveConversion } from '../../primitives/resolve-conversion.js';
import { writeObject } from '../../primitives/write-object.js';

export const GITMODULES_FILE = '.gitmodules' as FilePath;
export const GITMODULES_EDIT_SKIPPED = '.gitmodules could not be edited and is left as it stands';

export interface IndexState {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly indexMtime?: GitIndex['indexMtime'];
}

/**
 * git's `is_staging_gitmodules_ok`: an edit of a working file that differs from its staged
 * entry would stage changes nobody reviewed.
 */
export const assertGitmodulesStaged = async (ctx: Context, index: IndexState): Promise<void> => {
  const staged = index.entries.find(
    (entry) => isStageZero(entry) && entry.path === GITMODULES_FILE,
  );
  // git takes a skip-worktree entry as up to date, whatever stands on disk.
  if (staged === undefined || staged.flags.skipWorktree) return;
  const provider = await buildCheckinAttributeProvider(ctx);
  const scope = scopeOf(provider, index.indexMtime);
  const { delta, directoryInPlace } = await compareAndRefresh(ctx, staged, scope);
  if (directoryInPlace === true || delta.status === 'modified' || delta.status === 'type-changed') {
    throw gitmodulesNotStaged();
  }
};

/**
 * git's `stage_updated_gitmodules`: the working file staged as `add` stages it, converted and
 * with its mode.
 */
export const stagedGitmodules = async (
  ctx: Context,
  previous: IndexEntry | undefined,
): Promise<StageZeroEntry> => {
  const file = joinPath(requireWorkTree(ctx, 'workingTree'), GITMODULES_FILE);
  const stat = await lstatIfPresent(ctx.fs, file);
  if (stat === undefined) throw fileNotFound(GITMODULES_FILE);
  const mode = indexModeFromStat(stat, previous?.mode, await readExecutableBitTrust(ctx));
  assertIndexable(ctx, mode);
  const id = await writeConverted(ctx, await readWithNoFollow(ctx.fs, file), previous);
  return indexEntryFromStat(stat, mode, id, GITMODULES_FILE);
};

/** git refuses a link at the path, its index untouched. */
const assertIndexable = (ctx: Context, mode: FileMode): void => {
  indexPathRulesOf(ctx).validateIndexPath(GITMODULES_FILE, NO_PARSER_OFFSET, mode);
};

const writeConverted = async (
  ctx: Context,
  bytes: Uint8Array,
  previous: IndexEntry | undefined,
): Promise<ObjectId> => {
  const settings = await readEolSettings(ctx);
  const provider = await buildCheckinAttributeProvider(ctx);
  const conversion = await resolveConversion(ctx, provider, GITMODULES_FILE, settings, {
    eagerSectionValidation: true,
  });
  const converted = await convertToGit(ctx, {
    path: GITMODULES_FILE,
    bytes,
    conversion,
    route: 'write',
    settings,
    ...(previous !== undefined && { indexBlob: previous.id }),
  });
  return writeObject(ctx, { type: 'blob', id: '' as ObjectId, content: converted.bytes });
};
